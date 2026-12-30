import dns from 'dns/promises';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { Readable } from 'stream';
import { probeVideo } from './ffmpegPipeline.ts';

const MAX_BYTES = 150 * 1024 * 1024; // 150 MB
const FETCH_TIMEOUT_MS = 45_000;
const MAX_REDIRECTS = 4;

const BLOCKED_SOCIAL_HOSTS = [
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'instagram.com',
  'www.instagram.com',
  'tiktok.com',
  'www.tiktok.com',
  'vm.tiktok.com',
  'vt.tiktok.com',
  'facebook.com',
  'www.facebook.com',
  'fb.watch',
  'twitter.com',
  'www.twitter.com',
  'x.com',
  'www.x.com',
  'vimeo.com',
  'www.vimeo.com',
];

function isPrivateOrReservedIp(rawIp: string): boolean {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice('::ffff:'.length);
  }

  const family = net.isIP(ip);
  if (family === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast/reserved
    return false;
  }

  if (family === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // ULA
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
      return true; // link-local
    }
    if (ip.startsWith('ff')) return true; // multicast
    return false;
  }

  return true;
}

function isSocialWebpageHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return BLOCKED_SOCIAL_HOSTS.some((h) => lower === h || lower.endsWith(`.${h}`));
}

function normalizeDirectVideoUrl(input: string): URL {
  const parsed = new URL(input.trim());
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http:// and https:// video links are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs containing embedded credentials are not allowed.');
  }

  const host = parsed.hostname.toLowerCase();
  if (isSocialWebpageHost(host)) {
    throw new Error(
      'YouTube, Instagram, TikTok, and social page links do not expose direct video files for reliable server editing. Please download the clip first and upload the MP4 file, or paste a direct .mp4 / .mov / .webm link.'
    );
  }

  // Convert common Dropbox share links to direct download automatically
  if (host === 'www.dropbox.com' || host === 'dropbox.com') {
    parsed.searchParams.set('dl', '1');
  }

  return parsed;
}

async function assertPublicHost(parsed: URL): Promise<void> {
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    throw new Error('Local or private network URLs are not allowed.');
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Private or reserved network addresses are not allowed.');
    }
    return;
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch {
    throw new Error(`Could not resolve hostname "${host}". Check the URL and try again.`);
  }

  if (!addresses.length) {
    throw new Error(`No network address found for "${host}".`);
  }

  for (const entry of addresses) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error('This URL resolves to a private network address and cannot be fetched.');
    }
  }
}

function inferExtension(urlObj: URL, contentType: string): string {
  const ext = path.extname(urlObj.pathname).toLowerCase();
  if (['.mp4', '.mov', '.webm', '.m4v', '.mkv'].includes(ext)) {
    return ext;
  }
  if (contentType.includes('quicktime')) return '.mov';
  if (contentType.includes('webm')) return '.webm';
  if (contentType.includes('matroska')) return '.mkv';
  return '.mp4';
}

export interface FetchedVideoResult {
  filePath: string;
  originalName: string;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
}

export async function fetchDirectVideoUrlToDisk(
  rawUrl: string,
  rawDir: string
): Promise<FetchedVideoResult> {
  let currentUrl = normalizeDirectVideoUrl(rawUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    let response: Response | null = null;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await assertPublicHost(currentUrl);
      const res = await fetch(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'video/*,application/octet-stream;q=0.9,*/*;q=0.5',
          'User-Agent': 'CutCraftStudio/1.0',
        },
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) {
          throw new Error('Video URL returned an invalid redirect.');
        }
        const nextUrl = new URL(location, currentUrl);
        if (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') {
          throw new Error('Redirect target uses an unsupported protocol.');
        }
        if (isSocialWebpageHost(nextUrl.hostname)) {
          throw new Error('Link redirects to a social webpage instead of a direct video file.');
        }
        currentUrl = nextUrl;
        continue;
      }

      if (!res.ok) {
        throw new Error(`Could not download video URL (server returned HTTP ${res.status}).`);
      }

      response = res;
      break;
    }

    if (!response || !response.body) {
      throw new Error('Too many redirects or empty response from video URL.');
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (
      contentType.includes('text/html') ||
      contentType.includes('application/json') ||
      contentType.includes('text/plain')
    ) {
      throw new Error(
        'This URL points to a webpage, not a direct video file. Paste a direct .mp4, .mov, or .webm file link (or upload the video directly).'
      );
    }

    const contentLength = Number(response.headers.get('content-length') || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) {
      throw new Error('Video file exceeds the 150 MB URL import limit.');
    }

    const safeExt = inferExtension(currentUrl, contentType);
    fs.mkdirSync(rawDir, { recursive: true });
    const targetPath = path.resolve(rawDir, `part_0${safeExt}`);
    if (!targetPath.startsWith(path.resolve(rawDir) + path.sep)) {
      throw new Error('Invalid destination path.');
    }

    let bytesWritten = 0;
    const writer = fs.createWriteStream(targetPath);
    const reader = Readable.fromWeb(response.body as import('stream/web').ReadableStream);

    await new Promise<void>((resolve, reject) => {
      reader.on('data', (chunk: Buffer) => {
        bytesWritten += chunk.length;
        if (bytesWritten > MAX_BYTES) {
          controller.abort();
          reader.destroy(new Error('Video file exceeds the 150 MB URL import limit.'));
        }
      });
      reader.on('error', reject);
      writer.on('error', reject);
      writer.on('finish', resolve);
      reader.pipe(writer);
    }).catch((err) => {
      if (fs.existsSync(targetPath)) {
        try {
          fs.unlinkSync(targetPath);
        } catch {
          // ignore cleanup errors
        }
      }
      throw err;
    });

    if (bytesWritten < 1024) {
      if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
      throw new Error('Downloaded file is empty or too small to be a valid video.');
    }

    // Confirm downloaded payload is a real playable video file via ffprobe
    let probed;
    try {
      probed = await probeVideo(targetPath);
    } catch {
      if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
      throw new Error(
        'The fetched URL did not contain a readable video stream. Make sure it is a direct .mp4, .mov, or .webm link.'
      );
    }

    if (probed.durationSec <= 0.2) {
      if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
      throw new Error('The video from this URL is too short or unreadable.');
    }

    if (probed.durationSec > 185) {
      if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
      throw new Error('Videos imported by URL must be 3 minutes or shorter.');
    }

    const rawFileName = path.basename(currentUrl.pathname) || `remote_video${safeExt}`;
    const originalName = rawFileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || `remote_video${safeExt}`;

    return {
      filePath: targetPath,
      originalName,
      sizeBytes: bytesWritten,
      durationSec: probed.durationSec,
      width: probed.width,
      height: probed.height,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Fetching the video URL timed out. Please upload the file directly instead.');
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}
