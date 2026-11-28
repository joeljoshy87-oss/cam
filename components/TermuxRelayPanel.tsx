'use client';

import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Link2,
  Terminal,
} from 'lucide-react';

interface TermuxRelayPanelProps {
  sessionId: string | null;
  readToken: string | null;
  origin: string;
  watcherCount: number;
  httpPullerCount: number;
}

type RecipeTab = 'ffmpeg-rtmp' | 'python-ws' | 'curl-fifo';

export function TermuxRelayPanel({
  sessionId,
  readToken,
  origin,
  watcherCount,
  httpPullerCount,
}: TermuxRelayPanelProps) {
  const [activeTab, setActiveTab] = useState<RecipeTab>('ffmpeg-rtmp');
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const urls = useMemo(() => {
    if (!sessionId || !readToken || !origin) return null;
    const q = encodeURIComponent(readToken);
    const wsOrigin = origin.replace(/^http/, 'ws');
    return {
      watchPage: `${origin}/watch/${sessionId}?token=${q}`,
      watchPath: `/watch/${sessionId}?token=${q}`,
      manifest: `${origin}/api/stream/${sessionId}/manifest.json?token=${q}`,
      wsDual: `${wsOrigin}/ws/watch/${sessionId}?token=${q}&channels=1,2`,
      ch1H264: `${origin}/api/stream/${sessionId}/ch1.h264?token=${q}`,
      ch2H264: `${origin}/api/stream/${sessionId}/ch2.h264?token=${q}`,
      ch1Ts: `${origin}/api/stream/${sessionId}/ch1.ts?token=${q}`,
      ch2Ts: `${origin}/api/stream/${sessionId}/ch2.ts?token=${q}`,
    };
  }, [sessionId, readToken, origin]);

  const scripts = useMemo(() => {
    if (!urls) return { 'ffmpeg-rtmp': '', 'python-ws': '', 'curl-fifo': '' };

    const ffmpegRtmp = `#!/data/data/com.termux/files/usr/bin/bash
# DualLink Studio — Termux Dual-Channel Zero-Transcode Pull + Local RTMP Relay
# Prerequisites: pkg install ffmpeg

CH1_URL="${urls.ch1H264}"
CH2_URL="${urls.ch2H264}"

# Push both channels simultaneously to your local Termux MediaMTX / Nginx-RTMP server
# (Replace 127.0.0.1:1935 with any target RTMP endpoint or local .mkv file)
ffmpeg -fflags nobuffer -flags low_delay -analyzeduration 0 -probesize 32768 \\
  -f h264 -i "$CH1_URL" -c:v copy -f flv "rtmp://127.0.0.1:1935/live/phone_cam" &

ffmpeg -fflags nobuffer -flags low_delay -analyzeduration 0 -probesize 32768 \\
  -f h264 -i "$CH2_URL" -c:v copy -f flv "rtmp://127.0.0.1:1935/live/usb_webcam" &

wait`;

    const pythonWs = `#!/data/data/com.termux/files/usr/bin/env python3
# DualLink Studio — 2026 Single-Socket Multiplexed Binary WebSocket Receiver
# Prerequisites: pip install websockets av numpy
import asyncio, json, struct
import av
import websockets

WS_URL = "${urls.wsDual}"

async def run():
    decoders = {
        1: av.CodecContext.create("h264", "r"),
        2: av.CodecContext.create("h264", "r"),
    }
    synced = {1: False, 2: False}
    counts = {1: 0, 2: 0}

    async with websockets.connect(WS_URL, max_size=8_388_608) as ws:
        print("Connected to DualLink Studio multiplexed stream")
        async for msg in ws:
            if isinstance(msg, str):
                info = json.loads(msg)
                if info.get("type") == "session:state":
                    print("Session ready:", info["snapshot"]["sessionId"])
                continue

            # Unpack 14-byte DualLink header: ch(B), codec(B), flags(B), seq(H), ts_us(Q), fps(B)
            ch_id, codec_mode, flags, seq, ts_us, fps = struct.unpack(">BBBHQB", msg[:14])
            is_keyframe = bool(flags & 0x01)
            payload = msg[14:]

            if codec_mode != 1 or ch_id not in decoders:
                continue
            if not synced[ch_id]:
                if not is_keyframe:
                    continue
                synced[ch_id] = True

            for frame in decoders[ch_id].decode(av.Packet(payload)):
                counts[ch_id] += 1
                # Access zero-copy RGB/BGR NumPy array: frame.to_ndarray(format="bgr24")
                if counts[ch_id] % 30 == 0:
                    print(f"CH-{ch_id} decoded #{counts[ch_id]} ({frame.width}x{frame.height}) seq={seq}")

asyncio.run(run())`;

    const curlFifo = `#!/data/data/com.termux/files/usr/bin/bash
# Ultra-fast raw H.264 Annex-B pull straight into Termux named pipes or recordings
# Manifest JSON: ${urls.manifest}

curl -sN "${urls.ch1H264}" > cam1_phone.h264 &
curl -sN "${urls.ch2H264}" > cam2_usb.h264 &

echo "Capturing both H.264 channels in parallel. Press Ctrl+C to stop."
wait`;

    return {
      'ffmpeg-rtmp': ffmpegRtmp,
      'python-ws': pythonWs,
      'curl-fifo': curlFifo,
    };
  }, [urls]);

  const handleCopy = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((current) => (current === id ? null : current));
      }, 1800);
    } catch {
      // fallback ignored
    }
  };

  const handleDownloadScript = () => {
    const content = scripts[activeTab];
    if (!content) return;
    const filename =
      activeTab === 'python-ws'
        ? 'duallink_termux_receiver.py'
        : activeTab === 'ffmpeg-rtmp'
          ? 'duallink_termux_rtmp.sh'
          : 'duallink_termux_capture.sh';
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <section
      id="termux-relay"
      aria-label="Termux Multichannel Share Links"
      className="bg-[#11161d] border border-white/[0.08] rounded-xl overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-4 px-6 py-4 border-b border-white/[0.08]">
        <div>
          <div className="flex items-center gap-2.5">
            <Terminal className="w-4 h-4 text-amber-400 shrink-0" />
            <h2 className="text-base font-semibold text-slate-100">
              Termux Multichannel Pull & Share Links
            </h2>
          </div>
          <p className="mt-0.5 text-xs text-slate-400">
            Read-only tokenized endpoints for ultra-fast parallel capture of both cameras in Termux, Python, FFmpeg, or the live Watch Room.
          </p>
        </div>

        <div className="flex items-center gap-4 text-xs font-mono tabular-nums text-slate-400">
          <span>
            WebSocket receivers:{' '}
            <strong className="text-slate-100">{watcherCount}</strong>
          </span>
          <span aria-hidden="true">·</span>
          <span>
            HTTP pullers:{' '}
            <strong className="text-slate-100">{httpPullerCount}</strong>
          </span>
          {urls && (
            <Link
              href={urls.watchPath}
              className="inline-flex items-center gap-1.5 px-3.5 min-h-[38px] rounded-lg bg-[#19212c] hover:bg-[#222d3b] border border-white/[0.1] text-xs font-sans font-medium text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              Open Watch Room
              <ExternalLink className="w-3.5 h-3.5" />
            </Link>
          )}
        </div>
      </div>

      {!urls ? (
        <div className="p-8 text-center text-sm text-slate-400">
          Initializing multichannel session endpoints...
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-12 divide-y xl:divide-y-0 xl:divide-x divide-white/[0.08]">
          {/* Left Column: Direct Copyable Share & Stream Endpoints */}
          <div className="xl:col-span-5 p-6 space-y-4">
            <h3 className="text-xs font-semibold text-slate-300">
              Direct Stream Endpoints
            </h3>

            {[
              {
                id: 'watch',
                label: 'Shareable Live Watch Link (WebCodecs Decoder)',
                meta: 'Browser dual-view',
                url: urls.watchPage,
              },
              {
                id: 'ws-dual',
                label: 'Unified Dual-Channel Binary WebSocket',
                meta: 'CH-1 + CH-2 multiplexed · 14B header',
                url: urls.wsDual,
              },
              {
                id: 'ch1-h264',
                label: 'CH-1 Phone Camera · Raw H.264 Annex-B',
                meta: 'Zero container overhead',
                url: urls.ch1H264,
              },
              {
                id: 'ch2-h264',
                label: 'CH-2 USB Webcam · Raw H.264 Annex-B',
                meta: 'Zero container overhead',
                url: urls.ch2H264,
              },
              {
                id: 'ch1-ts',
                label: 'CH-1 Phone Camera · MPEG-TS Zero-Transcode',
                meta: 'OpenCV / mpv / ffplay ready',
                url: urls.ch1Ts,
              },
              {
                id: 'ch2-ts',
                label: 'CH-2 USB Webcam · MPEG-TS Zero-Transcode',
                meta: 'OpenCV / mpv / ffplay ready',
                url: urls.ch2Ts,
              },
              {
                id: 'manifest',
                label: 'Termux Auto-Discovery Manifest (JSON)',
                meta: 'Programmatic pull',
                url: urls.manifest,
              },
            ].map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-3 py-2.5 border-b border-white/[0.06] last:border-b-0"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-xs">
                    <span className="font-medium text-slate-200 truncate">
                      {item.label}
                    </span>
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 text-[11px] text-slate-500">
                    <span>{item.meta}</span>
                  </div>
                  <p className="mt-1 text-xs font-mono text-slate-400 truncate">
                    {item.url}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => handleCopy(item.id, item.url)}
                  className="inline-flex items-center gap-1.5 px-3 min-h-[38px] rounded-lg bg-[#090c10] hover:bg-[#19212c] border border-white/[0.1] text-xs font-medium text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {copiedId === item.id ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Link2 className="w-3.5 h-3.5 text-slate-400" />
                      Copy
                    </>
                  )}
                </button>
              </div>
            ))}
          </div>

          {/* Right Column: Copy-Ready Termux Scripts */}
          <div className="xl:col-span-7 p-6 flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div
                role="tablist"
                aria-label="Termux integration recipes"
                className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#090c10] border border-white/[0.08]"
              >
                {(
                  [
                    { id: 'ffmpeg-rtmp', label: 'FFmpeg Dual RTMP' },
                    { id: 'python-ws', label: 'Python WebSocket (PyAV)' },
                    { id: 'curl-fifo', label: 'Curl Raw H.264' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === tab.id}
                    onClick={() => setActiveTab(tab.id)}
                    className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      activeTab === tab.id
                        ? 'bg-[#1c2532] text-slate-100'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleDownloadScript}
                  className="inline-flex items-center gap-1.5 px-3 min-h-[36px] rounded-lg bg-[#090c10] hover:bg-[#19212c] border border-white/[0.1] text-xs font-medium text-slate-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 text-slate-400" />
                  Save Script
                </button>
                <button
                  type="button"
                  onClick={() => handleCopy('script', scripts[activeTab])}
                  className="inline-flex items-center gap-1.5 px-3.5 min-h-[36px] rounded-lg bg-amber-500 hover:bg-amber-400 text-xs font-semibold text-slate-950 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {copiedId === 'script' ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      Copied Script
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      Copy for Termux
                    </>
                  )}
                </button>
              </div>
            </div>

            <pre className="flex-1 p-4 rounded-lg bg-[#090c10] border border-white/[0.08] text-xs font-mono text-slate-300 overflow-x-auto leading-relaxed">
              <code>{scripts[activeTab]}</code>
            </pre>

            <p className="text-xs text-slate-400 leading-relaxed">
              Because both channels are hardware-encoded to H.264 Annex-B right on your phone via WebCodecs, Termux pulls and relays both streams with{' '}
              <code className="font-mono text-slate-200">-c:v copy</code>—zero CPU re-encoding and sub-200ms transport latency.
            </p>
          </div>
        </div>
      )}
    </section>
  );
}
