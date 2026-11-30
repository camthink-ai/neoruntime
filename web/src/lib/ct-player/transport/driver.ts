// @ts-nocheck
/**
 * WsDriver: WebSocket + adapter + reconnection driver logic.
 * Runs on Worker (ws-worker.ts) and main thread fallback path (ws.ts) at the same time.
 */

import type { EncodedFrame, ReconnectPolicy, SourceAdapter, TransportStatus } from '../shared/types';
import { ReconnectController, mergePolicy } from './reconnect';
import { createLogger } from '../shared/log';

const log = createLogger('ws');

export interface DriverEvents {
  status(s: TransportStatus): void;
  frame(f: EncodedFrame): void;
}

/** CONNECTING stuck time limit: sockets with incomplete handshake will leak and occupy the backend connection. */
const CONNECT_FALLBACK_MS = 4000;

export class WsDriver {
  private socket: WebSocket | null = null;
  private url: string | null = null;
  private stopped = true;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly reconnect: ReconnectController;
  private detectionTimer: ReturnType<typeof setTimeout> | null = null;
  private bytes = 0;
  private messages = 0;

  constructor(
    private readonly adapter: SourceAdapter,
    private readonly events: DriverEvents,
    policy?: Partial<ReconnectPolicy>
  ) {
    this.reconnect = new ReconnectController(mergePolicy(policy));
  }

  getStats(): { bytes: number; messages: number } {
    return { bytes: this.bytes, messages: this.messages };
  }

  start(url: string): void {
    this.stopped = false;
    this.url = url;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.reconnect.markManual();
    this.clearTimer();
    this.clearDetectionTimer();
    this.teardownSocket();
    this.adapter.reset();
  }

  reconnectAfterStall(): void {
    if (this.stopped || !this.socket) return;
    this.clearDetectionTimer();
    this.teardownSocket();
    this.adapter.reset();
    // Treat a half-open socket as an abnormal close so the normal retry policy applies.
    this.handleClose(1006, 'input stalled');
  }

  private clearTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearDetectionTimer(): void {
    if (this.detectionTimer !== null) clearTimeout(this.detectionTimer);
    this.detectionTimer = null;
  }

  private failParsing(message: string): void {
    this.stop();
    this.events.status({ status: 'parse-error', message });
  }

  private teardownSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    try {
      if (socket.readyState === WebSocket.CONNECTING) {
        const forceTimer = setTimeout(() => {
          try {
            if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
              socket.close(1000, 'teardown-timeout');
            }
          } catch {
            /* ignore */
          }
        }, CONNECT_FALLBACK_MS);
        socket.addEventListener(
          'open',
          () => {
            clearTimeout(forceTimer);
            try {
              socket.close(1000, 'teardown');
            } catch {
              /* ignore */
            }
          },
          { once: true }
        );
        socket.addEventListener('close', () => clearTimeout(forceTimer), { once: true });
      } else if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CLOSING) {
        socket.close(1000, 'teardown');
      }
    } catch (err) {
      log.warn('teardown failed', err);
    }
  }

  private connect(): void {
    if (this.stopped || !this.url) return;
    this.teardownSocket();
    this.events.status({ status: 'connecting' });
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch (err) {
      this.events.status({ status: 'error', message: String(err) });
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.binaryType = 'arraybuffer';

    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.reconnect.onOpen();
      this.events.status({ status: 'open' });
      if (this.adapter.isDetecting?.()) {
        this.clearDetectionTimer();
        this.detectionTimer = setTimeout(() => {
          if (this.socket === socket && this.adapter.isDetecting?.()) this.failParsing('Automatic stream format detection timed out; select the adapter manually');
        }, 10000);
      }
    };

    socket.onclose = (ev: CloseEvent) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearDetectionTimer();
      this.adapter.reset();
      this.handleClose(ev.code, ev.reason);
    };

    socket.onerror = () => {
      // The close event must be sent later, and the reconnection decision is only made in onClose to avoid superimposed retry loops.
    };

    socket.onmessage = (ev: MessageEvent) => {
      if (this.socket !== socket) return;
      const payload = ev.data;
      if (!(payload instanceof ArrayBuffer)) return;
      this.messages += 1;
      this.bytes += payload.byteLength;
      try {
        const frames = this.adapter.push(new Uint8Array(payload));
        if (this.adapter.isDetecting && !this.adapter.isDetecting()) this.clearDetectionTimer();
        for (const frame of frames) this.events.frame(frame);
      } catch (err) {
        this.failParsing(err instanceof Error ? err.message : String(err));
      }
    };
  }

  private handleClose(code: number, reason: string): void {
    const decision = this.reconnect.onClose(code, reason);
    switch (decision.action) {
      case 'report':
        this.events.status({ status: 'closed', code, reason });
        return;
      case 'superseded':
        this.events.status({ status: 'superseded', code, reason });
        return;
      case 'give-up':
        this.events.status({ status: 'retry-exhausted' });
        return;
      case 'reconnect':
        this.events.status({
          status: 'reconnecting',
          attempt: decision.attempt,
          delayMs: decision.delayMs,
        });
        this.clearTimer();
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.connect();
        }, decision.delayMs);
        return;
    }
  }

  private scheduleReconnect(): void {
    // When the connection is established and an exception is thrown (such as the URL is illegal), the reconnection path is consistent with the closure.
    this.handleClose(1006, 'connect-error');
  }
}
