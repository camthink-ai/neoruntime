import { describe, expect, it, vi } from 'vitest';
import { MseSource } from './mse-source';
import { resolveLatencyParams } from '../core/presets';

describe('MSE pending appends', () => {
  it('drains a playback burst on updateend, including while suspended', () => {
    const video = {
      paused: true, error: null, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      play: vi.fn().mockResolvedValue(undefined), pause: vi.fn(),
    };
    const params = { ...resolveLatencyParams('balanced'), maxPendingFrames: 4 };
    const source = new MseSource(video as unknown as HTMLVideoElement, params, { onFatal: vi.fn(), onStarted: vi.fn() }, true);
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
    document.removeEventListener('visibilitychange', (source as unknown as { onVisibilityChange: EventListener }).onVisibilityChange);
  });
});
