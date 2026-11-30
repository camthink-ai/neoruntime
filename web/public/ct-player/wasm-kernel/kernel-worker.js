/**
 * WASM decoding kernel Worker (classic worker: Emscripten glue requires importScripts).
 *
 * Kernel ABI (self-built FFmpeg 7.1 kernel currently distributed with the package; see docs/WASM-KERNEL.md for the build pipeline):
 *   FFMpegContextCreate(width, height, codetype 0=h264/3=h265)
 * Decode(handle, ptr, size) → synchronize trigger global
 * thread_callback(yPtr, uPtr, vPtr, w, h, strideY, strideC, pts90k) plane pointer, stride and output screen PTS
 * thread_callback(dataPtr, w, h) Old kernel: packed continuous YUV
 * FFMpegSetThreads(n) (decoder-mt only) → Number of slice threading threads before Create
 *   FFMpegContextDestroy(handle) / av_malloc / av_free
 *
 * Dual core: configure with threads>1 and SharedArrayBuffer available (page cross-domain isolation)
 * Load decoder-mt (pthread + slice threading), otherwise fall back to decoder (single thread).
 *
 * Output optimization: worker only does one row copy for each plane (source with stride alignment, target with compact arrangement)
 * Write directly to the transferable buffer; the old implementation is a double full-frame copy of glue packaging + worker re-merging.
 */

/* eslint-disable no-undef */

// Asset version (synchronized with KERNEL_VERSION of kernel-client.ts, to prevent old cache when upgrading)
var ASSET_VER = '1.3.0';

/* pthread delegation: decoder-mt glue with new Worker(<this script URL>, {name:'em-pthread'})
 * Re-enter this file to act as a pthread pool worker - at this time, only the same glue is loaded, and the glue is
 * ENVIRONMENT_IS_PTHREAD branch takes over onmessage; the following command protocol must not be installed
 * (Otherwise the pool worker installs this protocol and emscripten's pool handshake (cmd:1/3) never completes = deadlock). */
if (self.name === 'em-pthread') {
  // Crash diagnosis: Uncaught errors within pool workers lose the stack by default and are forwarded to the console (visible with --enable-logging)
  self.addEventListener('error', function (ev) {
    console.error('PTHREAD_CRASH', String((ev.error && ev.error.stack) || ev.message || ev));
  });
  importScripts(new URL('decoder-mt.js?v=' + ASSET_VER, self.location.href).href);
} else {
(function () {

var pendingSeq = 0;
var frameCallback = null;
var ready = false;
var pending = []; // Runtime asynchronous initialization: configure/decode cached before postRun
var baseUrl = ''; // Recorded during 'load', the first time configure selects the kernel according to thread requirements
var kernelKind = ''; // '' not loaded / 'st' / 'mt'
var threadsWanted = 0;

// YUV buffer recycling pool: After the main thread finishes drawing the frame, the transferable buffer is sent back for use.
// Eliminate ~1.4MB/frame (720p) sustained allocation → GC pressure on the main thread/worker is one of the main causes of backpressure false triggers.
// Match by byte count (old buffers are naturally eliminated after the resolution changes), and the pool depth is capped to prevent permanent memory.
var YUV_POOL_MAX = 8;
var yuvPool = [];

/** Copy a plane line by line into the merge buffer (source line spacing stride includes alignment padding, destination is arranged by compact width). */
function copyPlaneRows(dst, dstOff, srcPtr, w, h, stride) {
  var heap = self.HEAPU8;
  for (var row = 0; row < h; row++) {
    dst.set(heap.subarray(srcPtr, srcPtr + w), dstOff);
    srcPtr += stride;
    dstOff += w;
  }
}

// Global output callback: called inline by kernel glue (flat data is only valid during the execution of this callback).
// The two ABIs are distinguished by position: the new kernel has 7 parameters, plane pointer + stride; the old kernel has 3 parameters (dataPtr, w, h).
self.kernel_frame_out = function () {
  if (!frameCallback) return;
  var width, height, yLen, uvLen, merged;
  if (arguments.length >= 7) {
    width = arguments[3];
    height = arguments[4];
    yLen = width * height;
    uvLen = (width >> 1) * (height >> 1);
    merged = takeBuffer(yLen + uvLen * 2);
    copyPlaneRows(merged, 0, arguments[0], width, height, arguments[5]);
    copyPlaneRows(merged, yLen, arguments[1], width >> 1, height >> 1, arguments[6]);
    copyPlaneRows(merged, yLen + uvLen, arguments[2], width >> 1, height >> 1, arguments[6]);
  } else {
    // Old ABI: arguments = (dataPtr, width, height), dataPtr is already a continuous packed YUV
    width = arguments[1];
    height = arguments[2];
    yLen = width * height;
    uvLen = (width >> 1) * (height >> 1);
    merged = takeBuffer(yLen + uvLen * 2);
    merged.set(HEAPU8.subarray(arguments[0], arguments[0] + yLen), 0);
    merged.set(HEAPU8.subarray(arguments[0] + yLen, arguments[0] + yLen + uvLen), yLen);
    merged.set(HEAPU8.subarray(arguments[0] + yLen + uvLen, arguments[0] + yLen + uvLen * 2), yLen + uvLen);
  }
  frameCallback(merged, width, height, pendingSeq, arguments.length >= 8 ? arguments[7] : -1);
};

/** Get an output buffer: take the same size from the recycling pool first, otherwise allocate it newly. */
function takeBuffer(total) {
  for (var i = 0; i < yuvPool.length; i++) {
    if (yuvPool[i].byteLength === total) return new Uint8Array(yuvPool.splice(i, 1)[0]);
  }
  return new Uint8Array(total);
}

// Module/HEAPU8 is linked to the global (self.Module / self.HEAPU8) from glue via importScripts;
// The var mask with the same name cannot be declared in IIFE anymore, and all are accessed through self.*.
var api = null;
var handle = 0;
var codecType = -1;

function post(ev, transfer) {
  self.postMessage(ev, transfer || []);
}

function ensureApi() {
  if (api) return;
  var m = self.Module;
  api = {
    create: m.cwrap('FFMpegContextCreate', 'number', ['number', 'number', 'number']),
    destroy: m.cwrap('FFMpegContextDestroy', 'number', ['number']),
    decode: m.cwrap('Decode', 'number', ['number', 'number', 'number']),
    decodeTimed: typeof m._DecodeTimed === 'function' ? m.cwrap('DecodeTimed', 'number', ['number', 'number', 'number', 'number']) : null,
    malloc: m._av_malloc,
    free: m._av_free,
  };
  // Thread configuration exported by multi-threaded kernel (ST kernel does not have this symbol and does not cwrap)
  if (typeof m._FFMpegSetThreads === 'function') {
    api.setThreads = m.cwrap('FFMpegSetThreads', 'number', ['number']);
  }
  // The old version of glue hangs HEAPU8 on Module; the new version is global var (self.HEAPU8), which is synchronized and compatible here
  if (m.HEAPU8 && !self.HEAPU8) self.HEAPU8 = m.HEAPU8;
}

self.onmessage = function (e) {
  var msg = e.data || {};
  switch (msg.cmd) {
    case 'load': {
      baseUrl = msg.baseUrl || '';
      frameCallback = function (yuv, width, height, seq, pts) {
        post(
          { ev: 'frame', seq: seq, width: width, height: height, yuv: yuv.buffer, pts90k: pts >= 0 ? pts : undefined },
          [yuv.buffer]
        );
      };
      break;
    }
    case 'recycle': {
      // After the main thread finishes drawing the frame, it is sent back to the buffer (transferable) and put into the pool for reuse; those that do not match the size will be naturally eliminated by takeBuffer
      if (msg.yuv && yuvPool.length < YUV_POOL_MAX) yuvPool.push(msg.yuv);
      break;
    }
    case 'configure': {
      // The first configure determines the kernel form: multi-threaded kernel (pthread + slice threading) only in
      // The page is loaded when it is cross-domain isolated (SharedArrayBuffer is available) and the number of request threads is >1, otherwise it falls back to ST.
      threadsWanted = Math.max(0, Number(msg.threads) || 0);
      if (!kernelKind) loadKernel(threadsWanted > 1);
      if (!ready) {
        pending.push(msg);
        return;
      }
      handleReady(msg);
      break;
    }
    case 'decode':
    case 'destroy': {
      if (!ready) {
        // wasm runtime not ready: cache (native function has not been exported yet)
        pending.push(msg);
        return;
      }
      handleReady(msg);
      break;
    }
    default:
      break;
  }
};

/** Loads the kernel on demand and starts readiness polling; automatically falls back to the single-threaded kernel when SAB is unavailable. */
function loadKernel(wantsMt) {
  var useMt = wantsMt && typeof SharedArrayBuffer !== 'undefined';
  if (wantsMt && !useMt) {
    post({ ev: 'log', line: 'SharedArrayBuffer unavailable; falling back to the single-threaded kernel' });
  }
  // Dominate wasm positioning: locateFile points to the absolute address of the kernel directory (glue loads by itself,
  // The server needs to provide application/wasm and no-store for .wasm).
  try {
    self.Module = {
      locateFile: function (p) {
        return baseUrl + p;
      },
      printErr: function (t) {
        post({ ev: 'log', line: String(t) });
      },
    };
    var name = useMt ? 'decoder-mt.js' : 'decoder.js';
    importScripts(baseUrl + name + '?v=' + ASSET_VER);
    kernelKind = useMt ? 'mt' : 'st';
  } catch (err) {
    post({ ev: 'load-error', message: String((err && err.stack) || err) });
    return;
  }
  waitForRuntime();
}

/** Runtime readiness determination: flush all commands that arrive during the fetch window after the exported function is available (compatible with synchronous/asynchronous instantiation). */
function waitForRuntime() {
  var tries = 0;
  var timer = setInterval(function () {
    tries += 1;
    var m = self.Module;
    if (m && typeof m._av_malloc === 'function') {
      clearInterval(timer);
      ensureApi();
      ready = true;
      post({ ev: 'loaded' });
      var q = pending;
      pending = [];
      for (var i = 0; i < q.length; i++) self.onmessage({ data: q[i] });
    } else if (tries > 200) {
      // Still not ready after 10s
      clearInterval(timer);
      post({ ev: 'load-error', message: 'runtime not ready after 10s' });
    }
  }, 50);
}

function handleReady(msg) {
  switch (msg.cmd) {
    case 'configure': {
      ensureApi();
      // Reverse conclusion (192.168.71.128 videoWorker.js): Create(width, height, codetype),
      // The first two parameters are the output buffer size; Decode uses the same "width" value as the context key.
      // codetype semantics: 0=h264, 3=h265
      codecType = msg.codec === 'h265' ? 3 : 0;
      var w = msg.width || 1920;
      var h = msg.height || 1080;
      var threads = 0;
      if (kernelKind === 'mt' && threadsWanted > 1 && typeof self.Module._FFMpegSetThreads === 'function') {
        //The pool depth (PTHREAD_POOL_SIZE) is a hard upper bound. If it exceeds the limit, it will cause a deadlock.
        threads = Math.min(threadsWanted, 6);
        api.setThreads(threads);
      }
      if (handle) api.destroy(handle);
      handle = w;
      var ret = api.create(w, h, codecType);
      if (ret < 0) {
        post({ ev: 'error', code: 'CONFIGURE_FAILED', detail: ret });
        return;
      }
      post({ ev: 'configured', codec: msg.codec, width: w, height: h, threads: threads });
      break;
    }
    case 'decode': {
      var decodeStarted = performance.now();
      if (!api || !handle) return;
      var data = new Uint8Array(msg.data);
      var size = data.byteLength;
      if (size <= 0) return;
      pendingSeq = msg.seq;
      // The frame header format is finally confirmed by wasm disassembly (Decode scans the magic in the buffer and takes the field according to the offset):
      // @0 magic 33 22 11 xx (xx is not 0) | @4 strm_type(1=VIDEO)
      // @40 payload size | @48 type (1=video) | @52 payload size (C takes this field memcpy)
      // @56 codetype(0=h264,3=h265) | @60 pts ms | @80 usec(64 bit) | @88 onwards AnnexB load
      var framed = new Uint8Array(88 + size);
      var dv = new DataView(framed.buffer);
      framed[0] = 0x33;
      framed[1] = 0x22;
      framed[2] = 0x11;
      framed[3] = 0x01; // magic (4th byte must be non-zero)
      dv.setInt32(4, 1, true); // strm_type = VIDEO
      dv.setInt32(40, size, true); // payload length (recording path reading)
      dv.setInt32(44, handle, true); // ch = context key (width value, same as Create)
      dv.setInt32(48, 1, true); // type=video
      dv.setInt32(52, size, true); // payload length (C parses this field)
      dv.setInt32(56, codecType, true);
      dv.setInt32(60, pendingSeq * 40, true); // pts ms
      dv.setUint32(80, pendingSeq * 40000, true); // usec low bit
      framed.set(data, 88);
      var ptr = api.malloc(framed.length);
      if (!ptr) {
        post({ ev: 'error', code: 'MALLOC_FAILED' });
        return;
      }
      var ret = -1;
      try {
        if (!self.HEAPU8) {
          post({ ev: 'error', code: 'MALLOC_FAILED', detail: 'HEAPU8 not ready' });
          return;
        }
        self.HEAPU8.set(framed, ptr);
        try {
          ret = api.decodeTimed ? api.decodeTimed(handle, ptr, framed.length, typeof msg.pts90k === 'number' ? msg.pts90k : -1) : api.decode(handle, ptr, framed.length);
        } catch (ex) {
          // Wasm exceptions such as thread stack overflow are captured here (ErrorEvent between workers does not carry the stack)
          console.error('DECODE_THROW', String((ex && ex.stack) || ex).slice(0, 1800));
          post({ ev: 'decode-error', seq: msg.seq, ret: -999 });
          post({ ev: 'decode-done', seq: msg.seq });
          break;
        }
      } finally {
        api.free(ptr);
      }
      if (ret < 0) {
        post({ ev: 'decode-error', seq: msg.seq, ret: ret });
      }
      post({ ev: 'decode-done', seq: msg.seq, decodeMs: performance.now() - decodeStarted });
      break;
    }
    case 'destroy': {
      if (api && handle) {
        try {
          api.destroy(handle);
        } catch (err) {
          /* ignore */
        }
        handle = 0;
      }
      yuvPool = [];
      break;
    }
    default:
      break;
  }
}

})();
}
