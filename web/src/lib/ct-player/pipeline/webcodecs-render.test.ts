import { describe, expect, it, vi } from 'vitest';
import { WebCodecsPipeline } from './webcodecs-pipeline';
import type { PipelineContext } from './types';

describe('WebCodecs rendered frames', () => {
  it('signals a real draw before ready, and ignores output while suspended or destroyed', () => {
    const notifyFramePresented = vi.fn();
    const onReady = vi.fn();
    const pipeline = new WebCodecsPipeline({ objectFit: 'contain', onReady,
      render: { notifyFramePresented, setContentRect: vi.fn() },
    } as unknown as PipelineContext);
    const canvas = document.createElement('canvas');
    const drawImage = vi.fn();
    const internals = pipeline as unknown as {
      canvas: HTMLCanvasElement;
      ctx2d: unknown;
      renderFrame: (frame: VideoFrame) => void;
    };
    internals.canvas = canvas;
    internals.ctx2d = { setTransform: vi.fn(), fillRect: vi.fn(), drawImage };
    const frame = () => ({ timestamp: 0, displayWidth: 640, displayHeight: 360, close: vi.fn() }) as unknown as VideoFrame;
    const first = frame();
    internals.renderFrame(first);
    expect(notifyFramePresented).toHaveBeenCalledExactlyOnceWith(canvas);
    expect(drawImage.mock.invocationCallOrder[0]).toBeLessThan(notifyFramePresented.mock.invocationCallOrder[0]);
    expect(notifyFramePresented.mock.invocationCallOrder[0]).toBeLessThan(onReady.mock.invocationCallOrder[0]);
    expect(first.close).toHaveBeenCalledOnce();
    pipeline.suspend();
    const suspended = frame();
    internals.renderFrame(suspended);
    expect(suspended.close).toHaveBeenCalledOnce();
    pipeline.destroy();
    internals.renderFrame(frame());
    expect(notifyFramePresented).toHaveBeenCalledOnce();
  });
});
