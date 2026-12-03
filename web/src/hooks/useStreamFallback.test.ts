import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useStreamFallback } from './useStreamFallback';
import type { MediaStreamStatus } from './useMediaStatus';

// A native-only HEVC probe must not bypass CT's WASM decoder fallback.
vi.mock('@/lib/videoStream/hevcSupport', () => ({
  isHevcSupported: () => false,
}));

const stream = (id: string, codec: string, enabled = true): MediaStreamStatus => ({
  stream_id: id,
  codec,
  has_encoder: enabled,
  status: 'active',
  width: 1920,
  height: 1080,
  fps: 30,
  bitrate_bps: 1000000,
  gop: 30,
});

const codecFailure = () => act(() => {
  window.dispatchEvent(new CustomEvent('wv_error', {
    detail: { type: 'codec_mismatch' },
  }));
});

describe('stream codec fallback', () => {
  it('tries H.265 through CT before choosing an enabled H.264 fallback', () => {
    const streams = [stream('sub', 'h265'), stream('main', 'h264')];
    const { result } = renderHook(() => useStreamFallback({ streams, activeStream: 'sub' }));
    expect(result.current.effectiveStreamId).toBe('sub');
    expect(result.current.codecNotice).toBeNull();
    codecFailure();
    expect(result.current.effectiveStreamId).toBe('main');
    expect(result.current.codecNotice).toBe('hevc_unsupported_fallback');
  });

  it('does not choose a disabled H.264 stream after a terminal codec failure', () => {
    const streams = [stream('sub', 'h265'), stream('main', 'h264', false)];
    const { result } = renderHook(() => useStreamFallback({ streams, activeStream: 'sub' }));
    codecFailure();
    expect(result.current.effectiveStreamId).toBe('sub');
    expect(result.current.codecNotice).toBe('hevc_unsupported_no_h264');
  });

  it('ignores non-codec connection errors', () => {
    const streams = [stream('sub', 'h265'), stream('main', 'h264')];
    const { result } = renderHook(() => useStreamFallback({ streams, activeStream: 'sub' }));
    act(() => {
      window.dispatchEvent(new CustomEvent('wv_error', {
        detail: { type: 'network' },
      }));
    });
    expect(result.current.effectiveStreamId).toBe('sub');
    expect(result.current.codecNotice).toBeNull();
  });

  it('retries the selected stream without briefly reconnecting the old fallback after codec reconfiguration', () => {
    const seen: string[] = [];
    const { result, rerender } = renderHook(
      ({ streams }) => {
        const value = useStreamFallback({ streams, activeStream: 'sub' });
        seen.push(value.effectiveStreamId);
        return value;
      },
      { initialProps: { streams: [stream('sub', 'h265'), stream('main', 'h264')] } }
    );
    codecFailure();
    expect(result.current.effectiveStreamId).toBe('main');
    seen.length = 0;
    rerender({ streams: [stream('sub', 'h264'), stream('main', 'h264')] });
    expect(seen.every(id => id === 'sub')).toBe(true);
    expect(result.current.effectiveStreamId).toBe('sub');
    expect(result.current.codecNotice).toBeNull();
  });

  it('clears terminal failure when the user switches streams', () => {
    const streams = [stream('sub', 'h265'), stream('third', 'h265')];
    const { result, rerender } = renderHook(
      ({ activeStream }) => useStreamFallback({ streams, activeStream }),
      { initialProps: { activeStream: 'sub' } }
    );
    codecFailure();
    expect(result.current.codecNotice).toBe('hevc_unsupported_no_h264');
    rerender({ activeStream: 'third' });
    expect(result.current.effectiveStreamId).toBe('third');
    expect(result.current.codecNotice).toBeNull();
  });
});
