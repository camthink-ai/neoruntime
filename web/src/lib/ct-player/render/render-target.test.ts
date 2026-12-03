import { afterEach, describe, expect, it, vi } from 'vitest';
import { RenderTargetManager } from './render-target';

afterEach(() => document.body.replaceChildren());

function setup() {
  const container = document.createElement('div');
  const video = document.createElement('video');
  container.append(video);
  document.body.append(container);
  const render = new RenderTargetManager().attach(video);
  const canvas = render.getCanvas('2d')!;
  canvas.width = 640;
  canvas.height = 360;
  render.useSurface('canvas');
  const presented = vi.fn();
  video.addEventListener('aipc:video-frame-presented', presented);
  return { render, video, canvas, presented };
}

describe('canvas frame presentation', () => {
  it('marks a drawn canvas and signals only its owning video', () => {
    const first = setup();
    const second = setup();
    expect(first.canvas.dataset.playerFrameReady).toBe('false');
    first.render.notifyFramePresented(first.canvas);
    expect(first.canvas.dataset.playerFrameReady).toBe('true');
    expect(first.presented).toHaveBeenCalledOnce();
    expect(first.presented.mock.calls[0][0].detail.canvas).toBe(first.canvas);
    expect(second.presented).not.toHaveBeenCalled();
    first.render.notifyFramePresented(second.canvas);
    expect(first.presented).toHaveBeenCalledOnce();
    first.render.destroy();
    second.render.destroy();
  });

  it('ignores replaced, hidden and destroyed canvases', () => {
    const { render, canvas, presented } = setup();
    render.notifyFramePresented(canvas);
    const replacement = render.getCanvas('webgl')!;
    expect(replacement).not.toBe(canvas);
    expect(replacement.hasAttribute('data-player-canvas')).toBe(true);
    expect(replacement.dataset.playerFrameReady).toBe('false');
    render.notifyFramePresented(canvas);
    render.useSurface('video');
    render.notifyFramePresented(replacement);
    expect(presented).toHaveBeenCalledOnce();
    render.useSurface('canvas');
    render.notifyFramePresented(replacement);
    expect(presented).toHaveBeenCalledTimes(2);
    render.useSurface('canvas');
    expect(replacement.dataset.playerFrameReady).toBe('false');
    render.destroy();
    render.notifyFramePresented(replacement);
    expect(presented).toHaveBeenCalledTimes(2);
  });

  it('does not announce a canvas before it has nonzero dimensions', () => {
    const { render, canvas, presented } = setup();
    canvas.width = 0;
    render.notifyFramePresented(canvas);
    expect(presented).not.toHaveBeenCalled();
    expect(canvas.dataset.playerFrameReady).toBe('false');
    render.destroy();
  });
});
