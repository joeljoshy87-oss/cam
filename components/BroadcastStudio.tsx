'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  Play,
  RefreshCw,
  Square,
  Usb,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { ChannelId, SessionSnapshot } from '@/lib/protocol';
import {
  createSyntheticTestStream,
  startChannelEncoder,
  type ChannelPipelineController,
} from '@/lib/webcodecs-encoder';
import {
  ChannelMonitorCard,
  type CameraDeviceOption,
  type ChannelLocalConfig,
  type ChannelRtmpForm,
} from '@/components/ChannelMonitorCard';
import { TermuxRelayPanel } from '@/components/TermuxRelayPanel';

interface SessionCredentials {
  sessionId: string;
  ingestToken: string;
  readToken: string;
}

const RES_DIMENSIONS: Record<
  ChannelLocalConfig['resolution'],
  { width: number; height: number }
> = {
  '480p': { width: 854, height: 480 },
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 },
};

const USB_REGEX =
  /usb|uvc|webcam|logitech|brio|c920|c922|elgato|capture|hdmi|external|otg|video\s*[2-9]/i;

function classifyCameraDevices(
  rawDevices: MediaDeviceInfo[],
): CameraDeviceOption[] {
  return rawDevices
    .filter((d) => d.kind === 'videoinput')
    .map((d, index) => {
      const label = d.label || `Camera ${index + 1}`;
      return {
        deviceId: d.deviceId,
        label,
        isLikelyUsb: USB_REGEX.test(label),
      };
    });
}

const DEFAULT_STATS = {
  encodedFps: 0,
  bitrateKbps: 0,
  droppedFrames: 0,
  queueSize: 0,
};

export function BroadcastStudio() {
  const [origin, setOrigin] = useState('');
  const [webCodecsReady, setWebCodecsReady] = useState<boolean | null>(null);
  const [session, setSession] = useState<SessionCredentials | null>(null);
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);

  const [devices, setDevices] = useState<CameraDeviceOption[]>([]);
  const [usbHotplugNotice, setUsbHotplugNotice] = useState<string | null>(null);

  const [configs, setConfigs] = useState<Record<ChannelId, ChannelLocalConfig>>({
    1: {
      deviceId: '',
      useTestSignal: false,
      resolution: '720p',
      fps: 30,
      bitrateKbps: 2500,
    },
    2: {
      deviceId: '',
      useTestSignal: false,
      resolution: '720p',
      fps: 30,
      bitrateKbps: 2500,
    },
  });

  const [streaming, setStreaming] = useState<Record<ChannelId, boolean>>({
    1: false,
    2: false,
  });
  const [starting, setStarting] = useState<Record<ChannelId, boolean>>({
    1: false,
    2: false,
  });
  const [pipelineModes, setPipelineModes] = useState<
    Record<ChannelId, string | null>
  >({ 1: null, 2: null });
  const [localErrors, setLocalErrors] = useState<
    Record<ChannelId, string | null>
  >({ 1: null, 2: null });
  const [localStats, setLocalStats] = useState<
    Record<ChannelId, typeof DEFAULT_STATS>
  >({
    1: { ...DEFAULT_STATS },
    2: { ...DEFAULT_STATS },
  });

  const [rtmpForms, setRtmpForms] = useState<Record<ChannelId, ChannelRtmpForm>>(
    {
      1: { rtmpUrl: '', streamKey: '', injectSilentAudio: true },
      2: { rtmpUrl: '', streamKey: '', injectSilentAudio: true },
    },
  );
  const [rtmpBusy, setRtmpBusy] = useState<Record<ChannelId, boolean>>({
    1: false,
    2: false,
  });
  const [rtmpErrors, setRtmpErrors] = useState<Record<ChannelId, string | null>>(
    { 1: null, 2: null },
  );

  // Refs for hardware media, encoders, and persistent binary WebSocket
  const videoRef1 = useRef<HTMLVideoElement | null>(null);
  const videoRef2 = useRef<HTMLVideoElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const streamsRef = useRef<Record<ChannelId, MediaStream | null>>({
    1: null,
    2: null,
  });
  const syntheticStopRef = useRef<Record<ChannelId, (() => void) | null>>({
    1: null,
    2: null,
  });
  const encodersRef = useRef<
    Record<ChannelId, ChannelPipelineController | null>
  >({ 1: null, 2: null });

  // Detect browser capabilities & origin on mount
  useEffect(() => {
    setOrigin(window.location.origin);
    setWebCodecsReady(typeof VideoEncoder !== 'undefined');
  }, []);

  // Create a live server-authoritative session on mount
  const createNewSession = useCallback(async () => {
    setSessionError(null);
    try {
      const res = await fetch('/api/sessions', { method: 'POST' });
      if (!res.ok) {
        throw new Error(`Session API returned ${res.status}`);
      }
      const data = (await res.json()) as SessionCredentials & {
        snapshot: SessionSnapshot;
      };
      setSession({
        sessionId: data.sessionId,
        ingestToken: data.ingestToken,
        readToken: data.readToken,
      });
      setSnapshot(data.snapshot);
    } catch (err) {
      setSessionError(
        err instanceof Error
          ? err.message
          : 'Failed to create streaming session.',
      );
    }
  }, []);

  useEffect(() => {
    void createNewSession();
  }, [createNewSession]);

  // Enumerate cameras & listen for USB OTG hot-plug events
  const refreshDevices = useCallback(async (requestPermissionFirst = false) => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.enumerateDevices
    ) {
      return;
    }

    try {
      if (requestPermissionFirst && navigator.mediaDevices.getUserMedia) {
        try {
          const tempStream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: false,
          });
          tempStream.getTracks().forEach((t) => t.stop());
        } catch {
          // User may have denied or has no camera; continue enumerating
        }
      }

      const raw = await navigator.mediaDevices.enumerateDevices();
      const classified = classifyCameraDevices(raw);
      setDevices(classified);

      // Smart default pairing: built-in phone camera -> CH-1, external USB -> CH-2
      setConfigs((prev) => {
        const next = { ...prev };
        const builtIn =
          classified.find((d) => !d.isLikelyUsb) ?? classified[0];
        const usbCam =
          classified.find((d) => d.isLikelyUsb) ??
          classified.find((d) => builtIn && d.deviceId !== builtIn.deviceId) ??
          classified[0];

        if (!next[1].deviceId && builtIn) {
          next[1] = { ...next[1], deviceId: builtIn.deviceId };
        }
        if (!next[2].deviceId && usbCam) {
          next[2] = { ...next[2], deviceId: usbCam.deviceId };
        }
        return next;
      });
    } catch {
      // ignore enumeration errors
    }
  }, []);

  useEffect(() => {
    void refreshDevices(false);
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;

    const handleDeviceChange = () => {
      setUsbHotplugNotice('USB / camera hardware change detected — list refreshed.');
      void refreshDevices(false);
      window.setTimeout(() => setUsbHotplugNotice(null), 4000);
    };

    md.addEventListener('devicechange', handleDeviceChange);
    return () => {
      md.removeEventListener('devicechange', handleDeviceChange);
    };
  }, [refreshDevices]);

  // Maintain persistent multiplexed binary ingest WebSocket with auto-reconnect & RTT ping
  const sessionId = session?.sessionId ?? null;
  const ingestToken = session?.ingestToken ?? null;

  useEffect(() => {
    if (!sessionId || !ingestToken) return;

    let cancelled = false;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (cancelled) return;
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProto}//${window.location.host}/ws/ingest/${sessionId}?token=${encodeURIComponent(ingestToken)}`;

      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) return;
        attempt = 0;
        setWsConnected(true);
        ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));

        pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
          }
        }, 3000);
      };

      ws.onmessage = (event) => {
        if (typeof event.data !== 'string') return;
        try {
          const msg = JSON.parse(event.data) as {
            type?: string;
            ts?: number;
            snapshot?: SessionSnapshot;
          };
          if (msg.type === 'pong' && typeof msg.ts === 'number') {
            setRttMs(Math.max(1, Date.now() - msg.ts));
          } else if (msg.type === 'telemetry' && msg.snapshot) {
            setSnapshot(msg.snapshot);
          }
        } catch {
          // ignore
        }
      };

      ws.onclose = () => {
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        setWsConnected(false);
        setRttMs(null);

        if (!cancelled) {
          attempt += 1;
          const delay = Math.min(5000, 600 * Math.pow(1.6, attempt));
          reconnectTimer = window.setTimeout(connect, delay);
        }
      };

      ws.onerror = () => {
        // handled by close
      };
    };

    connect();

    return () => {
      cancelled = true;
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          // ignore
        }
        wsRef.current = null;
      }
    };
  }, [sessionId, ingestToken]);

  // Stop a single channel cleanly
  const stopChannel = useCallback(async (channelId: ChannelId) => {
    const encoder = encodersRef.current[channelId];
    encodersRef.current[channelId] = null;
    if (encoder) {
      await encoder.stop();
    }

    const stopSynth = syntheticStopRef.current[channelId];
    syntheticStopRef.current[channelId] = null;
    if (stopSynth) {
      stopSynth();
    }

    const stream = streamsRef.current[channelId];
    streamsRef.current[channelId] = null;
    if (stream) {
      stream.getTracks().forEach((track) => track.stop());
    }

    const videoEl = channelId === 1 ? videoRef1.current : videoRef2.current;
    if (videoEl) {
      videoEl.srcObject = null;
    }

    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({ type: 'channel:stop', channelId }),
      );
    }

    setStreaming((prev) => ({ ...prev, [channelId]: false }));
    setPipelineModes((prev) => ({ ...prev, [channelId]: null }));
    setLocalStats((prev) => ({ ...prev, [channelId]: { ...DEFAULT_STATS } }));
  }, []);

  // Ensure hardware tracks are released on unmount
  useEffect(() => {
    return () => {
      void stopChannel(1);
      void stopChannel(2);
    };
  }, [stopChannel]);

  // Start a single channel (real camera or hardware test signal)
  const startChannel = useCallback(
    async (channelId: ChannelId) => {
      setLocalErrors((prev) => ({ ...prev, [channelId]: null }));
      setStarting((prev) => ({ ...prev, [channelId]: true }));

      try {
        await stopChannel(channelId);
        const cfg = configs[channelId];
        const dims = RES_DIMENSIONS[cfg.resolution];

        let mediaStream: MediaStream;
        if (cfg.useTestSignal) {
          const synth = createSyntheticTestStream(
            channelId,
            dims.width,
            dims.height,
            cfg.fps,
          );
          mediaStream = synth.stream;
          syntheticStopRef.current[channelId] = synth.stop;
        } else {
          if (!navigator.mediaDevices?.getUserMedia) {
            throw new Error(
              'Camera capture is unavailable in this browser context. Enable Test Signal or open over HTTPS.',
            );
          }

          const videoConstraints: MediaTrackConstraints = {
            width: { ideal: dims.width },
            height: { ideal: dims.height },
            frameRate: { ideal: cfg.fps },
            ...(cfg.deviceId
              ? { deviceId: { exact: cfg.deviceId } }
              : channelId === 1
                ? { facingMode: { ideal: 'environment' } }
                : {}),
          };

          try {
            mediaStream = await navigator.mediaDevices.getUserMedia({
              video: videoConstraints,
              audio: false,
            });
          } catch (camErr) {
            // If exact deviceId failed (e.g., USB webcam unplugged or dual-cam contention), retry with softer constraints
            if (cfg.deviceId) {
              mediaStream = await navigator.mediaDevices.getUserMedia({
                video: {
                  deviceId: { ideal: cfg.deviceId },
                  width: { ideal: dims.width },
                  height: { ideal: dims.height },
                  frameRate: { ideal: cfg.fps },
                },
                audio: false,
              });
            } else {
              throw camErr;
            }
          }

          // After permission grant, re-enumerate so human-readable USB UVC device names populate
          void refreshDevices(false);
        }

        streamsRef.current[channelId] = mediaStream;
        const videoEl = channelId === 1 ? videoRef1.current : videoRef2.current;
        if (videoEl) {
          videoEl.srcObject = mediaStream;
          await videoEl.play().catch(() => {
            // autoplay muted usually succeeds immediately
          });
        }

        const controller = await startChannelEncoder(
          mediaStream,
          videoEl,
          {
            channelId,
            width: dims.width,
            height: dims.height,
            fps: cfg.fps,
            bitrateBps: cfg.bitrateKbps * 1000,
            keyframeIntervalSec: 1.5,
          },
          {
            onCodecReady: (info) => {
              setPipelineModes((prev) => ({
                ...prev,
                [channelId]: info.codecLabel,
              }));
              if (wsRef.current?.readyState === WebSocket.OPEN) {
                wsRef.current.send(
                  JSON.stringify({
                    type: 'channel:meta',
                    channelId,
                    label:
                      channelId === 1
                        ? cfg.useTestSignal
                          ? 'Phone Cam (Test Signal)'
                          : 'Phone Camera'
                        : cfg.useTestSignal
                          ? 'USB Webcam (Test Signal)'
                          : 'USB Webcam',
                    codecMode: info.codecMode,
                    codecLabel: info.codecLabel,
                    width: info.width,
                    height: info.height,
                    fps: info.fps,
                  }),
                );
              }
            },
            onPacket: (packet) => {
              const ws = wsRef.current;
              if (!ws || ws.readyState !== WebSocket.OPEN) return;
              // Guard upload buffer so weak mobile uplink stays real-time instead of building lag
              if (ws.bufferedAmount > 2 * 1024 * 1024) {
                const isKey = (packet[2] & 0x01) !== 0;
                if (!isKey) return;
              }
              ws.send(packet);
            },
            onStats: (st) => {
              setLocalStats((prev) => ({ ...prev, [channelId]: st }));
            },
            onError: (msg) => {
              setLocalErrors((prev) => ({ ...prev, [channelId]: msg }));
            },
          },
        );

        encodersRef.current[channelId] = controller;
        setStreaming((prev) => ({ ...prev, [channelId]: true }));
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : 'Unable to open camera hardware. Try enabling Test Signal or lowering resolution.';
        setLocalErrors((prev) => ({
          ...prev,
          [channelId]:
            message.includes('NotAllowedError') ||
            message.includes('Permission')
              ? 'Camera permission denied. Allow camera access or switch to Test Signal.'
              : message.includes('NotReadableError') ||
                  message.includes('in use')
                ? 'Camera hardware is busy or USB bandwidth saturated. Lower CH-2 resolution to 480p or pick a different device.'
                : message,
        }));
        await stopChannel(channelId);
      } finally {
        setStarting((prev) => ({ ...prev, [channelId]: false }));
      }
    },
    [configs, refreshDevices, stopChannel],
  );

  // Start or stop both channels together
  const anyLive = streaming[1] || streaming[2];
  const handleToggleAll = async () => {
    if (anyLive) {
      await Promise.all([stopChannel(1), stopChannel(2)]);
    } else {
      await startChannel(1);
      await startChannel(2);
    }
  };

  // Start / stop independent RTMP relay on server
  const handleRtmpAction = async (
    channelId: ChannelId,
    action: 'start' | 'stop',
  ) => {
    if (!session) return;
    setRtmpErrors((prev) => ({ ...prev, [channelId]: null }));
    setRtmpBusy((prev) => ({ ...prev, [channelId]: true }));

    try {
      const form = rtmpForms[channelId];
      const res = await fetch(`/api/sessions/${session.sessionId}/rtmp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.ingestToken}`,
        },
        body: JSON.stringify({
          channelId,
          action,
          rtmpUrl: form.rtmpUrl,
          streamKey: form.streamKey,
          injectSilentAudio: form.injectSilentAudio,
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        snapshot?: SessionSnapshot;
      };
      if (!res.ok) {
        throw new Error(data.error || `RTMP request failed (${res.status})`);
      }
      if (data.snapshot) {
        setSnapshot(data.snapshot);
      }
      // Emit immediate keyframe so FFmpeg RTMP relay locks onto H.264 stream instantly
      if (action === 'start') {
        encodersRef.current[channelId]?.requestKeyframe();
      }
    } catch (err) {
      setRtmpErrors((prev) => ({
        ...prev,
        [channelId]:
          err instanceof Error ? err.message : 'Unable to update RTMP relay.',
      }));
    } finally {
      setRtmpBusy((prev) => ({ ...prev, [channelId]: false }));
    }
  };

  const watchHref =
    session && origin
      ? `/watch/${session.sessionId}?token=${encodeURIComponent(session.readToken)}`
      : '#termux-relay';

  return (
    <div className="min-h-screen bg-[#090c10] text-slate-100 flex flex-col">
      {/* Top Bar Contract: Strictly 3 zones separated by gap-8 */}
      <header className="sticky top-0 z-30 bg-[#090c10]/95 backdrop-blur border-b border-white/[0.08]">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-8">
          {/* Zone 1: Single-element brand wordmark */}
          <a
            href="#broadcast-deck"
            className="text-base font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
          >
            DualLink Studio
          </a>

          {/* Zone 2: Concise single-line navigation links */}
          <nav
            aria-label="Primary"
            className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-400"
          >
            <a
              href="#broadcast-deck"
              className="hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              Broadcast Deck
            </a>
            <a
              href="#dual-monitors"
              className="hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              RTMP Routing
            </a>
            <a
              href="#termux-relay"
              className="hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              Termux Relay
            </a>
            <a
              href={watchHref}
              className="hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
            >
              Watch Room
            </a>
          </nav>

          {/* Zone 3: Single primary action */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={handleToggleAll}
              disabled={starting[1] || starting[2]}
              className={`inline-flex items-center gap-2 px-4 min-h-[38px] rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                anyLive
                  ? 'bg-red-600 hover:bg-red-500 text-white'
                  : 'bg-amber-500 hover:bg-amber-400 text-slate-950'
              }`}
            >
              {anyLive ? (
                <>
                  <Square className="w-3.5 h-3.5 fill-current" />
                  Stop All Channels
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 fill-current" />
                  Start Both Channels
                </>
              )}
            </button>
          </div>
        </div>
      </header>

      <main
        id="broadcast-deck"
        className="flex-1 max-w-[1440px] w-full mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-6"
      >
        {/* Hero / Command Overview Band */}
        <motion.section
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
          className="flex flex-col lg:flex-row lg:items-end justify-between gap-6 pb-6 border-b border-white/[0.08]"
        >
          <div className="space-y-2 max-w-2xl">
            <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-50 [text-wrap:balance]">
              Dual-Camera Multichannel Broadcaster
            </h1>
            <p className="text-sm text-slate-400 leading-relaxed">
              Capture your built-in phone camera and plugged-in USB OTG webcam simultaneously over hardware WebCodecs H.264 Annex-B, relay each channel to its own RTMP destination with zero transcoding, and pull both live feeds directly into Termux.
            </p>
          </div>

          {/* Unboxed Tabular Transport & Hardware Summary */}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs font-mono tabular-nums text-slate-400">
            <div className="flex items-center gap-1.5">
              {wsConnected ? (
                <>
                  <Wifi className="w-3.5 h-3.5 text-emerald-400" />
                  <span className="text-emerald-400">Uplink Connected</span>
                </>
              ) : (
                <>
                  <WifiOff className="w-3.5 h-3.5 text-amber-400" />
                  <span className="text-amber-400">Connecting Uplink</span>
                </>
              )}
            </div>

            <span aria-hidden="true" className="text-slate-700">
              /
            </span>

            <span>
              RTT:{' '}
              <strong className="text-slate-200">
                {rttMs !== null ? `${rttMs} ms` : '—'}
              </strong>
            </span>

            <span aria-hidden="true" className="text-slate-700">
              /
            </span>

            <span>
              Engine:{' '}
              <strong className="text-slate-200">
                {webCodecsReady === null
                  ? 'Detecting'
                  : webCodecsReady
                    ? 'WebCodecs H.264'
                    : 'MediaRecorder Fallback'}
              </strong>
            </span>

            <span aria-hidden="true" className="text-slate-700">
              /
            </span>

            <span>
              Session:{' '}
              <strong className="text-slate-200">
                {session?.sessionId ?? '—'}
              </strong>
            </span>

            <button
              type="button"
              onClick={() => void refreshDevices(true)}
              className="inline-flex items-center gap-1.5 text-amber-400 hover:text-amber-300 transition-colors cursor-pointer"
            >
              <Usb className="w-3.5 h-3.5" />
              Grant & Scan Cameras
            </button>

            <button
              type="button"
              onClick={async () => {
                await Promise.all([stopChannel(1), stopChannel(2)]);
                await createNewSession();
              }}
              className="inline-flex items-center gap-1.5 text-slate-400 hover:text-slate-100 transition-colors cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              New Session
            </button>
          </div>
        </motion.section>

        {sessionError && (
          <div
            role="alert"
            className="px-4 py-3 rounded-lg bg-red-950/50 border border-red-500/30 text-sm text-red-200"
          >
            {sessionError}
          </div>
        )}

        {usbHotplugNotice && (
          <div
            role="status"
            className="px-4 py-2.5 rounded-lg bg-emerald-950/40 border border-emerald-500/30 text-xs text-emerald-200"
          >
            {usbHotplugNotice}
          </div>
        )}

        {/* Dual-Channel Simultaneous Monitor & Independent RTMP Deck */}
        <div
          id="dual-monitors"
          className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch"
        >
          <ChannelMonitorCard
            channelId={1}
            title="Phone Camera"
            roleHint="Built-in rear or front camera sensor on isolated Channel 1"
            videoRef={videoRef1}
            devices={devices}
            config={configs[1]}
            isStreaming={streaming[1]}
            isStarting={starting[1]}
            pipelineMode={pipelineModes[1]}
            localError={localErrors[1]}
            telemetry={snapshot?.channels[1] ?? null}
            localStats={localStats[1]}
            rtmpForm={rtmpForms[1]}
            rtmpBusy={rtmpBusy[1]}
            rtmpError={rtmpErrors[1]}
            onConfigChange={(next) =>
              setConfigs((prev) => ({ ...prev, 1: { ...prev[1], ...next } }))
            }
            onStart={() => void startChannel(1)}
            onStop={() => void stopChannel(1)}
            onForceKeyframe={() => encodersRef.current[1]?.requestKeyframe()}
            onRefreshDevices={() => void refreshDevices(true)}
            onRtmpFormChange={(next) =>
              setRtmpForms((prev) => ({
                ...prev,
                1: { ...prev[1], ...next },
              }))
            }
            onRtmpStart={() => void handleRtmpAction(1, 'start')}
            onRtmpStop={() => void handleRtmpAction(1, 'stop')}
          />

          <ChannelMonitorCard
            channelId={2}
            title="USB Webcam (OTG UVC)"
            roleHint="External plugged-in USB camera on isolated Channel 2"
            videoRef={videoRef2}
            devices={devices}
            config={configs[2]}
            isStreaming={streaming[2]}
            isStarting={starting[2]}
            pipelineMode={pipelineModes[2]}
            localError={localErrors[2]}
            telemetry={snapshot?.channels[2] ?? null}
            localStats={localStats[2]}
            rtmpForm={rtmpForms[2]}
            rtmpBusy={rtmpBusy[2]}
            rtmpError={rtmpErrors[2]}
            onConfigChange={(next) =>
              setConfigs((prev) => ({ ...prev, 2: { ...prev[2], ...next } }))
            }
            onStart={() => void startChannel(2)}
            onStop={() => void stopChannel(2)}
            onForceKeyframe={() => encodersRef.current[2]?.requestKeyframe()}
            onRefreshDevices={() => void refreshDevices(true)}
            onRtmpFormChange={(next) =>
              setRtmpForms((prev) => ({
                ...prev,
                2: { ...prev[2], ...next },
              }))
            }
            onRtmpStart={() => void handleRtmpAction(2, 'start')}
            onRtmpStop={() => void handleRtmpAction(2, 'stop')}
          />
        </div>

        {/* Termux Shareable Pull Links & Code Recipes */}
        <TermuxRelayPanel
          sessionId={session?.sessionId ?? null}
          readToken={session?.readToken ?? null}
          origin={origin}
          watcherCount={snapshot?.watcherCount ?? 0}
          httpPullerCount={snapshot?.httpPullerCount ?? 0}
        />
      </main>

      <footer className="border-t border-white/[0.06] py-5">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 flex flex-wrap items-center justify-between gap-4 text-xs text-slate-500">
          <span>DualLink Studio · WebCodecs H.264 Annex-B Multichannel Relay</span>
          <span>
            Tip: On Android USB-OTG, keep CH-2 at 720p30 or 480p30 if USB 2.0 bus bandwidth is shared.
          </span>
        </div>
      </footer>
    </div>
  );
}
