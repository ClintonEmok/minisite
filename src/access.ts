import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { escapeHtml, hmac, timingSafeEqual } from "./util.js";
import { requestOrigin } from "./urls.js";
import type { Store } from "./db.js";
import type { Config, SiteRow } from "./types.js";

export const AUTH_COOKIE = "minisite_auth";
const MAX_FORM = 10 * 1024;

export function hashPassword(password: string): { hash: string; salt: string } {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto
    .scryptSync(String(password), Buffer.from(salt, "hex"), 64)
    .toString("hex");
  return { hash, salt };
}

export function verifyPassword(password: string, site: SiteRow): boolean {
  if (!site.password_hash || !site.password_salt) return false;
  const expected = Buffer.from(site.password_hash, "hex");
  const actual = crypto.scryptSync(
    String(password),
    Buffer.from(site.password_salt, "hex"),
    64,
  );
  return (
    expected.length === actual.length &&
    crypto.timingSafeEqual(expected, actual)
  );
}

export function isPasswordProtected(site: SiteRow): boolean {
  return site.access_mode === "password" && Boolean(site.password_hash);
}

function cookieSecret(store: Store): string {
  return store.meta("cookie_secret") || "";
}

function cookieSignature(store: Store, site: SiteRow, expires: number | string): string {
  return hmac(
    cookieSecret(store),
    `${site.slug}.${expires}.${site.password_hash}`,
  );
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

export function isAuthorized(req: IncomingMessage, store: Store, site: SiteRow): boolean {
  if (!isPasswordProtected(site)) return true;
  const raw = parseCookies(req.headers.cookie)[AUTH_COOKIE];
  if (!raw) return false;
  const [expires, signature] = raw.split(".");
  if (!expires || !signature) return false;
  if (!Number.isFinite(Number(expires)) || Number(expires) < Date.now()) {
    return false;
  }
  return timingSafeEqual(signature, cookieSignature(store, site, expires));
}

function safeNext(value: unknown): string {
  const next = String(value || "/");
  if (
    !next.startsWith("/") ||
    next.startsWith("//") ||
    next.includes("\\") ||
    /[\r\n\0]/.test(next)
  ) {
    return "/";
  }
  return next;
}

export function passwordPage(site: SiteRow, next = "/", error: string | null = null): string {
  const title = site.label || site.slug;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Password · ${escapeHtml(title)}</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#08090d;color:#f4f2ec;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif}
.card{width:min(92vw,380px);padding:30px;border:1px solid #262a37;border-radius:18px;background:#11131a}
h1{font-size:1.3rem;letter-spacing:-.03em;margin:0 0 6px}
p{margin:0 0 20px;color:#979aa7;font-size:.9rem}
label{display:block;font-size:.75rem;letter-spacing:.08em;text-transform:uppercase;color:#979aa7;margin-bottom:8px}
input{width:100%;padding:12px 14px;border-radius:10px;border:1px solid #2e3342;background:#08090d;color:#f4f2ec;font:inherit;outline:none}
input:focus{border-color:#b7f36b}
button{width:100%;margin-top:14px;padding:12px 16px;border:0;border-radius:999px;background:#b7f36b;color:#0b0d10;font:600 .95rem/1 inherit;cursor:pointer}
button:hover{background:#c9ff83}
.error{margin:0 0 16px;padding:10px 12px;border-radius:10px;border:1px solid rgba(255,107,94,.3);background:rgba(255,107,94,.08);color:#ffb4ae;font-size:.86rem}
.foot{margin-top:18px;color:#6e7280;font-size:.75rem}
</style></head><body>
<form class="card" method="post" action="/__unlock">
<h1>${escapeHtml(title)}</h1>
<p>This site is password protected.</p>
${error ? `<div class="error">${escapeHtml(error)}</div>` : ""}
<input type="hidden" name="next" value="${escapeHtml(safeNext(next))}">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
<button type="submit">Unlock</button>
<div class="foot">minisite · local preview</div>
</form>
</body></html>`;
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams | null> {
  const declared = Number(req.headers["content-length"] || 0);
  if (declared > MAX_FORM) return null;
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_FORM) return null;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

export async function handleUnlock(
  req: IncomingMessage,
  res: ServerResponse,
  config: Config,
  store: Store,
  site: SiteRow,
): Promise<void> {
  if (!isPasswordProtected(site)) {
    res.writeHead(404, { "Cache-Control": "no-store" });
    res.end("Not found");
    return;
  }
  const form = await readForm(req);
  if (!form) {
    res.writeHead(400, { "Cache-Control": "no-store" });
    res.end("Bad request");
    return;
  }
  const next = safeNext(form.get("next"));
  if (!verifyPassword(form.get("password") || "", site)) {
    const { sendHtml } = await import("./serve.js");
    sendHtml(req, res, 401, passwordPage(site, next, "Incorrect password."), {
      "Cache-Control": "no-store",
    });
    return;
  }
  const expires = Date.now() + 86400_000;
  const value = `${expires}.${cookieSignature(store, site, expires)}`;
  const secure = requestOrigin(req, config).startsWith("https:");
  res.setHeader(
    "Set-Cookie",
    `${AUTH_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${
      secure ? "; Secure" : ""
    }`,
  );
  res.writeHead(303, {
    Location: next,
    "Cache-Control": "no-store",
  });
  res.end();
}
