import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebCodecsPipeline } from './webcodecs-pipeline';
import type { PipelineContext } from './types';

afterEach(() => vi.restoreAllMocks());

function createPipeline(mode: 'live' | 'playback') {
  const context = { mode, latency: { jitterBufferMs: 100, maxPendingFrames: 30 } } as PipelineContext;
  const pipeline = new WebCodecsPipeline(context);
  const internals = pipeline as unknown as {
    canvas: object;
    ctx2d: object;
    enqueueFrame: (frame: VideoFrame) => void;
    schedulePresent: () => void;
    presentQueue: { frame: VideoFrame; dueMs: number }[];
  };
  internals.canvas = {};
  internals.ctx2d = {};
  vi.spyOn(internals, 'schedulePresent').mockImplementation(() => {});
  return { pipeline, internals };
}

function frame(timestamp: number) {
  return { timestamp, close: vi.fn() } as unknown as VideoFrame;
}

describe('WebCodecs presentation after reconnect', () => {
  it('reanchors a live timeline after a cached frame and preserves normal 1 fps scheduling', () => {
    vi.spyOn(performance, 'now').mockReturnValue(10_000);
    const { pipeline, internals } = createPipeline('live');
    const cached = frame(0);
    const live = frame(100_000_000);
    internals.enqueueFrame(cached);
    internals.enqueueFrame(live);
    expect(cached.close).toHaveBeenCalledOnce();
    expect(internals.presentQueue).toEqual([{ frame: live, dueMs: 10_100 }]);
    expect(pipeline.stats().dropped).toBe(1);

    const next = frame(101_000_000);
    internals.enqueueFrame(next);
    expect(internals.presentQueue).toHaveLength(2);
    expect(internals.presentQueue[1].dueMs).toBe(11_100);
    expect(live.close).not.toHaveBeenCalled();
  });

  it('does not apply the live lead limit to playback', () => {
    vi.spyOn(performance, 'now').mockReturnValue(10_000);
    const { internals } = createPipeline('playback');
    const first = frame(0);
    const later = frame(3_000_000);
    internals.enqueueFrame(first);
    internals.enqueueFrame(later);
    expect(first.close).not.toHaveBeenCalled();
    expect(internals.presentQueue[1].dueMs).toBe(13_100);
  });
});
