import type { APIRoute } from 'astro';

let cfEnv: Record<string, any> = {};
try {
  const workers = await import('cloudflare:workers');
  cfEnv = workers.env ?? {};
} catch {
  // Node adapter has no Cloudflare bindings.
}

interface KVNamespaceLike {
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

interface Env {
  SESSION?: KVNamespaceLike;
  FEISHU_VERIFICATION_TOKEN?: string;
  FEISHU_ENCRYPT_KEY?: string;
}

function getEnv(): Env {
  return cfEnv as Env;
}

function corsHeaders(origin = '*'): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Lark-Signature, X-Lark-Request-Timestamp, X-Lark-Request-Nonce',
  };
}

async function logRequest(env: Env, label: string, request: Request): Promise<void> {
  if (!env.SESSION) return;
  try {
    await env.SESSION.put(
      `feishu_event_log:${Date.now()}:${label}`,
      JSON.stringify({ label, time: new Date().toISOString(), method: request.method }),
      { expirationTtl: 86400 }
    );
  } catch {}
}

function safeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let index = 0; index < left.length; index++) mismatch |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return mismatch === 0;
}

async function verifySignature(request: Request, body: string, encryptKey: string): Promise<boolean> {
  const timestamp = request.headers.get('x-lark-request-timestamp') || '';
  const nonce = request.headers.get('x-lark-request-nonce') || '';
  const signature = request.headers.get('x-lark-signature') || '';
  if (!/^\d{1,12}$/.test(timestamp) || !nonce || !/^[a-f\d]{64}$/i.test(signature)) return false;

  const timestampMs = Number(timestamp) * 1000;
  if (!Number.isFinite(timestampMs) || Math.abs(Date.now() - timestampMs) > 300_000) return false;

  const bytes = new TextEncoder().encode(`${timestamp}${nonce}${encryptKey}${body}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const expected = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return safeEqual(signature.toLowerCase(), expected);
}

async function decryptEvent(encrypted: string, encryptKey: string): Promise<any | null> {
  try {
    const keyBytes = new TextEncoder().encode(encryptKey);
    if (keyBytes.length !== 32) return null;
    const cipherBytes = Uint8Array.from(atob(encrypted), character => character.charCodeAt(0));
    if (cipherBytes.length <= 16 || cipherBytes.length % 16 !== 0) return null;
    const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['decrypt']);
    const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: keyBytes.slice(0, 16) }, key, cipherBytes);
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
}

function jsonResponse(body: object, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export const OPTIONS: APIRoute = async ({ request }) => {
  return new Response(null, { status: 204, headers: corsHeaders(request.headers.get('origin') || '*') });
};

export const POST: APIRoute = async ({ request }) => {
  const env = getEnv();
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  let bodyText = '';
  try {
    bodyText = await request.text();
  } catch {
    await logRequest(env, 'body_read_error', request);
    return new Response(JSON.stringify({ error: 'Invalid request' }), { status: 400, headers });
  }

  let body: any;
  try {
    body = JSON.parse(bodyText);
  } catch {
    await logRequest(env, 'invalid_json', request);
    return new Response(JSON.stringify({ error: 'Invalid request' }), { status: 400, headers });
  }

  if (body?.type === 'url_verification') {
    const token = env.FEISHU_VERIFICATION_TOKEN;
    if (!token || typeof body.token !== 'string' || !safeEqual(body.token, token) || typeof body.challenge !== 'string') {
      await logRequest(env, 'verification_rejected', request);
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers });
    }
    await logRequest(env, 'verification_accepted', request);
    return new Response(JSON.stringify({ challenge: body.challenge }), { status: 200, headers });
  }

  const signatureValid = env.FEISHU_ENCRYPT_KEY
    ? await verifySignature(request, bodyText, env.FEISHU_ENCRYPT_KEY)
    : false;
  const tokenValid = !!env.FEISHU_VERIFICATION_TOKEN && typeof body?.token === 'string'
    && safeEqual(body.token, env.FEISHU_VERIFICATION_TOKEN);
  const authorized = env.FEISHU_ENCRYPT_KEY ? signatureValid : tokenValid;
  const eventBody = authorized && env.FEISHU_ENCRYPT_KEY && typeof body?.encrypt === 'string'
    ? await decryptEvent(body.encrypt, env.FEISHU_ENCRYPT_KEY)
    : body;
  if (!authorized || eventBody?.type !== 'event_callback') {
    await logRequest(env, 'callback_rejected', request);
    return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers });
  }

  await logRequest(env, 'callback_accepted', request);
  const event = eventBody.event || {};
  if (event?.type === 'im.message.receive_v1') {
    const sender = event.sender?.sender_id;
    if (sender?.open_id && env.SESSION) {
      try {
        await env.SESSION.put(
          'feishu_admin_open_id',
          JSON.stringify({ open_id: sender.open_id, user_id: sender.user_id, chat_id: event.message?.chat_id, updated_at: Date.now() }),
          { expirationTtl: 86400 * 30 }
        );
      } catch {}
    }
  }

  return new Response(JSON.stringify({ challenge: '' }), { status: 200, headers });
};

export const GET: APIRoute = async () => {
  return jsonResponse({ error: 'Not found' }, 404);
};
