import type { EncodedFrame, PlayMode, TechKind } from '../shared/types';
import type { CTErrorCode } from '../shared/errors';
import type { LatencyParams } from '../core/presets';
import type { RenderTargetManager } from '../render/render-target';
import type { WasmKernelOptions } from '../wasm/kernel-client';

export interface PipelineStats {
  framesIn: number;
  framesOut: number;
  dropped: number;
  /** Decoded display size of the most recent rendered frame (canvas pipelines). */
  videoSize?: { width: number; height: number };
  drawTiming?: { currentGapMs: number | null; p95GapMs: number | null; stalls: number };
  decodeErrors?: number;
  avSync?: { status: 'waiting' | 'active' | 'unavailable'; driftMs: number | null; dropped: number; queued: number };
  wasmDrops?: { beforeConfiguration: number; waitingForKeyframe: number; queueOverflow: number; suspended: number; presentation?: number };
  wasmPresentation?: { queued: number; nextInMs: number | null; resets: number };
  wasmPerf?: { decodeMs: number | null; roundTripMs: number | null; renderMs: number | null; queue: number; peakQueue: number; samples: number; initMs: number | null; recentDecodeMs?: number | null; recentDecodeP95Ms?: number | null; threads?: number | null };
}

export interface PipelineTimeline {
  durationMs: number | null;
  positionMs: number;
  /** Buffered interval [startSec, endSec] */
  ranges: Array<[number, number]>;
}

export interface PipelineContext {
  render: RenderTargetManager;
  latency: LatencyParams;
  objectFit: 'contain' | 'cover';
  mode: PlayMode;
  /** WASM kernel configuration (only used by wasm pipeline) */
  wasm?: WasmKernelOptions;
  audioClock?: { getPts90k: () => number | null; maxDriftMs: number };
  /** Fatal error → FallbackMachine decision */
  onFatal: (code: CTErrorCode, detail?: unknown) => void;
  /** The first frame is successfully rendered */
  onReady: () => void;
  /** Recoverable decoding errors (for HealthMonitor storm counting) */
  onDecodeError?: () => void;
}

export interface Pipeline {
  readonly tech: TechKind;
  init(): void;
  submit(frame: EncodedFrame): void;
  /** Page background/host pause */
  suspend(): void;
  resume(): void;
  stats(): PipelineStats;
  /** Player processing latency; liveLagMs is MSE's live-edge distance for A/V sync. */
  latencyInfo(): {
    latencyMs: number | null;
    bufferedMs: number | null;
    liveLagMs?: number | null;
  };
  /** Playback control (pipeline implementation of playback mode only) */
  seek?(sec: number): void;
  setSpeed?(rate: number): void;
  timeline?(): PipelineTimeline;
  /** Update the rendering fill mode at runtime (takes effect in the next frame) */
  setObjectFit?(fit: 'contain' | 'cover'): void;
  destroy(): void;
}
