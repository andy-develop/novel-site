/**
 * Data layer - R2 binding first, HTTP fallback for dev/preview
 * Astro v6: top-level import from cloudflare:workers (locals.runtime.env removed)
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let cfEnv: Record<string, any> = {};
try {
  // @ts-ignore — Cloudflare Workers runtime module, not available in Node dev.
  const mod = await import('cloudflare:workers');
  cfEnv = mod.env ?? {};
} catch {
  // Not running in Cloudflare Workers environment; fall back to HTTP.
}

export interface Book {
  id: number;
  slug: string;
  title: string;
  author: string;
  category: string;
  intro: string;
  total_chapters: number;
  lang: string;
  tags: string[];
}

export interface ChapterMeta {
  chapter_id: number;
  title: string;
}

export interface Catalog {
  book_id: number;
  chapters: ChapterMeta[];
}

export interface ChapterData {
  book_id: number;
  chapter_id: number;
  title: string;
  content: string[];
  highlight?: string;
}

const R2_PUBLIC = 'https://data.lyriq.space';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// Node-only data sources used during bake-time SSR. In the Cloudflare Worker
// runtime these are empty and behavior falls through to R2 / public URL.
const DATA_DIR = (globalThis as any).process?.env?.LYRIQ_DATA_DIR || '';
const DATA_PROXY = (globalThis as any).process?.env?.LYRIQ_DATA_PROXY || '';
const DATA_PROXY_KEY = (globalThis as any).process?.env?.LYRIQ_DATA_KEY || '';
export const hasLocalDataSource = Boolean(DATA_DIR);

function dataProxyUrl(key: string): string {
  return `${DATA_PROXY}/data/${key}`;
}

function dataProxyHeaders(): Record<string, string> {
  return { 'User-Agent': BROWSER_UA, 'x-publish-key': DATA_PROXY_KEY };
}

async function readLocalJson(key: string): Promise<any | null> {
  try {
    const text = await readFile(join(DATA_DIR, key), 'utf8');
    try {
      return JSON.parse(text);
    } catch {
      warnInvalidDataOnce(key);
      return null;
    }
  } catch {
    return null;
  }
}

function getBucket(): R2Bucket | null {
  return (cfEnv as Record<string, any>).R2_BUCKET ?? null;
}

async function httpGetJson(url: string): Promise<any> {
  const isR2Url = url.startsWith(`${R2_PUBLIC}/`);
  const key = isR2Url ? url.slice(R2_PUBLIC.length + 1) : null;

  if (DATA_DIR && key !== null) {
    // Local file source: a missing file is a hard miss, never a network call.
    return await readLocalJson(key);
  }

  let targetUrl = url;
  let headers: Record<string, string> = { 'User-Agent': BROWSER_UA, 'Accept': '*/*' };
  let proxy = false;
  if (DATA_PROXY && key !== null) {
    targetUrl = dataProxyUrl(key);
    headers = { ...headers, ...dataProxyHeaders() };
    proxy = true;
  }

  const res = await fetch(targetUrl, { headers });
  if (res.ok) return res.json();
  // Some environments (Node dev behind Cloudflare) block undici fetch but allow curl.
  try {
    const args = ['-sL', '-A', BROWSER_UA];
    if (proxy) args.push('-H', `x-publish-key: ${DATA_PROXY_KEY}`);
    args.push(targetUrl);
    const { stdout } = await execFileAsync('curl', args, { maxBuffer: 20 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

/**
 * Read a JSON object with the Workers Cache API in front of R2.
 *
 * A cold isolate otherwise pays a ~1.2 MB R2 read for books.json before it can
 * render anything (measured 100-290 ms), which dominates the request. The edge
 * cache is shared by every isolate in the colo, so only the first request per
 * TTL window pays it.
 */
async function getJsonCached(
  key: string,
  ttlSeconds = 3600
): Promise<{ data: any | null; source: 'edge-cache' | 'r2' | 'http' | 'miss'; bytes: number }> {
  const cache = (globalThis as any).caches?.default as Cache | undefined;
  // Key on a path of the site's own zone: the Workers Cache API only stores
  // responses for URLs inside the zone the Worker is bound to.
  const cacheKey = new Request(`https://lyriq.top/__data__/${key}`, { method: 'GET' });

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return { data: await hit.json(), source: 'edge-cache', bytes: 0 };
    } catch {
      /* cache read failures must not break rendering */
    }
  }

  let text: string | null = null;
  let bytes = 0;
  let source: 'r2' | 'http' | 'miss' = 'miss';

  if (DATA_DIR) {
    // Bake-time local data directory: never fall back to the network.
    try {
      text = await readFile(join(DATA_DIR, key), 'utf8');
      bytes = text.length;
      source = 'http';
    } catch {
      return { data: null, source: 'miss', bytes: 0 };
    }
  } else if (DATA_PROXY) {
    try {
      const res = await fetch(dataProxyUrl(key), { headers: dataProxyHeaders() });
      if (res.ok) {
        text = await res.text();
        bytes = text.length;
        source = 'http';
      }
    } catch {
      /* fall through */
    }
  } else {
    const bucket = getBucket();
    if (bucket) {
      try {
        const obj = await bucket.get(key);
        if (obj) {
          bytes = obj.size;
          text = await obj.text();
          source = 'r2';
        }
      } catch {
        /* fall through */
      }
    }

    if (!text) {
      try {
        const res = await fetch(`${R2_PUBLIC}/${key}`, { headers: { 'User-Agent': BROWSER_UA } });
        if (res.ok) {
          text = await res.text();
          bytes = text.length;
          source = 'http';
        }
      } catch {
        /* fall through */
      }
    }
  }

  if (!text) return { data: null, source: 'miss', bytes: 0 };

  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    warnInvalidDataOnce(key);
    return { data: null, source: 'miss', bytes: 0 };
  }

  if (cache) {
    try {
      await cache.put(
        cacheKey,
        new Response(text, {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': `public, max-age=${ttlSeconds}`,
          },
        })
      );
    } catch {
      /* cache writes are best-effort */
    }
  }

  return { data, source, bytes };
}

/* ---------- Tag normalization ---------- */

/**
 * Normalize a book's raw tags into a clean, de-duplicated array.
 *
 * Rules:
 *  - A single comma-separated string (e.g. "fashion, revenge, thriller") is split
 *    into its individual tags, so a book can belong to every one of them.
 *  - "all" is reserved for the site-wide "All" category and is never a real tag;
 *    books with no tags simply remain in "All" on the home page.
 *  - Whitespace is trimmed, empty entries dropped, and duplicates removed
 *    (case-insensitively) within each book.
 */
export function normalizeTags(tags: string[] | string | undefined | null): string[] {
  if (!tags) return [];
  const raw = Array.isArray(tags) ? tags : [tags];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const parts = String(item).split(',').map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
      const key = part.toLowerCase();
      if (key === 'all') continue; // reserved for the All category
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(part);
    }
  }
  return out;
}

/**
 * Normalize a tag into a comparable key: lowercase, spaces/hyphens unified.
 * Lets URL slugs match raw tags regardless of case or kebab/space style
 * (e.g. "cancel-culture" matches the tag "cancel-culture").
 */
export function normalizeTagKey(tag: string): string {
  return tag.trim().toLowerCase().replace(/[\s-]+/g, ' ');
}

/**
 * Resolve the real tag whose key matches a URL slug, or null if none.
 */
export function resolveTag(books: Book[], slug: string): string | null {
  const key = normalizeTagKey(decodeURIComponent(slug));
  const seen = new Set<string>();
  for (const b of books) {
    for (const t of b.tags || []) {
      if (seen.has(t)) continue;
      seen.add(t);
      if (normalizeTagKey(t) === key) return t;
    }
  }
  return null;
}

/* ---------- Books list ---------- */

// Parse books.json once per isolate and reuse within a short window. The free
// Workers tier's 10ms CPU budget is exceeded by re-parsing the ~1MB file on
// every request (observed 2026-09-26: every SSR route returned 1102).
let _booksCache: Book[] | null = null;
let _booksCacheTs = 0;
const BOOKS_CACHE_TTL_MS = 60_000;
const warnedInvalidData = new Set<string>();

function warnInvalidDataOnce(key: string): void {
  if (warnedInvalidData.has(key)) return;
  warnedInvalidData.add(key);
  console.warn(`[data] Invalid ${key}; payload ignored.`);
}

/** Rolling timing for the last getBooks() call — surfaced by ?debug=1. */
export const dataStats = { cache: 'cold', source: 'r2', fetchMs: 0, bytes: 0, mapMs: 0 };

export async function getBooks(): Promise<Book[] | null> {
  const now = Date.now();
  if (_booksCacheTs && now - _booksCacheTs < BOOKS_CACHE_TTL_MS) {
    dataStats.cache = 'warm';
    dataStats.fetchMs = 0;
    dataStats.mapMs = 0;
    return _booksCache;
  }
  const t0 = Date.now();
  const { data, source, bytes } = await getJsonCached('books.json', 900);
  const t1 = Date.now();
  if (!Array.isArray(data) || !data.every((book) =>
    book && typeof book === 'object' && Number.isFinite(book.id) && typeof book.title === 'string'
  )) {
    warnInvalidDataOnce('books.json');
    _booksCache = null;
  } else {
    _booksCache = data.map((book: any) => ({
      ...book,
      slug: typeof book.slug === 'string' ? book.slug : '',
      author: typeof book.author === 'string' ? book.author : '',
      category: typeof book.category === 'string' ? book.category : '',
      intro: typeof book.intro === 'string' ? book.intro : '',
      total_chapters: Number.isFinite(book.total_chapters) ? book.total_chapters : 0,
      lang: typeof book.lang === 'string' ? book.lang : '',
      tags: normalizeTags(book.tags),
    }));
  }
  const t2 = Date.now();
  _booksCacheTs = now;
  dataStats.cache = 'cold';
  dataStats.source = source;
  dataStats.fetchMs = t1 - t0;
  dataStats.bytes = bytes;
  dataStats.mapMs = t2 - t1;
  return _booksCache;
}

/**
 * Titles hidden from the public site. Books in this set are filtered out of
 * all listings (home, tag pages, search) and their detail/reader routes 404.
 * Source data on R2 is preserved — remove a title from this set to restore it.
 */
const HIDDEN_TITLES: ReadonlySet<string> = new Set([
  'The Daylight Tyrant',
  'War God Reborn',
]);

/** Books excluded from every public surface. */
export function isHidden(book: Book): boolean {
  return HIDDEN_TITLES.has(book.title);
}

export function getEnglishBooks(books: Book[]): Book[] {
  return books.filter(b =>
    (b.lang === 'english' || b.lang === 'en') && !isHidden(b)
  );
}

export function getAllTags(books: Book[]): string[] {
  const tagSet = new Set(books.flatMap(b => b.tags || []));
  return Array.from(tagSet).sort();
}

/**
 * Only tags with at least this many books are linked from the site and listed in
 * the sitemap. The catalogue carries ~2,970 distinct tags, but ~98 of them cover
 * the real categories; the long tail is 1-2 book tags that cost a full page
 * render per crawl and add nothing a reader would browse.
 */
export const MIN_BOOKS_PER_INDEXABLE_TAG = 10;

export interface TagStat {
  tag: string;
  count: number;
}

/** Indexable tags with their book counts, most-used first. */
export function getTagStats(books: Book[], minBooks = MIN_BOOKS_PER_INDEXABLE_TAG): TagStat[] {
  const counts = new Map<string, number>();
  for (const book of books) {
    for (const tag of book.tags || []) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return Array.from(counts, ([tag, count]) => ({ tag, count }))
    .filter(stat => stat.count >= minBooks)
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/* ---------- Single book ---------- */

export function findBook(books: Book[], id: number): Book | undefined {
  return books.find(b => b.id === id);
}

/* ---------- Catalog ---------- */

export async function getCatalog(bookId: number): Promise<Catalog | null> {
  const { data } = await getJsonCached(`catalog_${bookId}.json`, 900);
  if (!data || typeof data !== 'object' || !Number.isFinite(data.book_id) || data.book_id !== bookId || !Array.isArray(data.chapters) || !data.chapters.every((chapter: any) =>
    chapter && typeof chapter === 'object' && Number.isFinite(chapter.chapter_id) && typeof chapter.title === 'string'
  )) {
    if (data !== null) warnInvalidDataOnce(`catalog_${bookId}.json`);
    return null;
  }
  return data as Catalog;
}

/* ---------- Chapter content ---------- */

export async function getChapter(bookId: number, chapterId: number): Promise<ChapterData | null> {
  // Chapter text never changes once published, so it can sit in the edge cache
  // much longer than the catalog.
  const { data } = await getJsonCached(`${bookId}/${chapterId}.json`, 86_400);
  if (!data || typeof data !== 'object') {
    if (data !== null) warnInvalidDataOnce(`${bookId}/${chapterId}.json`);
    return null;
  }
  // Legacy uploads use different chapter id names (id / chapter) and may omit
  // book_id; validate book_id only when the payload carries it.
  const rawChapterId = Number.isFinite(data.chapter_id)
    ? data.chapter_id
    : Number.isFinite(data.id)
      ? data.id
      : Number(data.chapter);
  const bookIdOk = !Number.isFinite(data.book_id) || data.book_id === bookId;
  if (!bookIdOk || rawChapterId !== chapterId || typeof data.title !== 'string') {
    warnInvalidDataOnce(`${bookId}/${chapterId}.json`);
    return null;
  }
  const content = Array.isArray(data.content)
    ? data.content.filter((paragraph: unknown): paragraph is string => typeof paragraph === 'string')
    : typeof data.content === 'string'
      ? data.content.split(/\n\s*\n/).map((paragraph: string) => paragraph.trim()).filter(Boolean)
      : [];
  return { ...data, content } as ChapterData;
}

/* ---------- Character config ---------- */

export interface EpicNode {
  title: string;
  url: string;
}

export interface CharacterDossier {
  title: string;
  dopamine_sync?: string;
  heartbreak_logs?: string;
  epic_nodes: EpicNode[];
}

export interface CharacterEntry {
  primary_name: string;
  aliases: string[];
  dossier: CharacterDossier;
}

export type CharactersFile = Record<string, CharacterEntry>;

/** Fetch per-book character configuration from R2 (characters_{bookId}.json) */
export async function getCharacters(bookId: number): Promise<CharactersFile | null> {
  const bucket = getBucket();
  const key = `characters_${bookId}.json`;
  if (DATA_DIR) {
    return await readLocalJson(key);
  }
  if (DATA_PROXY) {
    return await httpGetJson(`${R2_PUBLIC}/${key}`);
  }
  if (bucket) {
    try {
      const obj = await bucket.get(key);
      if (obj) return await obj.json();
    } catch { /* fall through */ }
  }
  return await httpGetJson(`${R2_PUBLIC}/${key}`);
}

/* ---------- Prebuilt HTML ---------- */

/** Read baked static HTML from R2; returns null when missing or on any error. */
export async function getBakedHtml(key: string): Promise<string | null> {
  const bucket = getBucket();
  if (!bucket) return null;
  try {
    const obj = await bucket.get(key);
    if (!obj) return null;
    return await obj.text();
  } catch {
    return null;
  }
}

/* ---------- Tag display names ---------- */

export const TAG_DISPLAY: Record<string, string> = {
  'Romance':        'Crush',
  'Fantasy':        'Realm',
  'Sci-Fi':         'Neon',
  'Thriller':       'Shadow',
  'Dark Academia':  'Midnight',
  'Dystopia':       'Rebel',
  'Contemporary':   'Real',
  'Female Lead':    'Her Lead',
  'Queer':          'Spectrum',
};

export function getTagDisplay(tag: string): string {
  return TAG_DISPLAY[tag] ?? tag;
}

/* ---------- Books by tag ---------- */

export function getBooksByTag(books: Book[], tag: string): Book[] {
  return books.filter(b => (b.tags || []).includes(tag));
}
