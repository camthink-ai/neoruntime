import { createElement, createRef } from 'react';
import { act, cleanup, fireEvent, render as renderComponent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { VideoStreamPlayer } from '@/lib/videoStream';
import Player from './player';

vi.mock('@/lib/videoStream', async () => {
  const { RenderTargetManager } = await import('@/lib/ct-player/render/render-target');
  return { VideoStreamPlayer: class {
    render = new RenderTargetManager();

    initPlayer(video: HTMLVideoElement) { this.render.attach(video); }

    start() {
      const canvas = this.render.getCanvas('2d')!;
      canvas.width = 640;
      canvas.height = 360;
      this.render.useSurface('canvas');
      return this;
    }

    resetStartState() { return this; }

    setObjectFit = vi.fn();

    setSnapshotDimensions = vi.fn();

    destroy() { this.render.destroy(); }
  } };
});
vi.mock('@/lib/audioStream/audioPlayer', () => ({ AudioPlayer: class {} }));
vi.mock('@/lib/audioStream/useAudioTalk', () => ({ useAudioTalk: () => ({ talking: false, toggleTalk: vi.fn() }) }));
vi.mock('@/components/loading', () => ({ default: () => null }));
vi.mock('./player-panel', () => ({ default: () => null }));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/store/audio', () => {
  const state = { muted: true,
volume: 1,
captureAvailable: false,
listenEnabled: false,
    playbackEnabled: false,
setVolume: vi.fn(),
toggleMonitor: vi.fn(),
enableMonitor: vi.fn() };
  return { useAudioControlStore: (select: (s: typeof state) => unknown) => select(state) };
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function tick(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function presented(video: HTMLVideoElement, canvas = video.nextElementSibling as HTMLCanvasElement) {
  canvas.dataset.playerFrameReady = 'true';
  fireEvent(video, new CustomEvent('aipc:video-frame-presented', { detail: { canvas } }));
}

async function setup() {
  const videoRendererInstance = createRef<VideoStreamPlayer>();
  const view = (streamRestarting: boolean, videoUrl = 'ws://device/first') => createElement(Player, {
    videoUrl, videoRendererInstance, streamRestarting, enableAudio: false, showPanel: false,
  });
  const result = renderComponent(view(false));
  await tick(100);
  const video = result.container.querySelector('video')!;
  const frozen = result.container.querySelector('canvas[aria-hidden]')!;
  presented(video);
  return { ...result, video, frozen, view };
}

describe('Player frozen frame across in-place restarts', () => {
  it('keeps the captured frame through reconnect until the replacement canvas draws', async () => {
    const { video, frozen, view, rerender } = await setup();
    const oldCanvas = video.nextElementSibling as HTMLCanvasElement;
    rerender(view(true));
    expect(frozen).toHaveClass('opacity-100');
    rerender(view(false, 'ws://device/second'));
    await tick(100);
    expect(video.nextElementSibling).not.toBe(oldCanvas);
    fireEvent(window, new CustomEvent('wv_work', { detail: true }));
    presented(video, oldCanvas);
    await tick(500);
    expect(frozen).toHaveClass('opacity-100');
    presented(video);
    await tick(499);
    expect(frozen).toHaveClass('opacity-100');
    await tick(1);
    expect(frozen).toHaveClass('opacity-0');
  });

  it('does not release another player when a canvas presents', async () => {
    const first = await setup();
    const second = await setup();
    first.rerender(first.view(true));
    second.rerender(second.view(true));
    first.rerender(first.view(false));
    second.rerender(second.view(false));
    presented(first.video);
    await tick(500);
    expect(first.frozen).toHaveClass('opacity-0');
    expect(second.frozen).toHaveClass('opacity-100');
  });

  it('cancels an earlier release when restarts overlap and rearms the no-frame timeout', async () => {
    const { video, frozen, view, rerender } = await setup();
    rerender(view(true));
    rerender(view(false));
    presented(video);
    await tick(400);
    rerender(view(true));
    rerender(view(false));
    await tick(1600);
    expect(frozen).toHaveClass('opacity-100');
    await tick(400);
    expect(frozen).toHaveClass('opacity-0');
  });

  it('expires the frozen layer if a restart never produces another frame', async () => {
    const { frozen, view, rerender } = await setup();
    rerender(view(true));
    await tick(1999);
    expect(frozen).toHaveClass('opacity-100');
    await tick(1);
    expect(frozen).toHaveClass('opacity-0');
  });

  it('invalidates a pending MSE frame callback when the player URL changes', async () => {
    const { video, frozen, view, rerender } = await setup();
    let callback: VideoFrameRequestCallback | undefined;
    video.requestVideoFrameCallback = vi.fn(cb => { callback = cb; return 42; });
    video.cancelVideoFrameCallback = vi.fn();
    rerender(view(true));
    rerender(view(false));
    video.style.display = '';
    fireEvent(window, new CustomEvent('wv_work', { detail: true }));
    expect(video.requestVideoFrameCallback).toHaveBeenCalledOnce();
    rerender(view(false, 'ws://device/replacement'));
    expect(video.cancelVideoFrameCallback).toHaveBeenCalledWith(42);
    act(() => callback?.(0, {} as VideoFrameCallbackMetadata));
    await tick(600);
    expect(frozen).toHaveClass('opacity-100');
    presented(video);
    await tick(500);
    expect(frozen).toHaveClass('opacity-0');
  });
});
