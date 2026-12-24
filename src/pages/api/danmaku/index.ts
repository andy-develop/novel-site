import type { APIRoute } from 'astro';
import { getDanmaku, appendDanmaku, getDanmakuRateLimitKV } from '../../../utils/danmaku';
import { validateDanmaku } from '../../../utils/badwords';
import { checkRateLimit } from '../../../utils/rateLimit';

const RATE_LIMIT_PER_MINUTE = 5;
const RATE_WINDOW_SEC = 60;
const MAX_ENTRIES_PER_CHAPTER = 500;
const MAX_BODY_BYTES = 8 * 1024;

function hashIp(ip: string): string {
  // Simple hash — not crypto-grade, just for basic throttle grouping
  let h = 0;
  for (let i = 0; i < ip.length; i++) {
    h = ((h << 5) - h + ip.charCodeAt(i)) | 0;
  }
  return 'h_' + Math.abs(h).toString(36);
}

function getClientIP(request: Request): string {
  return request.headers.get('cf-connecting-ip')
    || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || 'unknown';
}

async function readJsonBody(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413 }> {
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null) {
    if (!/^\d+$/.test(contentLength)) return { ok: false, status: 400 };
    if (Number(contentLength) > MAX_BODY_BYTES) return { ok: false, status: 413 };
  }
  if (!request.body) return { ok: false, status: 400 };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return { ok: false, status: 413 };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400 };
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, status: 400 };
  }
}

export const GET: APIRoute = async ({ url }) => {
  const bookId = Number(url.searchParams.get('book_id'));
  const chapterId = Number(url.searchParams.get('chapter_id'));
  if (!Number.isSafeInteger(bookId) || bookId <= 0 || !Number.isSafeInteger(chapterId) || chapterId <= 0) {
    return new Response(JSON.stringify({ error: 'Missing book_id or chapter_id' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const file = await getDanmaku(bookId, chapterId);
  return new Response(JSON.stringify(file), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
};

export const POST: APIRoute = async ({ request }) => {
  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: parsed.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const body = parsed.value;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return new Response(JSON.stringify({ error: 'Invalid request body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const { book_id, chapter_id, paragraph_idx, content, reaction_type } = body as Record<string, unknown>;
  if (!Number.isSafeInteger(book_id) || Number(book_id) <= 0 ||
      !Number.isSafeInteger(chapter_id) || Number(chapter_id) <= 0 ||
      !Number.isSafeInteger(paragraph_idx) || Number(paragraph_idx) < 0 || typeof content !== 'string' ||
      (reaction_type !== undefined && (typeof reaction_type !== 'string' || !['text', 'emoji'].includes(reaction_type)))) {
    return new Response(JSON.stringify({ error: 'Missing required fields' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Validate content
  const v = validateDanmaku(content);
  if (!v.ok) {
    return new Response(JSON.stringify({ error: v.error }), {
      status: 422,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Rate limit by IP
  const ip = getClientIP(request);
  const sessionHash = hashIp(ip);
  const rateLimit = await checkRateLimit('danmaku', sessionHash, RATE_LIMIT_PER_MINUTE, RATE_WINDOW_SEC, getDanmakuRateLimitKV());
  if (!rateLimit.allowed) {
    return new Response(JSON.stringify({ error: rateLimit.status === 429 ? 'Rate limit exceeded' : 'Rate limit service unavailable' }), {
      status: rateLimit.status,
      headers: { 'Content-Type': 'application/json', 'Retry-After': String(rateLimit.retryAfter) },
    });
  }

  const currentFile = await getDanmaku(book_id as number, chapter_id as number);

  // Chapter total cap — keep newest, trim oldest before append
  if (currentFile.entries.length >= MAX_ENTRIES_PER_CHAPTER) {
    currentFile.entries = currentFile.entries.slice(-(MAX_ENTRIES_PER_CHAPTER - 1));
  }

  const entry = {
    id: 0, // will be assigned by appendDanmaku
    paragraph_idx: paragraph_idx as number,
    content: content.trim(),
    reaction_type: (['text', 'emoji'].includes(reaction_type)
      ? reaction_type : 'text') as 'text' | 'emoji',
    session_hash: sessionHash,
    created_at: Math.floor(Date.now() / 1000),
  };

  const updated = await appendDanmaku(book_id, chapter_id, entry);
  return new Response(JSON.stringify(updated), {
    status: 201,
    headers: { 'Content-Type': 'application/json' },
  });
};
