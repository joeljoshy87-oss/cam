import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ServerResponse } from 'node:http';
import type { WebSocket } from 'ws';
import {
  decodeBinaryPacket,
  type ChannelId,
  type ChannelTelemetry,
  type CodecMode,
  type RtmpStatusSnapshot,
  type SessionSnapshot,
} from './protocol.ts';
import {
  sanitizeFfmpegError,
  validateRtmpDestination,
} from './rtmp-validation.ts';

const MAX_SESSIONS = 40;
const SESSION_IDLE_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_FFMPEG_BACKPRESSURE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_WS_WATCHER_BUFFERED_BYTES = 1.5 * 1024 * 1024; // 1.5 MB
const MAX_TS_REMUXERS_PER_CHANNEL = 6;

interface HttpRawSubscriber {
  id: string;
  res: ServerResponse;
  started: boolean;
}

interface HttpTsSubscriber {
  id: string;
  res: ServerResponse;
  proc: ChildProcessWithoutNullStreams;
  started: boolean;
}

interface WatcherClient {
  ws: WebSocket;
  channels: Set<ChannelId>;
  synced: Record<ChannelId, boolean>;
}

interface RtmpRelayRuntime {
  proc: ChildProcessWithoutNullStreams | null;
  status: 'idle' | 'connecting' | 'live' | 'error';
  targetUrl: string | null;
  targetHost: string | null;
  injectSilentAudio: boolean;
  startedAt: number | null;
  bytesRelayed: number;
  droppedFrames: number;
  lastError: string | null;
  codecMode: CodecMode;
  fps: number;
  receivedKeyframe: boolean;
}

interface ChannelRuntime {
  channelId: ChannelId;
  label: string;
  active: boolean;
  codecMode: CodecMode;
  codecLabel: string;
  width: number;
  height: number;
  fps: number;
  totalFrames: number;
  totalBytes: number;
  lastFrameAt: number | null;
  // Rolling 1s counters
  windowBytes: number;
  windowFrames: number;
  measuredFps: number;
  bitrateKbps: number;
  // Latest IDR / keyframe packet for zero-wait join
  lastKeyframeRawPacket: Uint8Array | null;
  lastKeyframePayload: Uint8Array | null;
  initSegmentPayload: Uint8Array | null;
  initSegmentRawPacket: Uint8Array | null;
  // Outputs
  rtmp: RtmpRelayRuntime;
  rawHttpSubscribers: Map<string, HttpRawSubscriber>;
  tsHttpSubscribers: Map<string, HttpTsSubscriber>;
}

export interface LiveSession {
  sessionId: string;
  ingestToken: string;
  readToken: string;
  createdAt: number;
  lastActivityAt: number;
  publisherWs: WebSocket | null;
  watchers: Set<WatcherClient>;
  channels: {
    1: ChannelRuntime;
    2: ChannelRuntime;
  };
}

function makeChannelRuntime(channelId: ChannelId): ChannelRuntime {
  return {
    channelId,
    label: channelId === 1 ? 'Phone Camera' : 'USB Webcam',
    active: false,
    codecMode: 1,
    codecLabel: 'H.264 Annex-B (WebCodecs)',
    width: 1280,
    height: 720,
    fps: 30,
    totalFrames: 0,
    totalBytes: 0,
    lastFrameAt: null,
    windowBytes: 0,
    windowFrames: 0,
    measuredFps: 0,
    bitrateKbps: 0,
    lastKeyframeRawPacket: null,
    lastKeyframePayload: null,
    initSegmentPayload: null,
    initSegmentRawPacket: null,
    rtmp: {
      proc: null,
      status: 'idle',
      targetUrl: null,
      targetHost: null,
      injectSilentAudio: true,
      startedAt: null,
      bytesRelayed: 0,
      droppedFrames: 0,
      lastError: null,
      codecMode: 1,
      fps: 30,
      receivedKeyframe: false,
    },
    rawHttpSubscribers: new Map(),
    tsHttpSubscribers: new Map(),
  };
}

function timingSafeMatch(provided: string | null | undefined, expected: string): boolean {
  if (!provided || typeof provided !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

class StreamHub {
  private sessions = new Map<string, LiveSession>();
  private telemetryTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.telemetryTimer = setInterval(() => this.tickTelemetry(), 1000);
    if (typeof this.telemetryTimer.unref === 'function') {
      this.telemetryTimer.unref();
    }
  }

  createSession(): {
    sessionId: string;
    ingestToken: string;
    readToken: string;
    snapshot: SessionSnapshot;
  } {
    this.pruneExpiredSessions();
    if (this.sessions.size >= MAX_SESSIONS) {
      // Evict oldest inactive session
      let oldestId: string | null = null;
      let oldestTime = Infinity;
      for (const [id, sess] of this.sessions.entries()) {
        if (!sess.publisherWs && sess.lastActivityAt < oldestTime) {
          oldestTime = sess.lastActivityAt;
          oldestId = id;
        }
      }
      if (oldestId) {
        this.destroySession(oldestId);
      }
    }

    const sessionId = crypto.randomBytes(6).toString('base64url');
    const ingestToken = crypto.randomBytes(18).toString('base64url');
    const readToken = crypto.randomBytes(18).toString('base64url');
    const now = Date.now();

    const session: LiveSession = {
      sessionId,
      ingestToken,
      readToken,
      createdAt: now,
      lastActivityAt: now,
      publisherWs: null,
      watchers: new Set(),
      channels: {
        1: makeChannelRuntime(1),
        2: makeChannelRuntime(2),
      },
    };

    this.sessions.set(sessionId, session);
    return {
      sessionId,
      ingestToken,
      readToken,
      snapshot: this.getSnapshot(session),
    };
  }

  getSession(sessionId: string): LiveSession | undefined {
    return this.sessions.get(sessionId);
  }

  verifyIngestToken(session: LiveSession, token: string | null | undefined): boolean {
    return timingSafeMatch(token, session.ingestToken);
  }

  verifyReadOrIngestToken(
    session: LiveSession,
    token: string | null | undefined,
  ): boolean {
    return (
      timingSafeMatch(token, session.readToken) ||
      timingSafeMatch(token, session.ingestToken)
    );
  }

  getSnapshot(session: LiveSession): SessionSnapshot {
    const chSnapshot = (ch: ChannelRuntime): ChannelTelemetry => ({
      channelId: ch.channelId,
      label: ch.label,
      active: ch.active,
      codecMode: ch.codecMode,
      codecLabel: ch.codecLabel,
      width: ch.width,
      height: ch.height,
      fps: ch.fps,
      measuredFps: ch.measuredFps,
      bitrateKbps: ch.bitrateKbps,
      totalFrames: ch.totalFrames,
      totalBytes: ch.totalBytes,
      lastFrameAt: ch.lastFrameAt,
      hasKeyframe: ch.lastKeyframePayload !== null,
      rtmp: {
        status: ch.rtmp.status,
        targetHost: ch.rtmp.targetHost,
        injectSilentAudio: ch.rtmp.injectSilentAudio,
        startedAt: ch.rtmp.startedAt,
        bytesRelayed: ch.rtmp.bytesRelayed,
        droppedFrames: ch.rtmp.droppedFrames,
        lastError: ch.rtmp.lastError,
      } satisfies RtmpStatusSnapshot,
    });

    const httpPullerCount =
      session.channels[1].rawHttpSubscribers.size +
      session.channels[1].tsHttpSubscribers.size +
      session.channels[2].rawHttpSubscribers.size +
      session.channels[2].tsHttpSubscribers.size;

    return {
      sessionId: session.sessionId,
      createdAt: session.createdAt,
      publisherConnected:
        session.publisherWs !== null && session.publisherWs.readyState === 1,
      watcherCount: session.watchers.size,
      httpPullerCount,
      channels: {
        1: chSnapshot(session.channels[1]),
        2: chSnapshot(session.channels[2]),
      },
    };
  }

  attachPublisher(session: LiveSession, ws: WebSocket): void {
    if (session.publisherWs && session.publisherWs !== ws) {
      try {
        session.publisherWs.close(4001, 'Replaced by new publisher connection');
      } catch {
        // ignore
      }
    }
    session.publisherWs = ws;
    session.lastActivityAt = Date.now();
    this.broadcastTelemetry(session);

    ws.on('message', (data, isBinary) => {
      session.lastActivityAt = Date.now();
      if (isBinary) {
        const raw =
          data instanceof Buffer
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : Array.isArray(data)
              ? new Uint8Array(Buffer.concat(data))
              : new Uint8Array(data as ArrayBuffer);
        this.handleBinaryFrame(session, raw);
      } else {
        this.handleControlMessage(session, ws, data.toString());
      }
    });

    ws.on('close', () => {
      if (session.publisherWs === ws) {
        session.publisherWs = null;
        this.markChannelStopped(session, 1);
        this.markChannelStopped(session, 2);
        this.broadcastTelemetry(session);
      }
    });

    ws.on('error', () => {
      // handled by close
    });
  }

  attachWatcher(
    session: LiveSession,
    ws: WebSocket,
    channels: Set<ChannelId>,
  ): void {
    const watcher: WatcherClient = {
      ws,
      channels,
      synced: { 1: false, 2: false },
    };
    session.watchers.add(watcher);
    session.lastActivityAt = Date.now();

    // Send immediate authoritative snapshot
    this.sendJson(ws, {
      type: 'session:state',
      snapshot: this.getSnapshot(session),
    });

    // Immediately send cached init segment + keyframe for instant decode
    for (const chId of channels) {
      const ch = session.channels[chId];
      if (!ch.active) continue;
      if (ch.initSegmentRawPacket && ws.readyState === 1) {
        ws.send(ch.initSegmentRawPacket, { binary: true });
      }
      if (ch.lastKeyframeRawPacket && ws.readyState === 1) {
        ws.send(ch.lastKeyframeRawPacket, { binary: true });
        watcher.synced[chId] = true;
      }
    }

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        const msg = JSON.parse(data.toString()) as {
          type?: string;
          channels?: number[];
        };
        if (msg.type === 'subscribe' && Array.isArray(msg.channels)) {
          const next = new Set<ChannelId>();
          for (const c of msg.channels) {
            if (c === 1 || c === 2) next.add(c);
          }
          if (next.size > 0) {
            watcher.channels = next;
            watcher.synced = { 1: false, 2: false };
          }
        }
      } catch {
        // ignore malformed control message
      }
    });

    ws.on('close', () => {
      session.watchers.delete(watcher);
      this.broadcastTelemetry(session);
    });

    ws.on('error', () => {
      session.watchers.delete(watcher);
    });

    this.broadcastTelemetry(session);
  }

  attachRawHttpPuller(
    session: LiveSession,
    channelId: ChannelId,
    res: ServerResponse,
  ): void {
    const ch = session.channels[channelId];
    const id = crypto.randomBytes(6).toString('hex');

    res.writeHead(200, {
      'Content-Type': ch.codecMode === 1 ? 'video/H264' : 'application/octet-stream',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
      'X-DualLink-Channel': String(channelId),
      'X-DualLink-Codec': ch.codecMode === 1 ? 'h264-annexb' : 'container',
    });

    const sub: HttpRawSubscriber = {
      id,
      res,
      started: false,
    };

    // Flush init segment + latest IDR keyframe immediately for instant start
    if (ch.initSegmentPayload) {
      res.write(ch.initSegmentPayload);
    }
    if (ch.lastKeyframePayload) {
      res.write(ch.lastKeyframePayload);
      sub.started = true;
    }

    ch.rawHttpSubscribers.set(id, sub);
    session.lastActivityAt = Date.now();
    this.broadcastTelemetry(session);

    const cleanup = () => {
      ch.rawHttpSubscribers.delete(id);
      this.broadcastTelemetry(session);
    };

    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  attachMpegTsHttpPuller(
    session: LiveSession,
    channelId: ChannelId,
    res: ServerResponse,
  ): void {
    const ch = session.channels[channelId];
    if (ch.tsHttpSubscribers.size >= MAX_TS_REMUXERS_PER_CHANNEL) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'Too many concurrent MPEG-TS pullers on this channel.',
        }),
      );
      return;
    }

    const id = crypto.randomBytes(6).toString('hex');
    const args =
      ch.codecMode === 1
        ? [
            '-hide_banner',
            '-loglevel',
            'error',
            '-fflags',
            'nobuffer',
            '-flags',
            'low_delay',
            '-analyzeduration',
            '0',
            '-probesize',
            '32768',
            '-f',
            'h264',
            '-r',
            String(ch.fps || 30),
            '-i',
            'pipe:0',
            '-c:v',
            'copy',
            '-f',
            'mpegts',
            '-mpegts_flags',
            '+resend_headers',
            'pipe:1',
          ]
        : [
            '-hide_banner',
            '-loglevel',
            'error',
            '-fflags',
            'nobuffer',
            '-flags',
            'low_delay',
            '-i',
            'pipe:0',
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-tune',
            'zerolatency',
            '-pix_fmt',
            'yuv420p',
            '-f',
            'mpegts',
            'pipe:1',
          ];

    const proc = spawn('ffmpeg', args, { shell: false });

    res.writeHead(200, {
      'Content-Type': 'video/mp2t',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
      'X-DualLink-Channel': String(channelId),
      'X-DualLink-Transport': 'mpegts-zero-transcode',
    });

    const sub: HttpTsSubscriber = {
      id,
      res,
      proc,
      started: false,
    };

    proc.stdout.on('data', (chunk: Buffer) => {
      if (!res.writableEnded) {
        res.write(chunk);
      }
    });

    proc.stdin.on('error', () => {
      // ignore EPIPE on shutdown
    });

    const cleanup = () => {
      if (ch.tsHttpSubscribers.delete(id)) {
        try {
          proc.stdin.end();
        } catch {
          // ignore
        }
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        this.broadcastTelemetry(session);
      }
    };

    proc.on('exit', () => {
      cleanup();
      if (!res.writableEnded) {
        res.end();
      }
    });
    proc.on('error', () => {
      cleanup();
      if (!res.writableEnded) {
        res.end();
      }
    });

    res.on('close', cleanup);
    res.on('error', cleanup);

    ch.tsHttpSubscribers.set(id, sub);

    // Seed with init + latest keyframe immediately
    if (ch.initSegmentPayload && proc.stdin.writable) {
      proc.stdin.write(ch.initSegmentPayload);
    }
    if (ch.lastKeyframePayload && proc.stdin.writable) {
      proc.stdin.write(ch.lastKeyframePayload);
      sub.started = true;
    }

    session.lastActivityAt = Date.now();
    this.broadcastTelemetry(session);
  }

  startRtmpRelay(
    session: LiveSession,
    channelId: ChannelId,
    rtmpUrl: string,
    streamKey: string,
    injectSilentAudio: boolean,
  ): { ok: true; snapshot: SessionSnapshot } | { ok: false; error: string } {
    const validated = validateRtmpDestination(rtmpUrl, streamKey);
    if (!validated.ok) {
      return validated;
    }

    const ch = session.channels[channelId];
    this.stopRtmpRelay(session, channelId);

    const { fullUrl, displayHost } = validated.value;
    ch.rtmp.targetUrl = fullUrl;
    ch.rtmp.targetHost = displayHost;
    ch.rtmp.injectSilentAudio = injectSilentAudio;
    ch.rtmp.status = 'connecting';
    ch.rtmp.startedAt = Date.now();
    ch.rtmp.bytesRelayed = 0;
    ch.rtmp.droppedFrames = 0;
    ch.rtmp.lastError = null;
    ch.rtmp.codecMode = ch.codecMode;
    ch.rtmp.fps = ch.fps || 30;
    ch.rtmp.receivedKeyframe = false;

    const args = this.buildFfmpegRtmpArgs(
      ch.codecMode,
      ch.fps || 30,
      injectSilentAudio,
      fullUrl,
    );

    const proc = spawn('ffmpeg', args, { shell: false });
    ch.rtmp.proc = proc;

    let stderrTail = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderrTail = (stderrTail + text).slice(-600);
      // Detect active frame output from FFmpeg stats or progress
      if (
        ch.rtmp.status === 'connecting' &&
        (text.includes('Output #0, flv') ||
          text.includes('frame=') ||
          text.includes('Stream mapping:'))
      ) {
        ch.rtmp.status = 'live';
        this.broadcastTelemetry(session);
      }
    });

    proc.stdin.on('error', () => {
      // EPIPE handled on exit
    });

    proc.on('error', (err) => {
      if (ch.rtmp.proc === proc) {
        ch.rtmp.proc = null;
        ch.rtmp.status = 'error';
        ch.rtmp.lastError = sanitizeFfmpegError(err.message);
        this.broadcastTelemetry(session);
      }
    });

    proc.on('exit', (code, signal) => {
      if (ch.rtmp.proc === proc) {
        ch.rtmp.proc = null;
        if (signal === 'SIGTERM' || signal === 'SIGINT') {
          ch.rtmp.status = 'idle';
        } else if (code !== 0) {
          ch.rtmp.status = 'error';
          const lastLines = stderrTail
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .slice(-2)
            .join(' | ');
          ch.rtmp.lastError =
            sanitizeFfmpegError(lastLines) ||
            `RTMP relay exited with code ${String(code)}`;
        } else {
          ch.rtmp.status = 'idle';
        }
        this.broadcastTelemetry(session);
      }
    });

    // If channel is already streaming, immediately feed init/keyframe so RTMP locks on fast
    if (ch.active && proc.stdin.writable) {
      if (ch.initSegmentPayload) {
        proc.stdin.write(ch.initSegmentPayload);
      }
      if (ch.lastKeyframePayload) {
        proc.stdin.write(ch.lastKeyframePayload);
        ch.rtmp.receivedKeyframe = true;
        ch.rtmp.bytesRelayed += ch.lastKeyframePayload.byteLength;
      }
    }

    this.broadcastTelemetry(session);
    return { ok: true, snapshot: this.getSnapshot(session) };
  }

  stopRtmpRelay(session: LiveSession, channelId: ChannelId): SessionSnapshot {
    const ch = session.channels[channelId];
    const proc = ch.rtmp.proc;
    ch.rtmp.proc = null;
    ch.rtmp.status = 'idle';
    ch.rtmp.startedAt = null;
    ch.rtmp.receivedKeyframe = false;
    ch.rtmp.targetUrl = null;
    if (proc) {
      try {
        proc.stdin.end();
      } catch {
        // ignore
      }
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    this.broadcastTelemetry(session);
    return this.getSnapshot(session);
  }

  shutdownAll(): void {
    if (this.telemetryTimer) {
      clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    for (const sessionId of Array.from(this.sessions.keys())) {
      this.destroySession(sessionId);
    }
  }

  private buildFfmpegRtmpArgs(
    codecMode: CodecMode,
    fps: number,
    injectSilentAudio: boolean,
    targetUrl: string,
  ): string[] {
    const safeFps = String(Math.max(5, Math.min(60, Math.round(fps || 30))));

    if (codecMode === 1) {
      // 2026 zero-transcode H.264 Annex-B -> FLV/RTMP passthrough
      const args: string[] = [
        '-hide_banner',
        '-loglevel',
        'info',
        '-fflags',
        'nobuffer',
        '-flags',
        'low_delay',
        '-analyzeduration',
        '0',
        '-probesize',
        '32768',
        '-f',
        'h264',
        '-r',
        safeFps,
        '-i',
        'pipe:0',
      ];
      if (injectSilentAudio) {
        args.push(
          '-f',
          'lavfi',
          '-i',
          'anullsrc=channel_layout=stereo:sample_rate=44100',
          '-map',
          '0:v:0',
          '-map',
          '1:a:0',
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-b:a',
          '64k',
          '-ar',
          '44100',
          '-shortest',
        );
      } else {
        args.push('-c:v', 'copy', '-an');
      }
      args.push(
        '-f',
        'flv',
        '-flvflags',
        'no_duration_filesize',
        targetUrl,
      );
      return args;
    }

    // Fallback for browsers without WebCodecs (MediaRecorder WebM/MP4 -> low-latency H.264 RTMP)
    const args: string[] = [
      '-hide_banner',
      '-loglevel',
      'info',
      '-fflags',
      'nobuffer',
      '-flags',
      'low_delay',
      '-i',
      'pipe:0',
    ];
    if (injectSilentAudio) {
      args.push(
        '-f',
        'lavfi',
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=44100',
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-c:a',
        'aac',
        '-b:a',
        '64k',
      );
    } else {
      args.push('-an');
    }
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-tune',
      'zerolatency',
      '-pix_fmt',
      'yuv420p',
      '-g',
      String(Math.max(15, Number(safeFps) * 2)),
      '-f',
      'flv',
      '-flvflags',
      'no_duration_filesize',
      targetUrl,
    );
    return args;
  }

  private handleControlMessage(
    session: LiveSession,
    ws: WebSocket,
    rawText: string,
  ): void {
    try {
      const msg = JSON.parse(rawText) as {
        type?: string;
        channelId?: number;
        label?: string;
        codecMode?: number;
        codecLabel?: string;
        width?: number;
        height?: number;
        fps?: number;
        ts?: number;
      };

      if (msg.type === 'ping') {
        this.sendJson(ws, { type: 'pong', ts: msg.ts ?? Date.now() });
        return;
      }

      if (msg.channelId !== 1 && msg.channelId !== 2) return;
      const ch = session.channels[msg.channelId];

      if (msg.type === 'channel:meta') {
        if (typeof msg.label === 'string' && msg.label.trim()) {
          ch.label = msg.label.trim().slice(0, 64);
        }
        if (msg.codecMode === 1 || msg.codecMode === 2) {
          ch.codecMode = msg.codecMode;
        }
        if (typeof msg.codecLabel === 'string' && msg.codecLabel.trim()) {
          ch.codecLabel = msg.codecLabel.trim().slice(0, 48);
        }
        if (typeof msg.width === 'number' && msg.width > 0) {
          ch.width = Math.min(3840, Math.round(msg.width));
        }
        if (typeof msg.height === 'number' && msg.height > 0) {
          ch.height = Math.min(2160, Math.round(msg.height));
        }
        if (typeof msg.fps === 'number' && msg.fps > 0) {
          ch.fps = Math.max(5, Math.min(120, Math.round(msg.fps)));
        }
        ch.active = true;
        this.broadcastTelemetry(session);
      } else if (msg.type === 'channel:stop') {
        this.markChannelStopped(session, msg.channelId);
        this.broadcastTelemetry(session);
      }
    } catch {
      // ignore malformed JSON
    }
  }

  private handleBinaryFrame(session: LiveSession, rawPacket: Uint8Array): void {
    const parsed = decodeBinaryPacket(rawPacket);
    if (!parsed) return;

    const ch = session.channels[parsed.channelId];
    ch.active = true;
    ch.codecMode = parsed.codecMode;
    ch.fps = parsed.fps || ch.fps;
    ch.totalFrames += 1;
    ch.totalBytes += parsed.payload.byteLength;
    ch.windowFrames += 1;
    ch.windowBytes += parsed.payload.byteLength;
    ch.lastFrameAt = Date.now();

    if (parsed.isInitSegment) {
      ch.initSegmentRawPacket = new Uint8Array(rawPacket);
      ch.initSegmentPayload = new Uint8Array(parsed.payload);
    }

    if (parsed.isKeyframe) {
      ch.lastKeyframeRawPacket = new Uint8Array(rawPacket);
      ch.lastKeyframePayload = new Uint8Array(parsed.payload);
    }

    // 1. Fan out to independent RTMP FFmpeg relay (zero-transcode passthrough)
    if (ch.rtmp.proc && ch.rtmp.proc.stdin.writable) {
      if (!ch.rtmp.receivedKeyframe) {
        if (parsed.isKeyframe || parsed.isInitSegment || parsed.codecMode === 2) {
          ch.rtmp.receivedKeyframe = true;
        }
      }
      if (ch.rtmp.receivedKeyframe) {
        const queued = ch.rtmp.proc.stdin.writableLength;
        if (queued > MAX_FFMPEG_BACKPRESSURE_BYTES && !parsed.isKeyframe) {
          ch.rtmp.droppedFrames += 1;
        } else {
          ch.rtmp.proc.stdin.write(parsed.payload);
          ch.rtmp.bytesRelayed += parsed.payload.byteLength;
        }
      }
    }

    // 2. Fan out to Raw H.264 Annex-B Termux HTTP pullers
    for (const [subId, sub] of ch.rawHttpSubscribers.entries()) {
      if (sub.res.writableEnded || sub.res.destroyed) {
        ch.rawHttpSubscribers.delete(subId);
        continue;
      }
      if (!sub.started) {
        if (parsed.isKeyframe || parsed.codecMode === 2) {
          sub.started = true;
        } else {
          continue;
        }
      }
      if (
        sub.res.writableLength < MAX_FFMPEG_BACKPRESSURE_BYTES ||
        parsed.isKeyframe
      ) {
        sub.res.write(parsed.payload);
      }
    }

    // 3. Fan out to MPEG-TS Termux HTTP pullers
    for (const [subId, sub] of ch.tsHttpSubscribers.entries()) {
      if (sub.res.writableEnded || !sub.proc.stdin.writable) {
        ch.tsHttpSubscribers.delete(subId);
        continue;
      }
      if (!sub.started) {
        if (parsed.isKeyframe || parsed.codecMode === 2) {
          sub.started = true;
        } else {
          continue;
        }
      }
      if (
        sub.proc.stdin.writableLength < MAX_FFMPEG_BACKPRESSURE_BYTES ||
        parsed.isKeyframe
      ) {
        sub.proc.stdin.write(parsed.payload);
      }
    }

    // 4. Fan out to Multichannel Binary WebSocket watchers (Watch Room & Termux Python/Node apps)
    for (const watcher of session.watchers) {
      if (watcher.ws.readyState !== 1) continue;
      if (!watcher.channels.has(parsed.channelId)) continue;

      if (!watcher.synced[parsed.channelId]) {
        if (parsed.isKeyframe || parsed.isInitSegment || parsed.codecMode === 2) {
          watcher.synced[parsed.channelId] = true;
        } else {
          continue;
        }
      }

      if (
        watcher.ws.bufferedAmount > MAX_WS_WATCHER_BUFFERED_BYTES &&
        !parsed.isKeyframe
      ) {
        continue;
      }
      watcher.ws.send(rawPacket, { binary: true });
    }
  }

  private markChannelStopped(session: LiveSession, channelId: ChannelId): void {
    const ch = session.channels[channelId];
    ch.active = false;
    ch.measuredFps = 0;
    ch.bitrateKbps = 0;
    ch.windowBytes = 0;
    ch.windowFrames = 0;
    ch.lastKeyframeRawPacket = null;
    ch.lastKeyframePayload = null;
    ch.initSegmentPayload = null;
    ch.initSegmentRawPacket = null;
    if (ch.rtmp.proc) {
      this.stopRtmpRelay(session, channelId);
    }
  }

  private tickTelemetry(): void {
    const now = Date.now();
    for (const session of this.sessions.values()) {
      for (const chId of [1, 2] as const) {
        const ch = session.channels[chId];
        ch.measuredFps = ch.windowFrames;
        ch.bitrateKbps = Math.round((ch.windowBytes * 8) / 1000);
        ch.windowBytes = 0;
        ch.windowFrames = 0;

        // Mark stale if no frames for > 4s
        if (ch.active && ch.lastFrameAt && now - ch.lastFrameAt > 4000) {
          ch.measuredFps = 0;
          ch.bitrateKbps = 0;
        }
      }

      if (session.publisherWs || session.watchers.size > 0) {
        this.broadcastTelemetry(session);
      }
    }
    this.pruneExpiredSessions();
  }

  private broadcastTelemetry(session: LiveSession): void {
    const payload = JSON.stringify({
      type: 'telemetry',
      snapshot: this.getSnapshot(session),
    });

    if (session.publisherWs && session.publisherWs.readyState === 1) {
      session.publisherWs.send(payload);
    }
    for (const watcher of session.watchers) {
      if (watcher.ws.readyState === 1) {
        watcher.ws.send(payload);
      }
    }
  }

  private sendJson(ws: WebSocket, obj: unknown): void {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(obj));
    }
  }

  private destroySession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.stopRtmpRelay(session, 1);
    this.stopRtmpRelay(session, 2);

    for (const chId of [1, 2] as const) {
      const ch = session.channels[chId];
      for (const sub of ch.rawHttpSubscribers.values()) {
        try {
          sub.res.end();
        } catch {
          // ignore
        }
      }
      ch.rawHttpSubscribers.clear();
      for (const sub of ch.tsHttpSubscribers.values()) {
        try {
          sub.proc.kill('SIGTERM');
          sub.res.end();
        } catch {
          // ignore
        }
      }
      ch.tsHttpSubscribers.clear();
    }

    if (session.publisherWs) {
      try {
        session.publisherWs.close();
      } catch {
        // ignore
      }
    }
    for (const watcher of session.watchers) {
      try {
        watcher.ws.close();
      } catch {
        // ignore
      }
    }
    session.watchers.clear();
    this.sessions.delete(sessionId);
  }

  private pruneExpiredSessions(): void {
    const now = Date.now();
    for (const [id, session] of this.sessions.entries()) {
      const idle =
        !session.publisherWs &&
        session.watchers.size === 0 &&
        now - session.lastActivityAt > SESSION_IDLE_TTL_MS;
      if (idle) {
        this.destroySession(id);
      }
    }
  }
}

export const streamHub = new StreamHub();
