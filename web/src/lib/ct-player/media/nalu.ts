/**
 * NALU tool: scanning, codec sniffing, key frame determination, AnnexB↔AVCC conversion.
 * The entire library only scans the start code here (P1: parse once and reuse everywhere).
 */

import type { EncodedFrame, VideoCodec } from '../shared/types';

export const H264_NAL_TYPE = {
  SLICE: 1,
  IDR: 5,
  SEI: 6,
  SPS: 7,
  PPS: 8,
  AUD: 9,
} as const;

export const HEVC_NAL_TYPE = {
  VPS: 32,
  SPS: 33,
  PPS: 34,
  IDR_W_RADL: 19,
  IDR_N_LP: 20,
} as const;

/** HEVC IRAP (BLA/IDR/CRA, 16..23) are all considered random access points. */
export function isHevcRap(type: number): boolean {
  return type >= 16 && type <= 23;
}

export function isH264Vcl(type: number): boolean {
  return type >= 1 && type <= 5;
}

export function isHevcVcl(type: number): boolean {
  return (type >= 0 && type <= 9) || (type >= 16 && type <= 21);
}

/** Scan result: a piece of NALU positioning information (compatible with 3/4-byte start code). */
export interface ScannedNalu {
  /** Start code first byte offset */
  start: number;
  /** Start code length (3 or 4) */
  codeLen: number;
  /** NALU header byte offset (excluding start code) */
  header: number;
  /** The payload length until the next start code (or buffer tail) */
  payloadLen: number;
  /** h264: header&0x1f; needs to be interpreted in conjunction with the codec context */
  rawHeader: number;
  /** Whether the end of the buffer is received completely (true=truncated) */
  partial: boolean;
}

function findStartCode(data: Uint8Array, from: number): { pos: number; codeLen: number } | null {
  for (let i = from; i + 3 <= data.length; i++) {
    // Judge 4 bytes first: 00 00 00 01 will be falsely reported at i+1 under 3-byte detection.
    if (i + 4 <= data.length && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
      return { pos: i, codeLen: 4 };
    }
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      return { pos: i, codeLen: 3 };
    }
  }
  return null;
}

/**
 * Scan all NALUs in the AnnexB buffer (compatible with 3/4 byte start codes).
 * If the last line is not defined by subsequent start codes, mark partial=true (may be truncated by transmission),
 * It is up to the caller to keep the splice or process it as complete.
 */
export function scanAnnexBNalus(data: Uint8Array): ScannedNalu[] {
  const out: ScannedNalu[] = [];
  let cur = findStartCode(data, 0);
  while (cur) {
    const header = cur.pos + cur.codeLen;
    const next = findStartCode(data, header);
    let end = data.length;
    let partial = true;
    if (next) {
      end = next.pos;
      // Consecutive zeros in front of the start code belong to the start code leader (valid RBSP does not end with 00 00)
      while (end > header && data[end - 1] === 0) end--;
      partial = false;
    }
    out.push({
      start: cur.pos,
      codeLen: cur.codeLen,
      header,
      payloadLen: Math.max(0, end - header),
      rawHeader: data[header] ?? 0,
      partial,
    });
    cur = next;
  }
  return out;
}

/**
 * Codec hint for a single NALU header (ported from base project sniffCodecIfUnknown).
 * SPS/PPS/VPS byte characteristics are clear; slice NALU is ambiguous, return null and the upper layer inherits the known state.
 */
export function nalCodecHint(rawHeader: number): VideoCodec | null {
  if (rawHeader & 0x80) return null; // forbidden_zero_bit must be 0
  const h264t = rawHeader & 0x1f;
  const h264Ref = (rawHeader >> 5) & 0x3;
  const hevcT = (rawHeader >> 1) & 0x3f;
  // h264 parameter set: type 7/8 and ref_idc>0. The header byte is not necessarily 0x67/0x68——
  // The measured device (WSFS protocol) sends 0x27/0x28 (ref_idc=1), which must be determined according to type semantics.
  //The lower 5 bits of h265 parameter set header byte 0x40/0x42/0x44 are 0/2/4, which does not conflict with type 7/8.
  if (h264Ref > 0 && (h264t === 7 || h264t === 8)) return 'h264';
  if (hevcT >= 32 && hevcT <= 34) {
    // 6-bit alignment features are stronger than 5-bit ambiguity (h265 parameter set is determined first)
    if (rawHeader === 0x40 || rawHeader === 0x42 || rawHeader === 0x44) return 'h265';
    if (h264t >= 1 && h264t <= 5) return null; // Slicing: ambiguity, handed over to continuity
    if (h264t === 0) return 'h265';
  }
  return null;
}

/**
 * AVCC single NAL judgment: the big-endian length of the first 4 bytes is exactly equal to the remaining load (agreed in the same agreement of the base project).
 */
export function isSingleAvccNalu(data: Uint8Array): boolean {
  if (data.length < 5) return false;
  const first =
    ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
  return first > 0 && first + 4 === data.length;
}

/** AnnexB frame → AVCC byte stream (4-byte length prefix). Based on nalus index, no more scanning. */
export function frameToAvcc(frame: EncodedFrame, filter?: (type: number) => boolean): Uint8Array {
  const selected: number[] = [];
  let total = 0;
  for (let i = 0; i < frame.nalus.length; i++) {
    const n = frame.nalus[i];
    const payloadLen = n.size - 4;
    if (payloadLen <= 0) continue;
    if (filter && !filter(n.type)) continue;
    selected.push(i);
    total += 4 + payloadLen;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const i of selected) {
    const n = frame.nalus[i];
    const payloadLen = n.size - 4;
    out[off] = (payloadLen >>> 24) & 0xff;
    out[off + 1] = (payloadLen >>> 16) & 0xff;
    out[off + 2] = (payloadLen >>> 8) & 0xff;
    out[off + 3] = payloadLen & 0xff;
    out.set(frame.data.subarray(n.offset + 4, n.offset + 4 + payloadLen), off + 4);
    off += 4 + payloadLen;
  }
  return out;
}

/** Get a copy of the payload (excluding start code) of the i-th NALU. */
export function naluPayload(frame: EncodedFrame, i: number): Uint8Array {
  const n = frame.nalus[i];
  if (!n) return new Uint8Array(0);
  return new Uint8Array(frame.data.subarray(n.offset + 4, n.offset + n.size));
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
