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

  it('matches reordered presentation timestamps rather than decode order', () => {
    let now = 0;
    const timer = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const video = { paused: false, currentTime: 1 };
      const pipeline = new MsePipeline({ mode: 'live', render: { getVideo: () => video } } as never);
      const internal = pipeline as unknown as { rememberArrival(time: number): void };
      internal.rememberArrival(0);
      now = 1000;
      internal.rememberArrival(2000);
      now = 2000;
      internal.rememberArrival(1000);
      now = 2100;
      expect(pipeline.latencyInfo().latencyMs).toBe(100);
    } finally {
      timer.mockRestore();
    }
  });

  it('expires old arrivals even when their presentation order differs', () => {
    let now = 0;
    const timer = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const video = { paused: false, currentTime: 1 };
      const pipeline = new MsePipeline({ mode: 'live', render: { getVideo: () => video } } as never);
      const internal = pipeline as unknown as { rememberArrival(time: number): void };
      internal.rememberArrival(5000);
      now = 19_000;
      internal.rememberArrival(1000);
      now = 21_000;
      internal.rememberArrival(6000);
      expect(pipeline.latencyInfo().latencyMs).toBe(2000);
    } finally {
      timer.mockRestore();
    }
  });

  it('accounts for SourceBuffer timestamp offsets and resets when the offset changes', () => {
    let now = 100;
    let offset = 5000;
    const timer = vi.spyOn(performance, 'now').mockImplementation(() => now);
    try {
      const video = { paused: false, currentTime: 6 };
      const pipeline = new MsePipeline({ mode: 'live', render: { getVideo: () => video } } as never);
      const internal = pipeline as unknown as {
        rememberArrival(time: number): void;
        source: { latencyInfo: () => { latencyMs: null; bufferedMs: null }; timestampOffsetMs: () => number };
      };
      internal.source = { latencyInfo: () => ({ latencyMs: null, bufferedMs: null }), timestampOffsetMs: () => offset };
      internal.rememberArrival(1000);
      now = 200;
      expect(pipeline.latencyInfo().latencyMs).toBe(100);
      offset = 10_000;
      expect(pipeline.latencyInfo().latencyMs).toBeNull();
      now = 300;
      video.currentTime = 11;
      internal.rememberArrival(1000);
      now = 400;
      expect(pipeline.latencyInfo().latencyMs).toBe(100);
    } finally {
      timer.mockRestore();
    }
  });
});
