export interface ValidatedRtmpTarget {
  fullUrl: string;
  displayHost: string;
}

const CONTROL_OR_SPACE_RE = /[\s\x00-\x1f\x7f"'`$|;&<>\\]/;

function isPrivateOrBlockedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (
    lower === 'localhost' ||
    lower === 'localhost.localdomain' ||
    !lower.includes('.') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === 'metadata.google.internal' ||
    lower === '::1' ||
    lower === '0.0.0.0' ||
    lower === '::'
  ) {
    return true;
  }

  // IPv6 loopback / unique local / link-local / IPv4-mapped loopback
  if (
    lower.startsWith('fe80:') ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('::ffff:127.') ||
    lower.startsWith('::ffff:10.') ||
    lower.startsWith('::ffff:192.168.') ||
    lower.startsWith('::ffff:169.254.')
  ) {
    return true;
  }

  // Check dotted IPv4
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  }

  return false;
}

/**
 * Validates and safely constructs an outbound RTMP/RTMPS URL + stream key.
 * Rejects non-RTMP schemes, internal/metadata hosts, and argument/shell characters.
 */
export function validateRtmpDestination(
  rtmpUrlRaw: string,
  streamKeyRaw: string,
): { ok: true; value: ValidatedRtmpTarget } | { ok: false; error: string } {
  const trimmedUrl = (rtmpUrlRaw || '').trim();
  const trimmedKey = (streamKeyRaw || '').trim();

  if (!trimmedUrl) {
    return { ok: false, error: 'RTMP server URL is required.' };
  }
  if (trimmedUrl.length > 512) {
    return { ok: false, error: 'RTMP server URL exceeds maximum length.' };
  }
  if (CONTROL_OR_SPACE_RE.test(trimmedUrl)) {
    return {
      ok: false,
      error: 'RTMP URL contains invalid whitespace or control characters.',
    };
  }
  if (trimmedUrl.startsWith('-')) {
    return { ok: false, error: 'RTMP URL must begin with rtmp:// or rtmps://.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    return { ok: false, error: 'Enter a valid rtmp:// or rtmps:// URL.' };
  }

  if (parsed.protocol !== 'rtmp:' && parsed.protocol !== 'rtmps:') {
    return {
      ok: false,
      error: 'Only rtmp:// and rtmps:// protocols are permitted.',
    };
  }

  if (!parsed.hostname) {
    return { ok: false, error: 'RTMP URL is missing a valid hostname.' };
  }

  if (isPrivateOrBlockedHost(parsed.hostname)) {
    return {
      ok: false,
      error:
        'Private, loopback, or cloud-metadata hosts cannot be targeted from the relay server. Use a public RTMP endpoint (or pull into Termux using the Share Link).',
    };
  }

  if (trimmedKey) {
    if (trimmedKey.length > 256) {
      return { ok: false, error: 'Stream key exceeds maximum length.' };
    }
    if (CONTROL_OR_SPACE_RE.test(trimmedKey) || trimmedKey.startsWith('-')) {
      return {
        ok: false,
        error: 'Stream key contains disallowed characters.',
      };
    }
  }

  const baseNormalized = trimmedUrl.replace(/\/+$/, '');
  const fullUrl = trimmedKey
    ? `${baseNormalized}/${trimmedKey.replace(/^\/+/, '')}`
    : baseNormalized;

  const displayHost = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;

  return {
    ok: true,
    value: {
      fullUrl,
      displayHost,
    },
  };
}

/**
 * Strips sensitive stream keys or credentials from FFmpeg stderr lines before showing UI status.
 */
export function sanitizeFfmpegError(raw: string): string {
  return raw
    .replace(/rtmps?:\/\/[^\s'"]+/gi, '[rtmp-target]')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 220);
}
