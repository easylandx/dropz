// Dropz worker: https://dropz.paniaguai.workers.dev
// Only does what a browser cannot do alone:
//   Surge:  POST /api/surge-token, /api/surge-verify, /api/publish-surge
//   Vercel: POST /api/vercel-token (OAuth code -> token), /api/vercel-proxy (fallback relay)
// GitHub and Netlify are called straight from the browser, so they need nothing here.
//
// Secrets (Cloudflare > Workers > dropz > Settings > Variables and Secrets):
//   VERCEL_CLIENT_ID, VERCEL_CLIENT_SECRET   (from your Vercel integration "dropz")

const ALLOWED = ["https://easylandx.github.io", "http://localhost:8000", "http://127.0.0.1:8000"];
const MAX_BYTES = 40 * 1024 * 1024;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])?$/;
const SURGE = "https://surge.surge.sh/", SURGE_VERSION = "0.59.0";
const VERCEL_API = "https://api.vercel.com";
const VERCEL_REDIRECT = "https://easylandx.github.io/dropz/"; // must match the integration's Redirect URL exactly
const VERCEL_PATHS = /^\/(v13\/deployments(\/dpl_\w+)?|v9\/projects\/[a-z0-9._-]+(\/domains)?)$/;

const json = (body, status, cors) =>
  new Response(JSON.stringify(status >= 400 && body.ok === undefined ? { ok: false, ...body } : body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...cors } });
const basic = (u, p) => "Basic " + btoa(String.fromCharCode(...new TextEncoder().encode(u + ":" + p)));

const hits = new Map();
function tooMany(key, max = 10) { // in-memory, per isolate: a speed bump, not a hard limit
  const now = Date.now(), recent = (hits.get(key) || []).filter(t => now - t < 600000);
  recent.push(now);
  if (hits.size > 5000) hits.clear();
  hits.set(key, recent);
  return recent.length > max;
}

/* ---------------- Surge ---------------- */
async function surgeCall(path, authorization) {
  const r = await fetch(SURGE + path, {
    method: "POST", redirect: "manual", body: "{}",
    headers: { authorization, accept: "application/json", "content-type": "application/json", version: SURGE_VERSION }
  });
  let data = {};
  try { data = JSON.parse(await r.text()) || {}; } catch {}
  return { r, data };
}
function surgeError(r, data) {
  if (data.details?.mfa) return "This Surge account uses two-factor login. Paste a token from the Surge command line instead.";
  const list = [data.messages, data.errors].find(x => Array.isArray(x) && x.length);
  const said = list ? list.join(". ") : data.error || data.msg || r.headers.get("reason");
  if (typeof said === "string" && said) return said;
  if (r.status === 401) return "Surge did not accept that email and password.";
  if (r.status === 429) return "Too many new Surge accounts right now. Try again later.";
  return "Surge returned " + r.status;
}
const sendVerification = token => surgeCall("verification", basic("token", token));
const mailState = d => ({ verified: !!d.verified, sent: !!d.sent });

async function surgeToken(body, cors) {
  const email = String(body.email || "").trim(), password = String(body.password || "");
  if (!/^[^\s@:]+@[^\s@:]+\.[^\s@:]+$/.test(email) || email.length > 200) return json({ ok: false, error: "Type a valid email address." }, 400, cors);
  if (!password || password.length > 200) return json({ ok: false, error: "Type a password for Surge." }, 400, cors);
  const { r, data } = await surgeCall("token", basic(email, password));
  if (!r.ok || !data.token) return json({ ok: false, error: surgeError(r, data) }, r.ok ? 502 : r.status, cors);
  let mail = {};
  try { mail = (await sendVerification(data.token)).data; } catch {}
  return json({ ok: true, token: data.token, ...mailState(mail) }, 200, cors);
}
async function surgeVerify(body, cors) {
  const token = String(body.token || "").trim();
  if (!/^[\x21-\x7e]{8,200}$/.test(token)) return json({ ok: false, error: "That Surge token does not look right." }, 400, cors);
  const { r, data } = await sendVerification(token);
  if (!r.ok) return json({ ok: false, error: surgeError(r, data) }, r.status, cors);
  return json({ ok: true, ...mailState(data) }, 200, cors);
}
async function publishSurge(form, cors) {
  const slug = String(form.get("slug") || ""), token = String(form.get("token") || "").trim(), archive = form.get("archive");
  const count = Number(form.get("fileCount")), size = Number(form.get("projectSize"));
  if (!SLUG.test(slug)) return json({ error: "Use 3-40 lowercase letters, numbers or hyphens for the page name." }, 400, cors);
  if (!/^[\x21-\x7e]{8,200}$/.test(token)) return json({ error: "That Surge token does not look right." }, 400, cors);
  if (!archive || typeof archive === "string" || !(count > 0) || !(size > 0)) return json({ error: "Missing site files." }, 400, cors);
  if (archive.size > MAX_BYTES) return json({ error: "The site is too large. Remove some files." }, 413, cors);
  const r = await fetch(SURGE + slug + ".surge.sh", {
    method: "PUT",
    headers: {
      authorization: "Basic " + btoa("token:" + token), "content-type": "application/gzip", accept: "application/x-ndjson",
      version: SURGE_VERSION, "file-count": String(count), "project-size": String(size)
    },
    body: await archive.arrayBuffer()
  });
  if (!r.ok) {
    const fallback = { 401: "Surge rejected the token.", 403: "That name belongs to someone else, or your token cannot publish it.", 429: "Surge rate limit reached. Try again later." };
    return json({ error: r.headers.get("reason") || fallback[r.status] || "Surge returned " + r.status }, r.status, cors);
  }
  return new Response(r.body, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store", ...cors } });
}

/* ---------------- Vercel ---------------- */
async function vercelToken(req, env, cors) {
  if (!env.VERCEL_CLIENT_ID || !env.VERCEL_CLIENT_SECRET) return json({ error: "The Vercel secrets are missing on the Worker." }, 500, cors);
  const { code, redirect_uri } = await req.json().catch(() => ({}));
  if (typeof code !== "string" || !code || code.length > 500 || redirect_uri !== VERCEL_REDIRECT) return json({ error: "Bad request" }, 400, cors);
  const r = await fetch(VERCEL_API + "/v2/oauth/access_token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.VERCEL_CLIENT_ID, client_secret: env.VERCEL_CLIENT_SECRET, code, redirect_uri: VERCEL_REDIRECT })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) {
    return json({ error: d.error_description || (typeof d.error === "string" ? d.error : d.error?.message) || "Token exchange failed", vercel_status: r.status }, 400, cors);
  }
  return json({ access_token: d.access_token, team_id: d.team_id || null }, 200, cors);
}
async function vercelProxy(req, url, cors) {
  const raw = url.searchParams.get("path") || "";
  let target = null;
  if (raw.startsWith("/") && !raw.startsWith("//")) { try { target = new URL(VERCEL_API + raw); } catch {} }
  if (!target || target.origin !== VERCEL_API || !VERCEL_PATHS.test(target.pathname) || !["GET", "POST"].includes(req.method)) return json({ error: "Forbidden" }, 403, cors);
  const auth = req.headers.get("authorization") || "";
  if (!/^Bearer \S+$/.test(auth)) return json({ error: "Missing Vercel token." }, 401, cors);
  if (Number(req.headers.get("content-length") || 0) > MAX_BYTES * 2) return json({ error: "The files are too large." }, 413, cors);
  const r = await fetch(target, { method: req.method, body: req.method === "POST" ? req.body : undefined, headers: { authorization: auth, "content-type": "application/json" } });
  return new Response(r.body, { status: r.status, headers: { "content-type": "application/json", "cache-control": "no-store", ...cors } });
}

export default {
  async fetch(req, env) {
    const u0 = new URL(req.url);
    if (req.method === "GET" && u0.searchParams.get("whoami") === "1") { // smoke test: curl "https://dropz.paniaguai.workers.dev/?whoami=1"
      return json({ ok: true, name: "dropz", vercel: !!(env.VERCEL_CLIENT_ID && env.VERCEL_CLIENT_SECRET) }, 200, {});
    }
    const origin = req.headers.get("origin") || "";
    if (!ALLOWED.includes(origin)) return json({ error: "Forbidden" }, 403, { vary: "origin" });
    const cors = { "access-control-allow-origin": origin, vary: "origin" };
    if (req.method === "OPTIONS") {
      return new Response(null, { headers: { ...cors, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "authorization, content-type", "access-control-max-age": "86400" } });
    }
    const url = new URL(req.url), p = url.pathname, ip = req.headers.get("cf-connecting-ip") || "?";
    try {
      if (req.method === "POST" && (p === "/api/surge-token" || p === "/api/surge-verify")) {
        if (tooMany(ip + p)) return json({ ok: false, error: "Too many tries. Wait 10 minutes." }, 429, cors);
        const text = await req.text();
        let body = null;
        if (text.length <= 2000) try { body = JSON.parse(text); } catch {}
        if (!body) return json({ ok: false, error: "Bad request." }, 400, cors);
        return p === "/api/surge-token" ? await surgeToken(body, cors) : await surgeVerify(body, cors);
      }
      if (req.method === "POST" && p === "/api/publish-surge") {
        if (tooMany(ip + p, 30)) return json({ error: "Too many publishes. Wait 10 minutes." }, 429, cors);
        if (Number(req.headers.get("content-length") || 0) > MAX_BYTES + 65536) return json({ error: "The site is too large. Remove some files." }, 413, cors);
        return await publishSurge(await req.formData(), cors);
      }
      if (req.method === "POST" && p === "/api/vercel-token") {
        if (tooMany(ip + p, 20)) return json({ error: "Too many tries. Wait 10 minutes." }, 429, cors);
        return await vercelToken(req, env, cors);
      }
      if (p === "/api/vercel-proxy") return await vercelProxy(req, url, cors);
      return json({ error: "Not found" }, 404, cors);
    } catch (e) {
      console.error(e.message);
      return json({ error: "The server had a problem. Try again." }, 500, cors);
    }
  }
};
