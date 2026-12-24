import type { Book } from './data';
import { getBooksByTag, getCatalog, getTagStats, resolveTag, type Catalog } from './data';
import { getBookUrl, getChapterUrl, slugify } from './seo';

/**
 * Google/Bing ignore a single sitemap with more than 50,000 URLs. The catalog
 * is ~2,000 books and ~75,000 chapters, so the URL set is split into shards of
 * at most MAX_URLS_PER_SHARD, listed by /sitemap.xml (a sitemap index).
 */
export const MAX_URLS_PER_SHARD = 40_000;

export interface SitemapShard {
  /** File name, e.g. `sitemap-1.xml`. */
  name: string;
  /** Books whose chapter URLs belong to this shard. */
  books: Book[];
  /** Home + tag URLs are only emitted once, in the first shard. */
  includeMeta: boolean;
  urlCount: number;
  /** Present when local catalogs were loaded during the bake-time SSR pass. */
  chapterIdsByBook?: ReadonlyMap<number, number[]>;
}

let cachedCatalogIds: Map<number, number[]> | null = null;
let cachedCatalogBookIds = '';
let cachedCatalogIdsAt = 0;

/**
 * Load real chapter IDs for local pre-bakes. Worker sitemap fallback deliberately
 * uses total_chapters to avoid thousands of R2 reads during a dynamic request.
 */
export async function getCatalogChapterIds(books: Book[]): Promise<Map<number, number[]>> {
  const bookIds = books.map(book => book.id).join(',');
  if (cachedCatalogIds && cachedCatalogBookIds === bookIds && Date.now() - cachedCatalogIdsAt < 60_000) {
    return cachedCatalogIds;
  }

  const result = new Map<number, number[]>();
  let next = 0;
  const workers = Array.from({ length: Math.min(24, books.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= books.length) return;
      const book = books[index];
      const catalog: Catalog | null = await getCatalog(book.id);
      result.set(book.id, catalog?.chapters.map(chapter => chapter.chapter_id) ?? []);
    }
  });
  await Promise.all(workers);

  cachedCatalogIds = result;
  cachedCatalogBookIds = bookIds;
  cachedCatalogIdsAt = Date.now();
  return result;
}

function chapterIdsFor(book: Book, chapterIdsByBook?: ReadonlyMap<number, number[]>): number[] {
  if (chapterIdsByBook?.has(book.id)) return chapterIdsByBook.get(book.id) ?? [];
  // Dynamic Worker fallback: local catalogs are not loaded to avoid 2k+ requests.
  return Array.from({ length: Math.max(0, book.total_chapters || 0) }, (_, index) => index + 1);
}

function tagPageCount(books: Book[], tag: string): number {
  return Math.ceil(getBooksByTag(books, tag).length / 30);
}

/**
 * Tag pages listed in the sitemap: only the indexable ones (see
 * `MIN_BOOKS_PER_INDEXABLE_TAG`). The ~2,800 long-tail tags are 1-2 book pages
 * that would otherwise eat most of the crawl budget.
 */
export function uniqueTagSlugs(books: Book[]): string[] {
  const seen = new Set<string>();
  for (const { tag } of getTagStats(books)) {
    const slug = slugify(tag);
    if (slug) seen.add(slug);
  }
  return Array.from(seen).sort();
}

export function planSitemap(books: Book[], chapterIdsByBook?: ReadonlyMap<number, number[]>): SitemapShard[] {
  const homePages = Math.max(1, Math.ceil(books.filter(book => book.lang === 'english' || book.lang === 'en').length / 20));
  // Count pages per slug with the same resolution the /tag route uses, otherwise
  // tags whose display name differs from the sitemap's canonical slug emit
  // page URLs that 404.
  const tagPages = uniqueTagSlugs(books).reduce((total, slug) => {
    const tag = resolveTag(books, slug);
    return total + (tag ? tagPageCount(books, tag) : 0);
  }, 0);
  const metaCount = homePages + tagPages;
  const shards: SitemapShard[] = [];

  let current: SitemapShard = {
    name: 'sitemap-1.xml',
    books: [],
    includeMeta: true,
    urlCount: metaCount,
    chapterIdsByBook,
  };

  for (const book of books) {
    const chapters = chapterIdsFor(book, chapterIdsByBook).length;
    const cost = 1 + chapters; // book page + its chapter pages
    if (current.urlCount + cost > MAX_URLS_PER_SHARD && current.books.length > 0) {
      shards.push(current);
      current = {
        name: `sitemap-${shards.length + 1}.xml`,
        books: [],
        includeMeta: false,
        urlCount: 0,
        chapterIdsByBook,
      };
    }
    current.books.push(book);
    current.urlCount += cost;
  }

  shards.push(current);
  return shards;
}

export interface SitemapEntry {
  loc: string;
  lastmod?: string;
}

export function shardEntries(shard: SitemapShard, origin: string, allBooks: Book[]): SitemapEntry[] {
  const entries: SitemapEntry[] = [];

  if (shard.includeMeta) {
    const homePages = Math.max(1, Math.ceil(allBooks.filter(book => book.lang === 'english' || book.lang === 'en').length / 20));
    entries.push({ loc: `${origin}/` });
    for (let page = 2; page <= homePages; page++) entries.push({ loc: `${origin}/page/${page}` });
    for (const slug of uniqueTagSlugs(allBooks)) {
      const tag = resolveTag(allBooks, slug);
      const pages = tag ? tagPageCount(allBooks, tag) : 0;
      if (pages < 1) continue;
      entries.push({ loc: `${origin}/tag/${slug}` });
      for (let page = 2; page <= pages; page++) entries.push({ loc: `${origin}/tag/${slug}/page/${page}` });
    }
  }

  for (const book of shard.books) {
    entries.push({ loc: `${origin}${getBookUrl(book)}` });
    for (const chapterId of chapterIdsFor(book, shard.chapterIdsByBook)) {
      entries.push({ loc: `${origin}${getChapterUrl(book, chapterId)}` });
    }
  }

  return entries;
}

export function renderUrlset(entries: SitemapEntry[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.map(e => `  <url>\n    <loc>${e.loc}</loc>${e.lastmod ? `\n    <lastmod>${e.lastmod}</lastmod>` : ''}\n  </url>`).join('\n')}
</urlset>`;
}

export function renderIndex(shards: SitemapShard[], origin: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${shards.map(s => `  <sitemap>\n    <loc>${origin}/${s.name}</loc>\n  </sitemap>`).join('\n')}
</sitemapindex>`;
}
