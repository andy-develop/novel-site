import { defineMiddleware } from 'astro:middleware';
import { dataStats, getBakedHtml } from './utils/data';
import { htmlKeyFor } from './utils/htmlKey';

/**
 * Edge HTML cache.
 *
 * The site is a fully server-rendered Astro app on a Workers free-tier account:
 * every HTML response is rebuilt per request, which is the main source of CPU
 * time limit (error 1102) notifications. Caching the rendered HTML in the
 * Workers Cache API means repeat crawler/reader hits cost ~0 CPU.
 *
 * Only complete HTML documents (2xx and 404) are stored. Redirects, API routes
 * and static assets are passed through untouched.
 */
const DEFAULT_SMAXAGE = 21_600; // 6 h — home/tag/book pages change as books publish
const CHAPTER_SMAXAGE = 604_800; // 7 d — a chapter's HTML never changes once written
const NOT_FOUND_SMAXAGE = 3_600; // 1 h — 404 pages; keeps junk crawler URLs from re-rendering
const DEFAULT_SWR = 86_400;
// Cloudflare's edge cache (outside the Worker) honours s-maxage; keep it short
// so a fresh bake is visible quickly even when we cannot purge by API.
const CDN_SMAXAGE = 60;
const HTML_VERSION_REFRESH_MS = 60_000;

let htmlVersion = '';
let htmlVersionFetchedAt = 0;
let htmlVersionRefresh: Promise<void> | null = null;

/** Refresh the R2 publish marker in the background; a failed read never delays a page. */
function currentHtmlVersion(context?: { waitUntil?: (promise: Promise<unknown>) => void }): string {
  if (Date.now() - htmlVersionFetchedAt >= HTML_VERSION_REFRESH_MS && !htmlVersionRefresh) {
    htmlVersionRefresh = getBakedHtml('html/_version')
      .then(value => {
        if (value?.trim()) htmlVersion = value.trim().slice(0, 200);
      })
      .catch(() => {})
      .finally(() => {
        htmlVersionFetchedAt = Date.now();
        htmlVersionRefresh = null;
      });
    context?.waitUntil?.(htmlVersionRefresh);
  }
  return htmlVersion;
}

function seoKeyFor(pathname: string): string | null {
  if (pathname === '/sitemap.xml') return 'seo/sitemap.xml';
  if (/^\/sitemap-\d+\.xml$/.test(pathname)) return `seo${pathname}`;
  if (pathname === '/search-index.json') return 'seo/search-index.json';
  return null;
}

/**
 * Chapter URLs (`/novel/<slug>/<chapterId>`) are immutable: corrections are rare
 * and chapters arrive as new URLs, so one render per day per URL is enough.
 * Listing pages (home, tags, book) reflect new chapters and get an hour.
 */
function ttlForPath(pathname: string): number {
  return /^\/novel\/[^/]+\/\d+\/?$/.test(pathname) ? CHAPTER_SMAXAGE : DEFAULT_SMAXAGE;
}

function edgeCacheControl(existing: string | null, pathname: string): string {
  const maxAge = /max-age=(\d+)/.exec(existing ?? '')?.[1] ?? '0';
  return `public, max-age=${maxAge}, s-maxage=${CDN_SMAXAGE}, stale-while-revalidate=0`;
}

export const onRequest = defineMiddleware(async (context, next) => {
  const { request, url } = context;
  const cache = (globalThis as any).caches?.default as Cache | undefined;
  const debug = url.searchParams.has('debug');
  const hasQuery = url.search.length > 0;

  const cacheable =
    !!cache &&
    request.method === 'GET' &&
    !url.pathname.startsWith('/api/') &&
    !url.pathname.startsWith('/cdn-cgi/') &&
    (!hasQuery || debug);

  const seoKey = !hasQuery && request.method === 'GET' ? seoKeyFor(url.pathname) : null;
  if (!cacheable && !seoKey) return next();

  // The query is added only to the Cache API key, never to the public request or response.
  const cacheUrl = new URL(url);
  cacheUrl.searchParams.set('__v', cache ? currentHtmlVersion((context.locals as any).cfContext) : '');
  const key = new Request(cacheUrl.toString(), { method: 'GET' });
  // ?debug=1 forces a fresh render and reports timing; it never touches the cache.
  const startedAt = Date.now();

  const hit = debug || !cacheable || !cache ? null : await cache.match(key);
  if (hit) {
    // Cache API responses have immutable headers; copy them so the runtime can
    // still set its own response headers.
    const headers = new Headers();
    hit.headers.forEach((value, name) => headers.set(name, value));
    headers.set('X-Lyriq-Cache', 'hit');
    return new Response(hit.body, { status: hit.status, headers });
  }

  // SEO payloads are generated during the bake and bypass the heavy dynamic routes.
  if (seoKey) {
    const seo = await getBakedHtml(seoKey);
    if (seo !== null) {
      const headers = new Headers({
        'content-type': seoKey.endsWith('.xml') ? 'application/xml; charset=utf-8' : 'application/json; charset=utf-8',
        'cache-control': `public, max-age=0, s-maxage=${CDN_SMAXAGE}, stale-while-revalidate=0`,
        'X-Lyriq-Source': 'r2',
        'X-Lyriq-Cache': 'miss',
      });
      const out = new Response(seo, { status: 200, headers });
      if (cache) {
        try {
          await cache.put(key, out.clone());
        } catch {
          // A failed cache write must not break the response.
        }
      }
      return out;
    }
  }

  if (!cacheable) return next();

  // Fast path: serve prebuilt static HTML from R2 without SSR rendering.
  if (!debug && !hasQuery) {
    const htmlKey = htmlKeyFor(url.pathname);
    if (htmlKey) {
      const baked = await getBakedHtml(htmlKey);
      if (baked) {
        const headers = new Headers({
          'content-type': 'text/html; charset=utf-8',
          'cache-control': `public, max-age=0, s-maxage=${CDN_SMAXAGE}, stale-while-revalidate=0`,
          'X-Lyriq-Source': 'r2',
          'X-Lyriq-Cache': 'miss',
        });
        const out = new Response(baked, { status: 200, headers });
        try {
          await cache!.put(key, out.clone());
        } catch {
          // A failed put must never break the response.
        }
        return out;
      }
    }
  }

  const res = await next();
  const renderMs = Date.now() - startedAt;

  const type = res.headers.get('content-type') ?? '';
  const isHtml = type.includes('text/html');
  const cacheableStatus = res.status === 200 || res.status === 404;
  if (!cacheableStatus || !isHtml) return res;

  const headers = new Headers();
  res.headers.forEach((value, name) => headers.set(name, value));
  // Chapter pages keep their browser policy; the edge TTL follows the path.
  if (res.status === 404) {
    headers.set('Cache-Control', `public, max-age=0, s-maxage=${CDN_SMAXAGE}, stale-while-revalidate=0`);
  } else {
    headers.set('Cache-Control', edgeCacheControl(res.headers.get('cache-control'), url.pathname));
  }
  const body = await res.arrayBuffer();

  // A truncated render (Astro streams, so a runtime error yields 200 + partial
  // HTML) must never be cached; those responses have no closing body tag.
  // Only the tail is decoded: page scripts may be emitted after </html>.
  const tailBytes = Math.min(body.byteLength, 262_144);
  const tail = new TextDecoder('latin1').decode(
    new Uint8Array(body, body.byteLength - tailBytes, tailBytes)
  );
  const complete = body.byteLength > 2000 && tail.includes('</body>');

  headers.set('X-Lyriq-Cache', complete ? 'miss' : 'bypass');
  if (debug) {
    headers.set('X-Debug-Render-Ms', String(renderMs));
    headers.set('X-Debug-Body-Kb', String(Math.round(body.byteLength / 1024)));
    headers.set('X-Debug-Books', `${dataStats.cache}:${dataStats.source}:${dataStats.fetchMs}ms:${Math.round(dataStats.bytes / 1024)}kb:map${dataStats.mapMs}ms`);
  }
  const out = new Response(body, { status: res.status, statusText: res.statusText, headers });

  if (complete && !debug) {
    try {
      await cache!.put(key, out.clone());
    } catch {
      // A failed put must never break the response.
    }
  }

  return out;
});
