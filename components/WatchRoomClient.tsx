'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  Check,
  Columns2,
  Copy,
  Maximize2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import {
  decodeBinaryPacket,
  type ChannelId,
  type SessionSnapshot,
} from '@/lib/protocol';
import {
  AnnexBChannelDecoder,
  type DecoderStats,
} from '@/lib/webcodecs-decoder';

interface WatchRoomClientProps {
  sessionId: string;
  token: string;
}

type LayoutMode = 'split' | 'ch1' | 'ch2';

const EMPTY_DECODER_STATS: DecoderStats = {
  decodedFps: 0,
  width: 0,
  height: 0,
  framesDecoded: 0,
  keyframesDecoded: 0,
  queueSize: 0,
};

export function WatchRoomClient({ sessionId, token }: WatchRoomClientProps) {
  const [layout, setLayout] = useState<LayoutMode>('split');
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [copied, setCopied] = useState(false);
  const [stats, setStats] = useState<Record<ChannelId, DecoderStats>>({
    1: { ...EMPTY_DECODER_STATS },
    2: { ...EMPTY_DECODER_STATS },
  });

  const canvas1Ref = useRef<HTMLCanvasElement | null>(null);
  const canvas2Ref = useRef<HTMLCanvasElement | null>(null);

  const missingCredsError =
    !sessionId || !token
      ? 'Missing session ID or read token in link.'
      : null;

  useEffect(() => {
    if (!sessionId || !token) {
      return;
    }

    let cancelled = false;
    let reconnectTimer: number | null = null;
    let ws: WebSocket | null = null;

    const decoder1 = canvas1Ref.current
      ? new AnnexBChannelDecoder(canvas1Ref.current, {
          onStats: (s) => setStats((prev) => ({ ...prev, 1: s })),
          onError: (e) => setError(e),
        })
      : null;

    const decoder2 = canvas2Ref.current
      ? new AnnexBChannelDecoder(canvas2Ref.current, {
          onStats: (s) => setStats((prev) => ({ ...prev, 2: s })),
          onError: (e) => setError(e),
        })
      : null;

    const connect = () => {
      if (cancelled) return;
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${wsProto}//${window.location.host}/ws/watch/${sessionId}?token=${encodeURIComponent(token)}&channels=1,2`;

      ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';

      ws.onopen = () => {
        if (!cancelled) {
          setError(null);
          setConnected(true);
        }
      };

      ws.onmessage = (event) => {
        if (typeof event.data === 'string') {
          try {
            const msg = JSON.parse(event.data) as {
              type?: string;
              snapshot?: SessionSnapshot;
            };
            if (
              (msg.type === 'session:state' || msg.type === 'telemetry') &&
              msg.snapshot
            ) {
              setSnapshot(msg.snapshot);
            }
          } catch {
            // ignore
          }
          return;
        }

        if (event.data instanceof ArrayBuffer) {
          const parsed = decodeBinaryPacket(new Uint8Array(event.data));
          if (!parsed || parsed.codecMode !== 1) return;

          if (parsed.channelId === 1) {
            decoder1?.feedPacket(
              parsed.payload,
              parsed.isKeyframe,
              parsed.timestampUs,
            );
          } else if (parsed.channelId === 2) {
            decoder2?.feedPacket(
              parsed.payload,
              parsed.isKeyframe,
              parsed.timestampUs,
            );
          }
        }
      };

      ws.onclose = (ev) => {
        if (cancelled) return;
        setConnected(false);
        if (ev.code === 1006 || ev.code === 4001) {
          reconnectTimer = window.setTimeout(connect, 1800);
        } else {
          reconnectTimer = window.setTimeout(connect, 2500);
        }
      };

      ws.onerror = () => {
        // handled on close
      };
    };

    connect();

    return () => {
      cancelled = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      try {
        ws?.close();
      } catch {
        // ignore
      }
      decoder1?.destroy();
      decoder2?.destroy();
    };
  }, [sessionId, token]);

  const handleCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  return (
    <div className="min-h-screen bg-[#090c10] text-slate-100 flex flex-col">
      {/* Top Bar Contract: 3 zones */}
      <header className="sticky top-0 z-30 bg-[#090c10]/95 backdrop-blur border-b border-white/[0.08]">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-8">
          <Link
            href="/"
            className="text-base font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
          >
            DualLink Studio
          </Link>

          <nav
            aria-label="Watch room controls"
            className="hidden sm:flex items-center gap-6 text-sm font-medium text-slate-400"
          >
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Broadcaster Deck
            </Link>
            <button
              type="button"
              onClick={() => setLayout('split')}
              className={`hover:text-slate-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                layout === 'split' ? 'text-slate-100' : ''
              }`}
            >
              Dual Split
            </button>
            <button
              type="button"
              onClick={() => setLayout('ch1')}
              className={`hover:text-slate-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                layout === 'ch1' ? 'text-slate-100' : ''
              }`}
            >
              Channel 1
            </button>
            <button
              type="button"
              onClick={() => setLayout('ch2')}
              className={`hover:text-slate-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                layout === 'ch2' ? 'text-slate-100' : ''
              }`}
            >
              Channel 2
            </button>
          </nav>

          <button
            type="button"
            onClick={handleCopyLink}
            className="inline-flex items-center gap-2 px-4 min-h-[38px] rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="w-3.5 h-3.5" />
                Copied Share Link
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                Copy Watch Link
              </>
            )}
          </button>
        </div>
      </header>

      <main className="flex-1 max-w-[1440px] w-full mx-auto px-4 sm:px-6 py-6 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-white/[0.08]">
          <div>
            <h1 className="text-xl font-bold tracking-tight text-slate-100">
              Live Multichannel Receiver
            </h1>
            <p className="mt-0.5 text-xs font-mono tabular-nums text-slate-400">
              Session {sessionId} · WebCodecs Hardware H.264 Decoder
            </p>
          </div>

          <div className="flex items-center gap-4 text-xs font-mono tabular-nums">
            <div className="flex items-center gap-1.5">
              {connected ? (
                <>
                  <Wifi className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="text-emerald-400">Connected</span>
                </>
              ) : (
                <>
                  <WifiOff className="w-3.5 h-3.5 text-amber-400" />
                  <span className="text-amber-400">Reconnecting...</span>
                </>
              )}
            </div>

            <div className="flex sm:hidden items-center gap-1 p-1 bg-[#11161d] border border-white/[0.08] rounded-lg">
              <button
                type="button"
                onClick={() => setLayout('split')}
                className={`p-1.5 rounded ${layout === 'split' ? 'bg-amber-500 text-slate-950' : 'text-slate-400'}`}
                aria-label="Split view"
              >
                <Columns2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setLayout(layout === 'ch1' ? 'ch2' : 'ch1')}
                className={`p-1.5 rounded ${layout !== 'split' ? 'bg-amber-500 text-slate-950' : 'text-slate-400'}`}
                aria-label="Single view"
              >
                <Maximize2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        {(missingCredsError || error) && (
          <div
            role="alert"
            className="px-4 py-3 rounded-lg bg-red-950/50 border border-red-500/30 text-sm text-red-200"
          >
            {missingCredsError || error}
          </div>
        )}

        <div
          className={`grid gap-6 ${
            layout === 'split' ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'
          }`}
        >
          {([1, 2] as const).map((chId) => {
            const hidden =
              (layout === 'ch1' && chId === 2) ||
              (layout === 'ch2' && chId === 1);
            const chInfo = snapshot?.channels[chId];
            const dec = stats[chId];
            const hasFrames = dec.framesDecoded > 0;

            return (
              <section
                key={chId}
                className={`${hidden ? 'hidden' : 'flex'} flex-col bg-[#11161d] border border-white/[0.08] rounded-xl overflow-hidden`}
              >
                <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold text-slate-100 truncate">
                      CH-{chId} ·{' '}
                      {chInfo?.label ||
                        (chId === 1 ? 'Phone Camera' : 'USB Webcam')}
                    </h2>
                  </div>
                  <div className="text-xs font-mono tabular-nums text-slate-400 whitespace-nowrap shrink-0">
                    {chInfo?.active ? (
                      <span className="text-emerald-400">
                        Live · {dec.decodedFps} fps · {chInfo.bitrateKbps} kbps
                      </span>
                    ) : (
                      <span>Waiting for publisher</span>
                    )}
                  </div>
                </div>

                <div className="relative aspect-video w-full bg-[#06080b]">
                  <canvas
                    ref={chId === 1 ? canvas1Ref : canvas2Ref}
                    className="w-full h-full object-contain"
                  />
                  {!hasFrames && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center">
                      <p className="text-sm font-medium text-slate-300">
                        {chInfo?.active
                          ? 'Syncing H.264 IDR keyframe...'
                          : `Channel ${chId} is in standby`}
                      </p>
                      <p className="mt-1 text-xs text-slate-500">
                        Start CH-{chId} on the Broadcaster Deck to view live video here.
                      </p>
                    </div>
                  )}

                  {hasFrames && (
                    <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/35 to-transparent px-4 py-2.5 flex items-center justify-between text-xs font-mono tabular-nums text-slate-200">
                      <span>
                        {dec.width}×{dec.height} · {dec.decodedFps} fps decoded
                      </span>
                      <span>
                        {dec.framesDecoded.toLocaleString()} frames ·{' '}
                        {dec.keyframesDecoded} IDR
                      </span>
                    </div>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      </main>
    </div>
  );
}
