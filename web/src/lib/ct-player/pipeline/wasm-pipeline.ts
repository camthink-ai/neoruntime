// @ts-nocheck
/**
 * WASM software decoding: EncodedFrame → worker FFmpeg kernel → YUV → WebGL.
 * This path preserves playback when hardware decoding is unavailable. A
 * bounded in-flight queue applies backpressure; on overflow, pending work is
 * discarded near the live edge and decoding resumes at a keyframe.
 *
 * The decoder outputs pictures in presentation order. When output-picture PTS is
 * available, schedule presentation against the audio clock or a jitter buffer.
 * Never use the input request sequence as the output picture's timestamp.
 */

import type { EncodedFrame } from '../shared/types';
import type { Pipeline, PipelineContext, PipelineStats } from './types';
import { WasmKernelClient, type KernelEvent } from '../wasm/kernel-client';
import { WebGLYuvRenderer } from '../render/webgl-yuv';
import { parseH264SpsCodedSize } from '../media/sps-h264';
import { parseHevcSpsResolution } from '../media/fmp4/hevc-muxer';
import { createLogger } from '../shared/log';
import { DrawTiming } from './draw-timing';
import { LatencyTracker } from './latency-tracker';
import { WasmArrivals } from './wasm-arrivals';
import { AudioPresenter } from '../media/audio-presenter';
import { PacedPresenter } from '../media/paced-presenter';
import { MediaClock } from '../media/clock';

const log = createLogger('wasm-pipeline');

// Decoding credit: At most MAX_INFLIGHT_DECODES frames can be pushed into the worker at the same time, and the rest are waiting in the local queue.
// Overflow discarding only clears local unsent frames - stale work on the worker side is capped by the credit limit, and when restored
// No need to digest the entire backlog before a new keyframe can take its turn.
const MAX_INFLIGHT_DECODES = 3;
// Limit queue memory and detect sustained backlogs using depth and head age.
// The 720p SIMD kernel has enough headroom to absorb brief main-thread pauses
// or input bursts without discarding frames and waiting for the next keyframe.
// Allow 1500 ms of head age and cap the queue at 64 frames (about 2.5 s at 25 fps).
const QUEUE_HARD_LIMIT = 64;
const QUEUE_SOFT_DEPTH = 8;
const QUEUE_HEAD_MAX_AGE_MS = 1500;
const RECOVERY_KEYFRAME_MAX_AGE_MS = 1000;
const MAX_CONSECUTIVE_DECODE_ERRORS = 60;

export class WasmPipeline implements Pipeline {
  readonly tech = 'wasm';
  private canvas: HTMLCanvasElement | null = null;

  private kernel: WasmKernelClient | null = null;
  private renderer: WebGLYuvRenderer | null = null;
  private presenter: AudioPresenter<{ yuv: ArrayBuffer; width: number; height: number }> | null = null;
  private pacedPresenter: PacedPresenter<{ yuv: ArrayBuffer; width: number; height: number }> | null = null;
  private configured = false;
  private hasKey = false;
  private suspended = false;
  private readyReported = false;
  private decodeErrors = 0;
  private consecutiveDecodeErrors = 0;
  private decodeFatalReported = false;
  private configureStarted = 0;
  private initMs: number | null = null;
  private renderTotalMs = 0;
  private renderSamples = 0;
  private readonly drawTiming = new DrawTiming();
  /** Normalize coarse PTS using the same arrival-based timeline as the hardware paths. */
  private readonly clock = new MediaClock();
  /** Track arrival times by output-picture PTS across decode and presentation. */
  private readonly latency = new LatencyTracker();
  private readonly arrivals = new WasmArrivals();
  private statsData: PipelineStats = { framesIn: 0, framesOut: 0, dropped: 0 };
  private dropReasons = { beforeConfiguration: 0, waitingForKeyframe: 0, queueOverflow: 0, suspended: 0, presentation: 0 };
  /** Waiting for the frame to be sent to the worker (credit system: only sent when in transit < MAX_INFLIGHT_DECODES) */
  private waiting: { frame: EncodedFrame; at: number }[] = [];
  private peakQueueLen = 0;
  /** Size parsed by SPS (Create requires real width and height allocation of output buffer) */
  private dims: { width: number; height: number } | null = null;

  constructor(private readonly ctx: PipelineContext) {}

  init(): void {
    const canvas = this.ctx.render.getCanvas('webgl');
    if (!canvas) {
      this.ctx.onFatal('RENDER_INIT_FAILED', 'no canvas element');
      return;
    }
    this.ctx.render.useSurface('canvas');
    this.canvas = canvas;
    this.renderer = new WebGLYuvRenderer(canvas, this.ctx.objectFit, rect => this.ctx.render.setContentRect(rect));
    if (!this.renderer.available) {
      this.renderer.destroy();
      this.renderer = null;
      this.ctx.onFatal('RENDER_INIT_FAILED', 'WebGL unavailable');
    }
    if (this.renderer && this.ctx.audioClock) {
      this.presenter = new AudioPresenter({
        clock: this.ctx.audioClock.getPts90k,
        maxDriftMs: this.ctx.audioClock.maxDriftMs,
        present: frame => this.drawFrame(frame.yuv, frame.width, frame.height, frame.arrival),
        discard: frame => { this.statsData.dropped++; this.dropReasons.presentation++; this.kernel?.recycle(frame.yuv); },
      });
    } else if (this.renderer && this.ctx.latency.jitterBufferMs > 0) {
      this.pacedPresenter = new PacedPresenter({
        jitterMs: this.ctx.latency.jitterBufferMs,
        maxPending: this.ctx.latency.maxPendingFrames,
        maxLeadMs: 1500,
        resyncOnOverflow: true,
        present: frame => this.drawFrame(frame.yuv, frame.width, frame.height, frame.arrival),
        discard: frame => { this.statsData.dropped++; this.dropReasons.presentation++; this.kernel?.recycle(frame.yuv); },
      });
    }
  }

  submit(frame: EncodedFrame): void {
    this.statsData.framesIn += 1;
    // Undetermined size: parsed from SPS (Create requires real width and height)
    if (!this.dims) {
      const spsType = frame.codec === 'h264' ? 7 : 33;
      for (let i = 0; i < frame.nalus.length; i++) {
        if (frame.nalus[i].type === spsType) {
          const payload = frame.data.subarray(
            frame.nalus[i].offset + 4,
            frame.nalus[i].offset + frame.nalus[i].size
          );
          const d = frame.codec === 'h264' ? parseH264SpsCodedSize(payload) : parseHevcSpsResolution(payload);
          if (d) {
            this.dims = d;
            log.info(`stream dims ${d.width}x${d.height}`);
          }
          break;
        }
      }
    }
    if (!this.configured && this.dims) {
      const kernel = new WasmKernelClient(this.ctx.wasm ?? {}, (ev) => this.onKernelEvent(ev));
      this.configureStarted = performance.now();
      if (!kernel.configure(frame.codec, this.dims.width, this.dims.height)) {
        this.ctx.onFatal('WASM_LOAD_FAILED', 'kernel worker spawn failed');
        return;
      }
      this.kernel = kernel;
      this.configured = true;
      log.info(`kernel configuring for ${frame.codec} ${this.dims.width}x${this.dims.height}`);
    }
    if (!this.configured) {
      // Wait for parameter sets to determine the frame dimensions.
      this.dropReasons.beforeConfiguration += 1;
      this.statsData.dropped += 1;
      return;
    }

    if (!this.hasKey) {
      if (!frame.keyframe) {
        this.dropReasons.waitingForKeyframe += 1;
        this.statsData.dropped += 1;
        return;
      }
      this.hasKey = true;
    }

    if (this.suspended) {
      if (!frame.keyframe) {
        this.hasKey = false;
        this.dropReasons.suspended += 1;
        this.statsData.dropped += 1; // During the suspension period, only keep key frames to maintain decoder synchronization
        return;
      }
    }

    const kernel = this.kernel;
    if (!kernel) return;
    this.waiting.push({ frame, at: performance.now() });
    this.dispatch();
  }

  /**
   * Send queued frames while credit is available. On overflow, clear pending
   * work and resume near the live edge.
   * Overflow only applies to unsent local frames; age only counts local waiting time, slow frames being decoded
   * (Common with large IDRs) False loss will not be triggered, only when the queue is truly overstocked and aged.
   */
  private dispatch(): void {
    const kernel = this.kernel;
    if (!kernel) return;
    const head = this.waiting[0];
    if (this.waiting.length > QUEUE_HARD_LIMIT ||
        (this.waiting.length >= QUEUE_SOFT_DEPTH && head && performance.now() - head.at > QUEUE_HEAD_MAX_AGE_MS)) {
      // Resume at the newest recent keyframe already in the queue, if any.
      // Older in-flight frames remain before it in worker decode order.
      const now = performance.now();
      let keyIndex = -1;
      for (let i = this.waiting.length - 1; i > 0; i--) {
        if (this.waiting[i].frame.keyframe && now - this.waiting[i].at <= RECOVERY_KEYFRAME_MAX_AGE_MS) {
          keyIndex = i;
          break;
        }
      }
      const dropped = keyIndex >= 0 ? keyIndex : this.waiting.length;
      this.waiting = keyIndex >= 0 ? this.waiting.slice(keyIndex) : [];
      this.hasKey = keyIndex >= 0;
      this.dropReasons.queueOverflow += dropped;
      this.statsData.dropped += dropped;
    }
    while (this.waiting.length > 0 && kernel.inFlight < MAX_INFLIGHT_DECODES) {
      const next = this.waiting.shift()!;
      this.arrivals.remember(next.frame.seq, next.frame.pts90k, next.at);
      kernel.decode(next.frame.data, next.frame.seq, next.frame.pts90k);
    }
    this.peakQueueLen = Math.max(this.peakQueueLen, kernel.inFlight + this.waiting.length);
  }

  private onKernelEvent(ev: KernelEvent): void {
    switch (ev.ev) {
      case 'configured':
        this.initMs = performance.now() - this.configureStarted;
        log.info(`kernel configured (${ev.codec}${ev.threads ? `, slice x${ev.threads}` : ', single-threaded'}) init=${this.initMs}ms`);
        return;
      case 'decode-done':
        // Credit release: Immediately reissue the head of the waiting queue
        this.dispatch();
        return;
      case 'frame': {
        // The kernel returns display-order pictures with their own PTS when available.
        this.consecutiveDecodeErrors = 0;
        const arrival = this.arrivals.take(ev.pts90k);
        if (!this.suspended && this.renderer) {
          if (this.presenter && ev.pts90k !== undefined) this.presenter.push({ yuv: ev.yuv, width: ev.width, height: ev.height, arrival }, ev.pts90k);
          else if (this.pacedPresenter && ev.pts90k !== undefined) {
            // Coarse device PTS (one value shared by a second of frames) would
            // give every picture the same due time and collapse them as overdue
            // duplicates. Route through MediaClock like the hardware paths so
            // untrusted PTS falls back to the arrival-based track.
            const timing = this.clock.next(ev.pts90k);
            this.pacedPresenter.push([{ pts: timing.ptsRelative, item: { yuv: ev.yuv, width: ev.width, height: ev.height, arrival } }]);
          }
          else { this.presenter?.untimed(); this.pacedPresenter?.clear(); this.drawFrame(ev.yuv, ev.width, ev.height, arrival); }
        } else {
          // Send the buffer back to the worker for reuse (suspend unrendered frames are also recycled), eliminating GC pauses caused by large frame-by-frame allocations
          this.kernel?.recycle(ev.yuv);
        }
        return;
      }
      case 'decode-error':
        this.arrivals.discard(ev.seq);
        // Isolated bad packets are tolerated, but sustained errors without
        // decoded pictures must enter the normal fallback path.
        this.decodeErrors += 1;
        this.consecutiveDecodeErrors += 1;
        if (!this.decodeFatalReported && this.consecutiveDecodeErrors > MAX_CONSECUTIVE_DECODE_ERRORS) {
          this.decodeFatalReported = true;
          this.ctx.onFatal('DECODE_ERROR', { decodeErrors: this.decodeErrors, consecutiveDecodeErrors: this.consecutiveDecodeErrors });
        }
        return;
      case 'log':
        log.info(ev.line);
        return;
      case 'error':
      case 'load-error':
        log.error('kernel fatal', ev);
        this.ctx.onFatal('WASM_LOAD_FAILED', ev);
        return;
      default:
        return;
    }
  }

  /** Draw a frame and recycle its buffer, recording latency when arrival is known. */
  private drawFrame(yuv: ArrayBuffer, width: number, height: number, arrival?: number): void {
    if (this.renderer) {
      const started = performance.now();
      this.renderer.draw(new Uint8Array(yuv), width, height);
      if (this.canvas) this.ctx.render.notifyFramePresented(this.canvas);
      if (arrival !== undefined) this.latency.record(arrival, performance.now());
      this.drawTiming.record(performance.now());
      this.renderTotalMs += performance.now() - started;
      this.renderSamples++;
      this.statsData.framesOut += 1;
      this.statsData.videoSize = { width, height };
      if (!this.readyReported) {
        this.readyReported = true;
        this.ctx.onReady();
      }
    }
    // Send the buffer back to the worker for reuse, eliminating GC pauses caused by large frame-by-frame allocations
    this.kernel?.recycle(yuv);
  }

  setObjectFit(fit: 'contain' | 'cover'): void {
    this.renderer?.setObjectFit(fit);
  }

  suspend(): void {
    this.suspended = true;
    this.presenter?.clear();
    this.pacedPresenter?.clear();
    this.drawTiming.pause();
  }

  resume(): void {
    this.suspended = false;
  }

  stats(): PipelineStats {
    const timings = this.kernel?.timings;
    return { ...this.statsData, ...(this.presenter ? { avSync: this.presenter.snapshot() } : {}), ...(this.pacedPresenter ? { wasmPresentation: this.pacedPresenter.diagnostics } : {}), drawTiming: this.drawTiming.snapshot(performance.now()), decodeErrors: this.decodeErrors, wasmDrops: { ...this.dropReasons }, wasmPerf: {
      decodeMs: timings?.decodeMs ?? null, roundTripMs: timings?.roundTripMs ?? null,
      recentDecodeMs: timings?.recentDecodeMs ?? null, recentDecodeP95Ms: timings?.recentDecodeP95Ms ?? null, threads: timings?.threads ?? null,
      renderMs: this.renderSamples ? this.renderTotalMs / this.renderSamples : null,
      queue: (this.kernel?.inFlight ?? 0) + this.waiting.length,
      peakQueue: Math.max(timings?.peakQueue ?? 0, this.peakQueueLen),
      samples: timings?.completed ?? 0, initMs: this.initMs,
    } };
  }

  latencyInfo(): { latencyMs: number | null; bufferedMs: number | null } {
    return { latencyMs: this.latency.snapshot(performance.now()), bufferedMs: null };
  }

  destroy(): void {
    this.canvas = null;
    this.presenter?.clear();
    this.presenter = null;
    this.pacedPresenter?.clear();
    this.pacedPresenter = null;
    this.kernel?.destroy();
    this.kernel = null;
    this.renderer?.destroy();
    this.renderer = null;
    this.configured = false;
    this.hasKey = false;
    this.waiting = [];
    this.arrivals.clear();
    this.latency.reset();
  }
}
