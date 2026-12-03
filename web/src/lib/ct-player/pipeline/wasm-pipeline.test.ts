import { describe, expect, it, vi } from 'vitest';
import { WasmPipeline } from './wasm-pipeline';
import { WasmArrivals } from './wasm-arrivals';
import type { PipelineContext } from './types';
import type { KernelEvent } from '../wasm/kernel-client';

function setup() {
  const onFatal = vi.fn();
  const onReady = vi.fn();
  const notifyFramePresented = vi.fn();
  const pipeline = new WasmPipeline({ onFatal, onReady, render: { notifyFramePresented } } as unknown as PipelineContext);
  const internals = pipeline as unknown as {
    kernel: { inFlight: number; decode: ReturnType<typeof vi.fn>; recycle: ReturnType<typeof vi.fn> };
    renderer: { draw: ReturnType<typeof vi.fn> };
    canvas: HTMLCanvasElement;
    waiting: { frame: { seq: number; pts90k?: number; data: Uint8Array }; at: number }[];
    dispatch: () => void;
    onKernelEvent: (event: KernelEvent) => void;
  };
  internals.kernel = { inFlight: 0, decode: vi.fn(), recycle: vi.fn() };
  internals.renderer = { draw: vi.fn() };
  internals.canvas = document.createElement('canvas');
  return { pipeline, internals, onFatal, onReady, notifyFramePresented };
}

function decoded(seq: number, pts90k?: number): KernelEvent {
  return { ev: 'frame', seq, pts90k, width: 1, height: 1, yuv: new ArrayBuffer(3) };
}

describe('WASM decoding recovery', () => {
  it('signals presentation after drawing and does not signal suspended output', () => {
    const { pipeline, internals, onReady, notifyFramePresented } = setup();
    internals.onKernelEvent(decoded(0, 0));
    expect(notifyFramePresented).toHaveBeenCalledExactlyOnceWith(internals.canvas);
    expect(internals.renderer.draw.mock.invocationCallOrder[0]).toBeLessThan(notifyFramePresented.mock.invocationCallOrder[0]);
    expect(onReady).toHaveBeenCalledOnce();
    pipeline.suspend();
    internals.onKernelEvent(decoded(1, 100));
    expect(notifyFramePresented).toHaveBeenCalledOnce();
  });

  it('escalates consecutive errors after successful output only once', () => {
    const { pipeline, internals, onFatal } = setup();
    internals.onKernelEvent(decoded(0, 0));
    expect(pipeline.stats().framesOut).toBe(1);
    for (let i = 0; i < 60; i++) internals.onKernelEvent({ ev: 'decode-error', seq: i, ret: -1 });
    expect(onFatal).not.toHaveBeenCalled();
    internals.onKernelEvent({ ev: 'decode-error', seq: 60, ret: -1 });
    for (let i = 0; i < 100; i++) internals.onKernelEvent({ ev: 'decode-error', seq: i, ret: -1 });
    expect(onFatal).toHaveBeenCalledOnce();
    expect(onFatal).toHaveBeenCalledWith('DECODE_ERROR', expect.objectContaining({ consecutiveDecodeErrors: 61 }));
    expect(pipeline.stats().decodeErrors).toBe(161);
  });

  it('clears the consecutive error streak on decoded output', () => {
    const { internals, onFatal } = setup();
    for (let i = 0; i < 60; i++) internals.onKernelEvent({ ev: 'decode-error', seq: i, ret: -1 });
    internals.onKernelEvent(decoded(60, 100));
    for (let i = 0; i < 60; i++) internals.onKernelEvent({ ev: 'decode-error', seq: i, ret: -1 });
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('measures the output picture using its PTS, not the current decode request', () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(1200);
    try {
      const { pipeline, internals } = setup();
      internals.waiting = [
        { frame: { seq: 0, pts90k: 0, data: new Uint8Array() }, at: 100 },
        { frame: { seq: 1, pts90k: 90_000, data: new Uint8Array() }, at: 1100 },
      ];
      internals.dispatch();
      internals.onKernelEvent(decoded(1, 0));
      expect(pipeline.latencyInfo().latencyMs).toBe(1100);
    } finally {
      now.mockRestore();
    }
  });

  it('does not fabricate latency when output PTS is missing or duplicated', () => {
    const { pipeline, internals } = setup();
    internals.waiting = [
      { frame: { seq: 0, pts90k: 900, data: new Uint8Array() }, at: 100 },
      { frame: { seq: 1, pts90k: 900, data: new Uint8Array() }, at: 200 },
      { frame: { seq: 2, data: new Uint8Array() }, at: 300 },
    ];
    internals.dispatch();
    internals.onKernelEvent(decoded(1, 900));
    internals.onKernelEvent(decoded(2));
    expect(pipeline.latencyInfo().latencyMs).toBeNull();
  });
});

describe('WASM arrival matching', () => {
  it('matches reordered unique PTS and declines missing or duplicate timestamps', () => {
    const arrivals = new WasmArrivals();
    arrivals.remember(0, 90, 100);
    arrivals.remember(1, 180, 200);
    expect(arrivals.take(180)).toBe(200);
    expect(arrivals.take(90)).toBe(100);
    arrivals.remember(2, undefined, 300);
    expect(arrivals.take(undefined)).toBeUndefined();
    arrivals.remember(3, 270, 400);
    arrivals.remember(4, 270, 500);
    expect(arrivals.take(270)).toBeUndefined();
    arrivals.discard(3);
    expect(arrivals.take(270)).toBeUndefined();
    arrivals.clear();
    arrivals.remember(5, 270, 600);
    expect(arrivals.take(270)).toBe(600);
  });

  it('bounds unmatched entries and removes failed submissions', () => {
    const arrivals = new WasmArrivals();
    for (let i = 0; i < 513; i++) arrivals.remember(i, i, i);
    expect(arrivals.take(0)).toBeUndefined();
    arrivals.discard(1);
    expect(arrivals.take(1)).toBeUndefined();
    expect(arrivals.take(512)).toBe(512);
  });
});
