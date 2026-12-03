export type FrozenFrameSource = {
  source: HTMLCanvasElement | HTMLVideoElement;
  width: number;
  height: number;
};

const CANVAS_RENDERER_SELECTOR = 'canvas[data-player-canvas][data-player-frame-ready="true"]';

/**
 * Resolve the element that actually owns the last rendered frame.
 * CT WebCodecs and WASM paint into a sibling canvas and hide <video>.
 * Ignore hidden surfaces and canvases that have not presented a frame.
 */
export function resolveFrozenFrameSource(
  video: HTMLVideoElement
): FrozenFrameSource | null {
  // RenderTargetManager inserts its canvas directly after the owning video.
  // Searching the whole parent could capture another player's surface.
  const sibling = video.nextElementSibling;
  const renderer = sibling instanceof HTMLCanvasElement
    && sibling.matches(CANVAS_RENDERER_SELECTOR) ? sibling : null;
  if (renderer && renderer.style.display !== 'none' && renderer.width > 0 && renderer.height > 0) {
    return {
      source: renderer,
      width: renderer.width,
      height: renderer.height,
    };
  }

  if (video.style.display === 'none' || video.videoWidth <= 0 || video.videoHeight <= 0) return null;
  return {
    source: video,
    width: video.videoWidth,
    height: video.videoHeight,
  };
}
