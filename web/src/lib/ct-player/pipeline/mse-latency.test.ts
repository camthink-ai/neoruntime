import { describe, expect, it, vi } from 'vitest';
import { MsePipeline } from './mse-pipeline';

describe('MSE latency sampling', () => {
  it('does not refresh a sample when the same frame remains at the playhead', () => {
    let now = 100;
    const timer = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const video = { paused: false, currentTime: 0 };
      const pipeline = new MsePipeline({ mode: 'live', render: { getVideo: () => video } } as never);
      const internal = pipeline as unknown as { rememberArrival(time: number): void };
      internal.rememberArrival(0);
      now = 200;
      expect(pipeline.latencyInfo().latencyMs).toBe(100);
      now = 2301;
      expect(pipeline.latencyInfo().latencyMs).toBeNull();
      internal.rememberArrival(40);
      video.currentTime = 0.04;
      now = 2401;
      expect(pipeline.latencyInfo().latencyMs).toBe(100);
    } finally {
      timer.mockRestore();
    }
  });
});
