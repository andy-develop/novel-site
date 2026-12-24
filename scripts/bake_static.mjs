#!/usr/bin/env node
// Bake SSR pages into static HTML and upload them to the temporary R2 writer worker.
// Usage:
//   node scripts/bake_static.mjs --publisher <url> --key <publish-key> [options]

const PUBLIC_ORIGIN = 'https://lyriq.top';
const RENDER_TIMEOUT_MS = 30_000;
const RENDER_ATTEMPTS = 3;
const UPLOAD_RETRIES = 4;
const UPLOAD_BACKOFF_MS = 4_000;

function usage() {
  return [
    'Usage: node scripts/bake_static.mjs --publisher <url> --key <key> [options]',
    '  --mode full|incremental  (default incremental)',
    '  --base <url>             (default http://127.0.0.1:4321)',
    '  --publisher <url>        (required)',
    '  --key <publish-key>      (required)',
    '  --concurrency <n>        (default 8)',
    '  --upload-concurrency <n> chunks in flight (default 3)',
    '  --batch <n>              (default 20)',
    '  --dry                    render but do not upload',
    '  --max-pages <n>          optional cap for testing',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = {
    mode: 'incremental',
    base: 'http://127.0.0.1:4321',
    publisher: null,
    key: null,
    concurrency: 8,
    uploadConcurrency: 3,
    batch: 20,
    dry: false,
    maxPages: null,
  };

  const takeValue = (i, flag, inline) => {
    if (inline !== undefined) return [inline, i];
    if (i + 1 >= argv.length) throw new Error(`missing value for ${flag}`);
    return [argv[i + 1], i + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inline = eq >= 0 ? raw.slice(eq + 1) : undefined;

    if (flag === '--dry') {
      opts.dry = true;
      continue;
    }

    if (flag === '--mode') {
      const [v, ni] = takeValue(i, flag, inline);
      opts.mode = v;
      i = ni;
    } else if (flag === '--base') {
      const [v, ni] = takeValue(i, flag, inline);
      opts.base = v;
      i = ni;
    } else if (flag === '--publisher') {
      const [v, ni] = takeValue(i, flag, inline);
      opts.publisher = v;
      i = ni;
    } else if (flag === '--key') {
      const [v, ni] = takeValue(i, flag, inline);
      opts.key = v;
      i = ni;
    } else if (flag === '--concurrency') {
      const [v, ni] = takeValue(i, flag, inline);
      opts.concurrency = Number(v);
      i = ni;
    } else if (flag === '--batch') {
      const [v, ni] = takeValue(i, flag, inline);
      opts.batch = Number(v);
      i = ni;
    } else if (flag === '--upload-concurrency') {
      const [v, ni] = takeValue(i, flag, inline);
      opts.uploadConcurrency = Number(v);
      i = ni;
    } else if (flag === '--max-pages') {
      const [v, ni] = takeValue(i, flag, inline);
      opts.maxPages = Number(v);
      i = ni;
    } else {
      throw new Error(`unknown argument: ${raw}`);
    }
  }

  if (opts.mode !== 'full' && opts.mode !== 'incremental') {
    throw new Error(`invalid --mode: ${opts.mode}`);
  }
  if (!opts.publisher) throw new Error('--publisher is required');
  if (!opts.key) throw new Error('--key is required');
  if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) {
    throw new Error('--concurrency must be a positive integer');
  }
  if (!Number.isInteger(opts.batch) || opts.batch < 1) {
    throw new Error('--batch must be a positive integer');
  }
  if (!Number.isInteger(opts.uploadConcurrency) || opts.uploadConcurrency < 1) {
    throw new Error('--upload-concurrency must be a positive integer');
  }
  if (opts.maxPages !== null && (!Number.isInteger(opts.maxPages) || opts.maxPages < 0)) {
    throw new Error('--max-pages must be a non-negative integer');
  }

  return opts;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function timedFetch(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    return { status: res.status, ok: res.ok, headers: res.headers, text };
  } finally {
    clearTimeout(timer);
  }
}

function decodeXmlEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractLocs(xml) {
  const locs = [];
  const re = /<loc>\s*([\s\S]*?)\s*<\/loc>/gi;
  let match;
  while ((match = re.exec(xml)) !== null) {
    locs.push(decodeXmlEntities(match[1].trim()));
  }
  return locs;
}

async function fetchSitemapText(url, label) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await timedFetch(
        url,
        { headers: { Accept: 'application/xml,text/xml,*/*' } },
        60_000,
      );
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`${label} returned status ${res.status}`);
      }
      return res.text;
    } catch (err) {
      lastError = err;
      if (attempt < 2) await sleep(1_000);
    }
  }
  throw lastError;
}

async function fetchText(url, label, accept) {
  const res = await timedFetch(url, { headers: { Accept: accept } }, 60_000);
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`${label} returned status ${res.status}`);
  }
  return res.text;
}

async function discoverPaths(baseUrl, baseOrigin) {
  const indexUrl = `${baseUrl}/sitemap.xml`;
  const indexXml = await fetchSitemapText(indexUrl, 'sitemap index');
  const indexLocs = extractLocs(indexXml);
  const seoItems = [{
    key: 'seo/sitemap.xml',
    body: indexXml.split(baseOrigin).join(PUBLIC_ORIGIN),
    contentType: 'application/xml; charset=utf-8',
  }];

  let locs = indexLocs;
  if (/<sitemapindex\b/i.test(indexXml)) {
    const shardLocs = [];
    for (const loc of indexLocs) {
      const shardUrl = new URL(loc, `${baseUrl}/`).toString();
      const shardXml = await fetchSitemapText(shardUrl, `sitemap shard ${shardUrl}`);
      const shardPath = new URL(shardUrl).pathname.replace(/^\//, '');
      if (/^sitemap-\d+\.xml$/.test(shardPath)) {
        seoItems.push({
          key: `seo/${shardPath}`,
          body: shardXml.split(baseOrigin).join(PUBLIC_ORIGIN),
          contentType: 'application/xml; charset=utf-8',
        });
      }
      shardLocs.push(...extractLocs(shardXml));
    }
    locs = shardLocs;
  }

  const paths = new Set();
  for (const loc of locs) {
    try {
      const pathname = new URL(loc).pathname;
      if (pathname === '/' || /^\/page\/[2-9]\d*$/.test(pathname) || pathname.startsWith('/tag/') || pathname.startsWith('/novel/')) {
        paths.add(pathname);
      }
    } catch {
      // Ignore malformed <loc> values.
    }
  }
  const searchIndex = await fetchText(`${baseUrl}/search-index.json`, 'search index', 'application/json,*/*');
  seoItems.push({
    key: 'seo/search-index.json',
    body: searchIndex,
    contentType: 'application/json; charset=utf-8',
  });

  return { paths: Array.from(paths).sort(), seoItems };
}

function pathToKey(pathname) {
  let p = pathname;
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);

  if (p === '/') return 'html/index.html';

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

function isBookPage(pathname) {
  if (!pathname.startsWith('/novel/')) return false;
  const segments = pathname.split('/').filter(Boolean);
  return segments.length === 2;
}

function isAlwaysRebaked(pathname) {
  return pathname === '/' || pathname.startsWith('/page/') || pathname.startsWith('/tag/') || isBookPage(pathname);
}

async function listExistingKeys(publisherUrl, key) {
  const existing = new Set();
  let cursor = null;

  for (;;) {
    const params = new URLSearchParams();
    params.set('list', 'html/');
    if (cursor !== null) params.set('cursor', cursor);
    const url = `${publisherUrl}/?${params.toString()}`;

    const res = await timedFetch(
      url,
      { method: 'GET', headers: { 'x-publish-key': key } },
      60_000,
    );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`publisher list failed status=${res.status} body=${res.text.slice(0, 500)}`);
    }

    let data;
    try {
      data = JSON.parse(res.text);
    } catch {
      throw new Error(`publisher list returned invalid JSON: ${res.text.slice(0, 500)}`);
    }
    if (!data || !Array.isArray(data.keys)) {
      throw new Error('publisher list response missing keys array');
    }

    for (const entry of data.keys) {
      if (entry && typeof entry.key === 'string') existing.add(entry.key);
    }

    if (!data.truncated) break;
    if (!data.cursor) throw new Error('publisher list truncated without cursor');
    cursor = data.cursor;
  }

  return existing;
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;

  async function worker() {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => worker(),
  );
  await Promise.all(workers);
  return results;
}

async function renderPath(baseUrl, baseOrigin, pathname) {
  const url = `${baseUrl}${pathname}`;
  let lastError;

  for (let attempt = 0; attempt < RENDER_ATTEMPTS; attempt++) {
    let res;
    try {
      res = await timedFetch(
        url,
        { headers: { Accept: 'text/html' } },
        RENDER_TIMEOUT_MS,
      );
    } catch (err) {
      lastError = err;
      if (attempt < RENDER_ATTEMPTS - 1) {
        await sleep(1_000);
        continue;
      }
      throw new Error(`network error: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (res.status !== 200) {
      lastError = new Error(`status=${res.status}`);
      if (attempt < RENDER_ATTEMPTS - 1) {
        await sleep(1_000);
        continue;
      }
      throw new Error(`render failed status=${res.status}`);
    }

    const contentType = res.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('text/html')) {
      throw new Error(`invalid content-type=${contentType}`);
    }

    const byteLength = Buffer.byteLength(res.text, 'utf8');
    if (byteLength <= 2000) {
      throw new Error(`response body too small (${byteLength} bytes)`);
    }

    return res.text.split(baseOrigin).join(PUBLIC_ORIGIN);
  }

  throw lastError || new Error('render failed');
}

async function uploadBatch(publisherUrl, key, items) {
  let firstFailure = null;

  for (let attempt = 0; attempt <= UPLOAD_RETRIES; attempt++) {
    let res;
    try {
      res = await timedFetch(
        `${publisherUrl}/?batch=1`,
        {
          method: 'POST',
          headers: {
            'x-publish-key': key,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ items }),
        },
        120_000,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!firstFailure) firstFailure = { status: 'network', body: message };
      if (attempt < UPLOAD_RETRIES) {
        await sleep(UPLOAD_BACKOFF_MS);
        continue;
      }
      break;
    }

    let data = null;
    try {
      data = JSON.parse(res.text);
    } catch {
      data = null;
    }

    const is2xx = res.status >= 200 && res.status < 300;
    const okFalse = Boolean(data && data.ok === false);
    if (is2xx && !okFalse) return true;

    if (!firstFailure) {
      firstFailure = { status: res.status, body: res.text };
    }
    if (attempt < UPLOAD_RETRIES) {
      await sleep(UPLOAD_BACKOFF_MS);
    }
  }

  const failure = firstFailure || { status: 'unknown', body: '' };
  console.error(
    `upload failed status=${failure.status} body=${String(failure.body).slice(0, 1000)}`,
  );
  return false;
}

async function putObject(publisherUrl, publishKey, objectKey, body, contentType) {
  // Single-object PUT: raw body, no JSON parse in the writer worker, so a 5 MB
  // sitemap shard does not blow the worker's 10 ms CPU budget.
  const url = new URL(`${publisherUrl}/`);
  url.searchParams.set('key', objectKey);
  url.searchParams.set('contentType', contentType);
  url.searchParams.set('cc', 'public, max-age=0, s-maxage=21600');
  for (let attempt = 0; attempt <= UPLOAD_RETRIES; attempt++) {
    try {
      const res = await timedFetch(
        url.toString(),
        {
          method: 'PUT',
          headers: { 'x-publish-key': publishKey, 'content-type': contentType },
          body,
        },
        120_000,
      );
      if (res.status >= 200 && res.status < 300) return true;
      console.error(`putObject ${objectKey} status=${res.status} body=${res.text.slice(0, 300)}`);
    } catch (err) {
      console.error(`putObject ${objectKey} error=${err instanceof Error ? err.message : String(err)}`);
    }
    if (attempt < UPLOAD_RETRIES) await sleep(UPLOAD_BACKOFF_MS);
  }
  return false;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const baseUrl = opts.base.replace(/\/+$/, '');
  const baseOrigin = new URL(baseUrl).origin;
  const publisherUrl = opts.publisher.replace(/\/+$/, '');

  const { paths: sitemapPaths, seoItems } = await discoverPaths(baseUrl, baseOrigin);

  let jobs;
  let skippedExisting = 0;

  if (opts.mode === 'full' || opts.dry) {
    jobs = sitemapPaths.slice();
  } else {
    const existing = await listExistingKeys(publisherUrl, opts.key);
    jobs = [];
    for (const pathname of sitemapPaths) {
      if (isAlwaysRebaked(pathname)) {
        jobs.push(pathname);
        continue;
      }
      const key = pathToKey(pathname);
      if (key && existing.has(key)) {
        skippedExisting++;
      } else {
        jobs.push(pathname);
      }
    }
  }

  if (opts.maxPages !== null && jobs.length > opts.maxPages) {
    jobs = jobs.slice(0, opts.maxPages);
  }

  const total = jobs.length;
  const chunks = [];
  for (let i = 0; i < jobs.length; i += opts.batch) {
    chunks.push(jobs.slice(i, i + opts.batch));
  }

  let uploaded = 0;
  let renderedOk = 0;
  let failed = 0;
  let skipped404 = 0;
  let chunksDone = 0;

  const handleChunk = async (chunk) => {
    const rendered = await mapWithConcurrency(chunk, opts.concurrency, async (pathname) => {
      try {
        const html = await renderPath(baseUrl, baseOrigin, pathname);
        return { ok: true, pathname, html };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`render failed path=${pathname} error=${message}`);
        return { ok: false, pathname, error: message };
      }
    });

    const good = [];
    for (const result of rendered) {
      if (result.ok) {
        good.push(result);
        renderedOk++;
      } else if (result.error && result.error.includes('status=404')) {
        // Sitemap-listed chapters with no data: permanently 404, not a failure.
        skipped404++;
      } else {
        failed++;
      }
    }

    if (!opts.dry && good.length > 0) {
      const items = [];
      for (const result of good) {
        const key = pathToKey(result.pathname);
        if (!key) {
          console.error(`no R2 key for path=${result.pathname}`);
          failed++;
          continue;
        }
        items.push({ key, body: result.html, contentType: 'text/html; charset=utf-8' });
      }
      if (items.length === 0) return;
      const ok = await uploadBatch(publisherUrl, opts.key, items);
      if (ok) {
        uploaded += items.length;
      } else {
        failed += items.length;
      }
    }

    chunksDone++;
    if (chunksDone % 20 === 0) {
      console.log(
        `progress chunks=${chunksDone}/${chunks.length} uploaded=${uploaded} failed=${failed}`,
      );
    }
  };

  // Several chunks in flight at once: uploads are latency-bound, so this is
  // the main throughput knob on CI runners.
  await mapWithConcurrency(chunks, opts.uploadConcurrency, handleChunk);

  let seoUploaded = 0;
  for (const item of seoItems) {
    const bytes = Buffer.byteLength(item.body, 'utf8');
    console.log(`[seo] upload plan key=${item.key} bytes=${bytes} content_type=${item.contentType}${opts.dry ? ' dry=true' : ''}`);
    if (opts.dry) continue;
    const ok = await putObject(publisherUrl, opts.key, item.key, item.body, item.contentType);
    if (ok) seoUploaded++;
    else failed++;
  }

  if (!opts.dry && failed === 0) {
    const version = new Date().toISOString();
    const versionUrl = new URL(`${publisherUrl}/`);
    versionUrl.searchParams.set('key', 'html/_version');
    versionUrl.searchParams.set('contentType', 'text/plain; charset=utf-8');
    versionUrl.searchParams.set('cc', 'no-store');
    const res = await timedFetch(versionUrl.toString(), {
      method: 'PUT',
      headers: { 'x-publish-key': opts.key, 'content-type': 'text/plain; charset=utf-8' },
      body: version,
    }, 30_000);
    if (res.status >= 200 && res.status < 300) {
      console.log(`[version] published html/_version=${version}`);
    } else {
      failed++;
      console.error(`[version] publish failed status=${res.status} body=${res.text.slice(0, 500)}`);
    }
  } else if (opts.dry) {
    console.log('[version] would publish html/_version after successful uploads');
  } else {
    console.error('[version] skipped because one or more uploads failed');
  }

  console.log(
    `baked total=${total} rendered=${renderedOk} uploaded=${uploaded} seo=${seoUploaded}/${seoItems.length} skipped_existing=${skippedExisting} skipped_404=${skipped404} failed=${failed}`,
  );
  // A handful of catalog URLs are permanently unrenderable (404 chapters listed
  // in the sitemap, one broken book returning 500); only fail the job when the
  // failure rate is material.
  const failedRate = total > 0 ? failed / total : 0;
  process.exit(failedRate > 0.01 ? 1 : 0);
}

main().catch((err) => {
  console.error(`fatal: ${err && err.stack ? err.stack : String(err)}`);
  console.error(usage());
  process.exit(1);
});
