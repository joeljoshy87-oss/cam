'use client';

import React, { useState } from 'react';
import {
  Camera,
  Eye,
  EyeOff,
  KeyRound,
  Play,
  Radio,
  RefreshCw,
  Square,
  Usb,
  Video,
  Waves,
} from 'lucide-react';
import type { ChannelId, ChannelTelemetry } from '@/lib/protocol';

export interface CameraDeviceOption {
  deviceId: string;
  label: string;
  isLikelyUsb: boolean;
}

export interface ChannelLocalConfig {
  deviceId: string;
  useTestSignal: boolean;
  resolution: '480p' | '720p' | '1080p';
  fps: 24 | 30 | 60;
  bitrateKbps: 1500 | 2500 | 4000 | 6000;
}

export interface ChannelRtmpForm {
  rtmpUrl: string;
  streamKey: string;
  injectSilentAudio: boolean;
}

interface ChannelMonitorCardProps {
  channelId: ChannelId;
  title: string;
  roleHint: string;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  devices: CameraDeviceOption[];
  config: ChannelLocalConfig;
  isStreaming: boolean;
  isStarting: boolean;
  pipelineMode: string | null;
  localError: string | null;
  telemetry: ChannelTelemetry | null;
  localStats: {
    encodedFps: number;
    bitrateKbps: number;
    droppedFrames: number;
    queueSize: number;
  };
  rtmpForm: ChannelRtmpForm;
  rtmpBusy: boolean;
  rtmpError: string | null;
  onConfigChange: (next: Partial<ChannelLocalConfig>) => void;
  onStart: () => void;
  onStop: () => void;
  onForceKeyframe: () => void;
  onRefreshDevices: () => void;
  onRtmpFormChange: (next: Partial<ChannelRtmpForm>) => void;
  onRtmpStart: () => void;
  onRtmpStop: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function ChannelMonitorCard({
  channelId,
  title,
  roleHint,
  videoRef,
  devices,
  config,
  isStreaming,
  isStarting,
  pipelineMode,
  localError,
  telemetry,
  localStats,
  rtmpForm,
  rtmpBusy,
  rtmpError,
  onConfigChange,
  onStart,
  onStop,
  onForceKeyframe,
  onRefreshDevices,
  onRtmpFormChange,
  onRtmpStart,
  onRtmpStop,
}: ChannelMonitorCardProps) {
  const [showKey, setShowKey] = useState(false);

  const rtmpStatus = telemetry?.rtmp.status ?? 'idle';
  const rtmpActive = rtmpStatus === 'connecting' || rtmpStatus === 'live';
  const measuredFps = isStreaming
    ? localStats.encodedFps || telemetry?.measuredFps || 0
    : 0;
  const measuredKbps = isStreaming
    ? localStats.bitrateKbps || telemetry?.bitrateKbps || 0
    : 0;

  return (
    <section
      aria-label={`Channel ${channelId} ${title}`}
      className="flex flex-col bg-[#11161d] border border-white/[0.08] rounded-xl overflow-hidden"
    >
      {/* Channel Header Row */}
      <div className="flex items-center justify-between gap-4 px-5 py-4 border-b border-white/[0.08]">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            {channelId === 1 ? (
              <Camera className="w-4 h-4 text-amber-400 shrink-0" />
            ) : (
              <Usb className="w-4 h-4 text-emerald-400 shrink-0" />
            )}
            <h2 className="text-base font-semibold text-slate-100 truncate">
              CH-{channelId} · {title}
            </h2>
          </div>
          <p className="mt-0.5 text-xs text-slate-400 truncate">{roleHint}</p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <div className="flex items-center gap-2 text-xs font-mono tabular-nums">
            {isStreaming ? (
              <>
                <span
                  className="w-2 h-2 rounded-full bg-red-500"
                  aria-hidden="true"
                />
                <span className="text-red-400 font-medium">Live</span>
              </>
            ) : (
              <span className="text-slate-500">Standby</span>
            )}
          </div>

          <button
            type="button"
            disabled={isStarting}
            onClick={isStreaming ? onStop : onStart}
            className={`inline-flex items-center gap-2 px-4 min-h-[40px] rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
              isStreaming
                ? 'bg-red-600 hover:bg-red-500 text-white'
                : 'bg-amber-500 hover:bg-amber-400 text-slate-950'
            }`}
          >
            {isStreaming ? (
              <>
                <Square className="w-3.5 h-3.5 fill-current" />
                Stop CH-{channelId}
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5 fill-current" />
                {isStarting ? 'Starting...' : `Start CH-${channelId}`}
              </>
            )}
          </button>
        </div>
      </div>

      {/* 16:9 Live Camera Preview Surface */}
      <div className="relative aspect-video w-full bg-[#06080b] overflow-hidden border-b border-white/[0.08]">
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className={`w-full h-full object-cover transition-opacity duration-200 ${
            isStreaming ? 'opacity-100' : 'opacity-0'
          }`}
        />

        {!isStreaming && (
          <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center">
            <Video className="w-8 h-8 text-slate-600 mb-3" />
            <p className="text-sm font-medium text-slate-300">
              {config.useTestSignal
                ? `Test signal ready for CH-${channelId}`
                : devices.length > 0
                  ? `Camera source armed for CH-${channelId}`
                  : 'Waiting for camera permission or USB UVC device'}
            </p>
            <p className="mt-1 text-xs text-slate-500 max-w-sm">
              {channelId === 1
                ? 'Captures your phone built-in camera directly via WebCodecs hardware H.264.'
                : 'Plug in your USB OTG webcam, tap Scan USB, or toggle Test Signal to verify dual-channel RTMP.'}
            </p>
          </div>
        )}

        {/* Measured Contrast Scrim Telemetry Overlay */}
        {isStreaming && (
          <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums text-slate-200">
            <div className="flex items-center gap-2 min-w-0 truncate">
              <span>{config.resolution}</span>
              <span aria-hidden="true" className="text-slate-500">
                ·
              </span>
              <span>{measuredFps} fps</span>
              <span aria-hidden="true" className="text-slate-500">
                ·
              </span>
              <span>{measuredKbps.toLocaleString()} kbps</span>
              {localStats.droppedFrames > 0 && (
                <>
                  <span aria-hidden="true" className="text-slate-500">
                    ·
                  </span>
                  <span className="text-amber-400">
                    {localStats.droppedFrames} drop
                  </span>
                </>
              )}
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <span className="text-slate-300 truncate max-w-[200px]">
                {pipelineMode || 'WebCodecs H.264'}
              </span>
              <button
                type="button"
                onClick={onForceKeyframe}
                title="Emit immediate H.264 IDR keyframe"
                className="inline-flex items-center gap-1 text-amber-400 hover:text-amber-300 transition-colors cursor-pointer"
              >
                <KeyRound className="w-3.5 h-3.5" />
                IDR
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Hardware Source & Encoder Configuration */}
      <div className="p-5 space-y-4">
        {localError && (
          <div
            role="alert"
            className="px-3.5 py-2.5 rounded-lg bg-red-950/50 border border-red-500/30 text-xs text-red-200"
          >
            {localError}
          </div>
        )}

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor={`ch-${channelId}-device`}
              className="text-xs font-medium text-slate-300"
            >
              Video Input Source
            </label>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={onRefreshDevices}
                className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-100 transition-colors cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className="w-3 h-3" />
                Scan USB
              </button>
              <button
                type="button"
                disabled={isStreaming}
                onClick={() =>
                  onConfigChange({ useTestSignal: !config.useTestSignal })
                }
                className={`inline-flex items-center gap-1.5 text-xs transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 ${
                  config.useTestSignal
                    ? 'text-amber-400 font-medium'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                <Waves className="w-3 h-3" />
                {config.useTestSignal ? 'Test Signal On' : 'Use Test Signal'}
              </button>
            </div>
          </div>

          <select
            id={`ch-${channelId}-device`}
            disabled={isStreaming || config.useTestSignal}
            value={config.deviceId}
            onChange={(e) => onConfigChange({ deviceId: e.target.value })}
            className="w-full min-h-[42px] px-3 py-2 rounded-lg bg-[#090c10] border border-white/[0.1] text-sm text-slate-100 focus:outline-none focus:border-amber-500/70 disabled:opacity-50"
          >
            {config.useTestSignal ? (
              <option value="__test__">
                Hardware Test Signal (SMPTE Timecode Generator)
              </option>
            ) : devices.length === 0 ? (
              <option value="">
                Default Camera (Grant camera permission to list USB devices)
              </option>
            ) : (
              devices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.isLikelyUsb ? `[USB] ${d.label}` : d.label}
                </option>
              ))
            )}
          </select>
        </div>

        {/* Encoding Profile Row */}
        <div className="grid grid-cols-3 gap-3">
          <div>
            <label
              htmlFor={`ch-${channelId}-res`}
              className="block text-xs text-slate-400 mb-1.5"
            >
              Resolution
            </label>
            <select
              id={`ch-${channelId}-res`}
              disabled={isStreaming}
              value={config.resolution}
              onChange={(e) =>
                onConfigChange({
                  resolution: e.target.value as ChannelLocalConfig['resolution'],
                })
              }
              className="w-full min-h-[40px] px-2.5 py-2 rounded-lg bg-[#090c10] border border-white/[0.1] text-xs font-mono text-slate-100 focus:outline-none focus:border-amber-500/70 disabled:opacity-50"
            >
              <option value="480p">854×480</option>
              <option value="720p">1280×720</option>
              <option value="1080p">1920×1080</option>
            </select>
          </div>

          <div>
            <label
              htmlFor={`ch-${channelId}-fps`}
              className="block text-xs text-slate-400 mb-1.5"
            >
              Frame Rate
            </label>
            <select
              id={`ch-${channelId}-fps`}
              disabled={isStreaming}
              value={config.fps}
              onChange={(e) =>
                onConfigChange({
                  fps: Number(e.target.value) as ChannelLocalConfig['fps'],
                })
              }
              className="w-full min-h-[40px] px-2.5 py-2 rounded-lg bg-[#090c10] border border-white/[0.1] text-xs font-mono text-slate-100 focus:outline-none focus:border-amber-500/70 disabled:opacity-50"
            >
              <option value={24}>24 fps</option>
              <option value={30}>30 fps</option>
              <option value={60}>60 fps</option>
            </select>
          </div>

          <div>
            <label
              htmlFor={`ch-${channelId}-bitrate`}
              className="block text-xs text-slate-400 mb-1.5"
            >
              Target Bitrate
            </label>
            <select
              id={`ch-${channelId}-bitrate`}
              disabled={isStreaming}
              value={config.bitrateKbps}
              onChange={(e) =>
                onConfigChange({
                  bitrateKbps: Number(
                    e.target.value,
                  ) as ChannelLocalConfig['bitrateKbps'],
                })
              }
              className="w-full min-h-[40px] px-2.5 py-2 rounded-lg bg-[#090c10] border border-white/[0.1] text-xs font-mono text-slate-100 focus:outline-none focus:border-amber-500/70 disabled:opacity-50"
            >
              <option value={1500}>1.5 Mbps</option>
              <option value={2500}>2.5 Mbps</option>
              <option value={4000}>4.0 Mbps</option>
              <option value={6000}>6.0 Mbps</option>
            </select>
          </div>
        </div>
      </div>

      {/* Independent Per-Channel RTMP Relay Section */}
      <div className="px-5 py-4 border-t border-white/[0.08] bg-[#0d1117] space-y-3.5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Radio className="w-4 h-4 text-slate-400" />
            <h3 className="text-xs font-semibold text-slate-200">
              CH-{channelId} Independent RTMP Output
            </h3>
          </div>

          <div className="flex items-center gap-2 text-xs font-mono tabular-nums">
            {rtmpStatus === 'live' && (
              <>
                <span className="w-2 h-2 rounded-full bg-emerald-500" />
                <span className="text-emerald-400">
                  Pushing · {formatBytes(telemetry?.rtmp.bytesRelayed ?? 0)}
                </span>
              </>
            )}
            {rtmpStatus === 'connecting' && (
              <span className="text-amber-400">Connecting...</span>
            )}
            {rtmpStatus === 'error' && (
              <span className="text-red-400">Relay Error</span>
            )}
            {rtmpStatus === 'idle' && (
              <span className="text-slate-500">Zero-transcode copy ready</span>
            )}
          </div>
        </div>

        {(rtmpError || telemetry?.rtmp.lastError) && (
          <div
            role="alert"
            className="px-3 py-2 rounded-lg bg-red-950/50 border border-red-500/30 text-xs text-red-200 font-mono break-words"
          >
            {rtmpError || telemetry?.rtmp.lastError}
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label
              htmlFor={`ch-${channelId}-rtmp-url`}
              className="block text-xs text-slate-400 mb-1"
            >
              RTMP / RTMPS Server URL
            </label>
            <input
              id={`ch-${channelId}-rtmp-url`}
              type="url"
              disabled={rtmpActive}
              value={rtmpForm.rtmpUrl}
              onChange={(e) => onRtmpFormChange({ rtmpUrl: e.target.value })}
              placeholder="rtmp://a.rtmp.youtube.com/live2"
              className="w-full min-h-[40px] px-3 py-2 rounded-lg bg-[#090c10] border border-white/[0.1] text-xs font-mono text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-amber-500/70 disabled:opacity-50"
            />
          </div>

          <div>
            <label
              htmlFor={`ch-${channelId}-rtmp-key`}
              className="block text-xs text-slate-400 mb-1"
            >
              Stream Key (Optional if in URL)
            </label>
            <div className="relative">
              <input
                id={`ch-${channelId}-rtmp-key`}
                type={showKey ? 'text' : 'password'}
                disabled={rtmpActive}
                value={rtmpForm.streamKey}
                onChange={(e) =>
                  onRtmpFormChange({ streamKey: e.target.value })
                }
                placeholder="xxxx-xxxx-xxxx-xxxx"
                className="w-full min-h-[40px] pl-3 pr-9 py-2 rounded-lg bg-[#090c10] border border-white/[0.1] text-xs font-mono text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-amber-500/70 disabled:opacity-50"
              />
              <button
                type="button"
                aria-label={showKey ? 'Hide stream key' : 'Show stream key'}
                onClick={() => setShowKey((prev) => !prev)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200 cursor-pointer"
              >
                {showKey ? (
                  <EyeOff className="w-3.5 h-3.5" />
                ) : (
                  <Eye className="w-3.5 h-3.5" />
                )}
              </button>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <label className="inline-flex items-center gap-2 text-xs text-slate-400 cursor-pointer select-none">
            <input
              type="checkbox"
              disabled={rtmpActive}
              checked={rtmpForm.injectSilentAudio}
              onChange={(e) =>
                onRtmpFormChange({ injectSilentAudio: e.target.checked })
              }
              className="rounded border-white/20 bg-[#090c10] accent-amber-500"
            />
            Inject silent AAC audio track (YouTube/Twitch compatibility)
          </label>

          <button
            type="button"
            disabled={rtmpBusy || (!rtmpActive && !rtmpForm.rtmpUrl.trim())}
            onClick={rtmpActive ? onRtmpStop : onRtmpStart}
            className={`inline-flex items-center gap-2 px-4 min-h-[38px] rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-40 ${
              rtmpActive
                ? 'bg-red-600/90 hover:bg-red-500 text-white'
                : 'bg-slate-100 hover:bg-white text-slate-950'
            }`}
          >
            <Radio className="w-3.5 h-3.5" />
            {rtmpBusy
              ? 'Updating...'
              : rtmpActive
                ? `Stop CH-${channelId} RTMP`
                : `Push CH-${channelId} RTMP`}
          </button>
        </div>
      </div>
    </section>
  );
}
