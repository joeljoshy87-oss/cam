import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import next from 'next';
import { WebSocketServer } from 'ws';
import type { ChannelId } from './lib/protocol.ts';
import { streamHub } from './lib/stream-hub.ts';

const dev = process.env.NODE_ENV !== 'production';
const hostname = '0.0.0.0';
const port = Number(process.env.PORT || 3000);

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

function readJsonBody(req: IncomingMessage, maxBytes = 16384): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function extractToken(req: IncomingMessage, url: URL): string | null {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return url.searchParams.get('token');
}

function getOrigin(req: IncomingMessage): string {
  const proto =
    (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim() ||
    'http';
  const host =
    (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() ||
    req.headers.host ||
    `localhost:${port}`;
  return `${proto}://${host}`;
}

app.prepare().then(() => {
  const wssIngest = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  const wssWatch = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = req.method || 'GET';

      // 1. Health check
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, timestamp: Date.now() });
        return;
      }

      // 2. Create a new multichannel session
      if (method === 'POST' && pathname === '/api/sessions') {
        const created = streamHub.createSession();
        sendJson(res, 201, created);
        return;
      }

      // 3. Get session status snapshot (requires readToken or ingestToken)
      const sessionGetMatch = /^\/api\/sessions\/([A-Za-z0-9_-]{6,32})$/.exec(pathname);
      if (method === 'GET' && sessionGetMatch) {
        const session = streamHub.getSession(sessionGetMatch[1]);
        if (!session) {
          sendJson(res, 404, { error: 'Session not found or expired.' });
          return;
        }
        const token = extractToken(req, url);
        if (!streamHub.verifyReadOrIngestToken(session, token)) {
          sendJson(res, 401, { error: 'Valid session token is required.' });
          return;
        }
        sendJson(res, 200, { snapshot: streamHub.getSnapshot(session) });
        return;
      }

      // 4. Configure & toggle RTMP relay per channel (requires ingestToken)
      const rtmpMatch = /^\/api\/sessions\/([A-Za-z0-9_-]{6,32})\/rtmp$/.exec(pathname);
      if (method === 'POST' && rtmpMatch) {
        const session = streamHub.getSession(rtmpMatch[1]);
        if (!session) {
          sendJson(res, 404, { error: 'Session not found or expired.' });
          return;
        }
        const token = extractToken(req, url);
        if (!streamHub.verifyIngestToken(session, token)) {
          sendJson(res, 403, { error: 'Publisher ingest token required.' });
          return;
        }

        let body: {
          channelId?: number;
          action?: string;
          rtmpUrl?: string;
          streamKey?: string;
          injectSilentAudio?: boolean;
        };
        try {
          body = (await readJsonBody(req)) as typeof body;
        } catch (err) {
          sendJson(res, 400, {
            error: err instanceof Error ? err.message : 'Invalid request body',
          });
          return;
        }

        if (body.channelId !== 1 && body.channelId !== 2) {
          sendJson(res, 400, { error: 'channelId must be 1 or 2.' });
          return;
        }

        if (body.action === 'stop') {
          const snapshot = streamHub.stopRtmpRelay(session, body.channelId);
          sendJson(res, 200, { ok: true, snapshot });
          return;
        }

        if (body.action === 'start') {
          const result = streamHub.startRtmpRelay(
            session,
            body.channelId,
            body.rtmpUrl || '',
            body.streamKey || '',
            body.injectSilentAudio !== false,
          );
          if (!result.ok) {
            sendJson(res, 400, { error: result.error });
            return;
          }
          sendJson(res, 200, { ok: true, snapshot: result.snapshot });
          return;
        }

        sendJson(res, 400, { error: 'action must be "start" or "stop".' });
        return;
      }

      // 5. Termux JSON manifest endpoint (machine-readable discovery of both channels)
      const manifestMatch = /^\/api\/stream\/([A-Za-z0-9_-]{6,32})\/manifest\.json$/.exec(
        pathname,
      );
      if (method === 'GET' && manifestMatch) {
        const session = streamHub.getSession(manifestMatch[1]);
        if (!session) {
          sendJson(res, 404, { error: 'Session not found or expired.' });
          return;
        }
        const token = extractToken(req, url);
        if (!streamHub.verifyReadOrIngestToken(session, token)) {
          sendJson(res, 401, { error: 'Valid stream token is required.' });
          return;
        }
        const origin = getOrigin(req);
        const wsOrigin = origin.replace(/^http/, 'ws');
        const q = encodeURIComponent(session.readToken);
        const snapshot = streamHub.getSnapshot(session);

        sendJson(res, 200, {
          sessionId: session.sessionId,
          protocol: 'duallink-v1-annexb-multiplex',
          binaryHeaderBytes: 14,
          endpoints: {
            multiplexedWs: `${wsOrigin}/ws/watch/${session.sessionId}?token=${q}&channels=1,2`,
            ch1RawH264: `${origin}/api/stream/${session.sessionId}/ch1.h264?token=${q}`,
            ch2RawH264: `${origin}/api/stream/${session.sessionId}/ch2.h264?token=${q}`,
            ch1MpegTs: `${origin}/api/stream/${session.sessionId}/ch1.ts?token=${q}`,
            ch2MpegTs: `${origin}/api/stream/${session.sessionId}/ch2.ts?token=${q}`,
            watchPage: `${origin}/watch/${session.sessionId}?token=${q}`,
          },
          channels: snapshot.channels,
        });
        return;
      }

      // 6. Direct Termux HTTP chunked stream endpoints: ch1.h264, ch2.h264, ch1.ts, ch2.ts
      const streamMatch =
        /^\/api\/stream\/([A-Za-z0-9_-]{6,32})\/ch([12])\.(h264|ts)$/.exec(pathname);
      if (method === 'GET' && streamMatch) {
        const sessionId = streamMatch[1];
        const channelId = Number(streamMatch[2]) as ChannelId;
        const format = streamMatch[3] as 'h264' | 'ts';

        const session = streamHub.getSession(sessionId);
        if (!session) {
          sendJson(res, 404, { error: 'Session not found or expired.' });
          return;
        }
        const token = extractToken(req, url);
        if (!streamHub.verifyReadOrIngestToken(session, token)) {
          sendJson(res, 401, { error: 'Valid stream token is required.' });
          return;
        }

        if (format === 'h264') {
          streamHub.attachRawHttpPuller(session, channelId, res);
        } else {
          streamHub.attachMpegTsHttpPuller(session, channelId, res);
        }
        return;
      }

      // Delegate everything else to Next.js App Router
      await handle(req, res);
    } catch (err) {
      console.error('Server request error:', err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal server error' });
      }
    }
  });

  // WebSocket Upgrade router for multiplexed binary ingest & watch
  server.on('upgrade', (req, socket, head) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      const ingestMatch = /^\/ws\/ingest\/([A-Za-z0-9_-]{6,32})$/.exec(pathname);
      if (ingestMatch) {
        const session = streamHub.getSession(ingestMatch[1]);
        const token = extractToken(req, url);
        if (!session || !streamHub.verifyIngestToken(session, token)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wssIngest.handleUpgrade(req, socket, head, (ws) => {
          streamHub.attachPublisher(session, ws);
        });
        return;
      }

      const watchMatch = /^\/ws\/watch\/([A-Za-z0-9_-]{6,32})$/.exec(pathname);
      if (watchMatch) {
        const session = streamHub.getSession(watchMatch[1]);
        const token = extractToken(req, url);
        if (!session || !streamHub.verifyReadOrIngestToken(session, token)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }

        const chParam = url.searchParams.get('channels') || '1,2';
        const channels = new Set<ChannelId>();
        for (const part of chParam.split(',')) {
          const n = Number(part.trim());
          if (n === 1 || n === 2) channels.add(n);
        }
        if (channels.size === 0) {
          channels.add(1);
          channels.add(2);
        }

        wssWatch.handleUpgrade(req, socket, head, (ws) => {
          streamHub.attachWatcher(session, ws, channels);
        });
        return;
      }

      // Close unrecognized non-Next WebSocket paths gracefully
      if (!pathname.startsWith('/_next/')) {
        socket.destroy();
      }
    } catch {
      socket.destroy();
    }
  });

  const gracefulShutdown = () => {
    streamHub.shutdownAll();
    server.close(() => {
      process.exit(0);
    });
  };

  process.on('SIGTERM', gracefulShutdown);
  process.on('SIGINT', gracefulShutdown);

  server.listen(port, hostname, () => {
    console.log(`DualLink Studio server listening on http://${hostname}:${port}`);
  });
});
