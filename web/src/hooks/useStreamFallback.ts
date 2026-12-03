import { useEffect, useMemo, useState } from 'react';
import type { MediaStreamStatus } from '@/hooks/useMediaStatus';

/** Pick the best H.264 stream to fall back to when HEVC can't be decoded. */
export function findH264Fallback(
  streams: MediaStreamStatus[],
  activeStream: string
): MediaStreamStatus | null {
  const isH264 = (s: MediaStreamStatus) => s.has_encoder && (s.codec ?? 'h264').toLowerCase() === 'h264';
  const STREAM_ORDER = ['main', 'sub', 'third'];
  return (
    streams.find(s => s.stream_id === activeStream && isH264(s))
    || streams.find(s => isH264(s))
    || STREAM_ORDER
      .map(id => streams.find(s => s.stream_id === id))
      .find((s): s is MediaStreamStatus => !!s && isH264(s))
    || null
  );
}

export type CodecNotice =
  | 'hevc_unsupported_fallback'
  | 'hevc_unsupported_no_h264'
  | null;

export interface UseStreamFallbackArgs {
  streams: MediaStreamStatus[];
  activeStream: string;
}

export interface UseStreamFallbackResult {
  effectiveStreamId: string;
  effectiveStreamInfo: MediaStreamStatus | undefined;
  codecNotice: CodecNotice;
}

/**
 * Shared codec-fallback logic for the live `Player` on the media page and the
 * devices Overlay tab.
 *
 * Under the CT player engine we always try the selected stream first — when
 * the browser lacks hardware H.265 support the engine software-decodes via
 * its WASM fallback instead of failing outright. Only when the player has
 * exhausted its options (window `wv_error` with `detail.type ===
 * 'codec_mismatch'`) do we reactively switch to an H.264 stream.
 *
 * Resets the reactive fallback whenever the user switches streams.
 */
export function useStreamFallback({
  streams,
  activeStream,
}: UseStreamFallbackArgs): UseStreamFallbackResult {
  // A terminal failure belongs to the exact stream/codec that CT tried.
  const [failure, setFailure] = useState<{
    streamId: string;
    codec: string | undefined;
    fallbackId: string | null;
  } | null>(null);

  const selectedCodec = streams.find(s => s.stream_id === activeStream)?.codec;

  // activeStream stays as the user's selection; effectiveStreamId is what we
  // actually feed to the player.
  const { effectiveStreamId, effectiveStreamInfo, codecNotice } = useMemo(() => {
    const selected = streams.find(s => s.stream_id === activeStream);

    // Ignore the old codec failure in the first render after a stream/codec
    // change, before the reset effect runs, to avoid briefly reconnecting the
    // previous fallback during an encoder rebuild.
    const currentFailure = failure?.streamId === activeStream
      && failure.codec === selectedCodec;
    if (currentFailure && failure.fallbackId) {
      const fb = streams.find(s => s.stream_id === failure.fallbackId);
      return {
        effectiveStreamId: failure.fallbackId,
        effectiveStreamInfo: fb,
        codecNotice: 'hevc_unsupported_fallback' as CodecNotice,
      };
    }
    if (currentFailure) {
      return {
        effectiveStreamId: activeStream,
        effectiveStreamInfo: selected,
        codecNotice: 'hevc_unsupported_no_h264' as CodecNotice,
      };
    }

    return {
      effectiveStreamId: activeStream,
      effectiveStreamInfo: selected,
      codecNotice: null,
    };
  }, [activeStream, streams, selectedCodec, failure]);

  // A codec reconfiguration should retry the selected stream, just like a
  // stream switch, instead of leaving the old codec failure latched forever.
  useEffect(() => {
    setFailure(null);
  }, [activeStream, selectedCodec]);

  // Reactive safety net: if the engine exhausts its fallback chain and fires
  // codec_mismatch, fall back to an H.264 stream.
  useEffect(() => {
    const onWvError = (e: Event) => {
      const { detail } = e as CustomEvent<{ type?: string }>;
      if (detail?.type !== 'codec_mismatch') return;
      const fb = findH264Fallback(streams, activeStream);
      setFailure({
        streamId: activeStream,
        codec: selectedCodec,
        fallbackId: fb?.stream_id ?? null,
      });
    };
    window.addEventListener('wv_error', onWvError);
    return () => window.removeEventListener('wv_error', onWvError);
  }, [streams, activeStream, selectedCodec]);

  return { effectiveStreamId, effectiveStreamInfo, codecNotice };
}
