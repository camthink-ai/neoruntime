import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaStreamStatus } from '@/hooks/useMediaStatus';
import StreamPreview from './StreamPreview';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/utils/storage', () => ({ getItem: () => 'test-token' }));
vi.mock('@/lib/videoStream/hevcSupport', () => ({ isHevcSupported: () => false }));
const state = vi.hoisted(() => ({ streams: [] as MediaStreamStatus[] }));
vi.mock('@/hooks/useMediaStatus', () => ({
  useMediaStatus: () => ({ data: { streams: state.streams }, isLoading: false }),
}));
vi.mock('@/components/player/player', () => ({
  default: ({ videoUrl }: { videoUrl: string }) => (
    <div data-testid="preview-player" data-video-url={videoUrl} />
  ),
}));
const stream = (
  id: string,
  codec: string,
  width: number,
  height: number,
  enabled = true
): MediaStreamStatus => ({
  stream_id: id,
  codec,
  width,
  height,
  has_encoder: enabled,
  status: 'active',
  fps: 30,
  bitrate_bps: 1000000,
  gop: 30,
});

describe('dashboard stream preview', () => {
  beforeEach(() => {
    state.streams = [
      stream('main', 'h264', 1920, 1080),
      stream('sub', 'h265', 640, 360),
      stream('third', 'h264', 320, 180, false),
    ];
  });

  it('starts the smallest enabled stream through CT even when native HEVC is unavailable', () => {
    render(<StreamPreview />);
    expect(screen.getByTestId('preview-player').getAttribute('data-video-url'))
      .toContain('/api/v1/h264/sub?');
  });

  it('only switches to an enabled H.264 stream after CT exhausts its decoder chain', () => {
    render(<StreamPreview />);
    fireEvent(window, new CustomEvent('wv_error', { detail: { type: 'codec_mismatch' } }));
    expect(screen.getByTestId('preview-player').getAttribute('data-video-url'))
      .toContain('/api/v1/h264/main?');
    fireEvent(window, new CustomEvent('wv_close', { detail: {} }));
    expect(screen.getByTestId('preview-player')).toBeInTheDocument();
    fireEvent(window, new CustomEvent('wv_work', { detail: true }));
    expect(screen.getByTestId('preview-player')).toBeInTheDocument();
  });

  it('chooses a remaining enabled stream when the smallest stream is disabled', () => {
    const view = render(<StreamPreview />);
    state.streams = state.streams.map(item => (item.stream_id === 'sub'
      ? { ...item, has_encoder: false }
      : item));
    view.rerender(<StreamPreview />);
    expect(screen.getByTestId('preview-player').getAttribute('data-video-url'))
      .toContain('/api/v1/h264/main?');
  });
});
