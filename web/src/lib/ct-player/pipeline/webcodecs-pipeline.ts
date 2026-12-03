// @ts-nocheck
/**
 * WebCodecs pipeline: H.264/H.265 VideoDecoder direct solution + Canvas rendering.
 * Decoder burst output is presented in time slots,
 * Use short-term display buffering to absorb jitter, and drop old frames and re-anchor when the queue is too long.
 */

import type { EncodedFrame } from '../shared/types';
import type { Pipeline, PipelineContext, PipelineStats } from './types';
import { MediaClock } from '../media/clock';
import { h264CodecString } from '../media/sps-h264';
import { buildAvcConfigurationRecord } from '../media/fmp4/h264-muxer';
import { bytesEqual, frameToAvcc, isHevcVcl, isHevcRap } from '../media/nalu';
import { hevcCodecString, parseHevcSpsPtl } from '../media/fmp4/hevc-muxer';
import { concatBytes } from '../adapters/base';
import { createLogger } from '../shared/log';
import { DrawTiming } from './draw-timing';
import { LatencyTracker } from './latency-tracker';

const log = createLogger('webcodecs-pipeline');

/** Decoding queue back pressure threshold: discard non-key frames after exceeding */
const DECODE_QUEUE_CAP = 8;
/**
 * Decoding output timestamp fallback tolerance upper limit (µs). When the device pushes streams in decoding order (PTS is display order)
 * Normalized fallback of output timestamp (measured maximum ~333ms) - it is a display sequence re-arrangement signal, press dueMs
 * Orderly insertion is enough; when this value is exceeded, the timeline is considered to be restarted (stream switching/winding) and re-anchored.
 */
const REORDER_BACKTRACK_REANCHOR_US = 500_000;
/** Maximum scheduling lead beyond the configured live jitter buffer. */
const MAX_LIVE_PRESENT_LEAD_MS = 1500;

export class WebCodecsPipeline implements Pipeline {
  readonly tech = 'webcodecs';

  private decoder: VideoDecoder | null = null;
  private decoderConfig: VideoDecoderConfig | null = null;
  private background = false;
  private readonly onVisibilityChange = () => {
    if (this.ctx.mode !== 'live' || typeof document === 'undefined') return;
    const hidden = document.hidden;
    if (hidden === this.background) return;
    this.background = hidden;
    this.drawTiming.pause();
    if (hidden && this.configuringHevc) {
      this.generation++;
      this.configuringHevc = false;
      this.pendingHevc = [];
      this.pendingHevcBytes = 0;
    }
    this.hasKey = false;
    this.drainPresentQueue();
    this.renderBaseUs = null;
    this.renderEpochMs = null;
    this.lastChunkTsUs = null;
    if (!this.decoder || !this.decoderConfig) return;
    try {
      // Reset discards stale decode work; reconfigure on return before waiting for an IDR.
      this.decoder.reset();
      if (!hidden) this.decoder.configure(this.decoderConfig);
    } catch (err) {
      this.ctx.onFatal('CONFIGURE_FAILED', err instanceof Error ? err.message : String(err));
    }
  };
  private ctx2d: CanvasRenderingContext2D | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private sps: Uint8Array | null = null;
  private pps: Uint8Array | null = null;
  private vps: Uint8Array | null = null;
  private hevcCodec: string | null = null;
  private configuringHevc = false;
  private pendingHevc: EncodedFrame[] = [];
  private pendingHevcBytes = 0;
  private generation = 0;
  private hasKey = false;
  private clock = new MediaClock();
  private frameCount = 0;
  private readyReported = false;
  private presenting = true;
  private readonly drawTiming = new DrawTiming();
  private statsData: PipelineStats = { framesIn: 0, framesOut: 0, dropped: 0 };

  //Show scheduler status
  private presentQueue: { frame: VideoFrame; dueMs: number }[] = [];
  private renderEpochMs: number | null = null;
  private renderBaseUs: number | null = null;
  private lastChunkTsUs: number | null = null;
  private presentTimer: number | null = null;
  /** Track submission time by chunk timestamp (microseconds). */
  private readonly latency = new LatencyTracker();
  private arrivalByTs = new Map<number, number>();

  constructor(private readonly ctx: PipelineContext) {}

  init(): void {
    if (typeof document !== 'undefined' && this.ctx.mode === 'live') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
      this.background = document.hidden;
    }
    const canvas = this.ctx.render.getCanvas('2d');
    if (!canvas) {
      this.ctx.onFatal('RENDER_INIT_FAILED', 'no canvas element');
      return;
    }
    this.ctx.render.useSurface('canvas');
    this.canvas = canvas;
    this.ctx2d = canvas.getContext('2d', { alpha: false });
    if (!this.ctx2d) {
      this.ctx.onFatal('RENDER_INIT_FAILED', 'canvas 2d context unavailable');
    }
  }

  submit(frame: EncodedFrame): void {
    this.statsData.framesIn += 1;
    if (frame.codec === 'h265') {
      if (!this.decoder) { this.collectHevc(frame); return; }
      for (const nal of frame.nalus) {
        if (nal.type < 32 || nal.type > 34) continue;
        const payload = frame.data.subarray(nal.offset + 4, nal.offset + nal.size);
        if (nal.type === 32) this.vps = payload.slice();
        else if (nal.type === 34) this.pps = payload.slice();
        else if (!this.sps || !bytesEqual(this.sps, payload)) {
          const ptl = parseHevcSpsPtl(payload);
          if (!ptl || hevcCodecString(ptl) !== this.hevcCodec) {
            this.ctx.onFatal('CODEC_MISMATCH', 'HEVC stream profile or level changed');
            return;
          }
          this.sps = payload.slice();
        }
      }
    }
    if (!this.decoder) {
      for (let i = 0; i < frame.nalus.length; i++) {
        const n = frame.nalus[i];
        const payload = frame.data.subarray(n.offset + 4, n.offset + n.size);
        if (n.type === 7 && !this.sps) this.sps = payload;
        else if (n.type === 8 && !this.pps) this.pps = payload;
      }
      if (this.sps && this.pps) {
        this.configureDecoder(this.sps, this.pps);
      } else {
        return; //etc parameter set
      }
      if (!this.decoder) return; // configure failed and gone onFatal
    } else if (frame.codec === 'h264' && this.sps && this.pps) {
      // Track in-band parameter set changes (rotation/resolution reconfiguration by other clients): frameToAvcc
      // The parameter set will be stripped off. If the decoder continues to use the old avcC to decode the new stream, the screen will be blurred - the change will be detected.
      // Rebuild description, reconfigure, and wait for the IDR of the new geometry before resuming decoding.
      let sps: Uint8Array | null = null;
      let pps: Uint8Array | null = null;
      for (const nal of frame.nalus) {
        if (nal.type !== 7 && nal.type !== 8) continue;
        const payload = frame.data.subarray(nal.offset + 4, nal.offset + nal.size);
        if (nal.type === 7 && !bytesEqual(this.sps, payload)) sps = payload;
        else if (nal.type === 8 && !bytesEqual(this.pps, payload)) pps = payload;
      }
      if (sps || pps) {
        if (!this.reconfigureDecoder(sps ?? this.sps, pps ?? this.pps)) return; //Reconfiguration failed and onFatal has gone, the pipe may have been switched/destroyed
      }
    }

    const hasSlice = frame.nalus.some((n) => frame.codec === 'h265' ? isHevcVcl(n.type) : n.type >= 1 && n.type <= 5);
    const keyframe = frame.codec === 'h265' ? frame.nalus.some(n => isHevcRap(n.type)) : frame.keyframe;
    if (!hasSlice) return;
    // Hidden live sessions deliberately skip decoding, not a decoder/network failure.
    if (this.background) { this.hasKey = false; return; }
    // Once a reference frame is lost, subsequent delta frames may depend on it and must wait for the next keyframe.
    if (this.decoder.decodeQueueSize > DECODE_QUEUE_CAP && !keyframe) {
      this.hasKey = false;
      this.statsData.dropped += 1;
      return;
    }
    if (!this.hasKey) {
      if (!keyframe) {
        this.statsData.dropped += 1;
        return;
      }
      this.hasKey = true;
    }

    const timing = this.clock.next(frame.pts90k);
    // Use relative PTS when fine-grained, otherwise use the arrival-based synthetic timeline.
    // (Using second-level coarse-grained PTS directly will cause a 1s presentation jump per second = a series of outgoing frame freezes)
    const timestampUs = Math.round((timing.ptsRelative * 1000) / 90);

    // No HEVC description means Annex B. Include all parameter sets on every
    // random-access chunk even when the device sent them in separate messages.
    let data = frame.codec === 'h265' ? frame.data : frameToAvcc(frame, (t) => t >= 1 && t <= 5);
    if (frame.codec === 'h265' && keyframe && this.vps && this.sps && this.pps) {
      const start = new Uint8Array([0, 0, 0, 1]);
      for (const param of [this.pps, this.sps, this.vps]) data = concatBytes(concatBytes(start, param), data);
    }
    if (data.length === 0) return;

    try {
      this.rememberArrival(timestampUs);
      this.decoder.decode(
        new EncodedVideoChunk({
          type: keyframe ? 'key' : 'delta',
          timestamp: timestampUs,
          data,
        })
      );
      this.frameCount += 1;
    } catch (err) {
      log.warn('decode chunk failed', err);
      this.ctx.onDecodeError?.();
      this.ctx.onFatal('DECODE_ERROR', err);
    }
  }

  /** Record submission time and bound storage when frames are dropped. */
  private rememberArrival(tsUs: number): void {
    this.arrivalByTs.set(tsUs, performance.now());
    if (this.arrivalByTs.size > 512) {
      const it = this.arrivalByTs.keys();
      for (let i = 0; i < 128; i++) {
        const k = it.next();
        if (k.done) break;
        this.arrivalByTs.delete(k.value);
      }
    }
  }

  private clearArrivals(): void {
    this.arrivalByTs.clear();
    this.latency.reset();
  }

  private collectHevc(frame: EncodedFrame): void {
    for (const nal of frame.nalus) {
      const payload = frame.data.subarray(nal.offset + 4, nal.offset + nal.size).slice();
      if (nal.type === 32) this.vps = payload;
      else if (nal.type === 33) this.sps = payload;
      else if (nal.type === 34) this.pps = payload;
    }
    if (this.background) return; // Keep parameter sets, but do not queue hidden frames.
    if (this.configuringHevc || (this.vps && this.sps && this.pps)) {
      if (this.pendingHevc.length >= 120 || this.pendingHevcBytes + frame.data.byteLength > 16 * 1024 * 1024) {
        this.pendingHevc = [];
        this.pendingHevcBytes = 0;
        this.configuringHevc = false;
        this.generation++;
        this.ctx.onFatal('CONFIGURE_FAILED', 'HEVC configuration pending buffer limit exceeded');
        return;
      }
      this.pendingHevc.push(frame);
      this.pendingHevcBytes += frame.data.byteLength;
    }
    if (!this.configuringHevc && this.vps && this.sps && this.pps) {
      const ptl = parseHevcSpsPtl(this.sps);
      if (!ptl) { this.pendingHevc = []; this.pendingHevcBytes = 0; this.ctx.onFatal('CONFIGURE_FAILED', 'Invalid HEVC SPS profile'); return; }
      this.configuringHevc = true;
      void this.configureHevc(hevcCodecString(ptl), this.generation);
    }
  }

  private async configureHevc(codec: string, generation: number): Promise<void> {
    try {
      const config: VideoDecoderConfig = { codec, optimizeForLatency: true };
      const support = await VideoDecoder.isConfigSupported(config);
      if (generation !== this.generation) return;
      if (!support.supported) {
        this.configuringHevc = false;
        this.pendingHevc = [];
        this.pendingHevcBytes = 0;
        this.ctx.onFatal('CODEC_UNSUPPORTED', { codec, reason: 'HEVC WebCodecs configuration is not supported' });
        return;
      }
      const decoder = new VideoDecoder({
        output: vf => this.enqueueFrame(vf),
        error: err => { this.ctx.onDecodeError?.(); this.ctx.onFatal('DECODE_ERROR', err); },
      });
      decoder.configure(config);
      if (decoder.state !== 'configured') { decoder.close(); throw new Error(`decoder state: ${decoder.state}`); }
      this.decoder = decoder;
      this.decoderConfig = config;
      this.hevcCodec = codec;
      this.configuringHevc = false;
      const pending = this.pendingHevc;
      this.pendingHevc = [];
      this.pendingHevcBytes = 0;
      // Replay without double-counting input stats.
      for (const frame of pending) { this.statsData.framesIn--; this.submit(frame); }
      log.info(`decoder configured (${codec}, Annex B)`);
    } catch (err) {
      if (generation !== this.generation) return;
      this.configuringHevc = false;
      this.pendingHevc = [];
      this.pendingHevcBytes = 0;
      this.ctx.onFatal('CONFIGURE_FAILED', err instanceof Error ? err.message : String(err));
    }
  }

  private configureDecoder(sps: Uint8Array, pps: Uint8Array): void {
    try {
      const codec = h264CodecString(sps);
      const description = buildAvcConfigurationRecord(sps, pps);
      const decoder = new VideoDecoder({
        output: (vf) => this.enqueueFrame(vf),
        error: (err) => {
          log.error('decoder error', err);
          this.ctx.onDecodeError?.();
          this.ctx.onFatal('DECODE_ERROR', err);
        },
      });
      const config: VideoDecoderConfig = { codec, description, optimizeForLatency: true };
      decoder.configure(config);
      if (decoder.state !== 'configured') {
        this.ctx.onFatal('CONFIGURE_FAILED', `decoder state: ${decoder.state}`);
        return;
      }
      this.decoder = decoder;
      this.decoderConfig = config;
      log.info(`decoder configured (${codec})`);
    } catch (err) {
      log.error('configure failed', err);
      this.ctx.onFatal('CONFIGURE_FAILED', err);
    }
  }

  /** in-band SPS/PPS changes: reset discards old geometry in-flight output, rebuilds avcC and waits for the next IDR.
   * Returning false indicates that reconfiguration failure has triggered onFatal (the pipe may have been destroyed by the downgrade chain), and the caller must abort the submission immediately. */
  private reconfigureDecoder(sps: Uint8Array, pps: Uint8Array): boolean {
    if (!this.decoder) return false;
    try {
      const codec = h264CodecString(sps);
      const config: VideoDecoderConfig = {
        codec,
        description: buildAvcConfigurationRecord(sps, pps),
        optimizeForLatency: true,
      };
      this.decoder.reset();
      this.decoder.configure(config);
      this.decoderConfig = config;
      this.sps = sps;
      this.pps = pps;
      this.hasKey = false;
      log.info(`decoder reconfigured (${codec}, parameter sets changed)`);
      return true;
    } catch (err) {
      log.error('reconfigure failed', err);
      this.ctx.onFatal('CONFIGURE_FAILED', err);
      return false;
    }
  }

  // ---- Display scheduler (ported from base webcodecsPlayer) ----

  private enqueueFrame(frame: VideoFrame): void {
    if (this.background || !this.presenting || !this.ctx2d || !this.canvas) {
      frame.close();
      return;
    }
    const now = performance.now();
    const backtrackUs = this.lastChunkTsUs === null ? 0 : this.lastChunkTsUs - frame.timestamp;
    if (
      this.renderBaseUs === null ||
      this.renderEpochMs === null ||
      this.lastChunkTsUs === null ||
      backtrackUs > REORDER_BACKTRACK_REANCHOR_US
    ) {
      // First frame / big rollback (timeline restart, 90kHz wraparound): re-anchor
      this.renderBaseUs = frame.timestamp;
      this.renderEpochMs = now + this.ctx.latency.jitterBufferMs;
      this.lastChunkTsUs = frame.timestamp;
      this.drainPresentQueue();
      this.presentQueue.push({ frame, dueMs: this.renderEpochMs });
      this.schedulePresent();
      return;
    }
    // Small rollback = display rearrangement of decoding sequence. The first frame of the out-of-order stream is always the largest PTS in the group: if the anchor
    // The base point is nailed to it, and the later and earlier PTS frame due will fall in the past and be discarded by the expired fold——
    // Move the base point down to an earlier PTS and recalculate the queue according to the new mapping (first frame is shown at now+jitter).
    if (frame.timestamp < this.renderBaseUs) {
      this.renderBaseUs = frame.timestamp;
      this.renderEpochMs = now + this.ctx.latency.jitterBufferMs;
      for (const q of this.presentQueue) {
        q.dueMs = this.renderEpochMs + (q.frame.timestamp - this.renderBaseUs) / 1000;
      }
    }
    if (backtrackUs <= 0) this.lastChunkTsUs = frame.timestamp;

    let dueMs = this.renderEpochMs + (frame.timestamp - this.renderBaseUs) / 1000;
    if (this.ctx.mode === 'live' && dueMs - now > this.ctx.latency.jitterBufferMs + MAX_LIVE_PRESENT_LEAD_MS) {
      // A reconnect may replay an old cached IDR before current timestamps.
      // Discard the stale timeline instead of waiting for the clock to catch up.
      this.statsData.dropped += this.presentQueue.length;
      this.drainPresentQueue();
      this.renderBaseUs = frame.timestamp;
      this.renderEpochMs = now + this.ctx.latency.jitterBufferMs;
      this.lastChunkTsUs = frame.timestamp;
      dueMs = this.renderEpochMs;
    }
    // Re-establish the buffer after a long interruption to prevent all newly arrived frames from being presented immediately.
    if (this.presentQueue.length === 0 && dueMs < now - this.ctx.latency.jitterBufferMs) {
      this.renderBaseUs = frame.timestamp;
      this.renderEpochMs = now + this.ctx.latency.jitterBufferMs;
      dueMs = this.renderEpochMs;
    }
    let idx = this.presentQueue.length;
    while (idx > 0 && this.presentQueue[idx - 1].dueMs > dueMs) idx--;
    this.presentQueue.splice(idx, 0, { frame, dueMs });

    // Produce beat rendering clock: drop old frames and anchor to latest (keep sticking to live edge).
    // The queue is ordered according to dueMs, and the latest is the latest according to PTS (a brief disorder after the out-of-order flow is folded is an acceptable edge chasing cost)
    if (this.presentQueue.length > this.ctx.latency.maxPendingFrames) {
      const newest = this.presentQueue.pop()!;
      for (const item of this.presentQueue) item.frame.close();
      this.statsData.dropped += this.presentQueue.length;
      this.presentQueue = [newest];
      this.renderEpochMs = now + this.ctx.latency.jitterBufferMs;
      this.renderBaseUs = newest.frame.timestamp;
      newest.dueMs = this.renderEpochMs;
    }
    this.schedulePresent();
  }

  private schedulePresent(): void {
    if (this.presentTimer !== null) return;
    const next = this.presentQueue[0]?.dueMs;
    const delay = next === undefined ? 16 : Math.max(0, Math.min(16, next - performance.now()));
    this.presentTimer = window.setTimeout(() => {
      this.presentTimer = null;
      const now = performance.now();
      // Present all frames to the slot; converge to the latest when multiple frames expire at the same time
      while (this.presentQueue.length > 0 && this.presentQueue[0].dueMs <= now) {
        const item = this.presentQueue.shift();
        if (!item) break;
        if (this.presentQueue.length > 0 && this.presentQueue[0].dueMs <= now) {
          item.frame.close();
          this.statsData.dropped += 1;
        } else {
          this.renderFrame(item.frame);
        }
      }
      if (this.presentQueue.length > 0) this.schedulePresent();
    }, delay);
  }

  private drainPresentQueue(): void {
    if (this.presentTimer !== null) {
      clearTimeout(this.presentTimer);
      this.presentTimer = null;
    }
    for (const item of this.presentQueue) item.frame.close();
    this.presentQueue = [];
  }

  private renderFrame(frame: VideoFrame): void {
    if (this.background || !this.presenting || !this.ctx2d || !this.canvas) {
      frame.close();
      return;
    }
    const cssW = this.canvas.clientWidth || this.canvas.parentElement?.clientWidth || frame.displayWidth;
    const cssH = this.canvas.clientHeight || this.canvas.parentElement?.clientHeight || frame.displayHeight;
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.max(1, Math.round(cssW * dpr));
    const targetH = Math.max(1, Math.round(cssH * dpr));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }

    const c = this.ctx2d;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = 'black';
    c.fillRect(0, 0, cssW, cssH);
    const scale =
      this.ctx.objectFit === 'cover'
        ? Math.max(cssW / frame.displayWidth, cssH / frame.displayHeight)
        : Math.min(cssW / frame.displayWidth, cssH / frame.displayHeight);
    const drawW = frame.displayWidth * scale;
    const drawH = frame.displayHeight * scale;
    const drawX = (cssW - drawW) / 2;
    const drawY = (cssH - drawH) / 2;
    c.drawImage(frame, drawX, drawY, drawW, drawH);
    // For snapshot cropping: record the exact rectangle (device pixels) of the screen in the backing store.
    this.ctx.render.setContentRect({ x: drawX * dpr, y: drawY * dpr, w: drawW * dpr, h: drawH * dpr });
    const arrival = this.arrivalByTs.get(frame.timestamp);
    if (arrival !== undefined) {
      this.arrivalByTs.delete(frame.timestamp);
      this.latency.record(arrival, performance.now());
    }
    this.statsData.videoSize = { width: frame.displayWidth, height: frame.displayHeight };
    this.drawTiming.record(performance.now());
    this.ctx.render.notifyFramePresented(this.canvas);
    frame.close();

    this.statsData.framesOut += 1;
    if (!this.readyReported) {
      this.readyReported = true;
      this.ctx.onReady();
    }
  }

  suspend(): void {
    this.presenting = false;
    this.drawTiming.pause();
    this.drainPresentQueue();
  }

  setObjectFit(fit: 'contain' | 'cover'): void {
    // renderFrame reads ctx.objectFit per frame, so mutation is enough.
    this.ctx.objectFit = fit;
  }

  resume(): void {
    this.presenting = true;
    this.renderBaseUs = null;
    this.renderEpochMs = null;
    this.lastChunkTsUs = null;
  }

  stats(): PipelineStats {
    return { ...this.statsData, drawTiming: this.drawTiming.snapshot(performance.now()) };
  }

  latencyInfo(): { latencyMs: number | null; bufferedMs: number | null } {
    return { latencyMs: this.latency.snapshot(performance.now()), bufferedMs: null };
  }

  destroy(): void {
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.generation++;
    this.pendingHevc = [];
    this.pendingHevcBytes = 0;
    this.configuringHevc = false;
    this.presenting = false;
    this.drainPresentQueue();
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {
        /* ignore */
      }
      this.decoder = null;
    }
    this.decoderConfig = null;
    this.ctx2d = null;
    this.canvas = null;
    this.sps = null;
    this.pps = null;
    this.vps = null;
    this.hevcCodec = null;
    this.hasKey = false;
    this.clearArrivals();
  }
}
