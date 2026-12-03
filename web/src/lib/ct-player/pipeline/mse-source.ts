// @ts-nocheck
/**
 * MseSource: MediaSource/SourceBuffer state machine + batch append + frame chasing + buffer clipping.
 * Ported from base project media.ts and ne301 iOS strategy:
 * - generation guard to prevent old sourceopen callbacks from polluting the new generation
 * - Batch append: merge backlog fragments within an updateend window to prevent the production end from outperforming the consumer end.
 * - Independent timer for remove (remove will trigger updateend recursively within updateend)
 * - Background tab frame loss + return to the foreground seek live edge (Chrome background pause video-only media countermeasures)
 */

import type { LatencyParams } from '../core/presets';
import type { CTErrorCode } from '../shared/errors';
import { createLogger } from '../shared/log';

const log = createLogger('mse');
const PLAYBACK_STALL_MS = 5000;
const RECENT_INPUT_MS = 2000;

interface MseSourceCallbacks {
  onFatal: (code: CTErrorCode, detail?: unknown) => void;
  onStarted: () => void;
  onDecodeError?: () => void;
}

type MediaSourceConstructor = new () => MediaSource;

export interface MseFragmentInfo {
  init?: boolean;
  keyframe?: boolean;
}

interface PendingFragment extends MseFragmentInfo {
  data: Uint8Array;
}

export class MseSource {
  private mediaSource: MediaSource | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private mimeCodec = '';
  private frameBuffer: PendingFragment[] = [];
  private waitingForKeyframe = false;
  /** 1=Free to append, 0=Updating */
  private updateend = 1;
  private generation = 0;
  private started = false;
  private suspended = false;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private stallTimer: ReturnType<typeof setInterval> | null = null;
  private lastInputAt = 0;
  private lastProgressAt = 0;
  private lastPlaybackTime = 0;
  private stallReported = false;
  private lastSeekTime = 0;
  private lastIosSeekTime = 0;
  private lastDecodeErrorRecovery = 0;
  private readonly video: HTMLVideoElement;
  private readonly params: LatencyParams;
  private readonly cb: MseSourceCallbacks;
  /** playback: full buffering, frame tracking/cropping prohibited, continuous data filling in the background */
  private readonly playbackMode: boolean;
  private speed = 1;
  private readonly onVisibilityChange = () => {
    if (document.hidden || this.suspended || this.playbackMode) return;
    this.seekToLiveEdge();
    if (this.video.paused) this.video.play().catch(() => undefined);
  };
  private readonly onVideoError = (e: Event) => this.handleVideoError(e);

  constructor(
    video: HTMLVideoElement,
    params: LatencyParams,
    cb: MseSourceCallbacks,
    playbackMode = false
  ) {
    this.video = video;
    this.params = params;
    this.cb = cb;
    this.playbackMode = playbackMode;
    video.addEventListener('error', this.onVideoError);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
  }

  /** Create MediaSource and hang it in video.src; SourceBuffer is created after sourceopen. */
  open(mimeCodec: string): boolean {
    const MS = this.getMediaSourceCtor();
    if (!MS) {
      log.error('MediaSource not supported');
      return false;
    }
    this.closeBuffer(); // New stream switching: clean old MS state anti-decoder streaming
    this.frameBuffer = [];
    this.waitingForKeyframe = false;
    this.mimeCodec = mimeCodec;
    this.generation += 1;
    const gen = this.generation;
    this.started = false;

    try {
      const ms = new MS();
      this.mediaSource = ms;
      // Error events of the old src may be queued - remove them before changing the src, and then hang them back after setting the new src
      this.video.removeEventListener('error', this.onVideoError);
      if (this.video.src && this.video.src !== window.location.href) {
        try {
          URL.revokeObjectURL(this.video.src);
        } catch {
          /* ignore */
        }
      }
      this.video.src = URL.createObjectURL(ms);
      this.video.addEventListener('error', this.onVideoError);
      this.video.pause();

      ms.addEventListener('sourceopen', () => {
        if (this.mediaSource !== ms || this.generation !== gen) return;
        this.initSourceBuffer();
        this.flushQueue();
      });
    } catch (err) {
      log.error('open failed', err);
      return false;
    }
    return true;
  }

  private getMediaSourceCtor(): MediaSourceConstructor | null {
    const w = window as unknown as {
      ManagedMediaSource?: MediaSourceConstructor;
      MediaSource?: MediaSourceConstructor;
    };
    return w.ManagedMediaSource ?? w.MediaSource ?? null;
  }

  private initSourceBuffer(): void {
    if (!this.mediaSource || this.sourceBuffer) return;
    try {
      const sb = this.mediaSource.addSourceBuffer(this.mimeCodec);
      this.sourceBuffer = sb;
      if (sb.mode === 'segments') sb.mode = 'sequence';
      const gen = this.generation;
      sb.addEventListener('updateend', () => {
        if (this.sourceBuffer === sb && this.generation === gen) this.handleUpdateEnd();
      });
      sb.addEventListener('error', (e) => {
        if (this.sourceBuffer !== sb || this.generation !== gen) return;
        log.error('SourceBuffer error', e);
        this.cb.onFatal('DECODE_ERROR', { source: 'sourcebuffer' });
      });
      if (!this.playbackMode) {
        this.startCleanupTimer(); // Playback: Keep the entire amount, no cropping
        this.startStallTimer();
      }
    } catch (err) {
      log.error('addSourceBuffer failed', err);
      this.cb.onFatal('CONFIGURE_FAILED', err);
    }
  }

  /** Frame chasing: executed within the updateend window (lag is based on the latest buffered.end). */
  private handleUpdateEnd(): void {
    this.updateend = 1;
    const sb = this.sourceBuffer;
    if (!sb || !this.mediaSource || this.mediaSource.readyState !== 'open') return;
    if (this.playbackMode) {
      this.flushQueue();
      return;
    }
    if (this.suspended) return;
    try {
      const buffered = sb.buffered;
      if (buffered.length === 0) {
        this.flushQueue();
        return;
      }
      const lagSec = buffered.end(buffered.length - 1) - this.video.currentTime;
      const now = performance.now();

      if (this.params.usePlaybackRate) {
        if (lagSec * 1000 > this.params.hardSeekMs && now - this.lastSeekTime > this.params.seekCooldownMs) {
          const target = buffered.end(buffered.length - 1) - 0.1;
          if (target > this.video.currentTime) this.video.currentTime = target;
          this.video.playbackRate = 1.0;
          this.lastSeekTime = now;
        } else if (lagSec * 1000 > this.params.chaseStartMs) {
          this.video.playbackRate = this.params.chaseRate;
        } else if (lagSec * 1000 < this.params.startBufferMs) {
          this.video.playbackRate = 1.0;
        }
      } else {
        // iOS-WebKit: playbackRate unreliable → low frequency seek (ne301 strategy, 1s cooldown)
        if (
          lagSec * 1000 > this.params.chaseStartMs &&
          now - this.lastIosSeekTime > 1000
        ) {
          const target = buffered.end(buffered.length - 1) - 0.1;
          if (target > this.video.currentTime) this.video.currentTime = target;
          this.lastIosSeekTime = now;
        }
      }
    } catch (err) {
      log.warn('chase error', err);
    }
    this.flushQueue();
  }

  private flushQueue(): void {
    const sb = this.sourceBuffer;
    if (!sb || this.updateend !== 1) return;
    try {
      if (sb.updating) return;
    } catch {
      return; // SourceBuffer has been removed
    }
    if (this.mediaSource?.readyState !== 'open' || this.video.error) return;
    if (this.frameBuffer.length === 0) return;

    this.trimPendingFrames();
    if (this.frameBuffer.length === 0) return;

    const total = this.frameBuffer.reduce((s, fragment) => s + fragment.data.length, 0);
    const merged = new Uint8Array(total);
    let off = 0;
    for (const { data: b } of this.frameBuffer) {
      merged.set(b, off);
      off += b.length;
    }
    this.frameBuffer = [];
    try {
      sb.appendBuffer(merged);
      this.updateend = 0;
      if (this.video.paused && !this.suspended) {
        this.video.play().then(() => {
          if (!this.started) {
            this.started = true;
            this.cb.onStarted();
          }
        }).catch(() => {
          // The browser refuses autoplay (Chrome power saving pause): append next time or try again when returning to the front desk
        });
      }
    } catch (err) {
      log.error('appendBuffer failed', err);
      this.cb.onFatal('DECODE_ERROR', err);
    }
  }

  /** Independent timer clipping window (remove cannot be done within updateend, it will be recursive). */
  private startCleanupTimer(): void {
    this.stopCleanupTimer();
    this.cleanupTimer = setInterval(() => {
      try {
        const sb = this.sourceBuffer;
        if (
          !sb ||
          sb.updating ||
          this.mediaSource?.readyState !== 'open' ||
          !this.video
        ) {
          return;
        }
        const buffered = sb.buffered;
        if (buffered.length === 0) return;
        const bufferStart = buffered.start(0);
        const bufferEnd = buffered.end(buffered.length - 1);
        const removeEnd = bufferEnd - this.params.bufferWindowSec;
        if (removeEnd > bufferStart && this.video.currentTime > bufferStart) {
          // Only keep 0.5s before the play point (full I-frame mode can be restored from key frames at any time)
          const safeEnd = Math.min(removeEnd, this.video.currentTime - 0.5);
          if (safeEnd > bufferStart) {
            sb.remove(bufferStart, safeEnd);
            const ms = this.mediaSource as MediaSource & {
              setLiveSeekableRange?: (s: number, e: number) => void;
            };
            ms.setLiveSeekableRange?.(safeEnd, bufferEnd);
          }
        }
      } catch {
        /* ignore */
      }
    }, 1000);
  }

  private stopCleanupTimer(): void {
    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  private startStallTimer(): void {
    if (this.stallTimer !== null) clearInterval(this.stallTimer);
    this.lastProgressAt = Date.now();
    this.lastPlaybackTime = this.video.currentTime;
    this.stallReported = false;
    this.stallTimer = setInterval(() => {
      const now = Date.now();
      const current = this.video.currentTime;
      if (!this.started || this.suspended || document.hidden || this.video.paused || this.video.seeking || this.video.ended || now - this.lastInputAt > RECENT_INPUT_MS) {
        this.lastProgressAt = now;
        this.lastPlaybackTime = current;
        return;
      }
      if (Math.abs(current - this.lastPlaybackTime) >= 0.01) {
        this.lastPlaybackTime = current;
        this.lastProgressAt = now;
        return;
      }
      if (!this.stallReported && now - this.lastProgressAt >= PLAYBACK_STALL_MS) {
        this.stallReported = true;
        this.cb.onFatal('DECODE_ERROR', { source: 'playback-stall' });
      }
    }, 1000);
  }

  /** Keep complete decode chains; never leave deltas after dropping their reference. */
  private trimPendingFrames(): void {
    if (this.playbackMode || this.frameBuffer.length <= this.params.maxPendingFrames) return;
    const init = this.frameBuffer.filter(fragment => fragment.init).slice(-1);
    let keyIndex = -1;
    for (let i = this.frameBuffer.length - 1; i >= 0; i--) {
      if (this.frameBuffer[i].keyframe) { keyIndex = i; break; }
    }
    const media = keyIndex >= 0 ? this.frameBuffer.slice(keyIndex).filter(fragment => !fragment.init) : [];
    if (media.length > 0 && init.length + media.length <= this.params.maxPendingFrames) {
      this.frameBuffer = [...init, ...media];
      return;
    }
    // Even the newest GOP is too long, or no queued random-access point
    // exists. Keep the init segment and wait for a fresh IDR instead of
    // growing without bound or appending a broken chain of delta frames.
    this.frameBuffer = init;
    this.waitingForKeyframe = true;
  }

  append(data: Uint8Array, info: MseFragmentInfo = {}): void {
    // Playback mode: Data must also be continuously poured into the background (full buffering for seek); background discarding is done only during live broadcast.
    if (!this.playbackMode && (this.suspended || document.hidden) && this.mediaSource) return;
    this.lastInputAt = Date.now();
    if (!this.playbackMode && this.waitingForKeyframe && !info.init) {
      if (!info.keyframe) return;
      this.waitingForKeyframe = false;
    }
    this.frameBuffer.push({ data, ...info });
    this.trimPendingFrames();
    this.flushQueue();
  }

  seekToLiveEdge(): void {
    const sb = this.sourceBuffer;
    if (!sb) return;
    try {
      const buffered = sb.buffered;
      if (buffered.length === 0) return;
      const lag = buffered.end(buffered.length - 1) - this.video.currentTime;
      if (lag > this.params.chaseStartMs / 1000) {
        this.video.currentTime = buffered.end(buffered.length - 1) - 0.1;
      }
    } catch {
      /* ignore */
    }
  }

  suspend(): void {
    this.suspended = true;
    this.video.pause();
  }

  resume(): void {
    this.suspended = false;
    if (!this.playbackMode) this.seekToLiveEdge();
    this.video.play().catch(() => undefined);
    this.flushQueue();
  }

  /** Playback: seek to any time in the buffer (seconds) */
  seek(sec: number): void {
    const sb = this.sourceBuffer;
    if (!sb) return;
    try {
      const buffered = sb.buffered;
      for (let i = 0; i < buffered.length; i++) {
        if (sec >= buffered.start(i) && sec <= buffered.end(i)) {
          this.video.currentTime = sec;
          return;
        }
      }
      // Target is not in buffered range: jump to nearest boundary (MSE no unbuffered random access)
      const last = buffered.length - 1;
      if (last >= 0) {
        this.video.currentTime = sec < buffered.start(0) ? buffered.start(0) : buffered.end(last);
      }
    } catch {
      /* ignore */
    }
  }

  /** Playback: double speed (live mode disabled, frame chasing strategy exclusive playbackRate) */
  setSpeed(rate: number): void {
    if (!this.playbackMode) return;
    const r = Math.min(4, Math.max(0.25, rate));
    this.speed = r;
    this.video.playbackRate = r;
  }

  timeline(): { durationMs: number | null; positionMs: number; ranges: Array<[number, number]> } {
    const sb = this.sourceBuffer;
    if (!sb) return { durationMs: null, positionMs: 0, ranges: [] };
    try {
      const b = sb.buffered;
      const ranges: Array<[number, number]> = [];
      for (let i = 0; i < b.length; i++) ranges.push([b.start(i), b.end(i)]);
      const durationMs = ranges.length ? ranges[ranges.length - 1][1] * 1000 : null;
      return { durationMs, positionMs: this.video.currentTime * 1000, ranges };
    } catch {
      return { durationMs: null, positionMs: 0, ranges: [] };
    }
  }

  latencyInfo(): { latencyMs: number | null; bufferedMs: number | null } {
    const sb = this.sourceBuffer;
    if (!sb) return { latencyMs: null, bufferedMs: null };
    try {
      const buffered = sb.buffered;
      if (buffered.length === 0) return { latencyMs: null, bufferedMs: null };
      const end = buffered.end(buffered.length - 1);
      const start = buffered.start(0);
      return {
        latencyMs: Math.max(0, (end - this.video.currentTime) * 1000),
        bufferedMs: (end - start) * 1000,
      };
    } catch {
      return { latencyMs: null, bufferedMs: null };
    }
  }

  /** Offset applied by SourceBuffer to timestamps in the current coded-frame group. */
  timestampOffsetMs(): number | null {
    try {
      const offset = this.sourceBuffer?.timestampOffset;
      return offset !== undefined && Number.isFinite(offset) ? offset * 1000 : null;
    } catch {
      return null;
    }
  }

  private handleVideoError(e: Event): void {
    if (!this.mediaSource) return;
    const target = e.target as HTMLVideoElement;
    const err = target?.error;
    if (!err) return;
    if (err.code === err.MEDIA_ERR_ABORTED) return;
    if (err.code === err.MEDIA_ERR_DECODE) {
      const now = Date.now();
      if (now - this.lastDecodeErrorRecovery < 1000) {
        this.cb.onFatal('DECODE_ERROR', err);
        return;
      }
      this.lastDecodeErrorRecovery = now;
      this.cb.onDecodeError?.();
      this.cb.onFatal('DECODE_ERROR', err);
      return;
    }
    this.cb.onFatal('DECODE_ERROR', err);
  }

  /** Same-stream reconstruction after MSE error (retain SPS/PPS held by the pipeline, and can be reconstructed immediately to save 1-2s black screen). */
  reset(): void {
    this.closeBuffer();
    this.frameBuffer = [];
    this.waitingForKeyframe = false;
    this.updateend = 1;
  }

  private closeBuffer(): void {
    this.generation += 1;
    this.stopCleanupTimer();
    if (this.stallTimer !== null) clearInterval(this.stallTimer);
    this.stallTimer = null;
    this.started = false;
    this.lastInputAt = 0;
    if (this.sourceBuffer) {
      try {
        if (this.mediaSource && this.mediaSource.sourceBuffers.length > 0) {
          for (let i = 0; i < this.mediaSource.sourceBuffers.length; i++) {
            this.mediaSource.removeSourceBuffer(this.mediaSource.sourceBuffers[i]);
          }
        }
      } catch {
        /* ignore */
      }
      this.sourceBuffer = null;
    }
    if (this.mediaSource) {
      try {
        if (this.mediaSource.readyState === 'open') this.mediaSource.endOfStream();
      } catch {
        /* already closed */
      }
      this.mediaSource = null;
    }
  }

  destroy(): void {
    this.closeBuffer();
    this.video.removeEventListener('error', this.onVideoError);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.video.playbackRate = 1.0;
    this.video.pause();
    if (this.video.src && this.video.src !== window.location.href) {
      try {
        URL.revokeObjectURL(this.video.src);
      } catch {
        /* ignore */
      }
      this.video.removeAttribute('src');
      this.video.load();
    }
    this.frameBuffer = [];
  }
}
