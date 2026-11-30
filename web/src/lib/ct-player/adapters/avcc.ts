import type { EncodedFrame, SourceAdapter } from '../shared/types';
import { NaluFramer, normalizeToAnnexB } from './base';

export interface AvccAdapterOptions {
  /**
   * Maximum access-unit buffer size. Exceeding it resets the buffer and
   * silently drops the frame, so hosts relaying large frames (the device
   * relay accepts up to 4 MiB payloads) must raise this accordingly.
   */
  maxBufferBytes?: number;
}

/** AVCC (4-byte big-endian length prefix) adapter: each message is a self-contained NALU sequence. */
export function createAvccAdapter(options: AvccAdapterOptions = {}): SourceAdapter {
  const framer = new NaluFramer({ framing: 'message', maxBufferBytes: options.maxBufferBytes });
  return {
    name: 'avcc',
    push(chunk: Uint8Array, timestamp?: { pts90k?: number; dts90k?: number }): EncodedFrame[] {
      const annexb = normalizeToAnnexB(chunk);
      const frames = framer.push(annexb, timestamp);
      return [...frames, ...framer.endMessage(timestamp)];
    },
    reset() {
      framer.reset();
    },
  };
}
