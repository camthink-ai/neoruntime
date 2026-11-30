/**
 * FallbackMachine: technology × code stream × clarity three-dimensional downgrade state machine (P2: centralized decision-making, pure logic can be tested individually).
 * Player executes its output Action; each downgrade produces a FallbackTransition for event reporting.
 */

import type {
  FallbackPolicy,
  TechKind,
  VideoCodec,
} from '../shared/types';
import type { CapabilityProfile } from '../shared/capability';
import type { CTErrorCode, CTError } from '../shared/errors';
import { ctError } from '../shared/errors';
import type { FallbackLevel } from '../shared/events';

export type FsmStateName =
  | 'idle'
  | 'switching'
  | 'running'
  | 'restarting'
  | 'waiting-stream'
  | 'terminal';

export type FsmInput =
  | { type: 'start'; codec: VideoCodec; capability: CapabilityProfile; policy: FallbackPolicy }
  | { type: 'ready' }
  | { type: 'fatal'; code: CTErrorCode }
  | { type: 'codec-mismatch' }
  | { type: 'stream-arrived'; codec: VideoCodec }
  | { type: 'stream-declined' }
  | { type: 'stall' };

export type FsmAction =
  | { type: 'use-tech'; tech: TechKind }
  | { type: 'restart-tech'; tech: TechKind }
  | { type: 'request-stream'; codec: VideoCodec }
  | { type: 'terminal'; error: CTError };

export interface FallbackTransition {
  from: TechKind | null;
  to: TechKind | 'stream-switch' | 'none';
  level: FallbackLevel;
  reason: string;
}

export interface FsmOutput {
  actions: FsmAction[];
  transition?: FallbackTransition;
}

/** Filter by capability to generate technology chains (policy.techChain can override the order). */
export function selectTechChain(
  codec: VideoCodec,
  capability: CapabilityProfile,
  policy: FallbackPolicy
): TechKind[] {
  // WASM is the last resort; prefer hardware decoding when supported.
  const preferred: TechKind[] = ['webcodecs', 'mse', 'wasm'];
  const ordered = policy.techChain ? policy.techChain : preferred;
  const available = ordered.filter((tech) => {
    if (tech === 'webcodecs') {
      return codec === 'h264' ? capability.webcodecsH264 : capability.webcodecsH265;
    }
    if (tech === 'mse') {
      return codec === 'h264' ? capability.mseH264 : capability.mseH265;
    }
    if (tech === 'wasm') {
      // An explicit techChain only requires WebAssembly, allowing tests or forced software decoding.
      const explicit = policy.techChain !== undefined;
      return capability.wasm && (policy.allowQualityFallback || explicit);
    }
    return false; // whep is accessed from a dedicated source and does not enter the downgrade chain
  });
  return available;
}

export class FallbackMachine {
  state: FsmStateName = 'idle';
  techChain: TechKind[] = [];
  techIndex = -1;
  codec: VideoCodec | null = null;
  private capability: CapabilityProfile | null = null;
  private policy: FallbackPolicy | null = null;
  private restarts = 0;
  /** The code stream level downgrade is only requested once: it must not be requested repeatedly after declinated (otherwise it will be in an infinite loop with the host) */
  private streamFallbackTried = false;
  private streamFallbackCause: CTErrorCode = 'CODEC_MISMATCH';

  get currentTech(): TechKind | null {
    return this.techIndex >= 0 ? this.techChain[this.techIndex] ?? null : null;
  }

  dispatch(input: FsmInput): FsmOutput {
    switch (input.type) {
      case 'start':
        return this.onStart(input);
      case 'ready':
        return this.onReady();
      case 'fatal':
        return this.onFatal(input.code, input);
      case 'codec-mismatch':
        return this.onCodecMismatch();
      case 'stream-arrived':
        return this.onStreamArrived(input.codec);
      case 'stream-declined':
        return this.onStreamDeclined();
      case 'stall':
        return this.onStall();
    }
  }

  private onStart(input: {
    codec: VideoCodec;
    capability: CapabilityProfile;
    policy: FallbackPolicy;
  }): FsmOutput {
    if (this.state !== 'idle' && this.state !== 'terminal') {
      return { actions: [] };
    }
    this.codec = input.codec;
    this.capability = input.capability;
    this.policy = input.policy;
    this.restarts = 0;
    this.techChain = selectTechChain(input.codec, input.capability, input.policy);
    if (this.techChain.length === 0) {
      this.state = 'terminal';
      return {
        actions: [
          {
            type: 'terminal',
            error: ctError('CODEC_UNSUPPORTED', {
              detail: { codec: input.codec, platform: input.capability.platform },
              recovery: 'no tech in fallback chain can decode this codec',
            }),
          },
        ],
      };
    }
    this.techIndex = 0;
    this.state = 'switching';
    return {
      actions: [{ type: 'use-tech', tech: this.techChain[0] }],
      transition: {
        from: null,
        to: this.techChain[0],
        level: 'tech',
        reason: 'initial selection',
      },
    };
  }

  private onReady(): FsmOutput {
    if (this.state === 'switching' || this.state === 'restarting') {
      this.state = 'running';
      // Note: restarts is not cleared here - the count of consecutive watchdog restarts must be accumulated across ready,
      // Otherwise, the quota will be reset every time a short recovery occurs, and maxInternalRestarts will never be reached.
    }
    return { actions: [] };
  }

  private onFatal(code: CTErrorCode, _input?: FsmInput): FsmOutput {
    if (this.state === 'idle' || this.state === 'terminal' || this.state === 'waiting-stream') {
      return { actions: [] };
    }
    const prevTech = this.currentTech;
    const next = this.techIndex + 1;
    if (next < this.techChain.length) {
      this.techIndex = next;
      this.state = 'switching';
      this.restarts = 0;
      return {
        actions: [{ type: 'use-tech', tech: this.techChain[next] }],
        transition: { from: prevTech, to: this.techChain[next], level: 'tech', reason: code },
      };
    }
    return this.degradeBeyondTechs(code, prevTech);
  }

  /** Technology chain exhausted: h265 → stream level (requesting the host to switch to h264, only once); subsequent definition levels/termination. */
  private degradeBeyondTechs(code: CTErrorCode, prevTech: TechKind | null): FsmOutput {
    if (this.codec === 'h265' && this.policy?.allowStreamFallback && !this.streamFallbackTried) {
      this.streamFallbackTried = true;
      this.streamFallbackCause = code;
      this.state = 'waiting-stream';
      return {
        actions: [{ type: 'request-stream', codec: 'h264' }],
        transition: { from: prevTech, to: 'stream-switch', level: 'stream', reason: code },
      };
    }
    if (this.policy?.allowQualityFallback && this.capability?.wasm && !this.techChain.includes('wasm')) {
      // If fatal is triggered again after WASM fails, it will enter the termination state.
      this.techChain = [...this.techChain, 'wasm'];
      this.techIndex = this.techChain.length - 1;
      this.state = 'switching';
      return {
        actions: [{ type: 'use-tech', tech: 'wasm' }],
        transition: { from: prevTech, to: 'wasm', level: 'quality', reason: code },
      };
    }
    this.state = 'terminal';
    return {
      actions: [{ type: 'terminal', error: ctError(code, { detail: { codec: this.codec } }) }],
    };
  }

  private onCodecMismatch(): FsmOutput {
    // The stream's SPS is not supported by the hardware decoder. Try WASM
    // first if available, then request a different stream, as in onFatal.
    return this.onFatal('CODEC_MISMATCH');
  }

  private onStreamArrived(codec: VideoCodec): FsmOutput {
    if (this.state !== 'waiting-stream' && this.state !== 'running') {
      return { actions: [] };
    }
    this.codec = codec;
    this.techChain = selectTechChain(codec, this.capability!, this.policy!);
    this.restarts = 0;
    this.streamFallbackTried = false;
    if (this.techChain.length === 0) {
      this.state = 'terminal';
      return {
        actions: [
          { type: 'terminal', error: ctError('CODEC_UNSUPPORTED', { detail: { codec } }) },
        ],
      };
    }
    this.techIndex = 0;
    this.state = 'switching';
    return {
      actions: [{ type: 'use-tech', tech: this.techChain[0] }],
      transition: {
        from: null,
        to: this.techChain[0],
        level: 'stream',
        reason: 'stream switched after fallback request',
      },
    };
  }

  private onStreamDeclined(): FsmOutput {
    if (this.state !== 'waiting-stream') return { actions: [] };
    return this.degradeBeyondTechs(this.streamFallbackCause, this.currentTech);
  }

  private onStall(): FsmOutput {
    // Startup stall: the socket is open but no frame ever arrived, so no
    // pipeline exists to restart and the running-state recovery below never
    // engages — the page would spin forever. Report a terminal failure so
    // the host can surface its Reload/disconnected control (or reconnect on
    // its own). HealthMonitor un-latches as soon as the first frame lands.
    if (this.state === 'idle') {
      return {
        actions: [
          { type: 'terminal', error: ctError('NO_KEYFRAME_TIMEOUT', { detail: { phase: 'startup' } }) },
        ],
      };
    }
    if (this.state !== 'running' && this.state !== 'restarting') {
      // A stall while 'switching' means the freshly selected tech produced
      // no frame within its re-armed watchdog window (e.g. the transport
      // died between the first frame and pipeline readiness). Discarding it
      // latches the monitor forever with no frame to clear it. Treat the
      // tech as failed so the machine moves on to the remaining tiers (or
      // the terminal/disconnected UI) instead.
      if (this.state === 'switching') {
        return this.onFatal('NO_KEYFRAME_TIMEOUT', { type: 'stall' });
      }
      return { actions: [] };
    }
    const tech = this.currentTech;
    const max = this.policy?.maxInternalRestarts ?? 3;
    if (this.restarts < max && tech) {
      this.restarts += 1;
      this.state = 'restarting';
      return { actions: [{ type: 'restart-tech', tech }] };
    }
    return this.onFatal('NO_KEYFRAME_TIMEOUT', { type: 'stall' });
  }
}
