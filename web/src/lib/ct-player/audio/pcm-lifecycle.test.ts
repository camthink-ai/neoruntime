import { afterEach, describe, expect, it, vi } from 'vitest';
import { PcmAudioChannel } from './pcm-channel';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('PCM audio startup', () => {
  it('does not start a worklet or socket after the channel closes during initialization', async () => {
    vi.useFakeTimers();
    let complete!: () => void;
    const ready = new Promise<void>(resolve => { complete = resolve; });
    const close = vi.fn().mockResolvedValue(undefined);
    class Context {
      audioWorklet = { addModule: vi.fn().mockReturnValue(ready) };
      close = close;
    }
    const createNode = vi.fn();
    const createSocket = vi.fn();
    const revoke = vi.fn();
    vi.stubGlobal('AudioContext', Context);
    vi.stubGlobal('AudioWorkletNode', createNode);
    vi.stubGlobal('WebSocket', createSocket);
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: revoke });
    const channel = new PcmAudioChannel({ url: 'ws://example.test' });
    const started = channel.start();
    channel.close();
    complete();
    await started;
    expect(close).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledWith('blob:test');
    expect(createNode).not.toHaveBeenCalled();
    expect(createSocket).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
