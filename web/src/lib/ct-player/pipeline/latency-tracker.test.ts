import { describe, expect, it } from 'vitest';
import { LatencyTracker } from './latency-tracker';

describe('LatencyTracker', () => {
  it('returns the median latency of recorded samples', () => {
    const tracker = new LatencyTracker();
    // Latencies 100, 200, 300 → median 200.
    tracker.record(0, 100);
    tracker.record(0, 200);
    tracker.record(0, 300);
    expect(tracker.snapshot(300)).toBe(200);
  });

  it('averages the two middle values for an even sample count', () => {
    const tracker = new LatencyTracker();
    tracker.record(0, 100);
    tracker.record(0, 200);
    expect(tracker.snapshot(200)).toBe(150);
  });

  it('drops negative and sanity-capping samples', () => {
    const tracker = new LatencyTracker();
    tracker.record(500, 100); // negative
    tracker.record(0, 20_000); // beyond SANITY_MAX_MS
    tracker.record(0, 120);
    expect(tracker.snapshot(120)).toBe(120);
  });

  it('reports null with no samples and after reset', () => {
    const tracker = new LatencyTracker();
    expect(tracker.snapshot(0)).toBeNull();
    tracker.record(0, 100);
    tracker.reset();
    expect(tracker.snapshot(100)).toBeNull();
  });

  it('goes stale when no fresh sample arrived recently', () => {
    const tracker = new LatencyTracker();
    tracker.record(0, 100);
    expect(tracker.snapshot(150)).toBe(100);
    // Last sample is 2.5 s old → beyond STALE_MS → unknown, not zero.
    expect(tracker.snapshot(2600)).toBeNull();
  });

  it('evicts samples outside the reporting window', () => {
    const tracker = new LatencyTracker();
    tracker.record(0, 1000);
    tracker.record(1000, 7000); // first sample now outside WINDOW_MS
    expect(tracker.snapshot(7000)).toBe(6000);
  });
});
