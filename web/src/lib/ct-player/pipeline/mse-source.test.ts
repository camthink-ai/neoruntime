import { afterEach, describe, expect, it, vi } from 'vitest';
import { MseSource } from './mse-source';
import { resolveLatencyParams } from '../core/presets';

const sources: MseSource[] = [];
afterEach(() => {
  for (const source of sources.splice(0)) source.destroy();
  vi.restoreAllMocks();
});

function blockedSource(playback = false) {
  const video = {
    paused: true, error: null, src: '', currentTime: 0,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    play: vi.fn().mockResolvedValue(undefined), pause: vi.fn(),
  };
  const onFatal = vi.fn();
  const source = new MseSource(video as unknown as HTMLVideoElement,
    { ...resolveLatencyParams('balanced'), maxPendingFrames: 4 },
    { onFatal, onStarted: vi.fn() }, playback);
  sources.push(source);
  const internals = source as unknown as {
    sourceBuffer: unknown;
    mediaSource: unknown;
    frameBuffer: unknown[];
    waitingForKeyframe: boolean;
    handleUpdateEnd: () => void;
  };
  const sb = { updating: true, buffered: { length: 0 }, appendBuffer: vi.fn() };
  sb.appendBuffer.mockImplementation(() => { sb.updating = true; });
  internals.sourceBuffer = sb;
  internals.mediaSource = { readyState: 'open' };
  const drain = () => {
    sb.updating = false;
    internals.handleUpdateEnd();
  };
  return { source, internals, sb, onFatal, drain };
}

describe('MSE pending appends', () => {
  it('preserves the full playback backlog in a hidden tab', () => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const { source, sb, drain } = blockedSource(true);
    source.append(new Uint8Array([0]), { init: true });
    for (let i = 1; i < 20; i++) source.append(new Uint8Array([i]), { keyframe: i === 1 });
    drain();
    expect(sb.appendBuffer).toHaveBeenCalledExactlyOnceWith(Uint8Array.from({ length: 20 }, (_, i) => i));
  });

  it('retains init and the newest complete GOP while a live append is blocked', () => {
    const { source, sb, onFatal, drain } = blockedSource();
    source.append(new Uint8Array([0]), { init: true });
    source.append(new Uint8Array([1]), { keyframe: true });
    source.append(new Uint8Array([2]));
    source.append(new Uint8Array([3]), { keyframe: true });
    source.append(new Uint8Array([4]));
    source.append(new Uint8Array([5]));
    expect(sb.appendBuffer).not.toHaveBeenCalled();
    drain();
    expect(sb.appendBuffer).toHaveBeenCalledExactlyOnceWith(new Uint8Array([0, 3, 4, 5]));
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('bounds an oversized GOP and drops deltas until a fresh IDR arrives', () => {
    const { source, internals, sb, drain } = blockedSource();
    source.append(new Uint8Array([0]), { init: true });
    source.append(new Uint8Array([1]), { keyframe: true });
    for (let i = 2; i < 1000; i++) source.append(new Uint8Array([i % 256]));
    expect(internals.frameBuffer).toHaveLength(1);
    expect(internals.waitingForKeyframe).toBe(true);
    drain();
    expect(sb.appendBuffer).toHaveBeenCalledExactlyOnceWith(new Uint8Array([0]));
    source.append(new Uint8Array([90]));
    drain();
    expect(sb.appendBuffer).toHaveBeenCalledOnce();
    source.append(new Uint8Array([100]), { keyframe: true });
    source.append(new Uint8Array([101]));
    drain();
    expect(sb.appendBuffer.mock.calls[1][0]).toEqual(new Uint8Array([100]));
    drain();
    expect(sb.appendBuffer.mock.calls[2][0]).toEqual(new Uint8Array([101]));
    expect(internals.waitingForKeyframe).toBe(false);
  });

  it('drops queued deltas whose reference was appended before an overflow', () => {
    const { source, internals, sb, drain } = blockedSource();
    source.append(new Uint8Array([0]), { init: true });
    source.append(new Uint8Array([1]), { keyframe: true });
    drain();
    for (let i = 2; i < 20; i++) source.append(new Uint8Array([i]));
    expect(internals.frameBuffer).toHaveLength(0);
    drain();
    expect(sb.appendBuffer).toHaveBeenCalledOnce();
    source.append(new Uint8Array([20]), { keyframe: true });
    expect(sb.appendBuffer.mock.calls[1][0]).toEqual(new Uint8Array([20]));
  });

  it('drains a playback burst on updateend, including while suspended', () => {
    const video = {
      paused: true, error: null, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      play: vi.fn().mockResolvedValue(undefined), pause: vi.fn(),
    };
    const params = { ...resolveLatencyParams('balanced'), maxPendingFrames: 4 };
    const source = new MseSource(video as unknown as HTMLVideoElement, params, { onFatal: vi.fn(), onStarted: vi.fn() }, true);
    sources.push(source);
    const internals = source as unknown as {
      sourceBuffer: { updating: boolean; appendBuffer: ReturnType<typeof vi.fn> };
      mediaSource: { readyState: string };
      handleUpdateEnd: () => void;
    };
    const sb = { updating: false, appendBuffer: vi.fn() };
    sb.appendBuffer.mockImplementation(() => { sb.updating = true; });
    internals.sourceBuffer = sb;
    internals.mediaSource = { readyState: 'open' };
    source.append(new Uint8Array([0]));
    source.suspend();
    for (let i = 1; i <= 7; i++) source.append(new Uint8Array([i]));
    expect(sb.appendBuffer).toHaveBeenCalledTimes(1);
    sb.updating = false;
    internals.handleUpdateEnd();
    expect(sb.appendBuffer).toHaveBeenCalledTimes(2);
    expect(sb.appendBuffer.mock.calls[1][0]).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7]));
    expect(video.play).toHaveBeenCalledTimes(1);
  });
});
