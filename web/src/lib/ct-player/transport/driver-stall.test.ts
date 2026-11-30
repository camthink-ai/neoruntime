import { afterEach, describe, expect, it, vi } from 'vitest';
import { WsDriver } from './driver';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('stalled WebSocket recovery', () => {
  it('closes the stalled socket and reconnects through the retry policy', () => {
    vi.useFakeTimers();
    class Socket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static instances: Socket[] = [];
      readyState = Socket.OPEN;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() { Socket.instances.push(this); }
      close = vi.fn();
    }
    vi.stubGlobal('WebSocket', Socket);
    const statuses: string[] = [];
    const adapter = { name: 'test', reset: vi.fn(), push: vi.fn(() => []) };
    const driver = new WsDriver(adapter, { status: s => statuses.push(s.status), frame: vi.fn() }, { baseDelayMs: 10, jitterMs: 0 });
    driver.start('ws://example.test');
    Socket.instances[0].onopen?.();
    driver.reconnectAfterStall();
    expect(Socket.instances[0].close).toHaveBeenCalled();
    expect(statuses).toContain('reconnecting');
    vi.advanceTimersByTime(10);
    expect(Socket.instances).toHaveLength(2);
    driver.stop();
  });
});
