import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const HOMEPAGE_TIMEOUT_MS = 2_500;
const HOMEPAGE_MAX_BYTES = 32_768;
const HOMEPAGE_MAX_REDIRECTS = 2;

export interface HomepageSnippet {
  title: string | null;
  description: string | null;
}

/**
 * Reads only the homepage title and meta description.
 * Stays on that host (www allowed). Does not follow other pages or other hosts.
 */
export async function fetchHomepageSnippet(domain: string): Promise<HomepageSnippet | null> {
  if (!/^[a-z0-9.-]+$/i.test(domain)) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HOMEPAGE_TIMEOUT_MS);

  try {
    return await readHomepage(`https://${domain}`, domain, controller.signal, 0);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function readHomepage(
  url: string,
  domain: string,
  signal: AbortSignal,
  redirects: number,
): Promise<HomepageSnippet | null> {
  const hostname = new URL(url).hostname;
  if (!isSameHomepageHost(hostname, domain)) return null;
  if (!(await hostnameIsPublic(hostname))) return null;

  const response = await fetch(url, {
    method: 'GET',
    redirect: 'manual',
    signal,
    headers: {
      Accept: 'text/html',
      'User-Agent': 'CollabuteMeetingPrep/1.0',
    },
  });

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    if (redirects >= HOMEPAGE_MAX_REDIRECTS) return null;
    const next = resolveHomepageRedirect(response.headers.get('location'), url, domain);
    if (!next) return null;
    return readHomepage(next, domain, signal, redirects + 1);
  }

  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const html = await readBoundedHtml(response.body);
  return parseHomepageSnippet(html);
}

export function isSameHomepageHost(hostname: string, domain: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  const root = domain.trim().toLowerCase().replace(/\.$/, '');
  return host === root || host === `www.${root}`;
}

export function resolveHomepageRedirect(
  location: string | null,
  currentUrl: string,
  domain: string,
): string | null {
  if (!location) return null;
  let next: URL;
  try {
    next = new URL(location, currentUrl);
  } catch {
    return null;
  }
  if (next.protocol !== 'https:') return null;
  if (!isSameHomepageHost(next.hostname, domain)) return null;
  next.username = '';
  next.password = '';
  next.hash = '';
  return next.toString();
}

export function isPublicIpAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPublicIpv4(address);
  if (version === 6) return isPublicIpv6(address);
  return false;
}

async function hostnameIsPublic(hostname: string): Promise<boolean> {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (isIP(host)) return isPublicIpAddress(host);
  try {
    const records = await lookup(host, { all: true, verbatim: true });
    return records.length > 0 && records.every((record) => isPublicIpAddress(record.address));
  } catch {
    return false;
  }
}

function isPublicIpv4(address: string): boolean {
  const [a, b] = address.split('.').map((part) => Number(part));
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 192 && b === 0) {
    const third = Number(address.split('.')[2]);
    if (third === 0 || third === 2) return false;
  }
  if (a >= 224) return false;
  return true;
}

function isPublicIpv6(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === '::' || normalized === '::1') return false;
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped?.[1]) return isPublicIpv4(mapped[1]);
  if (/^f[cd]/.test(normalized) || /^fe[89ab]/.test(normalized) || normalized.startsWith('ff')) {
    return false;
  }
  return true;
}

async function readBoundedHtml(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let html = '';

  try {
    while (html.length < HOMEPAGE_MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      html += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  return html.slice(0, HOMEPAGE_MAX_BYTES);
}

export function parseHomepageSnippet(html: string): HomepageSnippet {
  const title = matchTag(html, /<title[^>]*>([\s\S]*?)<\/title>/i);
  const description = matchMeta(html, 'description') ?? matchMeta(html, 'og:description');

  return {
    title: cleanSnippet(title),
    description: cleanSnippet(description),
  };
}

function matchMeta(html: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(
      `<meta[^>]+(?:name|property)=["']${escaped}["'][^>]+content=["']([^"']*)["'][^>]*>`,
      'i',
    ),
    new RegExp(
      `<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${escaped}["'][^>]*>`,
      'i',
    ),
  ];
  for (const pattern of patterns) {
    const value = matchTag(html, pattern);
    if (value) return value;
  }
  return null;
}

function matchTag(html: string, pattern: RegExp): string | null {
  const match = pattern.exec(html);
  return match?.[1] ?? null;
}

function cleanSnippet(value: string | null): string | null {
  if (!value) return null;
  const text = value
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.slice(0, 180);
}
