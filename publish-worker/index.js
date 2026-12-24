// Temporary upload endpoint for the novel-data R2 bucket.
// Deployed on demand by .github/workflows/bake-static.yml with an ephemeral
// per-run key because the repo's CLOUDFLARE_API_TOKEN can deploy Workers but
// has no R2 object API access.
// Guarded by a bearer key; deleted after the publish run.

function hasUnsafeKeyPath(key) {
  return typeof key !== "string" || !key || key.startsWith("/") || key.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(key) || /(^|\/)\.{1,2}(\/|$)/.test(key);
}

function isAllowedReadKey(key) {
  if (hasUnsafeKeyPath(key)) return false;
  return key === "books.json" ||
    /^catalog_\d+\.json$/.test(key) ||
    /^characters_\d+\.json$/.test(key) ||
    /^\d+\/\d+\.json$/.test(key) ||
    key.startsWith("html/") ||
    key.startsWith("seo/");
}

function isAllowedWriteKey(key) {
  if (hasUnsafeKeyPath(key)) return false;
  return key.startsWith("html/") || key.startsWith("seo/");
}

function isAllowedListPrefix(prefix) {
  if (hasUnsafeKeyPath(prefix)) return false;
  if (prefix.startsWith("html/") || prefix.startsWith("seo/")) return true;
  return prefix === "books.json" || prefix === "catalog_" || prefix === "characters_" ||
    /^\d+\/$/.test(prefix) || isAllowedReadKey(prefix);
}

function keyForbidden() {
  return Response.json({ ok: false, error: "key not allowed" }, { status: 403 });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.headers.get("x-publish-key") !== env.PUBLISH_KEY) {
      return new Response("forbidden", { status: 403 });
    }
    const key = url.searchParams.get("key");

    if (request.method === "GET") {
      if (url.searchParams.get("raw") !== null) {
        const rawKey = url.searchParams.get("raw");
        if (!isAllowedReadKey(rawKey)) return keyForbidden();
        const obj = await env.R2_BUCKET.get(rawKey);
        if (!obj) return new Response("missing", { status: 404 });
        return new Response(obj.body, {
          headers: {
            "content-type": (obj.httpMetadata && obj.httpMetadata.contentType) || "application/json",
            "cache-control": "no-store",
          },
        });
      }
      if (url.pathname.startsWith("/data/")) {
        let key;
        try {
          key = decodeURIComponent(url.pathname.slice("/data/".length));
        } catch {
          return Response.json({ ok: false, error: "invalid key" }, { status: 400 });
        }
        if (!isAllowedReadKey(key)) return keyForbidden();
        const obj = await env.R2_BUCKET.get(key);
        if (!obj) return new Response("missing", { status: 404 });
        return new Response(obj.body, {
          headers: {
            "content-type": (obj.httpMetadata && obj.httpMetadata.contentType) || "application/json",
          },
        });
      }
      if (url.searchParams.get("list") !== null) {
        const prefix = url.searchParams.get("list");
        if (!isAllowedListPrefix(prefix)) return keyForbidden();
        const listOpts = { prefix, limit: 1000 };
        const cursor = url.searchParams.get("cursor");
        if (cursor !== null) listOpts.cursor = cursor;
        const listed = await env.R2_BUCKET.list(listOpts);
        const truncated = Boolean(listed.truncated);
        return Response.json({
          keys: listed.objects.map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded })),
          cursor: truncated ? listed.cursor ?? null : null,
          truncated,
        });
      }
      if (!key) return new Response("key required", { status: 400 });
      if (!isAllowedReadKey(key)) return keyForbidden();
      const head = await env.R2_BUCKET.head(key);
      if (!head) return new Response("missing", { status: 404 });
      return Response.json({ key, size: head.size, uploaded: head.uploaded, cacheControl: head.httpMetadata && head.httpMetadata.cacheControl });
    }

    if (request.method === "PUT" || request.method === "POST") {
      if (url.searchParams.get("bulk") === "1") {
        let parsed;
        try {
          parsed = await request.json();
        } catch {
          return Response.json({ ok: false, error: "invalid json" }, { status: 400 });
        }
        const keys = parsed && parsed.keys;
        if (!Array.isArray(keys) || keys.length > 25) {
          return Response.json({ ok: false, error: "invalid keys" }, { status: 400 });
        }
        for (const k of keys) {
          if (typeof k !== "string") {
            return Response.json({ ok: false, error: "invalid key" }, { status: 400 });
          }
          if (!isAllowedReadKey(k)) return keyForbidden();
        }
        const objs = await Promise.all(keys.map((k) => env.R2_BUCKET.get(k)));
        const texts = await Promise.all(objs.map((o) => (o ? o.text() : null)));
        const items = {};
        for (let i = 0; i < keys.length; i++) {
          items[keys[i]] = texts[i];
        }
        return Response.json({ ok: true, items });
      }
      if (url.searchParams.get("batch") === "1") {
        let parsed;
        try {
          parsed = await request.json();
        } catch {
          return Response.json({ ok: false, error: "invalid json" }, { status: 400 });
        }
        const items = parsed && parsed.items;
        if (!Array.isArray(items) || items.length > 50) {
          return Response.json({ ok: false, error: "invalid items" }, { status: 400 });
        }
        for (const item of items) {
          if (!item || typeof item.key !== "string" || !item.key || typeof item.body !== "string") {
            return Response.json({ ok: false, error: "invalid item" }, { status: 400 });
          }
          if (!isAllowedWriteKey(item.key)) return keyForbidden();
        }
        // Put in parallel: sequential awaits made a 25-page batch take seconds.
        const results = await Promise.allSettled(
          items.map((item) =>
            env.R2_BUCKET.put(item.key, item.body, {
              httpMetadata: {
                contentType: item.contentType || "text/html; charset=utf-8",
                cacheControl: item.cc || "public, max-age=0, s-maxage=604800",
              },
            })
          )
        );
        const failed = [];
        results.forEach((r, i) => {
          if (r.status === "rejected") failed.push({ key: items[i].key, error: String(r.reason) });
        });
        if (failed.length) {
          return Response.json({ ok: false, count: items.length - failed.length, failed }, { status: 500 });
        }
        return Response.json({ ok: true, count: items.length });
      }
      if (!key) return new Response("key required", { status: 400 });
      if (!isAllowedWriteKey(key)) return keyForbidden();
      const body = await request.arrayBuffer();
      const cc = url.searchParams.get("cc") || "public, max-age=31536000, immutable";
      const contentType = url.searchParams.get("contentType") || "application/json";
      await env.R2_BUCKET.put(key, body, {
        httpMetadata: { contentType, cacheControl: cc },
      });
      return Response.json({ ok: true, key, bytes: body.byteLength, cacheControl: cc });
    }

    return new Response("method not allowed", { status: 405 });
  },
};
