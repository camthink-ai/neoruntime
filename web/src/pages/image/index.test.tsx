import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaStreamStatus } from '@/hooks/useMediaStatus';
import Image from './index';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));
vi.mock('@/utils/storage', () => ({
  getItem: (key: string) => (key === 'token' ? 'test-token' : undefined),
  setItem: vi.fn(),
}));
vi.mock('@/lib/videoStream/hevcSupport', () => ({ isHevcSupported: () => false }));
const state = vi.hoisted(() => ({ streams: [] as MediaStreamStatus[] }));
vi.mock('@/hooks/useMediaStatus', () => ({
  useMediaStatus: () => ({ data: { streams: state.streams } }),
}));
vi.mock('@/hooks/useDeviceControl', () => ({ useCapabilities: () => ({ data: {} }) }));
vi.mock('./hooks/useOsdConfig', () => ({
  useOsdConfig: () => ({
    setSelectedId: vi.fn(),
    textOverlays: [],
    datetimeOverlays: [],
    imageOverlays: [],
  }),
}));
vi.mock('./hooks/usePrivacyMaskConfig', () => ({
  usePrivacyMaskConfig: () => ({ setActiveRegion: vi.fn() }),
}));
vi.mock('./components/ImagingControls', () => ({ default: () => null }));
vi.mock('./components/ImageSettings', () => ({ default: () => null }));
vi.mock('./components/PrivacyMaskSettings', () => ({ default: () => null }));
vi.mock('./components/PrivacyMaskOverlayLayer', () => ({ default: () => null }));
vi.mock('./components/OsdOverlayLayer', () => ({ default: () => null }));
vi.mock('./components/OsdSettings', () => ({
  default: ({ onStreamChange }: { onStreamChange: (id: string) => void }) => (
    <button type="button" onClick={() => onStreamChange('sub')}>select sub</button>
  ),
}));
vi.mock('@/components/player/player', () => ({
  default: ({ videoUrl, streamWidth, streamHeight, onFrameSizeChange }: {
    videoUrl: string;
    streamWidth: number;
    streamHeight: number;
    onFrameSizeChange: (size: { width: number; height: number }) => void;
  }) => (
    <div data-testid="image-player" data-video-url={videoUrl} data-width={streamWidth} data-height={streamHeight}>
      <button type="button" onClick={() => onFrameSizeChange({ width: 2560, height: 1440 })}>
        decoded frame dimensions
      </button>
    </div>
  ),
}));
const stream = (id: string, codec: string, width: number, height: number): MediaStreamStatus => ({
  stream_id: id,
  codec,
  width,
  height,
  has_encoder: true,
  status: 'active',
  fps: 30,
  bitrate_bps: 1000000,
  gop: 30,
});

describe('image page CT stream integration', () => {
  beforeEach(() => {
    state.streams = [
      stream('main', 'h265', 1920, 1080),
      stream('sub', 'h264', 640, 360),
    ];
  });

  it('uses CT for the selected H.265 stream and preserves Player across tab changes', () => {
    render(<Image />);
    const player = screen.getByTestId('image-player');
    expect(player.getAttribute('data-video-url')).toContain('/api/v1/h264/main?');
    fireEvent.click(screen.getByRole('button', { name: 'Overlay' }));
    expect(screen.getByTestId('image-player')).toBe(player);
    fireEvent.click(screen.getByRole('button', { name: 'select sub' }));
    expect(screen.getByTestId('image-player')).toBe(player);
    expect(player.getAttribute('data-video-url')).toContain('/api/v1/h264/sub?');
  });

  it('updates stream geometry on a terminal codec fallback', () => {
    render(<Image />);
    fireEvent.click(screen.getByRole('button', { name: 'decoded frame dimensions' }));
    expect(screen.getByTestId('image-player').getAttribute('data-width')).toBe('2560');
    fireEvent(window, new CustomEvent('wv_error', { detail: { type: 'codec_mismatch' } }));
    const player = screen.getByTestId('image-player');
    expect(player.getAttribute('data-video-url')).toContain('/api/v1/h264/sub?');
    expect(player.getAttribute('data-width')).toBe('640');
    expect(player.getAttribute('data-height')).toBe('360');
  });
});
