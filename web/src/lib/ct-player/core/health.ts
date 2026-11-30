/**
 * HealthMonitor: Read-only bypass sampling at runtime (P3: no decision-making, only signaling).
 * - stall: transfer online but persistent no frames (page hidden exemption)
 * - Error storm: ≥3 decoding errors within a 10 second window
 */

import { createLogger } from '../shared/log';

const log = createLogger('health');

export interface HealthMonitorOptions {
  /** No frame determination window (ms), default 5000 */
  stallMs?: number;
  now?: () => number;
  isHidden?: () => boolean;
  onStall?: () => void;
  onErrorBurst?: () => void;
  /** Sampling interval (ms), default 1000 */
  tickMs?: number;
}

const ERROR_WINDOW_MS = 10 * 1000;
const ERROR_BURST_THRESHOLD = 3;

export class HealthMonitor {
  private readonly stallMs: number;
  private readonly now: () => number;
  private readonly isHidden: () => boolean;
  private readonly onStall?: () => void;
  private readonly onErrorBurst?: () => void;
  private readonly tickMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastFrameAt: number | null = null;
  private stalled = false;
  private errorTimestamps: number[] = [];
  private burstFired = false;
  /** Injected by Player: whether the transfer is currently online (retries not exhausted) */
  isOpen = false;

  constructor(opts: HealthMonitorOptions = {}) {
    this.stallMs = opts.stallMs ?? 5000;
    this.now = opts.now ?? (() => Date.now());
    this.isHidden = opts.isHidden ?? (() => typeof document !== 'undefined' && document.hidden);
    this.onStall = opts.onStall;
    this.onErrorBurst = opts.onErrorBurst;
    this.tickMs = opts.tickMs ?? 1000;
  }

  start(): void {
    this.stop();
    this.lastFrameAt = this.now();
    this.timer = setInterval(() => this.tick(), this.tickMs);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  reset(): void {
    this.lastFrameAt = this.now();
    this.stalled = false;
    this.errorTimestamps = [];
    this.burstFired = false;
  }

  markFrame(): void {
    this.lastFrameAt = this.now();
    if (this.stalled) this.stalled = false;
  }

  recordError(): void {
    const now = this.now();
    this.errorTimestamps.push(now);
    this.errorTimestamps = this.errorTimestamps.filter((t) => now - t < ERROR_WINDOW_MS);
    if (!this.burstFired && this.errorTimestamps.length >= ERROR_BURST_THRESHOLD) {
      this.burstFired = true;
      log.warn(`decode error burst: ${this.errorTimestamps.length} in ${ERROR_WINDOW_MS}ms`);
      this.onErrorBurst?.();
    }
  }

  /** For testing and manual sampling. */
  tick(): void {
    if (!this.isOpen) return;
    if (this.isHidden()) return;
    const last = this.lastFrameAt ?? this.now();
    if (this.onStall && !this.stalled && this.now() - last >= this.stallMs) {
      this.stalled = true;
      log.warn(`stall detected: no frames for ${this.now() - last}ms`);
      this.onStall?.();
    }
    if (this.burstFired && this.errorTimestamps.length === 0) {
      this.burstFired = false;
    }
  }
}
