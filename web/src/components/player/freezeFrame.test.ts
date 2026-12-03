import { describe, expect, it } from 'vitest';
import { resolveFrozenFrameSource } from './freezeFrame';

function setVideoDimensions(
  video: HTMLVideoElement,
  width: number,
  height: number
) {
  Object.defineProperties(video, {
    videoWidth: { configurable: true, value: width },
    videoHeight: { configurable: true, value: height },
  });
}

describe('resolveFrozenFrameSource', () => {
  it('captures the rendered CT canvas instead of the hidden video', () => {
    const parent = document.createElement('div');
    const video = document.createElement('video');
    const renderer = document.createElement('canvas');
    renderer.dataset.playerCanvas = '';
    renderer.dataset.playerFrameReady = 'true';
    renderer.width = 1280;
    renderer.height = 720;
    setVideoDimensions(video, 0, 0);
    parent.append(video, renderer);

    expect(resolveFrozenFrameSource(video)).toEqual({
      source: renderer,
      width: 1280,
      height: 720,
    });
  });

  it('ignores a CT canvas before its first rendered frame', () => {
    const parent = document.createElement('div');
    const video = document.createElement('video');
    const renderer = document.createElement('canvas');
    renderer.dataset.playerCanvas = '';
    renderer.dataset.playerFrameReady = 'false';
    setVideoDimensions(video, 640, 360);
    parent.append(video, renderer);

    expect(resolveFrozenFrameSource(video)).toEqual({
      source: video,
      width: 640,
      height: 360,
    });
  });

  it('ignores hidden canvases and hidden videos with stale dimensions', () => {
    const parent = document.createElement('div');
    const video = document.createElement('video');
    const renderer = document.createElement('canvas');
    renderer.dataset.playerCanvas = '';
    renderer.dataset.playerFrameReady = 'true';
    renderer.style.display = 'none';
    video.style.display = 'none';
    setVideoDimensions(video, 640, 360);
    parent.append(video, renderer);
    expect(resolveFrozenFrameSource(video)).toBeNull();
  });

  it('does not capture a different video instance in the same container', () => {
    const parent = document.createElement('div');
    const first = document.createElement('video');
    const second = document.createElement('video');
    const renderer = document.createElement('canvas');
    renderer.dataset.playerCanvas = '';
    renderer.dataset.playerFrameReady = 'true';
    parent.append(first, renderer, second);
    expect(resolveFrozenFrameSource(second)).toBeNull();
    expect(resolveFrozenFrameSource(first)?.source).toBe(renderer);
  });

  it('returns null when neither renderer has produced a frame', () => {
    const video = document.createElement('video');
    setVideoDimensions(video, 0, 0);
    expect(resolveFrozenFrameSource(video)).toBeNull();
  });
});
