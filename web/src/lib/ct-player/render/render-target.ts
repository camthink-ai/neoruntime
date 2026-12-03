/**
 * RenderTargetManager: video + canvas dual elements coexist (technical switching does not black screen, base project verification method).
 * The MSE pipeline displays <video>; the WebCodecs/WASM pipeline displays <canvas>.
 */

import { createLogger } from '../shared/log';

const log = createLogger('render');

export type SurfaceKind = 'video' | 'canvas';

/** Picture rectangle inside the canvas backing store, in device pixels. */
export interface ContentRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RenderTargetOptions {
  /** 'contain' (default) | 'cover' */
  objectFit?: 'contain' | 'cover';
}

export class RenderTargetManager {
  private container: HTMLElement | null = null;
  private video: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private canvasContext: '2d' | 'webgl' | null = null;
  private activeSurface: SurfaceKind | null = null;
  private objectFit: 'contain' | 'cover';
  /** Record the elements we created so they can be removed when destroyed */
  private ownedElements: HTMLElement[] = [];
  private externalVideo: HTMLVideoElement | null = null;
  private classObserver: MutationObserver | null = null;
  /** Latest picture rectangle reported by the active canvas pipeline. */
  private contentRect: ContentRect | null = null;

  constructor(options: RenderTargetOptions = {}) {
    this.objectFit = options.objectFit ?? 'contain';
  }

  attach(target: HTMLElement | string): this {
    const el =
      typeof target === 'string'
        ? document.querySelector<HTMLElement>(target)
        : target;
    if (!el) {
      throw new Error(`[player] attach target not found: ${String(target)}`);
    }
    if (this.container === el) return this;
    this.destroyElements();
    this.externalVideo = el instanceof HTMLVideoElement ? el : null;
    this.container = this.externalVideo ? this.externalVideo.parentElement : el;
    if (!this.container) throw new Error('[player] video requires a parent element');
    if (this.externalVideo) return this;
    if (getComputedStyle(el).position === 'static') {
      el.style.position = 'relative';
    }
    return this;
  }

  private ensureElements(): void {
    if (!this.container || this.video) return;
    const video = this.externalVideo ?? document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.setAttribute('playsinline', '');
    video.setAttribute('webkit-playsinline', '');
    if (!this.externalVideo) video.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;display:none;background:#000;object-fit:' +
      this.objectFit +
      ';';
    const canvas = document.createElement('canvas');
    canvas.setAttribute('data-player-canvas', '');
    canvas.dataset.playerFrameReady = 'false';
    canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;display:none;background:#000;';
    if (this.externalVideo) {
      canvas.width = 0;
      canvas.height = 0;
      canvas.className = video.className;
      this.classObserver = new MutationObserver(() => { if (this.canvas) this.canvas.className = video.className; });
      this.classObserver.observe(video, { attributes: true, attributeFilter: ['class'] });
    } else this.container.prepend(video);
    // Insert engine elements at the head / right after the external video so
    // host-rendered overlays (stats panel, OSd layers) that already sit in the
    // container keep painting above the opaque canvas.
    video.after(canvas);
    this.video = video;
    this.canvas = canvas;
    this.ownedElements = this.externalVideo ? [canvas] : [video, canvas];
  }

  getVideo(): HTMLVideoElement | null {
    this.ensureElements();
    return this.video;
  }

  /** Switch the fill mode at runtime; the self-built video updates the inline style, and the external video is controlled by the host style. */
  setObjectFit(fit: 'contain' | 'cover'): void {
    this.objectFit = fit;
    if (this.video && !this.externalVideo) this.video.style.objectFit = fit;
  }

  getCanvas(context?: '2d' | 'webgl'): HTMLCanvasElement | null {
    this.ensureElements();
    if (context && this.canvas && this.canvasContext && this.canvasContext !== context) {
      const replacement = document.createElement('canvas');
      replacement.dataset.playerFrameReady = 'false';
      replacement.style.cssText = this.canvas.style.cssText;
      replacement.className = this.canvas.className;
      replacement.setAttribute('data-player-canvas', '');
      this.canvas.replaceWith(replacement);
      this.ownedElements = this.ownedElements.map((element) => element === this.canvas ? replacement : element);
      this.canvas = replacement;
    }
    if (context) this.canvasContext = context;
    return this.canvas;
  }

  /** Switch the display surface (called when the pipeline is initialized). */
  useSurface(kind: SurfaceKind | null): void {
    this.ensureElements();
    if (this.canvas) this.canvas.dataset.playerFrameReady = 'false';
    if (kind === this.activeSurface) return;
    this.activeSurface = kind;
    if (this.video) this.video.style.display = kind === 'video' ? '' : 'none';
    if (this.canvas) this.canvas.style.display = kind === 'canvas' ? '' : 'none';
    log.debug(`surface -> ${String(kind)}`);
  }

  /** Picture rectangle within the canvas (device pixels); null fills the canvas. */
  setContentRect(rect: ContentRect | null): void {
    this.contentRect = rect;
  }

  /** Notify only this player's host after its current canvas has been drawn. */
  notifyFramePresented(canvas: HTMLCanvasElement): void {
    if (this.canvas !== canvas || this.activeSurface !== 'canvas' || canvas.width <= 0 || canvas.height <= 0) return;
    canvas.dataset.playerFrameReady = 'true';
    this.video?.dispatchEvent(new CustomEvent('aipc:video-frame-presented', {
      detail: { canvas },
    }));
  }

  /** Screenshot (temporary canvas frame capture on the video surface; toBlob after the canvas surface is cropped according to the content rectangle). */
  async snapshot(): Promise<Blob> {
    if (this.activeSurface === 'canvas' && this.canvas && this.canvas.width > 0) {
      const canvas = this.canvas;
      // Canvas pipelines draw the letterboxed picture into a container-sized
      // backing store; crop to the content rectangle so snapshots carry only
      // the picture (cover rects are clamped to the canvas bounds).
      const rect = this.contentRect;
      const x = Math.max(0, Math.floor(rect?.x ?? 0));
      const y = Math.max(0, Math.floor(rect?.y ?? 0));
      const w = Math.min(canvas.width - x, Math.ceil(rect ? rect.w : canvas.width));
      const h = Math.min(canvas.height - y, Math.ceil(rect ? rect.h : canvas.height));
      if (w >= 1 && h >= 1 && (x > 0 || y > 0 || w < canvas.width || h < canvas.height)) {
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d')?.drawImage(canvas, x, y, w, h, 0, 0, w, h);
        return canvasToPng(c);
      }
      return canvasToPng(canvas);
    }
    const video = this.video;
    if (!video || video.videoWidth === 0) {
      throw new Error('no rendered frame available');
    }
    const c = document.createElement('canvas');
    // Pay attention to macroblock alignment: the encoding resolution may be 1088, and videoWidth is already the cropped display size
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext('2d')?.drawImage(video, 0, 0, c.width, c.height);
    return canvasToPng(c);
  }

  private destroyElements(): void {
    this.classObserver?.disconnect();
    this.classObserver = null;
    this.contentRect = null;
    for (const el of this.ownedElements) {
      el.remove();
    }
    this.ownedElements = [];
    this.video = null;
    this.canvas = null;
    this.canvasContext = null;
    this.activeSurface = null;
    if (this.externalVideo) this.externalVideo.style.display = '';
    this.externalVideo = null;
  }

  destroy(): void {
    this.destroyElements();
    this.container = null;
  }
}

function canvasToPng(c: HTMLCanvasElement): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    c.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png');
  });
}
