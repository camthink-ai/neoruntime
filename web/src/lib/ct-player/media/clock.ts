/**
 * MediaClock: The only time source in the entire library (P6).
 *
 * Trust fine-grained PTS after two consecutive differences in the 1–60 fps
 * range. Use those timestamps for presentation, including reordered frames.
 * Only derive frame rate from PTS when successive differences agree; otherwise
 * estimate it from arrival cadence. Coarse or missing PTS uses a synthetic
 * decode and presentation timeline, with cto=0. Using coarse PTS directly can
 * drain the MSE buffer too quickly and cause periodic stalls.
 */

export interface FrameTiming {
  /** Monotonically increasing decoding time (90kHz) */
  dts: number;
  /** Relative display time (90kHz); when PTS is untrustworthy, it is always equal to dts */
  ptsRelative: number;
  /** composition time offset = ptsRelative - dts (B frame can be negative; 0 during composition) */
  cto: number;
  /** Current estimated frame rate */
  fps: number;
}

// Support the configured 1–30 fps range. A higher minimum rejects valid
// timestamps at 3–4 fps and makes synthetic playback too fast. Repeated
// coarse timestamps still reset the streak through the zero-delta branch.
const FPS_MIN = 1;
const FPS_MAX = 60;
/** PTS difference window corresponding to 1–60fps (90kHz ticks) */
const PTS_DIFF_MIN = 1500;
const PTS_DIFF_MAX = 90000;
/** Reasonable arrival interval window (ms): 2–66fps; intervals outside the window (pauses/network holes) are not included in the estimate */
const ARRIVAL_DT_MIN = 15;
const ARRIVAL_DT_MAX = 500;
/** The number of consecutive valid differences required to accept PTS */
const PTS_TRUST_THRESHOLD = 2;
/** The number of consecutive coincidences required for PTS difference frame rate acceptance */
const PTS_FPS_STREAK = 2;

export interface MediaClockOptions {
  initialFps?: number;
  now?: () => number;
}

export class MediaClock {
  private detectedFps: number;
  private readonly now: () => number;

  private lastPts: number | undefined;
  private firstPts: number | undefined;
  private nextDts = 0;
  private validPtsDiffs = 0;
  private ptsTrusted = false;
  /** The PTS difference continuously and consistently measures the frame rate (the difference between the decoded and out-of-order streams is noise, see gating below) */
  private lastMeasuredFps: number | null = null;
  private fpsStreak = 0;
  private fpsFromPts = false;
  private ptsBacktracks = 0;

  // Frame rate estimated from arrival cadence (EWMA).
  private ewmaFps: number | null = null;
  private lastArrivalMs: number | null = null;
  private arrivals: number[] = [];

  constructor(opts: MediaClockOptions = {}) {
    this.detectedFps = opts.initialFps ?? 30;
    this.now = opts.now ?? (() => Date.now());
  }

  reset(): void {
    this.lastPts = undefined;
    this.firstPts = undefined;
    this.nextDts = 0;
    this.detectedFps = 30;
    this.validPtsDiffs = 0;
    this.ptsTrusted = false;
    this.lastMeasuredFps = null;
    this.fpsStreak = 0;
    this.fpsFromPts = false;
    this.ptsBacktracks = 0;
    this.ewmaFps = null;
    this.lastArrivalMs = null;
    this.arrivals = [];
  }

  get fps(): number {
    return this.detectedFps;
  }

  /** Called once per access unit. */
  next(pts90k?: number): FrameTiming {
    // —— Arrival cadence measurement (always performed, used when PTS cannot be trusted) ——
    const nowMs = this.now();
    if (this.lastArrivalMs !== null && (nowMs < this.lastArrivalMs || nowMs - this.lastArrivalMs > 1000)) this.arrivals = [];
    this.arrivals.push(nowMs);
    while (this.arrivals.length > 2 && nowMs - this.arrivals[0] > 2000) this.arrivals.shift();
    if (this.arrivals.length > 256) this.arrivals.shift();
    if (this.lastArrivalMs !== null) {
      const dt = nowMs - this.lastArrivalMs;
      if (dt >= ARRIVAL_DT_MIN && dt <= ARRIVAL_DT_MAX) {
        const inst = 1000 / dt;
        this.ewmaFps = this.ewmaFps === null ? inst : this.ewmaFps * 0.75 + inst * 0.25;
      }
    }
    this.lastArrivalMs = nowMs;
    const arrivalSpan = nowMs - this.arrivals[0];
    const windowFps = arrivalSpan >= 500 ? (this.arrivals.length - 1) * 1000 / arrivalSpan : null;

    // —— PTS reliability judgment and frame rate source selection ——
    if (pts90k !== undefined) {
      if (this.firstPts === undefined) this.firstPts = pts90k;
      if (this.lastPts !== undefined) {
        // The protocol timestamp may wrap at 2^32; interpret short deltas modulo 2^32.
        const diff = (pts90k - this.lastPts) | 0;
        if (diff < 0) {
          this.ptsBacktracks++;
          this.fpsFromPts = false;
        }
        // Presentation order may differ from decode order. A negative interval
        // with a useful magnitude is still evidence of a fine-grained PTS.
        if (Math.abs(diff) >= PTS_DIFF_MIN && Math.abs(diff) <= PTS_DIFF_MAX) {
          this.validPtsDiffs += 1;
          const measured = diff > 0 ? Math.round(90000 / diff) : 0;
          if (measured >= FPS_MIN && measured <= FPS_MAX) {
            // Decode-order streams may have alternating PTS differences.
            // Trust their frame rate only after consistent deltas; otherwise
            // use the arrival-cadence estimate.
            this.fpsStreak =
              this.lastMeasuredFps !== null && Math.abs(measured - this.lastMeasuredFps) <= 1
                ? this.fpsStreak + 1
                : 1;
            this.lastMeasuredFps = measured;
            // Reordered presentation timestamps do not describe decode-order frame intervals.
            if (this.ptsBacktracks < 2 && this.fpsStreak >= PTS_FPS_STREAK) {
              this.detectedFps = measured;
              this.fpsFromPts = true;
            }
          }
          if (diff < 0) {
            this.fpsStreak = 0;
            this.lastMeasuredFps = null;
          }
          if (!this.ptsTrusted && this.validPtsDiffs >= PTS_TRUST_THRESHOLD) {
            // Join the trusted PTS timeline to the synthetic timeline already in use.
            // A cached initial picture can carry a fabricated timestamp of zero.
            this.firstPts = (pts90k - this.nextDts) | 0;
            this.ptsTrusted = true;
          }
        } else {
          if (!this.ptsTrusted) this.validPtsDiffs = 0;
          // An out-of-window delta breaks the streak so repeated values in
          // reordered streams cannot be mistaken for consecutive matches.
          this.fpsStreak = 0;
          this.lastMeasuredFps = null;
        }
        // Admitted streams occasionally jitter (network holes) are not degraded - only reset() (reconnection/SPS change) clears trust
      }
      this.lastPts = pts90k;
    }

    const arrivalFps = windowFps ?? this.ewmaFps;
    if (!this.fpsFromPts && arrivalFps !== null) {
      const clamped = Math.min(FPS_MAX, Math.max(FPS_MIN, Math.round(arrivalFps)));
      if (clamped !== this.detectedFps) this.detectedFps = clamped;
    }

    const dts = this.nextDts;
    this.nextDts += Math.round(90000 / this.detectedFps);

    if (this.ptsTrusted && pts90k !== undefined && this.firstPts !== undefined) {
      // uint32 subtraction (|0 forces int32) natively supports 90kHz timestamp wrapping
      const ptsRelative = (pts90k - this.firstPts) | 0;
      return { dts, ptsRelative, cto: ptsRelative - dts, fps: this.detectedFps };
    }
    // Without trusted PTS, use the synthetic decode timeline for presentation.
    return { dts, ptsRelative: dts, cto: 0, fps: this.detectedFps };
  }
}
