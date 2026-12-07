import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function encodeTime(ms, length = 10) {
  let out = "";
  let n = ms;
  for (let i = 0; i < length; i++) {
    out = CROCKFORD[n % 32] + out;
    n = Math.floor(n / 32);
  }
  return out;
}

export function ulid(now = Date.now()) {
  let out = encodeTime(now, 10);
  for (let i = 0; i < 16; i++) out += CROCKFORD[crypto.randomInt(32)];
  return out;
}

export function isUlid(value) {
  return typeof value === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/i.test(value);
}

export function randomId(bytes = 12) {
  return crypto.randomBytes(bytes).toString("hex");
}

export function randomToken(bytes = 12) {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function hmac(key, value) {
  return crypto
    .createHmac("sha256", key)
    .update(value)
    .digest("base64url");
}

export function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export async function hashFile(filePath) {
  const hash = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

export function manifestDigest(files) {
  const canonical = files
    .map((f) => [f.path, f.hash, f.size, f.contentType])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256(JSON.stringify(canonical));
}

export function normalizeClient(value) {
  const normalized = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return normalized || null;
}

export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n;
  let unit = "B";
  for (const u of units) {
    value /= 1024;
    unit = u;
    if (value < 1024) break;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${unit}`;
}

export function iso(ms) {
  return ms == null ? null : new Date(ms).toISOString();
}

export function nowMs() {
  return Date.now();
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isValidSha256(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export class HttpError extends Error {
  constructor(status, code, message, details = null, retryAfter = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfter = retryAfter;
  }
}

export function errorBody(err) {
  const body = {
    error: err.message || "Request failed",
    code: err.code || "error",
    message: err.message || "Request failed",
  };
  if (err.details !== undefined && err.details !== null)
    body.details = err.details;
  if (err.retryAfter !== undefined && err.retryAfter !== null)
    body.retry_after = err.retryAfter;
  return body;
}

export function normalizePathname(pathname) {
  let decoded;
  try {
    decoded = pathname
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");
  } catch {
    throw new HttpError(400, "invalid_path", "Invalid URL encoding");
  }
  if (decoded.includes("\0")) {
    throw new HttpError(400, "invalid_path", "Invalid path");
  }
  return decoded;
}

export function safeRelativePath(value) {
  if (typeof value !== "string" || !value.length || value.length > 1024) {
    return null;
  }
  if (value.includes("\0") || value.includes("\\")) return null;
  if (value.startsWith("/") || value.endsWith("/")) return null;
  const segments = value.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  if (segments.some((s) => s.length > 255)) return null;
  return value;
}

export function encodedPath(p) {
  return p.split("/").map(encodeURIComponent).join("/");
}

export function objectPath(dataDir, hash) {
  return path.join(
    dataDir,
    "objects",
    hash.slice(0, 2),
    hash.slice(2, 4),
    hash,
  );
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function parseTtlSeconds(value) {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 1) return undefined;
  return value;
}

export function isoNow() {
  return new Date().toISOString();
}
