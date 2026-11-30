/**
 * Arrival→display latency sampler shared by all pipelines.
 *
 * Each pipeline records one sample per presented frame (or per stats poll,
 * for the MSE playhead mapping): the wall-clock time the encoded access unit
 * entered the pipeline and the wall-clock time it was shown. The reported
 * value is the median over a recent window, robust against single-frame
 * outliers (GC pause, a large IDR decode) that would jerk the 1 Hz readout.
 */

const WINDOW_MS = 5_000;
const MAX_SAMPLES = 240;
/** No fresh sample for this long → report null (stalled, not zero). */
const STALE_MS = 2_000;
/** Samples beyond this are timeline-restart artifacts, not real latency. */
const SANITY_MAX_MS = 10_000;

export class LatencyTracker {
  private samples: { latencyMs: number; at: number }[] = [];

  record(arrivalMs: number, displayedAtMs: number): void {
    const latencyMs = displayedAtMs - arrivalMs;
    if (!(latencyMs >= 0) || latencyMs > SANITY_MAX_MS) return;
    this.samples.push({ latencyMs, at: displayedAtMs });
    this.trim(displayedAtMs);
  }

  reset(): void {
    this.samples = [];
  }

  /** Median latency over the recent window; null when no fresh samples. */
  snapshot(nowMs: number): number | null {
    this.trim(nowMs);
    if (this.samples.length === 0) return null;
    if (nowMs - this.samples[this.samples.length - 1].at > STALE_MS) return null;
    const sorted = this.samples.map(s => s.latencyMs).sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  private trim(nowMs: number): void {
    while (this.samples.length > 0 && nowMs - this.samples[0].at > WINDOW_MS) this.samples.shift();
    while (this.samples.length > MAX_SAMPLES) this.samples.shift();
  }
}
