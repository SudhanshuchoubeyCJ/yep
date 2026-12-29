// server.js: VOGU zero-trust server (Node 20+, no runtime dependencies).
//   /auth/*   Backend-for-Frontend: OIDC login (code + PKCE), opaque HttpOnly session cookie, silent refresh, logout
//   /api/*    protected API: tenant frameworks, semantic evaluation, meta-coach, peer review (every call re-verifies the token, CSRF, tenant)
//   /rt       protected realtime interview socket
//   /         the React app (web/dist)
// Zero retention: interview content lives in memory for the length of a session. The only thing written to disk is each tenant's
// envelope-encrypted competency framework. See docs/ARCHITECTURE.md.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_KNOWLEDGE } from "./data.js";
import { Tracer, metrics } from "./server/trace.js";
import { attachRealtime } from "./server/rt.js";
import { buildRuntime } from "./server/runtime.js";
import { OidcClient } from "./server/auth/oidc.js";
import { Bff } from "./server/auth/bff.js";
import { mountDevIdp } from "./server/auth/dev-idp.js";
import { TenantStore, ValidationError } from "./server/tenants.js";
import { evaluate, validateEvaluateInput, BadInput } from "./server/evaluate.js";
import { metaCoach, REASONS } from "./server/metacoach.js";
import { PeerReview, PeerError } from "./server/peerreview.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PROD = process.env.NODE_ENV === "production";
if (!PROD) { try { process.loadEnvFile(path.join(ROOT, ".env")); } catch {} } // production never reads a .env file: secrets come from the secrets manager

const env = process.env, PORT = +env.PORT || 8080, APP_ORIGIN = (env.APP_ORIGIN || `http://localhost:${PORT}`).replace(/\/$/, "");
const BEHIND_PROXY = !!(env.RENDER || /^(1|true|yes)$/i.test(env.TRUST_PROXY || ""));
const DATA_DIR = env.DATA_DIR ? path.resolve(env.DATA_DIR) : path.join(ROOT, "data");
const DIST = path.join(ROOT, "web", "dist");
const AUTH_MODE = (env.AUTH_MODE || (PROD ? "oidc" : "dev-idp")).toLowerCase();
if (PROD && AUTH_MODE !== "oidc") throw new Error("AUTH_MODE must be oidc in production");

let K = DEFAULT_KNOWLEDGE; try { const j = JSON.parse(fs.readFileSync(path.join(ROOT, "knowledge.json"), "utf8")); if (j && j.companyTypes) K = j; } catch {}
const RUN = await buildRuntime(env, { metrics });
const { audit, llm: LLM, stt: STT, tts: TTS } = RUN;
const TRACER = new Tracer({ mem: true }); // memory only; a session's trace is dropped when the session ends
const TENANTS = new TenantStore({ dir: path.join(DATA_DIR, "tenants"), envelope: RUN.envelope });
const PEERS = new PeerReview({ key: RUN.hmacKey, audit });

// ---- identity provider ----
let devIdp = null, issuer = env.OIDC_ISSUER, clientId = env.OIDC_CLIENT_ID, audience = env.OIDC_AUDIENCE, fetchImpl = fetch;
if (AUTH_MODE === "dev-idp") {
  devIdp = mountDevIdp({ env, appOrigin: APP_ORIGIN }); issuer = APP_ORIGIN + "/dev-idp"; clientId = env.OIDC_CLIENT_ID || "vogu-dev"; audience = env.OIDC_AUDIENCE || "https://api.vogu.local";
  fetchImpl = (u, o) => fetch(String(u).startsWith(APP_ORIGIN) ? String(u).replace(APP_ORIGIN, `http://127.0.0.1:${PORT}`) : u, o); // the app talks to its own dev IdP over loopback
} else for (const k of ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_AUDIENCE"]) if (!env[k]) throw new Error(k + " is required when AUTH_MODE=oidc");
const OIDC = new OidcClient({ issuer, clientId, clientSecret: RUN.oidcSecret, redirectUri: env.OIDC_REDIRECT_URI || APP_ORIGIN + "/auth/callback", audience, scopes: env.OIDC_SCOPES || "openid profile email offline_access", fetchImpl });
const BFF = new Bff({ oidc: OIDC, audit, env, appOrigin: APP_ORIGIN, userIdKey: RUN.hmacKey });

// ---- http helpers ----
const hits = new Map();
function limited(key, bucket, max) { const k = bucket + key, now = Date.now(), a = (hits.get(k) || []).filter((t) => now - t < 60000); a.push(now); hits.set(k, a); return a.length > max; }
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.some((t) => now - t < 60000)) hits.delete(k); }, 60000).unref();
const SEC = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self' ws: wss: https://cdn.jsdelivr.net https://storage.googleapis.com; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer", "Permissions-Policy": "camera=(self), microphone=(self), geolocation=(), payment=()", "Cross-Origin-Opener-Policy": "same-origin",
  ...(PROD || APP_ORIGIN.startsWith("https://") ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" } : {}),
};
const send = (res, code, obj) => { res.writeHead(code, { ...SEC, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
const fail = (res, code, error, message) => send(res, code, { error, message });
class TooLarge extends Error {}
function readBody(req, limit = 32768) {
  return new Promise((resolve, reject) => { let n = 0; const chunks = []; req.on("data", (c) => { n += c.length; if (n > limit) { reject(new TooLarge("too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || "{}")); } catch { reject(new BadInput("body is not valid JSON")); } }); req.on("error", reject); });
}
const ipOf = (req) => { const x = String(req.headers["x-forwarded-for"] || "").split(",").map((v) => v.trim()).filter(Boolean); return (BEHIND_PROXY && x.length ? x[x.length - 1] : req.socket.remoteAddress) || "?"; };
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".map": "application/json" };
const nameParts = (p) => [p.name, ...(p.name || "").split(/\s+/)].filter(Boolean);

// ---- protected API ----
async function api(req, res, url, ip) {
  const route = url.pathname.replace(/\/[\w-]{12,}$/, "/:id");
  if (url.pathname === "/api/health") return send(res, 200, { ok: true, live: true, llm: !!LLM.available, stt: STT ? STT.name : "browser", tts: TTS ? TTS.name : "browser", auth: AUTH_MODE });
  const a = await BFF.guard(req, res, { send: (r, c, o) => send(r, c, o), route }); if (!a) return;
  const p = a.p, tid = p.tenant.id;
  if (limited(p.id, "api", 120)) return fail(res, 429, "rate_limited", "Slow down a little.");
  const P = url.pathname, M = req.method;

  if (P === "/api/tenant/me" && M === "GET") return send(res, 200, { tenant: p.tenant, role: p.roles.includes("tenant_admin") ? "tenant_admin" : "candidate", frameworks: (await TENANTS.list(tid)).map((f) => ({ id: f.id, name: f.name, version: f.version, updatedAt: f.updatedAt })) });
  if (P === "/api/tenant/frameworks" && M === "GET") { if (!BFF.requireRole(a, "tenant_admin", res, (r, c, o) => send(r, c, o), route)) return; return send(res, 200, { items: await TENANTS.list(tid) }); }
  let m;
  if ((m = P.match(/^\/api\/tenant\/frameworks\/([a-z0-9_-]{1,64})$/)) && (M === "PUT" || M === "DELETE")) {
    if (!BFF.requireRole(a, "tenant_admin", res, (r, c, o) => send(r, c, o), route)) return;
    if (M === "PUT") { const f = await TENANTS.put(tid, m[1], await readBody(req, 220 * 1024)); audit.log("tenant.framework_put", { actor: p.sub, tenant: tid, detail: { version: f.version } }); return send(res, 200, f); }
    const ok = await TENANTS.remove(tid, m[1]); if (!ok) return fail(res, 404, "not_found", "No such framework."); audit.log("tenant.framework_delete", { actor: p.sub, tenant: tid }); return send(res, 200, { ok: true });
  }
  if (P === "/api/evaluate" && M === "POST") {
    if (limited(p.id, "eval", 40)) return fail(res, 429, "rate_limited", "Too many evaluations, wait a moment.");
    const input = validateEvaluateInput(await readBody(req, 40 * 1024)), out = await evaluate(input, { tenantFrameworks: await TENANTS.list(tid), llm: LLM, names: nameParts(p), metrics });
    audit.log("api.evaluate", { actor: p.sub, tenant: tid, detail: { engine: out.engine, incomplete: out.incomplete ? "yes" : "no" } }); return send(res, 200, out);
  }
  if (P === "/api/meta-coach" && M === "POST") {
    const b = await readBody(req, 8192); if (!REASONS.includes(b.reason)) throw new BadInput("unknown reason");
    const fw = String(b.framework || "STAR").toLowerCase(), tf = await TENANTS.get(tid, fw);
    audit.log("api.meta_coach", { actor: p.sub, tenant: tid, detail: { reason: b.reason } });
    return send(res, 200, metaCoach({ reason: b.reason, evidence: typeof b.evidence === "object" && b.evidence ? b.evidence : {}, framework: tf ? "STAR" : b.framework, question: String(b.question || ""), frameworkName: tf?.name }));
  }
  if (P === "/api/peer-review" && M === "POST") { const out = PEERS.submit(p, await readBody(req, 16 * 1024)); audit.log("peer.submit", { actor: p.sub, tenant: tid }); return send(res, 200, out); }
  if (P === "/api/peer-review/queue" && M === "GET") return send(res, 200, { items: PEERS.queue(p) });
  if ((m = P.match(/^\/api\/peer-review\/([\w-]{6,24})\/grade$/)) && M === "POST") { const out = PEERS.grade(p, m[1], await readBody(req, 2048)); audit.log("peer.grade", { actor: p.sub, tenant: tid }); return send(res, 200, out); }
  if ((m = P.match(/^\/api\/peer-review\/([\w-]{6,24})$/)) && M === "GET") { const out = PEERS.status(p, m[1]); if (out.result) audit.log("peer.result_read", { actor: p.sub, tenant: tid }); return send(res, 200, out); }
  return fail(res, 404, "not_found", "Not found.");
}

// ---- static: the React build, with SPA fallback ----
function serveStatic(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  let rel; try { rel = decodeURIComponent(url.pathname); } catch { return false; } if (rel.includes("\0")) return false;
  const file = path.join(DIST, path.normalize(rel === "/" ? "/index.html" : rel));
  if (!file.startsWith(DIST + path.sep)) return false;
  let target = file; try { if (!fs.statSync(target).isFile()) throw 0; } catch { if (path.extname(rel) && !rel.endsWith(".html")) return false; target = path.join(DIST, "index.html"); } // unknown extensionless paths belong to the SPA router
  let body; try { body = fs.readFileSync(target); } catch { return false; }
  const immutable = /\/assets\//.test(target) && /-[\w-]{8,}\./.test(path.basename(target));
  res.writeHead(200, { ...SEC, "Content-Type": MIME[path.extname(target)] || "application/octet-stream", "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache" }); res.end(req.method === "HEAD" ? undefined : body); return true;
}

const server = http.createServer(async (req, res) => {
  const ip = ipOf(req);
  if (BEHIND_PROXY && req.headers["x-forwarded-proto"] === "http") { res.writeHead(301, { Location: APP_ORIGIN + req.url }); return res.end(); }
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/healthz") return send(res, 200, { ok: true });
    if (url.pathname === "/readyz") return RUN.secrets.stale ? send(res, 503, { ok: false, reason: "secrets stale" }) : send(res, 200, { ok: true });
    if (devIdp && (await devIdp(req, res, url))) return;
    if (url.pathname.startsWith("/auth/")) { await BFF.handle(req, res, url, { send, ip, limited }); return; }
    if (url.pathname.startsWith("/api/")) return await api(req, res, url, ip);
    if (serveStatic(req, res, url)) return;
    if (!fs.existsSync(path.join(DIST, "index.html"))) return send(res, 503, { error: "frontend_not_built", message: "Run: cd web && npm install && npm run build" });
    send(res, 404, { error: "not_found", message: "Not found." });
  } catch (e) {
    if (e instanceof TooLarge) return fail(res, 413, "payload_too_large", "That is too large.");
    if (e instanceof BadInput || e instanceof ValidationError || e instanceof PeerError) return fail(res, e.code === "forbidden" ? 403 : e.code === "not_found" ? 404 : e.code === "rate_limited" ? 429 : 400, e.code || "bad_request", e.message);
    if (e.code === "forbidden") return fail(res, 403, "forbidden", e.message);
    if (e.code === "payload_too_large") return fail(res, 413, "payload_too_large", e.message);
    metrics.inc("http_error"); console.error("[http]", url.pathname, e.code || e.name, String(e.message).slice(0, 200)); // never logs request bodies
    fail(res, 500, "internal", "Something went wrong.");
  }
});
const RT = attachRealtime(server, { K, llm: LLM, stt: STT, tts: TTS, tracer: TRACER, review: null, audit, limited: (ip, b, n) => limited(ip, b, n), ipOf,
  authenticate: (req) => BFF.authenticate(req), tenantContext: (p) => TENANTS.promptContext(p.tenant.id), allowOrigin: [APP_ORIGIN, ...(env.ALLOWED_ORIGINS || "").split(",").map((v) => v.trim()).filter(Boolean)] });

// Prometheus metrics on a separate, internal-only listener (counters and latencies only, no personal data).
if (env.METRICS_PORT) http.createServer((req, res) => { if (req.url === "/metrics") { res.writeHead(200, { "Content-Type": "text/plain" }); res.end(metrics.prometheus()); } else { res.writeHead(404); res.end(); } }).listen(+env.METRICS_PORT, env.METRICS_HOST || "127.0.0.1");

server.listen(PORT, () => {
  audit.log("server.start");
  console.log(`VOGU running at ${APP_ORIGIN} (port ${PORT})`);
  console.log(`Auth: ${AUTH_MODE === "dev-idp" ? "DEV identity provider at /dev-idp (no passwords; never use in production)" : "OIDC " + issuer} | secrets: ${RUN.secrets.providerName} | kms: ${RUN.kms.name}`);
  console.log(`Brain: ${LLM.available ? LLM.providers.join(" > ") : "built-in rules (no LLM key)"} | speech-in: ${STT ? STT.name : "browser"} | voice: ${TTS ? TTS.name : "browser"} | audit: ${env.AUDIT_SINK || "stdout"}`);
  console.log("Retention: interview content is memory-only. Only encrypted tenant frameworks are written to disk (" + path.join(DATA_DIR, "tenants") + ").");
  if (!fs.existsSync(path.join(DIST, "index.html"))) console.log("NOTE: web/dist is missing. Build the app: cd web && npm install && npm run build");
});
function shutdown() { audit.log("server.stop"); server.close(); setTimeout(() => process.exit(0), 8000).unref(); } // sessions are memory-only: they end with the process
process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
