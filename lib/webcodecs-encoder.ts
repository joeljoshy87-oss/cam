'use client';

import {
  encodeBinaryPacket,
  type ChannelId,
  type CodecMode,
} from '@/lib/protocol';

export interface EncoderConfig {
  channelId: ChannelId;
  width: number;
  height: number;
  fps: number;
  bitrateBps: number;
  keyframeIntervalSec?: number;
}

export interface EncoderCallbacks {
  onPacket: (packet: Uint8Array) => void;
  onCodecReady: (info: {
    codecMode: CodecMode;
    codecLabel: string;
    width: number;
    height: number;
    fps: number;
  }) => void;
  onStats?: (stats: {
    encodedFps: number;
    bitrateKbps: number;
    droppedFrames: number;
    queueSize: number;
  }) => void;
  onError: (message: string) => void;
}

interface TrackProcessorConstructor {
  new (init: { track: MediaStreamTrack }): {
    readable: ReadableStream<VideoFrame>;
  };
}

export interface ChannelPipelineController {
  stop: () => Promise<void>;
  requestKeyframe: () => void;
  getPipelineMode: () => string;
}

const H264_CODEC_CANDIDATES = [
  'avc1.420028', // Constrained Baseline Level 4.0 (1080p30)
  'avc1.42001f', // Constrained Baseline Level 3.1 (720p30)
  'avc1.4d0028', // Main Profile Level 4.0
  'avc1.640028', // High Profile Level 4.0
];

async function selectBestH264Config(
  width: number,
  height: number,
  fps: number,
  bitrateBps: number,
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined') return null;

  // Ensure even dimensions required by H.264 macroblocks
  const evenW = Math.max(320, width - (width % 2));
  const evenH = Math.max(240, height - (height % 2));

  for (const hwPref of ['prefer-hardware', 'no-preference'] as const) {
    for (const codec of H264_CODEC_CANDIDATES) {
      const candidate: VideoEncoderConfig = {
        codec,
        width: evenW,
        height: evenH,
        bitrate: bitrateBps,
        framerate: fps,
        hardwareAcceleration: hwPref,
        latencyMode: 'realtime',
        bitrateMode: 'variable',
        avc: { format: 'annexb' },
      };
      try {
        const support = await VideoEncoder.isConfigSupported(candidate);
        if (support.supported && support.config) {
          return support.config;
        }
      } catch {
        // try next codec string
      }
    }
  }
  return null;
}

/**
 * Starts a 2026 ultra-low-latency encoding pipeline for a single camera track.
 * Uses MediaStreamTrackProcessor + WebCodecs VideoEncoder (H.264 Annex-B) first,
 * falling back to RVFC + VideoEncoder, and finally low-latency MediaRecorder.
 */
export async function startChannelEncoder(
  stream: MediaStream,
  videoEl: HTMLVideoElement | null,
  config: EncoderConfig,
  callbacks: EncoderCallbacks,
): Promise<ChannelPipelineController> {
  const videoTrack = stream.getVideoTracks()[0];
  if (!videoTrack) {
    throw new Error('No active video track found on media stream.');
  }

  const settings = videoTrack.getSettings();
  const actualW = settings.width || config.width || 1280;
  const actualH = settings.height || config.height || 720;
  const actualFps = Math.round(settings.frameRate || config.fps || 30);

  const h264Config = await selectBestH264Config(
    actualW,
    actualH,
    actualFps,
    config.bitrateBps,
  );

  if (h264Config) {
    return startWebCodecsPipeline(
      videoTrack,
      videoEl,
      h264Config,
      config.channelId,
      actualFps,
      config.keyframeIntervalSec ?? 1.5,
      callbacks,
    );
  }

  return startMediaRecorderFallback(
    stream,
    config.channelId,
    actualW,
    actualH,
    actualFps,
    config.bitrateBps,
    callbacks,
  );
}

async function startWebCodecsPipeline(
  videoTrack: MediaStreamTrack,
  videoEl: HTMLVideoElement | null,
  encoderConfig: VideoEncoderConfig,
  channelId: ChannelId,
  fps: number,
  keyframeIntervalSec: number,
  callbacks: EncoderCallbacks,
): Promise<ChannelPipelineController> {
  let stopped = false;
  let forceNextKeyframe = true;
  let frameCounter = 0;
  let seq = 0;
  let windowFrames = 0;
  let windowBytes = 0;
  let droppedFrames = 0;
  const keyframeEveryFrames = Math.max(15, Math.round(fps * keyframeIntervalSec));

  const TrackProcessorCtor = (
    globalThis as unknown as { MediaStreamTrackProcessor?: TrackProcessorConstructor }
  ).MediaStreamTrackProcessor;

  const pipelineMode = TrackProcessorCtor
    ? 'WebCodecs H.264 · Breakout Box'
    : 'WebCodecs H.264 · RVFC';

  const encoder = new VideoEncoder({
    output: (chunk: EncodedVideoChunk) => {
      if (stopped) return;
      const payload = new Uint8Array(chunk.byteLength);
      chunk.copyTo(payload);

      windowFrames += 1;
      windowBytes += payload.byteLength;
      seq = (seq + 1) & 0xffff;

      const packet = encodeBinaryPacket({
        channelId,
        codecMode: 1,
        isKeyframe: chunk.type === 'key',
        seq,
        timestampUs: chunk.timestamp,
        fps,
        payload,
      });
      callbacks.onPacket(packet);
    },
    error: (err: DOMException) => {
      if (!stopped) {
        callbacks.onError(`VideoEncoder error: ${err.message}`);
      }
    },
  });

  encoder.configure(encoderConfig);

  callbacks.onCodecReady({
    codecMode: 1,
    codecLabel: `${pipelineMode} (${encoderConfig.codec})`,
    width: encoderConfig.width,
    height: encoderConfig.height,
    fps,
  });

  const statsInterval = window.setInterval(() => {
    if (stopped) return;
    callbacks.onStats?.({
      encodedFps: windowFrames,
      bitrateKbps: Math.round((windowBytes * 8) / 1000),
      droppedFrames,
      queueSize: encoder.encodeQueueSize,
    });
    windowFrames = 0;
    windowBytes = 0;
  }, 1000);

  let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  let rvfcHandle: number | null = null;
  let rafFallbackHandle: number | null = null;

  const encodeSingleFrame = (frame: VideoFrame) => {
    if (stopped || encoder.state !== 'configured') {
      frame.close();
      return;
    }

    // Drop frame cleanly under encoder backpressure so latency never builds
    if (encoder.encodeQueueSize > 3) {
      droppedFrames += 1;
      frame.close();
      return;
    }

    const isKey = forceNextKeyframe || frameCounter % keyframeEveryFrames === 0;
    forceNextKeyframe = false;
    frameCounter += 1;

    try {
      encoder.encode(frame, { keyFrame: isKey });
    } catch (err) {
      droppedFrames += 1;
      if (!stopped) {
        callbacks.onError(
          err instanceof Error ? err.message : 'Frame encoding error',
        );
      }
    } finally {
      frame.close();
    }
  };

  if (TrackProcessorCtor) {
    // 2026 Zero-copy Breakout Box path
    const processor = new TrackProcessorCtor({ track: videoTrack });
    reader = processor.readable.getReader();

    (async () => {
      try {
        while (!stopped && reader) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          encodeSingleFrame(value);
        }
      } catch (err) {
        if (!stopped) {
          callbacks.onError(
            err instanceof Error ? err.message : 'Track processor stream ended',
          );
        }
      }
    })();
  } else if (videoEl) {
    // Modern RVFC zero-canvas path (Safari/Firefox/WebViews)
    const startEpoch = performance.now();
    const useRvfc =
      typeof (
        videoEl as HTMLVideoElement & {
          requestVideoFrameCallback?: (cb: () => void) => number;
        }
      ).requestVideoFrameCallback === 'function';

    if (useRvfc) {
      const rvfcVideo = videoEl as HTMLVideoElement & {
        requestVideoFrameCallback: (cb: () => void) => number;
        cancelVideoFrameCallback: (handle: number) => void;
      };

      const onFrame = () => {
        if (stopped) return;
        if (videoEl.readyState >= 2 && videoEl.videoWidth > 0) {
          const timestampUs = Math.round((performance.now() - startEpoch) * 1000);
          try {
            const frame = new VideoFrame(videoEl, { timestamp: timestampUs });
            encodeSingleFrame(frame);
          } catch {
            // frame not ready
          }
        }
        rvfcHandle = rvfcVideo.requestVideoFrameCallback(onFrame);
      };
      rvfcHandle = rvfcVideo.requestVideoFrameCallback(onFrame);
    } else {
      const intervalMs = 1000 / Math.max(10, fps);
      let lastTick = 0;
      const onRaf = (now: number) => {
        if (stopped) return;
        if (now - lastTick >= intervalMs && videoEl.readyState >= 2) {
          lastTick = now;
          const timestampUs = Math.round((now - startEpoch) * 1000);
          try {
            const frame = new VideoFrame(videoEl, { timestamp: timestampUs });
            encodeSingleFrame(frame);
          } catch {
            // ignore
          }
        }
        rafFallbackHandle = requestAnimationFrame(onRaf);
      };
      rafFallbackHandle = requestAnimationFrame(onRaf);
    }
  }

  return {
    requestKeyframe: () => {
      forceNextKeyframe = true;
    },
    getPipelineMode: () => pipelineMode,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      window.clearInterval(statsInterval);

      if (reader) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
      }
      if (rvfcHandle !== null && videoEl) {
        const rvfcVideo = videoEl as HTMLVideoElement & {
          cancelVideoFrameCallback?: (handle: number) => void;
        };
        rvfcVideo.cancelVideoFrameCallback?.(rvfcHandle);
      }
      if (rafFallbackHandle !== null) {
        cancelAnimationFrame(rafFallbackHandle);
      }

      try {
        if (encoder.state === 'configured') {
          await encoder.flush();
        }
      } catch {
        // ignore flush errors during teardown
      }
      try {
        if (encoder.state !== 'closed') {
          encoder.close();
        }
      } catch {
        // ignore
      }
    },
  };
}

function startMediaRecorderFallback(
  stream: MediaStream,
  channelId: ChannelId,
  width: number,
  height: number,
  fps: number,
  bitrateBps: number,
  callbacks: EncoderCallbacks,
): ChannelPipelineController {
  const mimeCandidates = [
    'video/webm;codecs=h264',
    'video/mp4;codecs=avc1.42E01E',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  const selectedMime =
    mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';

  const recorder = new MediaRecorder(stream, {
    ...(selectedMime ? { mimeType: selectedMime } : {}),
    videoBitsPerSecond: bitrateBps,
  });

  let seq = 0;
  let isFirst = true;
  let windowFrames = 0;
  let windowBytes = 0;

  callbacks.onCodecReady({
    codecMode: 2,
    codecLabel: `MediaRecorder (${selectedMime || 'default'})`,
    width,
    height,
    fps,
  });

  recorder.ondataavailable = async (event) => {
    if (!event.data || event.data.size === 0) return;
    const buf = new Uint8Array(await event.data.arrayBuffer());
    seq = (seq + 1) & 0xffff;
    windowFrames += 1;
    windowBytes += buf.byteLength;

    const packet = encodeBinaryPacket({
      channelId,
      codecMode: 2,
      isKeyframe: isFirst,
      isInitSegment: isFirst,
      seq,
      timestampUs: Math.round(performance.now() * 1000),
      fps,
      payload: buf,
    });
    isFirst = false;
    callbacks.onPacket(packet);
  };

  recorder.onerror = () => {
    callbacks.onError('MediaRecorder encountered a capture error.');
  };

  const statsInterval = window.setInterval(() => {
    callbacks.onStats?.({
      encodedFps: windowFrames * 10,
      bitrateKbps: Math.round((windowBytes * 8) / 1000),
      droppedFrames: 0,
      queueSize: 0,
    });
    windowFrames = 0;
    windowBytes = 0;
  }, 1000);

  recorder.start(100);

  return {
    requestKeyframe: () => {
      // MediaRecorder handles keyframes internally
    },
    getPipelineMode: () => `Fallback MediaRecorder (${selectedMime || 'auto'})`,
    stop: async () => {
      window.clearInterval(statsInterval);
      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
    },
  };
}

/**
 * Generates a real-time broadcast hardware test signal MediaStream for verifying
 * dual-channel WebCodecs encoding, RTMP output, and Termux pull streams without hardware.
 */
export function createSyntheticTestStream(
  channelId: ChannelId,
  width: number,
  height: number,
  fps: number,
): { stream: MediaStream; stop: () => void } {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  let frame = 0;
  let active = true;
  const startMs = performance.now();

  const bars =
    channelId === 1
      ? ['#e2e8f0', '#eab308', '#06b6d4', '#22c55e', '#d946ef', '#ef4444', '#3b82f6']
      : ['#cbd5e1', '#f59e0b', '#14b8a6', '#10b981', '#a855f7', '#f43f5e', '#2563eb'];

  const draw = () => {
    if (!active || !ctx) return;
    frame += 1;
    const elapsedMs = performance.now() - startMs;

    // Background slate
    ctx.fillStyle = '#0b1017';
    ctx.fillRect(0, 0, width, height);

    // Top SMPTE color bar strip (top 14%)
    const barW = width / bars.length;
    const barH = Math.round(height * 0.14);
    bars.forEach((color, idx) => {
      ctx.fillStyle = color;
      ctx.fillRect(idx * barW, 0, Math.ceil(barW), barH);
    });

    // Subtle precision alignment grid
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
    ctx.lineWidth = 1;
    const step = Math.round(width / 16);
    for (let x = step; x < width; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, barH);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    for (let y = barH + step; y < height; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }

    // Moving latency sweep bar (for visual sync verification across CH-1 & CH-2)
    const sweepY = Math.round(height * 0.72);
    const sweepH = Math.round(height * 0.08);
    const sweepPos = ((elapsedMs * 0.45) % (width - 120)) + 60;
    ctx.fillStyle = '#141c27';
    ctx.fillRect(60, sweepY, width - 120, sweepH);
    ctx.fillStyle = channelId === 1 ? '#f59e0b' : '#10b981';
    ctx.fillRect(sweepPos - 18, sweepY, 36, sweepH);

    // Channel header & live timecode
    ctx.fillStyle = '#f8fafc';
    ctx.font = `600 ${Math.round(height * 0.06)}px ui-monospace, SFMono-Regular, monospace`;
    ctx.fillText(
      channelId === 1
        ? 'CH-1 · PHONE CAMERA TEST SIGNAL'
        : 'CH-2 · USB WEBCAM TEST SIGNAL',
      60,
      Math.round(height * 0.34),
    );

    const secs = Math.floor(elapsedMs / 1000);
    const mins = Math.floor(secs / 60);
    const ms = Math.floor(elapsedMs % 1000);
    const tc = `${String(mins).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;

    ctx.fillStyle = channelId === 1 ? '#fbbf24' : '#34d399';
    ctx.font = `700 ${Math.round(height * 0.11)}px ui-monospace, SFMono-Regular, monospace`;
    ctx.fillText(tc, 60, Math.round(height * 0.52));

    ctx.fillStyle = '#94a3b8';
    ctx.font = `500 ${Math.round(height * 0.036)}px ui-monospace, SFMono-Regular, monospace`;
    ctx.fillText(
      `FRAME #${String(frame).padStart(6, '0')}   ${width}x${height} @ ${fps} FPS   H.264 ANNEX-B`,
      60,
      Math.round(height * 0.62),
    );
  };

  draw();
  const interval = window.setInterval(draw, Math.max(16, Math.round(1000 / fps)));
  const stream = canvas.captureStream(fps);

  return {
    stream,
    stop: () => {
      active = false;
      window.clearInterval(interval);
      for (const track of stream.getTracks()) {
        track.stop();
      }
    },
  };
}
