import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Monitoring from './index';
import type { MediaStreamStatus } from '@/hooks/useMediaStatus';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
}));

vi.mock('@/utils/storage', () => ({
  getItem: (key: string) => (key === 'token' ? 'test-token' : undefined),
  setItem: vi.fn(),
}));

const state = vi.hoisted(() => ({
  streams: [] as MediaStreamStatus[],
}));

vi.mock('@/lib/videoStream/hevcSupport', () => ({
  isHevcSupported: () => false,
}));

vi.mock('./hooks/useMedia', () => ({
  useMediaStatus: () => ({ data: { streams: state.streams } }),
}));

vi.mock('@/components/player/player', () => ({
  default: ({
    videoUrl,
    configuring,
    streamRestarting,
    onSoftwareHevcChange,
  }: {
    videoUrl: string;
    configuring: boolean;
    streamRestarting: boolean;
    onSoftwareHevcChange: (active: boolean) => void;
  }) => (
    <div
      data-testid="player"
      data-video-url={videoUrl}
      data-configuring={String(configuring)}
      data-stream-restarting={String(streamRestarting)}
    >
      <button type="button" onClick={() => onSoftwareHevcChange(true)}>
        software decoder active
      </button>
    </div>
  ),
}));

vi.mock('./components/MediaSettings', () => ({
  default: ({
    onStreamChange,
    onStreamToggleSuccess,
    onEncoderConfiguringChange,
    onEncoderRestartingChange,
  }: {
    onStreamChange: (streamId: string) => void;
    onStreamToggleSuccess: (streamId: string, enabled: boolean) => void;
    onEncoderConfiguringChange: (active: boolean) => void;
    onEncoderRestartingChange: (active: boolean) => void;
  }) => (
    <>
      <button type="button" onClick={() => onEncoderConfiguringChange(true)}>
        start hot update
      </button>
      <button type="button" onClick={() => onEncoderConfiguringChange(false)}>
        finish hot update
      </button>
      <button type="button" onClick={() => onEncoderRestartingChange(true)}>
        start reconfigure
      </button>
      <button type="button" onClick={() => onEncoderRestartingChange(false)}>
        finish reconfigure
      </button>
      <button type="button" onClick={() => onStreamToggleSuccess('main', true)}>
        toggle active stream
      </button>
      <button type="button" onClick={() => onStreamToggleSuccess('sub', true)}>
        finish unrelated stream toggle
      </button>
      <button type="button" onClick={() => onStreamChange('sub')}>
        select sub
      </button>
      <button type="button" onClick={() => onStreamChange('invalid')}>
        select invalid
      </button>
    </>
  ),
}));

const stream = (id: string, codec: string): MediaStreamStatus => ({
  stream_id: id,
  status: 'active',
  has_encoder: true,
  codec,
  width: 1920,
  height: 1080,
  fps: 30,
  bitrate_bps: 1000000,
  gop: 30,
});

describe('Monitoring CT playback and encoder reconfiguration', () => {
  beforeEach(() => {
    window.localStorage.clear();
    state.streams = [stream('main', 'h264')];
  });

  it('tries H.265 through CT before a runtime failure switches to H.264', () => {
    state.streams = [stream('main', 'h265'), stream('sub', 'h264')];
    render(<Monitoring />);
    expect(screen.getByTestId('player').getAttribute('data-video-url'))
      .toContain('/api/v1/h264/main?');
    expect(screen.queryByRole('status')).toBeNull();

    fireEvent(window, new CustomEvent('wv_error', { detail: { type: 'codec_mismatch' } }));
    expect(screen.getByTestId('player').getAttribute('data-video-url'))
      .toContain('/api/v1/h264/sub?');
  });

  it('shows the shared warning only once software decoding is active', () => {
    render(<Monitoring />);
    fireEvent.click(screen.getByRole('button', { name: 'software decoder active' }));
    expect(screen.getByRole('status').textContent).toContain('software_hevc_warning');
  });

  it('tracks hot configuration without disconnecting the player', () => {
    render(<Monitoring />);
    const player = screen.getByTestId('player');
    const originalUrl = player.getAttribute('data-video-url');
    fireEvent.click(screen.getByRole('button', { name: 'start hot update' }));
    expect(player.getAttribute('data-configuring')).toBe('true');
    expect(player.getAttribute('data-video-url')).toBe(originalUrl);
    fireEvent.click(screen.getByRole('button', { name: 'finish hot update' }));
    expect(player.getAttribute('data-configuring')).toBe('false');
  });

  it('keeps Player mounted and disconnected until the final stream is ready', () => {
    state.streams = [stream('main', 'h264'), stream('sub', 'h265')];
    render(<Monitoring />);
    const player = screen.getByTestId('player');
    fireEvent.click(screen.getByRole('button', { name: 'start reconfigure' }));
    expect(player.getAttribute('data-video-url')).toBe('');
    expect(player.getAttribute('data-stream-restarting')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'select sub' }));
    expect(player.getAttribute('data-video-url')).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'finish reconfigure' }));
    expect(screen.getByTestId('player')).toBe(player);
    expect(player.getAttribute('data-video-url')).toContain('/api/v1/h264/sub?');
    expect(player.getAttribute('data-stream-restarting')).toBe('false');
  });

  it.each(['toggle active stream', 'finish unrelated stream toggle'])(
    'refreshes the selected player after %s rebuilds all encoders',
    buttonName => {
      render(<Monitoring />);
      const player = screen.getByTestId('player');
      fireEvent.click(screen.getByRole('button', { name: buttonName }));
      expect(screen.getByTestId('player')).toBe(player);
      expect(player.getAttribute('data-video-url')).toContain('reconnect=1');
    }
  );

  it('ignores invalid stream selection', () => {
    render(<Monitoring />);
    fireEvent.click(screen.getByRole('button', { name: 'select invalid' }));
    expect(screen.getByTestId('player').getAttribute('data-video-url'))
      .toContain('/api/v1/h264/main?');
  });
});
