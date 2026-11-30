import { describe, expect, it } from 'vitest';
import { createAnnexbAdapter } from './annexb';
import { createAvccAdapter } from './avcc';
import { createAutoAdapter } from './auto';
import { NaluFramer } from './base';
import { nalCodecHint } from '../media/nalu';
import { concatAll, h264Nal, h265Nal, SC4 } from '../testing/nal-fixtures';

function avcc(...units: Uint8Array[]): Uint8Array {
  return concatAll(...units.map(unit => {
    const payload = unit.subarray(4);
    const len = payload.length;
    return concatAll(new Uint8Array([len >>> 24, len >>> 16, len >>> 8, len]), payload);
  }));
}

describe('codec detection with ambiguous PPS headers', () => {
  it('does not treat an ambiguous H.264 PPS / HEVC IDR header as a codec signature', () => {
    expect(nalCodecHint(0x28)).toBeNull();
    expect(nalCodecHint(0x68)).toBeNull();
    expect(nalCodecHint(0x27)).toBe('h264');
    expect(nalCodecHint(0x40)).toBe('h265');
  });

  it.each([
    ['Annex B messages', () => createAnnexbAdapter({ framing: 'message' }), (...u: Uint8Array[]) => concatAll(...u)],
    ['AVCC messages', () => createAvccAdapter(), avcc],
    ['automatic AVCC detection', () => createAutoAdapter(), avcc],
  ])('detects HEVC after a cached IDR_N_LP in %s', (_name, create, encode) => {
    const adapter = create();
    expect(adapter.push(encode(h265Nal(20)))).toEqual([]);
    const frames = adapter.push(encode(h265Nal(32), h265Nal(33), h265Nal(34), h265Nal(19)));
    expect(frames).toHaveLength(1);
    expect(frames[0].codec).toBe('h265');
    expect(frames[0].keyframe).toBe(true);
    expect(frames[0].nalus.map(nalu => nalu.type)).toEqual([32, 33, 34, 19]);
  });

  it('preserves an H.264 PPS received before its SPS and places it after the SPS', () => {
    const adapter = createAvccAdapter();
    const pps = new Uint8Array([...SC4, 0x28, 0x11, 0x22]);
    const sps = new Uint8Array([...SC4, 0x27, 0x42, 0x00, 0x1e]);
    expect(adapter.push(avcc(pps))).toEqual([]);
    const frames = adapter.push(avcc(sps, h264Nal(5)));
    expect(frames).toHaveLength(1);
    expect(frames[0].codec).toBe('h264');
    expect(frames[0].keyframe).toBe(true);
    expect(frames[0].nalus.map(nalu => nalu.type)).toEqual([7, 8, 5]);
    const stored = frames[0].nalus[1];
    expect(frames[0].data.subarray(stored.offset, stored.offset + stored.size)).toEqual(pps);
  });

  it('preserves multiple PPS units received before the SPS', () => {
    const adapter = createAvccAdapter();
    const first = new Uint8Array([...SC4, 0x28, 0x11]);
    const second = new Uint8Array([...SC4, 0x28, 0x22]);
    adapter.push(avcc(first));
    adapter.push(avcc(second));
    const frames = adapter.push(avcc(h264Nal(7), h264Nal(5)));
    expect(frames[0].nalus.map(nalu => nalu.type)).toEqual([7, 8, 8, 5]);
    expect(frames[0].data[frames[0].nalus[1].offset + 5]).toBe(0x11);
    expect(frames[0].data[frames[0].nalus[2].offset + 5]).toBe(0x22);
  });

  it('clears deferred PPS data on reset', () => {
    const adapter = createAvccAdapter();
    adapter.push(avcc(new Uint8Array([...SC4, 0x28, 0x11])));
    adapter.reset();
    const frames = adapter.push(avcc(h264Nal(7), h264Nal(5)));
    expect(frames[0].nalus.map(nalu => nalu.type)).toEqual([7, 5]);
  });

  it('bounds deferred PPS storage and keeps the newest units', () => {
    const framer = new NaluFramer({ framing: 'message', maxBufferBytes: 8 });
    for (let i = 1; i <= 5; i++) {
      framer.push(new Uint8Array([...SC4, 0x28, i]));
      framer.endMessage();
    }
    framer.push(h264Nal(7));
    const frames = framer.endMessage();
    expect(frames[0].nalus.map(nalu => nalu.type)).toEqual([7, 8, 8, 8, 8]);
    expect(frames[0].data[frames[0].nalus[1].offset + 5]).toBe(2);
  });

  it('detects Annex B automatically after a cached HEVC IDR', () => {
    const adapter = createAutoAdapter();
    expect(adapter.push(h265Nal(20))).toEqual([]);
    adapter.push(concatAll(h265Nal(32), h265Nal(33), h265Nal(34), h265Nal(19)));
    adapter.push(h265Nal(1));
    // Stream framing waits for the next start code to complete the VCL NAL.
    const frames = adapter.push(h265Nal(1));
    expect(frames).toHaveLength(1);
    expect(frames[0].codec).toBe('h265');
    expect(frames[0].keyframe).toBe(true);
  });

  it('detects HEVC in a byte stream after a cached IDR', () => {
    const framer = new NaluFramer({ framing: 'stream' });
    const frames = [
      ...framer.push(concatAll(h265Nal(20), h265Nal(32), h265Nal(33), h265Nal(34), h265Nal(19))),
      ...framer.flush(),
    ];
    expect(frames).toHaveLength(1);
    expect(frames[0].codec).toBe('h265');
    expect(frames[0].nalus.map(nalu => nalu.type)).toEqual([32, 33, 34, 19]);
  });
});
