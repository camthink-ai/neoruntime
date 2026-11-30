import { afterEach, describe, expect, it, vi } from 'vitest';
import { CTPlayer } from './player';
import { resolveLatencyParams } from './presets';
import { ctError } from '../shared/errors';
import * as capability from '../shared/capability';
import { WsTransport } from '../transport/ws';
import { WebCodecsPipeline } from '../pipeline/webcodecs-pipeline';
import type { PipelineContext } from '../pipeline/types';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function internals(player: CTPlayer) {
  return player as unknown as {
    render: { destroy: ReturnType<typeof vi.fn> };
    latency: ReturnType<typeof resolveLatencyParams>;
    playing: boolean;
    codecDetected: string | null;
    pipeline: { destroy: ReturnType<typeof vi.fn>; ctx?: PipelineContext } | null;
    transport: { destroy: ReturnType<typeof vi.fn> } | null;
    audio: { close: ReturnType<typeof vi.fn> } | null;
    health: { stop: ReturnType<typeof vi.fn> } | null;
    executeAction: (action: { type: 'terminal'; error: ReturnType<typeof ctError> }) => void;
    createPipeline: (tech: 'webcodecs') => void;
  };
}

describe('player session lifecycle', () => {
  it.each([['live', 1], ['playback', 0]] as const)(
    'only reconnects an idle transport in live mode (%s)', async (mode, expected) => {
      vi.useFakeTimers();
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
      vi.spyOn(capability, 'detectCapabilities').mockResolvedValue({ platform: {} } as never);
      vi.spyOn(WsTransport.prototype, 'open').mockImplementation(() => {});
      const reconnect = vi.spyOn(WsTransport.prototype, 'reconnectAfterStall').mockImplementation(() => {});
      const player = new CTPlayer();
      const internal = internals(player);
      internal.render = { destroy: vi.fn() };
      await player.play({ transport: { type: 'ws', url: 'ws://example.test' }, mode });
      (player as unknown as { onTransportStatus: (value: object) => void }).onTransportStatus({ status: 'open' });
      vi.advanceTimersByTime(6000);
      expect(reconnect).toHaveBeenCalledTimes(expected);
      player.destroy();
    },
  );

  it('closes session resources on a terminal transition after notifying the host', () => {
    const player = new CTPlayer();
    const internal = internals(player);
    const pipeline = { destroy: vi.fn(), latencyInfo: () => ({ latencyMs: null, bufferedMs: null }), stats: () => ({ framesIn: 0, framesOut: 0, dropped: 0 }) };
    const transport = { destroy: vi.fn() };
    const audio = { close: vi.fn() };
    const health = { stop: vi.fn() };
    internal.pipeline = pipeline;
    internal.transport = transport;
    internal.audio = audio;
    internal.health = health;
    internal.codecDetected = 'h265';
    internal.playing = true;
    const codecAtError = vi.fn();
    player.on('error', () => codecAtError(player.getStats().codec));
    internal.executeAction({ type: 'terminal', error: ctError('DECODE_ERROR', { fatal: true }) });
    expect(codecAtError).toHaveBeenCalledWith('h265');
    expect(pipeline.destroy).toHaveBeenCalledOnce();
    expect(transport.destroy).toHaveBeenCalledOnce();
    expect(audio.close).toHaveBeenCalledOnce();
    expect(health.stop).toHaveBeenCalledOnce();
    expect(internal.playing).toBe(false);
    expect(player.getStats().state).toBe('error');
  });

  it('does not let callbacks from a replaced pipeline alter the current session', () => {
    vi.spyOn(WebCodecsPipeline.prototype, 'init').mockImplementation(() => {});
    vi.spyOn(WebCodecsPipeline.prototype, 'destroy').mockImplementation(() => {});
    const player = new CTPlayer();
    const internal = internals(player);
    internal.render = { destroy: vi.fn() };
    internal.latency = resolveLatencyParams('balanced');
    internal.playing = true;
    internal.createPipeline('webcodecs');
    const old = internal.pipeline!;
    const ctx = old.ctx!;
    internal.createPipeline('webcodecs');
    const onError = vi.fn();
    const onState = vi.fn();
    player.on('error', onError);
    player.on('state', onState);
    ctx.onReady();
    ctx.onFatal('DECODE_ERROR');
    expect(onError).not.toHaveBeenCalled();
    expect(onState).not.toHaveBeenCalled();
    expect(internal.pipeline).not.toBe(old);
    player.destroy();
  });

  it('does not stop a replacement session started by a terminal error handler', async () => {
    vi.spyOn(capability, 'detectCapabilities').mockResolvedValue({ platform: {} } as never);
    vi.spyOn(WsTransport.prototype, 'open').mockImplementation(() => {});
    const player = new CTPlayer();
    const internal = internals(player);
    internal.render = { destroy: vi.fn() };
    const oldPipeline = { destroy: vi.fn() };
    internal.pipeline = oldPipeline;
    internal.playing = true;
    let replacement: Promise<void> | undefined;
    player.on('error', () => { replacement = player.play({ transport: { type: 'ws', url: 'ws://replacement.test' } }); });
    internal.executeAction({ type: 'terminal', error: ctError('DECODE_ERROR', { fatal: true }) });
    await replacement;
    expect(oldPipeline.destroy).toHaveBeenCalledOnce();
    expect(internal.playing).toBe(true);
    expect(internal.transport).not.toBeNull();
    expect(player.getStats().state).toBe('connecting');
    player.destroy();
  });

  it('ignores a pending stream-switch response after the session changes', async () => {
    vi.useFakeTimers();
    const player = new CTPlayer();
    const internal = player as unknown as {
      playing: boolean;
      pendingResponses: object[] | null;
      machine: { dispatch: ReturnType<typeof vi.fn> };
      requestStreamSwitch: (codec: 'h264') => Promise<void>;
      stopSession: () => void;
    };
    internal.playing = true;
    const dispatch = vi.spyOn(internal.machine, 'dispatch');
    player.on('request-stream', () => {});
    const oldRequest = internal.requestStreamSwitch('h264');
    internal.stopSession();
    const replacementResponses: object[] = [];
    internal.pendingResponses = replacementResponses;
    vi.advanceTimersByTime(50);
    await oldRequest;
    expect(internal.pendingResponses).toBe(replacementResponses);
    expect(dispatch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
