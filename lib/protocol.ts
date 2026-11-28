export type ChannelId = 1 | 2;

/**
 * 1 = WebCodecs raw H.264 Annex-B (2026 zero-transcode hardware pipeline)
 * 2 = Low-latency MediaRecorder container fallback (WebM/MP4)
 */
export type CodecMode = 1 | 2;

export const BINARY_HEADER_SIZE = 14;
export const FLAG_KEYFRAME = 0x01;
export const FLAG_INIT_SEGMENT = 0x02;

export interface ParsedBinaryPacket {
  channelId: ChannelId;
  codecMode: CodecMode;
  flags: number;
  isKeyframe: boolean;
  isInitSegment: boolean;
  seq: number;
  timestampUs: bigint;
  fps: number;
  payload: Uint8Array;
}

export interface RtmpStatusSnapshot {
  status: 'idle' | 'connecting' | 'live' | 'error';
  targetHost: string | null;
  injectSilentAudio: boolean;
  startedAt: number | null;
  bytesRelayed: number;
  droppedFrames: number;
  lastError: string | null;
}

export interface ChannelTelemetry {
  channelId: ChannelId;
  label: string;
  active: boolean;
  codecMode: CodecMode;
  codecLabel: string;
  width: number;
  height: number;
  fps: number;
  measuredFps: number;
  bitrateKbps: number;
  totalFrames: number;
  totalBytes: number;
  lastFrameAt: number | null;
  hasKeyframe: boolean;
  rtmp: RtmpStatusSnapshot;
}

export interface SessionSnapshot {
  sessionId: string;
  createdAt: number;
  publisherConnected: boolean;
  watcherCount: number;
  httpPullerCount: number;
  channels: {
    1: ChannelTelemetry;
    2: ChannelTelemetry;
  };
}

/**
 * Packs a channel video chunk into a compact 14-byte binary wire frame.
 * Works identically in browser (Uint8Array/DataView) and Node.js.
 */
export function encodeBinaryPacket(params: {
  channelId: ChannelId;
  codecMode: CodecMode;
  isKeyframe: boolean;
  isInitSegment?: boolean;
  seq: number;
  timestampUs: number | bigint;
  fps: number;
  payload: Uint8Array;
}): Uint8Array {
  const out = new Uint8Array(BINARY_HEADER_SIZE + params.payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  let flags = 0;
  if (params.isKeyframe) flags |= FLAG_KEYFRAME;
  if (params.isInitSegment) flags |= FLAG_INIT_SEGMENT;

  view.setUint8(0, params.channelId);
  view.setUint8(1, params.codecMode);
  view.setUint8(2, flags);
  view.setUint16(3, params.seq & 0xffff, false);
  view.setBigUint64(
    5,
    typeof params.timestampUs === 'bigint'
      ? params.timestampUs
      : BigInt(Math.max(0, Math.floor(params.timestampUs))),
    false,
  );
  view.setUint8(13, Math.max(1, Math.min(120, Math.round(params.fps || 30))));
  out.set(params.payload, BINARY_HEADER_SIZE);
  return out;
}

/**
 * Parses a 14-byte binary wire frame back into structured header + payload slice.
 */
export function decodeBinaryPacket(raw: Uint8Array): ParsedBinaryPacket | null {
  if (raw.byteLength <= BINARY_HEADER_SIZE) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);

  const channelByte = view.getUint8(0);
  if (channelByte !== 1 && channelByte !== 2) return null;

  const codecByte = view.getUint8(1);
  if (codecByte !== 1 && codecByte !== 2) return null;

  const flags = view.getUint8(2);
  const seq = view.getUint16(3, false);
  const timestampUs = view.getBigUint64(5, false);
  const fps = view.getUint8(13) || 30;
  const payload = raw.subarray(BINARY_HEADER_SIZE);

  return {
    channelId: channelByte,
    codecMode: codecByte,
    flags,
    isKeyframe: (flags & FLAG_KEYFRAME) !== 0,
    isInitSegment: (flags & FLAG_INIT_SEGMENT) !== 0,
    seq,
    timestampUs,
    fps,
    payload,
  };
}
