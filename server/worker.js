// רגע לנשום – notification server (Cloudflare Worker).
// Serves the web app, stores each phone's reminder times, and every minute
// sends a Web Push to the phones whose reminder time has come.
// Pushes carry no payload: the service worker shows a fixed "breathe" notification.
import { DurableObject } from "cloudflare:workers";

const PUSH_HOSTS = [
  "web.push.apple.com",
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "push.services.mozilla.com",
  "notify.windows.com",
];
const MAX_MINUTES = 300;
const SEND_CONCURRENCY = 6;

/* ---------- helpers ---------- */
const enc = new TextEncoder();
function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64url(str) {
  const s = atob(str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
export function validEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    if (u.protocol !== "https:") return false;
    return PUSH_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith("." + h));
  } catch {
    return false;
  }
}
export function validTimeZone(tz) {
  if (typeof tz !== "string" || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
export function localMinute(tz, date) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const h = +parts.find((p) => p.type === "hour").value;
  const m = +parts.find((p) => p.type === "minute").value;
  return (h % 24) * 60 + m;
}
export function cleanMinutes(list) {
  if (!Array.isArray(list)) return null;
  const out = [...new Set(list.filter((x) => Number.isInteger(x) && x >= 0 && x < 1440))].sort((a, b) => a - b);
  return out.length <= MAX_MINUTES ? out : null;
}

/* ---------- VAPID ---------- */
export async function newVapidJwk() {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const j = await crypto.subtle.exportKey("jwk", k.privateKey);
  return JSON.stringify({ kty: j.kty, crv: j.crv, x: j.x, y: j.y, d: j.d });
}
let vapidCache = null;
// jwkText: the private key as JSON (from the VAPID_PRIVATE_JWK secret, or created and kept by the Store).
export async function vapidKeys(jwkText) {
  if (vapidCache && vapidCache.src === jwkText) return vapidCache;
  if (!jwkText) throw new Error("VAPID key missing");
  const jwk = JSON.parse(jwkText);
  const key = await crypto.subtle.importKey("jwk", { ...jwk, key_ops: ["sign"], ext: true },
    { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const pub = new Uint8Array(65);
  pub[0] = 4;
  pub.set(fromB64url(jwk.x), 1);
  pub.set(fromB64url(jwk.y), 33);
  vapidCache = { key, publicKey: b64url(pub), src: jwkText };
  return vapidCache;
}
export async function vapidJwt(jwkText, audience, nowSec, subject) {
  const { key } = await vapidKeys(jwkText);
  const header = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64url(enc.encode(JSON.stringify({ aud: audience, exp: nowSec + 12 * 3600, sub: subject })));
  const data = `${header}.${payload}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(data));
  return `${data}.${b64url(sig)}`;
}

/* ---------- storage + sending (one Durable Object) ---------- */
export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS subs(
      id TEXT PRIMARY KEY, endpoint TEXT NOT NULL, tz TEXT NOT NULL,
      updated INTEGER NOT NULL, last_sent INTEGER NOT NULL DEFAULT 0)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sub_minutes(id TEXT NOT NULL, tz TEXT NOT NULL, minute INTEGER NOT NULL)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tz_minute ON sub_minutes(tz, minute)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_minutes_id ON sub_minutes(id)`);
    this.jwts = new Map();
    this.jwkText = null;
  }

  // The push key: the VAPID_PRIVATE_JWK secret if set, otherwise one created once and kept here.
  async jwk() {
    if (this.jwkText) return this.jwkText;
    if (this.env.VAPID_PRIVATE_JWK) return (this.jwkText = this.env.VAPID_PRIVATE_JWK);
    let stored = await this.ctx.storage.get("vapid_jwk");
    if (!stored) {
      stored = await newVapidJwk();
      await this.ctx.storage.put("vapid_jwk", stored);
    }
    return (this.jwkText = stored);
  }

  async publicKey() {
    return (await vapidKeys(await this.jwk())).publicKey;
  }

  async upsert(endpoint, tz, minutes) {
    const id = await sha256Hex(endpoint);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`INSERT INTO subs(id, endpoint, tz, updated) VALUES(?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET endpoint=excluded.endpoint, tz=excluded.tz, updated=excluded.updated`,
        id, endpoint, tz, now);
      this.sql.exec(`DELETE FROM sub_minutes WHERE id = ?`, id);
      for (const m of minutes) this.sql.exec(`INSERT INTO sub_minutes(id, tz, minute) VALUES(?, ?, ?)`, id, tz, m);
    });
    return { id, count: minutes.length };
  }

  async remove(endpoint) {
    const id = await sha256Hex(endpoint);
    this.removeId(id);
    return { ok: true };
  }

  removeId(id) {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(`DELETE FROM sub_minutes WHERE id = ?`, id);
      this.sql.exec(`DELETE FROM subs WHERE id = ?`, id);
    });
  }

  async exists(endpoint) {
    const id = await sha256Hex(endpoint);
    return this.sql.exec(`SELECT 1 FROM subs WHERE id = ?`, id).toArray().length > 0;
  }

  async stats() {
    const subs = this.sql.exec(`SELECT COUNT(*) AS n FROM subs`).one().n;
    return { subscribers: subs };
  }

  async jwtFor(audience) {
    const nowSec = Math.floor(Date.now() / 1000);
    const hit = this.jwts.get(audience);
    if (hit && hit.exp > nowSec + 600) return hit.token;
    const subject = this.env.VAPID_SUBJECT || "https://github.com/yairlarry-commits/rega-linshom";
    const token = await vapidJwt(await this.jwk(), audience, nowSec, subject);
    this.jwts.set(audience, { token, exp: nowSec + 12 * 3600 });
    return token;
  }

  async sendOne(endpoint) {
    const { publicKey } = await vapidKeys(await this.jwk());
    const audience = new URL(endpoint).origin;
    const jwt = await this.jwtFor(audience);
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        TTL: "900",
        Urgency: "high",
        Topic: "rega",
        Authorization: `vapid t=${jwt}, k=${publicKey}`,
      },
    });
    return res.status;
  }

  async sendTest(endpoint) {
    if (!(await this.exists(endpoint))) return { ok: false, status: 404 };
    const status = await this.sendOne(endpoint);
    if (status === 404 || status === 410) await this.remove(endpoint);
    return { ok: status >= 200 && status < 300, status };
  }

  // Called every minute by the cron trigger.
  async tick(nowMs) {
    const now = new Date(nowMs);
    const due = [];
    const zones = this.sql.exec(`SELECT DISTINCT tz FROM subs`).toArray();
    for (const { tz } of zones) {
      let minute;
      try { minute = localMinute(tz, now); } catch { continue; }
      const rows = this.sql.exec(
        `SELECT s.id, s.endpoint FROM sub_minutes m JOIN subs s ON s.id = m.id
         WHERE m.tz = ? AND m.minute = ? AND s.last_sent < ?`, tz, minute, nowMs - 50_000).toArray();
      due.push(...rows);
    }
    let sent = 0, gone = 0, failed = 0;
    for (let i = 0; i < due.length; i += SEND_CONCURRENCY) {
      const batch = due.slice(i, i + SEND_CONCURRENCY);
      const results = await Promise.allSettled(batch.map((r) => this.sendOne(r.endpoint)));
      results.forEach((r, j) => {
        const row = batch[j];
        const status = r.status === "fulfilled" ? r.value : 0;
        if (status >= 200 && status < 300) {
          sent++;
          this.sql.exec(`UPDATE subs SET last_sent = ? WHERE id = ?`, nowMs, row.id);
        } else if (status === 404 || status === 410) {
          gone++;
          this.removeId(row.id);
        } else {
          failed++;
          console.log("push failed", status, r.status === "rejected" ? String(r.reason) : "");
        }
      });
    }
    return { due: due.length, sent, gone, failed };
  }
}

/* ---------- HTTP + cron ---------- */
function store(env) {
  return env.STORE.get(env.STORE.idFromName("main"));
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > 8192) throw new Error("too large");
  return JSON.parse(text);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);

    try {
      if (url.pathname === "/api/vapid" && request.method === "GET") {
        return json({ publicKey: await store(env).publicKey() });
      }
      if (url.pathname === "/api/health" && request.method === "GET") {
        return json({ ok: true, ...(await store(env).stats()) });
      }
      if (request.method !== "POST") return json({ error: "method" }, 405);
      const body = await readBody(request);
      const endpoint = body && body.subscription && body.subscription.endpoint;
      if (!validEndpoint(endpoint)) return json({ error: "endpoint" }, 400);

      if (url.pathname === "/api/subscribe") {
        const minutes = cleanMinutes(body.minutes);
        if (!minutes) return json({ error: "minutes" }, 400);
        if (!validTimeZone(body.tz)) return json({ error: "tz" }, 400);
        return json({ ok: true, ...(await store(env).upsert(endpoint, body.tz, minutes)) });
      }
      if (url.pathname === "/api/unsubscribe") {
        return json(await store(env).remove(endpoint));
      }
      if (url.pathname === "/api/test") {
        return json(await store(env).sendTest(endpoint));
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: "bad request" }, 400);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(store(env).tick(event.scheduledTime).then((r) => {
      if (r.due) console.log("tick", JSON.stringify(r));
    }));
  },
};
