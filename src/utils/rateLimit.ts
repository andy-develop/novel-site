export interface RateLimitKV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export type RateLimitResult =
  | { allowed: true }
  | { allowed: false; status: 429 | 503; retryAfter: number };

interface LocalWindow {
  windowStart: number;
  count: number;
}

interface KVWindow extends LocalWindow {}

const localWindows = new Map<string, LocalWindow>();
const MAX_LOCAL_WINDOWS = 10_000;

function retryAfterSeconds(windowStart: number, windowMs: number, now: number): number {
  return Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
}

function warnKVFailure(operation: 'read' | 'write' | 'missing' | 'invalid'): void {
  // Keep request identifiers and client addresses out of logs.
  console.warn(`[rate-limit] KV ${operation} failed; request denied`);
}

/**
 * The isolate-local window is the first gate. KV adds a best-effort shared
 * window across isolates. KV read/update/write operations can overlap across
 * isolates, so simultaneous requests may briefly be undercounted there.
 */
export async function checkRateLimit(
  scope: string,
  ipHash: string,
  limit: number,
  windowSeconds: number,
  kv?: RateLimitKV
): Promise<RateLimitResult> {
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const localKey = `${scope}:${ipHash}`;
  let local = localWindows.get(localKey);
  if (!local || local.windowStart !== windowStart) {
    local = { windowStart, count: 0 };
  }
  local.count += 1;
  localWindows.set(localKey, local);

  if (local.count > limit) {
    return {
      allowed: false,
      status: 429,
      retryAfter: retryAfterSeconds(windowStart, windowMs, now),
    };
  }

  if (localWindows.size > MAX_LOCAL_WINDOWS) {
    for (const [key, entry] of localWindows) {
      if (entry.windowStart !== windowStart) localWindows.delete(key);
      if (localWindows.size <= MAX_LOCAL_WINDOWS) break;
    }
    for (const key of localWindows.keys()) {
      if (localWindows.size <= MAX_LOCAL_WINDOWS) break;
      localWindows.delete(key);
    }
  }

  if (!kv) {
    warnKVFailure('missing');
    return {
      allowed: false,
      status: 503,
      retryAfter: retryAfterSeconds(windowStart, windowMs, now),
    };
  }

  const key = `rate:${scope}:${ipHash}`;
  let record: KVWindow | null = null;
  try {
    const raw = await kv.get(key);
    if (raw !== null) {
      const parsed = JSON.parse(raw) as Partial<KVWindow>;
      if (!Number.isSafeInteger(parsed.windowStart) || !Number.isSafeInteger(parsed.count) || (parsed.count ?? 0) < 0) {
        throw new Error('invalid rate record');
      }
      record = { windowStart: parsed.windowStart!, count: parsed.count! };
    }
  } catch {
    warnKVFailure('read');
    return {
      allowed: false,
      status: 503,
      retryAfter: retryAfterSeconds(windowStart, windowMs, now),
    };
  }

  if (record?.windowStart === windowStart && record.count >= limit) {
    return {
      allowed: false,
      status: 429,
      retryAfter: retryAfterSeconds(windowStart, windowMs, now),
    };
  }

  const next: KVWindow = record?.windowStart === windowStart
    ? { windowStart, count: record.count + 1 }
    : { windowStart, count: 1 };
  try {
    await kv.put(key, JSON.stringify(next), { expirationTtl: windowSeconds + 1 });
  } catch {
    warnKVFailure('write');
    return {
      allowed: false,
      status: 503,
      retryAfter: retryAfterSeconds(windowStart, windowMs, now),
    };
  }
  return { allowed: true };
}
