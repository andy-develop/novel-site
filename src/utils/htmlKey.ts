/**
 * Map a site pathname to the R2 key of its prebuilt static HTML, if it has one.
 */
export function htmlKeyFor(pathname: string): string | null {
  if (typeof pathname !== 'string') return null;
  if (!pathname.startsWith('/')) return null;

  let p = pathname;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);

  if (p === '/') return 'html/index.html';

  if (p.includes('..') || !/^[A-Za-z0-9._/-]+$/.test(p)) return null;

  const page = /^\/page\/([1-9]\d*)$/.exec(p);
  if (page) return `html/page/${page[1]}.html`;

  const book = /^\/novel\/([A-Za-z0-9._-]+)$/.exec(p);
  if (book) return `html/novel/${book[1]}.html`;

  const chapter = /^\/novel\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/.exec(p);
  if (chapter) return `html/novel/${chapter[1]}/${chapter[2]}.html`;

  const tag = /^\/tag\/([A-Za-z0-9._-]+)$/.exec(p);
  if (tag) return `html/tag/${tag[1]}.html`;

  const tagPage = /^\/tag\/([A-Za-z0-9._-]+)\/page\/([1-9]\d*)$/.exec(p);
  if (tagPage) return `html/tag/${tagPage[1]}/page/${tagPage[2]}.html`;

  return null;
}
