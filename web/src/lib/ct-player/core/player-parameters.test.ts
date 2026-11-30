import { describe, expect, it, vi } from 'vitest';
import { CTPlayer } from './player';
import { concatAll, h264Nal, h265Nal } from '../testing/nal-fixtures';
import type { EncodedFrame } from '../shared/types';

function buildFrame(codec: 'h264' | 'h265', types: number[]): EncodedFrame {
  const units = types.map(type => codec === 'h264' ? h264Nal(type) : h265Nal(type));
  let offset = 0;
  const nalus = units.map((unit, i) => {
    const result = { type: types[i], offset, size: unit.length };
    offset += unit.length;
    return result;
  });
  return { codec, data: concatAll(...units), nalus, keyframe: true, seq: 1 };
}

function setup() {
  const player = new CTPlayer();
  const submit = vi.fn();
  const internal = player as unknown as {
    pipeline: { submit: typeof submit };
    pipelineNeedsParameters: boolean;
    parameterSets: Map<number, Uint8Array>;
    submitFrame: (frame: EncodedFrame) => void;
  };
  internal.pipeline = { submit };
  internal.pipelineNeedsParameters = true;
  return { internal, submit };
}

describe('decoder parameter-set seeding', () => {
  it('places the current SPS before a cached PPS when rebuilding H.264', () => {
    const { internal, submit } = setup();
    const frame = buildFrame('h264', [7, 5]);
    internal.parameterSets.set(7, h264Nal(7, [0x44]));
    internal.parameterSets.set(8, h264Nal(8));
    internal.submitFrame(frame);
    const sent = submit.mock.calls[0][0] as EncodedFrame;
    expect(sent.nalus.map(n => n.type)).toEqual([7, 8, 7, 5]);
    expect(sent.data.subarray(0, frame.nalus[0].size)).toEqual(frame.data.subarray(0, frame.nalus[0].size));
    expect(internal.pipelineNeedsParameters).toBe(false);
  });

  it('seeds H.265 parameter sets in dependency order', () => {
    const { internal, submit } = setup();
    internal.parameterSets.set(32, h265Nal(32));
    internal.parameterSets.set(34, h265Nal(34));
    internal.submitFrame(buildFrame('h265', [33, 19]));
    expect((submit.mock.calls[0][0] as EncodedFrame).nalus.map(n => n.type)).toEqual([32, 33, 34, 33, 19]);
  });

  it('preserves a leading access-unit delimiter before the ordered prefix', () => {
    const { internal, submit } = setup();
    internal.parameterSets.set(8, h264Nal(8));
    internal.submitFrame(buildFrame('h264', [9, 7, 5]));
    const sent = submit.mock.calls[0][0] as EncodedFrame;
    expect(sent.nalus.map(n => n.type)).toEqual([9, 7, 8, 7, 5]);
    for (const nalu of sent.nalus) expect(sent.data[nalu.offset + 4] & 0x1f).toBe(nalu.type);
  });

  it('leaves the original frame intact and retries when a needed set is unavailable', () => {
    const { internal, submit } = setup();
    const frame = buildFrame('h264', [7, 5]);
    internal.submitFrame(frame);
    expect(submit).toHaveBeenCalledWith(frame);
    expect(internal.pipelineNeedsParameters).toBe(true);
  });
});
