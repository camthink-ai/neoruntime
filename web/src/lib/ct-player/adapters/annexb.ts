import type { EncodedFrame, SourceAdapter } from '../shared/types';
import { NaluFramer } from './base';

export interface AnnexBAdapterOptions {
  /** 'stream' (default): the byte stream can be cut off at will; 'message': each message contains a self-contained AU */
  framing?: 'stream' | 'message';
}

/** Generic AnnexB naked stream adapter (no frame header protocol). */
export function createAnnexbAdapter(options: AnnexBAdapterOptions = {}): SourceAdapter {
  const framer = new NaluFramer({ framing: options.framing ?? 'stream' });
  return {
    name: 'annexb',
    push(chunk: Uint8Array): EncodedFrame[] {
      const frames = framer.push(chunk);
      if (options.framing === 'message') {
        return [...frames, ...framer.endMessage()];
      }
      return frames;
    },
    reset() {
      framer.reset();
    },
  };
}
