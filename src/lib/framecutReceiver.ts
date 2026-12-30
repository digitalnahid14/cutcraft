export interface FramecutMetadata {
  id?: string;
  title?: string;
  duration?: number;
  width?: number;
  height?: number;
  aspectRatio?: string;
  clipCount?: number;
  hasAudio?: boolean;
  createdAt?: string;
  source?: string;
  mimeType?: string;
  size?: number;
}

export interface FramecutHandoffParams {
  source: 'framecut';
  importUrl: string | null;
  expectedOrigin: string | null;
  importUrlInvalid: boolean;
  handoffId: string | null;
  meta: FramecutMetadata | null;
}

export type FramecutReceiveOutcome =
  | {
      ok: true;
      file: File;
      metadata: FramecutMetadata | null;
      transport: 'fetch' | 'postMessage';
    }
  | {
      ok: false;
      reason: 'invalid_url' | 'expired' | 'oversized' | 'origin_mismatch' | 'fetch_failed';
      message: string;
      detail?: string;
    };

const FRAMECUT_QUERY_KEYS = ['source', 'importUrl', 'meta', 'handoffId'] as const;
const MAX_META_ENCODED_CHARS = 32_768;
const MAX_HANDOFF_ID_CHARS = 200;
const MAX_VIDEO_BYTES = 300 * 1024 * 1024; // 300 MB client-side guard for short-form Studio editor
const FETCH_HEADERS_TIMEOUT_MS = 8_000;
const FETCH_BODY_TIMEOUT_MS = 90_000;
const POSTMESSAGE_TIMEOUT_MS = 15_000;
const POSTMESSAGE_RETRY_PING_MS = 1_500;

function isSafeHttpUrl(raw: string): URL | null {
  try {
    const trimmed = raw.trim();
    if (!/^https?:\/\//i.test(trimmed)) return null;
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed;
  } catch {
    return null;
  }
}

function asTrimmedString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

function asFiniteNumber(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value < min || value > max) return undefined;
  return value;
}

export function decodeBase64UrlJson(encoded: string): unknown | null {
  if (!encoded || encoded.length > MAX_META_ENCODED_CHARS) return null;
  try {
    if (!/^[A-Za-z0-9\-_]+=*$/.test(encoded)) return null;

    let base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const padRemainder = base64.length % 4;
    if (padRemainder === 1) return null;
    if (padRemainder > 0) {
      base64 += '='.repeat(4 - padRemainder);
    }

    const binary = window.atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const jsonText = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    const parsed: unknown = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function sanitizeFramecutMetadata(raw: unknown): FramecutMetadata | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const meta: FramecutMetadata = {};
  const id = asTrimmedString(obj.id, 120);
  if (id) meta.id = id;

  const title = asTrimmedString(obj.title, 160);
  if (title) meta.title = title;

  const duration = asFiniteNumber(obj.duration, 0, 60 * 60 * 4);
  if (duration !== undefined) meta.duration = duration;

  const width = asFiniteNumber(obj.width, 1, 16_384);
  if (width !== undefined) meta.width = Math.round(width);

  const height = asFiniteNumber(obj.height, 1, 16_384);
  if (height !== undefined) meta.height = Math.round(height);

  const aspectRatio = asTrimmedString(obj.aspectRatio, 24);
  if (aspectRatio) meta.aspectRatio = aspectRatio;

  const clipCount = asFiniteNumber(obj.clipCount, 0, 1000);
  if (clipCount !== undefined) meta.clipCount = Math.round(clipCount);

  if (typeof obj.hasAudio === 'boolean') meta.hasAudio = obj.hasAudio;

  const createdAt = asTrimmedString(obj.createdAt, 64);
  if (createdAt) meta.createdAt = createdAt;

  const source = asTrimmedString(obj.source, 64);
  if (source) meta.source = source;

  const mimeType = asTrimmedString(obj.mimeType, 80);
  if (mimeType && /^video\/[a-z0-9.+-]+$/i.test(mimeType)) {
    meta.mimeType = mimeType.toLowerCase();
  }

  const size = asFiniteNumber(obj.size, 0, MAX_VIDEO_BYTES * 2);
  if (size !== undefined) meta.size = Math.round(size);

  return Object.keys(meta).length > 0 ? meta : null;
}

export function sanitizeFramecutFilename(title?: string, fallbackId?: string): string {
  const rawBase = (title || '').trim() || (fallbackId ? `framecut-${fallbackId}` : 'framecut-video');
  const cleaned = rawBase
    .replace(/\.(mp4|webm|mov|m4v|mkv)$/i, '')
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, ' ')
    .replace(/\.{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);

  const safeStem = cleaned.replace(/^\.+|\.+$/g, '') || 'framecut-video';
  return `${safeStem}.mp4`;
}

function resolveVideoMimeType(blob: Blob, metadata: FramecutMetadata | null, headerType?: string | null): string {
  const candidates = [blob.type, headerType || '', metadata?.mimeType || ''];
  for (const raw of candidates) {
    const base = raw.split(';')[0].trim().toLowerCase();
    if (base.startsWith('video/')) return base;
  }
  return 'video/mp4';
}

function isNonVideoErrorMime(rawType: string | null | undefined): boolean {
  if (!rawType) return false;
  const base = rawType.split(';')[0].trim().toLowerCase();
  return (
    base === 'text/html' ||
    base === 'application/xhtml+xml' ||
    base === 'application/json' ||
    base === 'text/plain' ||
    base === 'application/xml' ||
    base === 'text/xml'
  );
}

export function parseFramecutHandoffParams(search: string): FramecutHandoffParams | null {
  const params = new URLSearchParams(search);
  const sourceParam = params.get('source');
  if (!sourceParam || sourceParam.toLowerCase() !== 'framecut') {
    return null;
  }

  const rawImportUrl = params.get('importUrl');
  const parsedUrl = rawImportUrl ? isSafeHttpUrl(rawImportUrl) : null;
  const importUrlInvalid = Boolean(rawImportUrl && !parsedUrl);

  const rawHandoffId = params.get('handoffId');
  const handoffId = asTrimmedString(rawHandoffId, MAX_HANDOFF_ID_CHARS) ?? null;

  const rawMeta = params.get('meta');
  const decodedMeta = rawMeta ? decodeBase64UrlJson(rawMeta) : null;
  const meta = sanitizeFramecutMetadata(decodedMeta);

  return {
    source: 'framecut',
    importUrl: parsedUrl ? parsedUrl.toString() : null,
    expectedOrigin: parsedUrl ? parsedUrl.origin : null,
    importUrlInvalid,
    handoffId,
    meta,
  };
}

export function clearFramecutQueryParams(): void {
  try {
    const url = new URL(window.location.href);
    let changed = false;
    for (const key of FRAMECUT_QUERY_KEYS) {
      if (url.searchParams.has(key)) {
        url.searchParams.delete(key);
        changed = true;
      }
    }
    if (!changed) return;
    const nextSearch = url.searchParams.toString();
    const nextRelative = `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`;
    window.history.replaceState(window.history.state, '', nextRelative);
  } catch {
    // Ignore history API restrictions in unusual browser contexts
  }
}

interface FetchAttemptResult {
  ok: false;
  expired: boolean;
  oversized: boolean;
  status?: number;
  detail: string;
}

async function fetchImportOnce(
  importUrl: string,
  meta: FramecutMetadata | null,
  credentials: RequestCredentials
): Promise<{ ok: true; file: File } | FetchAttemptResult> {
  const controller = new AbortController();
  let timedOut = false;
  let headersTimer: number | null = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, FETCH_HEADERS_TIMEOUT_MS);
  let bodyTimer: number | null = null;

  try {
    const res = await fetch(importUrl, {
      method: 'GET',
      mode: 'cors',
      credentials,
      signal: controller.signal,
    });

    if (headersTimer !== null) {
      window.clearTimeout(headersTimer);
      headersTimer = null;
    }

    if (!res.ok) {
      const expired = res.status === 404 || res.status === 410;
      return {
        ok: false,
        expired,
        oversized: false,
        status: res.status,
        detail: expired
          ? `HTTP ${res.status} (temporary link expired or missing)`
          : `HTTP ${res.status} from Framecut link`,
      };
    }

    const contentType = res.headers.get('content-type');
    if (isNonVideoErrorMime(contentType)) {
      return {
        ok: false,
        expired: false,
        oversized: false,
        detail: `Link returned ${contentType?.split(';')[0] || 'non-video content'} instead of an MP4 video`,
      };
    }

    const contentLengthRaw = res.headers.get('content-length');
    if (contentLengthRaw) {
      const lengthNum = Number(contentLengthRaw);
      if (Number.isFinite(lengthNum) && lengthNum > MAX_VIDEO_BYTES) {
        return {
          ok: false,
          expired: false,
          oversized: true,
          detail: `Video size (${Math.round(lengthNum / (1024 * 1024))} MB) exceeds 300 MB limit`,
        };
      }
    }

    bodyTimer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, FETCH_BODY_TIMEOUT_MS);
    const blob = await res.blob();
    if (bodyTimer !== null) {
      window.clearTimeout(bodyTimer);
      bodyTimer = null;
    }

    if (!blob || blob.size === 0 || isNonVideoErrorMime(blob.type)) {
      return {
        ok: false,
        expired: false,
        oversized: false,
        detail: blob?.size === 0 ? 'Downloaded video was empty' : 'Link did not return valid video data',
      };
    }
    if (blob.size > MAX_VIDEO_BYTES) {
      return {
        ok: false,
        expired: false,
        oversized: true,
        detail: `Video size (${Math.round(blob.size / (1024 * 1024))} MB) exceeds 300 MB limit`,
      };
    }

    const mimeType = resolveVideoMimeType(blob, meta, contentType);
    const fileName = sanitizeFramecutFilename(meta?.title, meta?.id);
    const file = new File([blob], fileName, { type: mimeType });
    return { ok: true, file };
  } catch (err) {
    if (timedOut) {
      return {
        ok: false,
        expired: false,
        oversized: false,
        detail: 'Direct link timed out before responding',
      };
    }
    const errMsg = err instanceof Error ? err.message : '';
    return {
      ok: false,
      expired: false,
      oversized: false,
      detail: errMsg ? `Direct fetch blocked (${errMsg})` : 'Direct fetch blocked by CORS or network',
    };
  } finally {
    if (headersTimer !== null) window.clearTimeout(headersTimer);
    if (bodyTimer !== null) window.clearTimeout(bodyTimer);
  }
}

async function tryFetchImportUrl(
  importUrl: string,
  meta: FramecutMetadata | null
): Promise<{ ok: true; file: File } | FetchAttemptResult> {
  const first = await fetchImportOnce(importUrl, meta, 'omit');
  if (first.ok || first.expired || first.oversized) {
    return first;
  }

  // Retry once with credentials only for auth-gated endpoints (e.g. private preview cookies)
  if (first.status === 401 || first.status === 403) {
    const withCreds = await fetchImportOnce(importUrl, meta, 'include');
    if (withCreds.ok) return withCreds;
    return withCreds;
  }

  return first;
}

type OpenerAttemptResult =
  | { ok: true; file: File; metadata: FramecutMetadata | null }
  | {
      ok: false;
      oversized: boolean;
      originMismatch?: { got: string; expected: string };
      detail: string;
    };

function tryReceiveFromOpener(
  expectedOrigin: string,
  handoffId: string,
  fallbackMeta: FramecutMetadata | null
): Promise<OpenerAttemptResult> {
  return new Promise((resolve) => {
    const opener = window.opener;
    if (!opener || opener.closed) {
      resolve({
        ok: false,
        oversized: false,
        detail: 'No active Framecut opener window was connected',
      });
      return;
    }

    let settled = false;
    let retryPingId: number | null = null;
    let mismatchInfo: { got: string; expected: string } | undefined;

    const cleanup = () => {
      window.removeEventListener('message', onMessage);
      window.clearTimeout(timerId);
      if (retryPingId !== null) window.clearTimeout(retryPingId);
    };

    const finish = (result: OpenerAttemptResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const sendReadyPing = () => {
      try {
        opener.postMessage({ type: 'FRAMECUT_READY', handoffId }, '*');
      } catch {
        finish({
          ok: false,
          oversized: false,
          detail: 'Browser blocked communication with the Framecut window',
        });
      }
    };

    const onMessage = (event: MessageEvent) => {
      if (event.source !== opener) return;

      const data = event.data as unknown;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;

      const payload = data as Record<string, unknown>;
      if (payload.type !== 'FRAMECUT_MEDIA') return;
      if (payload.handoffId !== handoffId) return;

      // Strictly validate sender origin matches Framecut importUrl origin
      if (event.origin !== expectedOrigin) {
        mismatchInfo = { got: event.origin || 'unknown', expected: expectedOrigin };
        return;
      }

      const blob = payload.blob;
      if (!(blob instanceof Blob) || blob.size === 0 || isNonVideoErrorMime(blob.type)) {
        finish({
          ok: false,
          oversized: false,
          detail: 'Framecut sent an empty or invalid media payload',
        });
        return;
      }
      if (blob.size > MAX_VIDEO_BYTES) {
        finish({
          ok: false,
          oversized: true,
          detail: `Video size (${Math.round(blob.size / (1024 * 1024))} MB) exceeds 300 MB limit`,
        });
        return;
      }

      const incomingMeta = sanitizeFramecutMetadata(payload.metadata);
      const mergedMeta: FramecutMetadata | null =
        fallbackMeta || incomingMeta ? { ...fallbackMeta, ...incomingMeta } : null;

      const mimeType = resolveVideoMimeType(blob, mergedMeta);
      const fileName = sanitizeFramecutFilename(mergedMeta?.title, mergedMeta?.id);
      const file = new File([blob], fileName, { type: mimeType });
      finish({ ok: true, file, metadata: mergedMeta });
    };

    const timerId = window.setTimeout(() => {
      if (mismatchInfo) {
        finish({
          ok: false,
          oversized: false,
          originMismatch: mismatchInfo,
          detail: `Sender origin (${mismatchInfo.got}) did not match import URL origin (${mismatchInfo.expected})`,
        });
        return;
      }
      finish({
        ok: false,
        oversized: false,
        detail: 'Timed out waiting for FRAMECUT_MEDIA from the Framecut window',
      });
    }, POSTMESSAGE_TIMEOUT_MS);

    window.addEventListener('message', onMessage);
    sendReadyPing();
    retryPingId = window.setTimeout(sendReadyPing, POSTMESSAGE_RETRY_PING_MS);
  });
}

export async function receiveFramecutVideo(
  params: FramecutHandoffParams
): Promise<FramecutReceiveOutcome> {
  if (params.importUrlInvalid || (!params.importUrl && !params.expectedOrigin)) {
    return {
      ok: false,
      reason: 'invalid_url',
      message:
        'The incoming Framecut link is invalid or missing a valid https:// video URL. Please send the video again from Framecut or upload a video file below.',
      detail: params.importUrlInvalid
        ? 'importUrl did not start with http:// or https://'
        : 'Missing importUrl parameter',
    };
  }

  let sawExpired = false;
  let sawOversized = false;
  let fetchDetail = '';

  // 1. Try direct fetch from temporary HTTPS/HTTP importUrl
  if (params.importUrl) {
    const fetchResult = await tryFetchImportUrl(params.importUrl, params.meta);
    if (fetchResult.ok) {
      return {
        ok: true,
        file: fetchResult.file,
        metadata: params.meta,
        transport: 'fetch',
      };
    }
    sawExpired = fetchResult.expired;
    sawOversized = fetchResult.oversized;
    fetchDetail = fetchResult.detail;
  }

  if (sawOversized) {
    return {
      ok: false,
      reason: 'oversized',
      message:
        'This Framecut video exceeds the 300 MB limit for short-form editing. Please try a shorter export or use the Long → Shorts tab.',
      detail: fetchDetail,
    };
  }

  // 2. Fallback to window.opener postMessage handshake (origin-verified)
  let openerDetail = '';
  const hasOpener = Boolean(window.opener && !window.opener.closed);

  if (hasOpener && params.handoffId && params.expectedOrigin) {
    const openerResult = await tryReceiveFromOpener(
      params.expectedOrigin,
      params.handoffId,
      params.meta
    );
    if (openerResult.ok) {
      return {
        ok: true,
        file: openerResult.file,
        metadata: openerResult.metadata,
        transport: 'postMessage',
      };
    }
    if (openerResult.oversized) {
      return {
        ok: false,
        reason: 'oversized',
        message:
          'This Framecut video exceeds the 300 MB limit for short-form editing. Please try a shorter export or use the Long → Shorts tab.',
        detail: openerResult.detail,
      };
    }
    if (openerResult.originMismatch) {
      return {
        ok: false,
        reason: 'origin_mismatch',
        message:
          'Framecut tried to send the video, but the sender window origin did not match the temporary video URL origin so it was blocked for safety.',
        detail: openerResult.detail,
      };
    }
    openerDetail = openerResult.detail;
  } else if (!hasOpener) {
    openerDetail = 'No Framecut opener window was connected';
  } else if (!params.handoffId) {
    openerDetail = 'Missing handoffId for direct window fallback';
  }

  const combinedDetail = [fetchDetail, openerDetail].filter(Boolean).join(' · ');

  if (sawExpired) {
    return {
      ok: false,
      reason: 'expired',
      message:
        'This Framecut video link has expired or was already removed. Please send it again from Framecut, or upload your video file normally below.',
      detail: combinedDetail,
    };
  }

  return {
    ok: false,
    reason: 'fetch_failed',
    message:
      'Could not load the video from Framecut. The temporary link may have expired or blocked access—please resend from Framecut or upload your video file normally below.',
    detail: combinedDetail,
  };
}
