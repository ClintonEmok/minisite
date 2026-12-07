import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import {
  encodedPath,
  formatBytes,
  hashFile,
  safeRelativePath,
  sleep,
} from "./util.js";
import { guessContentType } from "./mime.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:8787";

export class ApiError extends Error {
  constructor(status, body, message) {
    super(message || body?.message || body?.error || `HTTP ${status}`);
    this.status = status;
    this.body = body || {};
    this.code = body?.code || "http_error";
    this.details = body?.details;
    this.retryAfter = body?.retry_after;
  }
}

export function configDir() {
  return (
    process.env.MINISITE_CONFIG_DIR ||
    path.join(
      process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
      "minisite",
    )
  );
}

export function tokenFilePath() {
  return path.join(configDir(), "token");
}

export function settingsPath() {
  return path.join(configDir(), "config.json");
}

export function loadClientSettings(overrides = {}) {
  let fileConfig = {};
  try {
    fileConfig = JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
  } catch {
    fileConfig = {};
  }
  const baseUrl = String(
    overrides.baseUrl ||
      process.env.MINISITE_URL ||
      fileConfig.baseUrl ||
      DEFAULT_BASE_URL,
  ).replace(/\/+$/, "");
  let token = overrides.token || process.env.MINISITE_TOKEN || null;
  if (!token) {
    const candidates = [];
    if (process.env.TOKEN_FILE) candidates.push(process.env.TOKEN_FILE);
    if (process.env.DATA_DIR) {
      candidates.push(path.join(process.env.DATA_DIR, "token"));
    }
    candidates.push(tokenFilePath());
    for (const candidate of candidates) {
      try {
        token = fs.readFileSync(candidate, "utf8").trim() || null;
        if (token) break;
      } catch {
        // try next
      }
    }
  }
  return { baseUrl, token, configDir: configDir(), settingsPath: settingsPath() };
}

export function saveClientSettings({ baseUrl, token }) {
  fs.mkdirSync(configDir(), { recursive: true });
  if (baseUrl) {
    fs.writeFileSync(
      settingsPath(),
      `${JSON.stringify({ baseUrl: baseUrl.replace(/\/+$/, "") }, null, 2)}\n`,
    );
  }
  if (token) {
    fs.writeFileSync(tokenFilePath(), `${token}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(tokenFilePath(), 0o600);
    } catch {
      // best effort
    }
  }
}

export function generateToken() {
  return crypto.randomBytes(32).toString("hex");
}

async function parseResponse(res) {
  const text = await res.text();
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { error: text };
    }
  }
  if (!res.ok) {
    throw new ApiError(res.status, body || {});
  }
  return body;
}

export async function apiRequest(settings, requestPath, options = {}) {
  const url = requestPath.startsWith("http")
    ? requestPath
    : `${settings.baseUrl}${requestPath.startsWith("/") ? "" : "/"}${requestPath}`;
  return apiRequestAbsolute(settings, url, options);
}

export async function apiRequestAbsolute(settings, url, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (settings.token) headers.authorization = `Bearer ${settings.token}`;
  let body;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const res = await fetch(url, {
    method: options.method || "GET",
    headers,
    body,
  });
  return parseResponse(res);
}

export function linkPathFor(target) {
  const stat = fs.statSync(target);
  const root = stat.isDirectory() ? target : path.dirname(target);
  return path.join(root, ".minisite", "site.json");
}

export function readLink(target) {
  try {
    const value = JSON.parse(fs.readFileSync(linkPathFor(target), "utf8"));
    if (!value || typeof value !== "object") return null;
    return value;
  } catch {
    return null;
  }
}

export function writeLink(target, link) {
  const file = linkPathFor(target);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(link, null, 2)}\n`);
}

function isIgnored(name) {
  return (
    name === ".DS_Store" ||
    name === ".git" ||
    name === ".minisite" ||
    name === "node_modules"
  );
}

export async function collectFiles(target) {
  const abs = path.resolve(target);
  const stat = fs.statSync(abs);
  const root = stat.isDirectory() ? abs : path.dirname(abs);
  const found = [];
  if (stat.isFile()) {
    found.push({
      abs,
      rel: path.basename(abs),
      size: stat.size,
    });
  } else if (stat.isDirectory()) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (isIgnored(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          const st = fs.statSync(full);
          found.push({
            abs: full,
            rel: path.relative(abs, full).split(path.sep).join("/"),
            size: st.size,
          });
        }
      }
    };
    walk(abs);
  } else {
    throw new Error("Target must be a file or directory");
  }
  if (!found.length) throw new Error("No publishable files found");
  const files = [];
  for (const item of found) {
    const hash = await hashFile(item.abs);
    files.push({
      path: item.rel,
      abs: item.abs,
      size: item.size,
      hash,
      contentType: guessContentType(item.rel),
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { abs, root, files };
}

function putFile(uploadUrl, filePath, contentType) {
  return new Promise((resolve, reject) => {
    const url = new URL(uploadUrl);
    const mod = url.protocol === "https:" ? https : http;
    const stat = fs.statSync(filePath);
    const req = mod.request(
      url,
      {
        method: "PUT",
        headers: {
          "content-type": contentType,
          "content-length": stat.size,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            let body;
            try {
              body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              body = { error: Buffer.concat(chunks).toString("utf8") };
            }
            reject(
              new ApiError(
                res.statusCode,
                body,
                `Upload failed for ${filePath} (HTTP ${res.statusCode})`,
              ),
            );
          }
        });
      },
    );
    req.on("error", reject);
    fs.createReadStream(filePath).pipe(req);
  });
}

async function uploadAll(upload, fileMap, concurrency = 6) {
  const queue = [...(upload.uploads || [])];
  const errors = [];
  const workers = Array.from(
    { length: Math.min(concurrency, queue.length) },
    async () => {
      while (queue.length) {
        const item = queue.shift();
        const file = fileMap.get(item.path);
        if (!file) {
          errors.push(new Error(`Missing local file for ${item.path}`));
          continue;
        }
        try {
          await putFile(
            item.url,
            file.abs,
            item.headers?.["Content-Type"] || file.contentType,
          );
        } catch (error) {
          errors.push(error);
        }
      }
    },
  );
  await Promise.all(workers);
  if (errors.length) throw errors[0];
}

async function finalize(settings, finalizeUrl, versionId) {
  let lastError;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const body = await apiRequestAbsolute(settings, finalizeUrl, {
        method: "POST",
        body: { versionId },
      });
      if (!body.currentVersionId) {
        throw new Error("Finalize response did not include currentVersionId");
      }
      return body;
    } catch (error) {
      lastError = error;
      if (
        error instanceof ApiError &&
        error.code === "finalize_in_flight" &&
        Date.now() < deadline
      ) {
        await sleep((error.retryAfter || 1) * 1000);
        continue;
      }
      if (
        error instanceof ApiError &&
        error.status >= 500 &&
        error.retryAfter &&
        Date.now() < deadline
      ) {
        await sleep(Number(error.retryAfter) * 1000);
        continue;
      }
      throw error;
    }
  }
  throw lastError || new Error("Finalize timed out");
}

export async function fetchRaw(settings, url) {
  const headers = {};
  if (settings.token) headers.authorization = `Bearer ${settings.token}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = { error: text };
    }
    throw new ApiError(res.status, body);
  }
  return Buffer.from(await res.arrayBuffer());
}

export async function diffSite(settings, slug, target) {
  const local = await collectFiles(target);
  const live = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}/files`,
  );
  const localMap = new Map(local.files.map((file) => [file.path, file]));
  const liveMap = new Map(live.files.map((file) => [file.path, file]));
  const added = [];
  const removed = [];
  const changed = [];
  const unchanged = [];
  for (const [filePath, file] of localMap) {
    const remote = liveMap.get(filePath);
    if (!remote) added.push(filePath);
    else if (remote.hash !== file.hash) changed.push(filePath);
    else unchanged.push(filePath);
  }
  for (const filePath of liveMap.keys()) {
    if (!localMap.has(filePath)) removed.push(filePath);
  }
  return {
    slug,
    currentVersionId: live.currentVersionId,
    added: added.sort(),
    removed: removed.sort(),
    changed: changed.sort(),
    unchanged: unchanged.sort(),
  };
}

export async function pullSite(settings, slug, target, { force = false } = {}) {
  const details = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}`,
  );
  const listing = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}/files`,
  );
  const abs = path.resolve(target);
  if (fs.existsSync(abs)) {
    const entries = fs.readdirSync(abs);
    if (entries.length && !force) {
      throw new Error(
        `${abs} is not empty; pass --force to overwrite matching files`,
      );
    }
  }
  fs.mkdirSync(abs, { recursive: true });
  for (const file of listing.files) {
    const relative = safeRelativePath(file.path);
    if (!relative) throw new Error(`Unsafe file path: ${file.path}`);
    const destination = path.join(abs, relative);
    if (!destination.startsWith(`${abs}${path.sep}`) && destination !== abs) {
      throw new Error(`Unsafe file path: ${file.path}`);
    }
    const url = `${settings.baseUrl}/api/v1/publish/${encodeURIComponent(
      slug,
    )}/files/${encodedPath(file.path)}`;
    const bytes = await fetchRaw(settings, url);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, bytes);
  }
  writeLink(abs, {
    baseUrl: settings.baseUrl,
    slug,
    siteUrl: details.siteUrl,
    primaryUrl: details.primaryUrl,
    versionId: details.currentVersionId,
    label: details.label || null,
    path: abs,
    updatedAt: new Date().toISOString(),
  });
  return {
    slug,
    dir: abs,
    files: listing.files.length,
    currentVersionId: details.currentVersionId,
  };
}

export async function pruneSite(
  settings,
  slug,
  { keep = 5, dryRun = false } = {},
) {
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error("--keep must be a positive integer");
  }
  const data = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}/versions`,
  );
  const historical = data.versions.filter((version) => !version.current);
  const remove = historical.slice(keep);
  const deleted = [];
  for (const version of remove) {
    if (!dryRun) {
      await apiRequest(
        settings,
        `/api/v1/publish/${encodeURIComponent(slug)}/versions/${encodeURIComponent(
          version.versionId,
        )}`,
        { method: "DELETE" },
      );
    }
    deleted.push(version.versionId);
  }
  return {
    slug,
    kept: historical.slice(0, keep).map((version) => version.versionId),
    deleted,
    dryRun,
  };
}

export function normalizeBaseUrl(value) {
  return String(value || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function slugFromTarget(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  if (text.startsWith("http://") || text.startsWith("https://")) {
    try {
      const url = new URL(text);
      const host = url.hostname;
      return host.split(".")[0] || null;
    } catch {
      return null;
    }
  }
  return text.replace(/^\/+|\/+$/g, "") || null;
}

export async function publishTarget(settings, options) {
  const target = path.resolve(options.target || ".");
  const collected = await collectFiles(target);
  const link = options.newSite ? null : readLink(target);
  const sameLink =
    link && link.baseUrl === settings.baseUrl && link.path === collected.abs
      ? link
      : null;
  const linked =
    sameLink && (!options.slug || options.slug === sameLink.slug)
      ? sameLink
      : null;
  const slug = options.slug || linked?.slug || null;
  const claimToken = options.claimToken || linked?.claimToken || undefined;
  const body = {
    files: collected.files.map((file) => ({
      path: file.path,
      size: file.size,
      contentType: file.contentType,
      hash: file.hash,
    })),
  };
  if (options.label) body.label = options.label;
  if (
    options.permanent &&
    options.ttlSeconds !== undefined &&
    options.ttlSeconds !== null
  ) {
    throw new Error("--permanent cannot be combined with --ttl");
  }
  if (options.permanent) body.ttlSeconds = null;
  else if (options.ttlSeconds !== undefined && options.ttlSeconds !== null) {
    body.ttlSeconds = options.ttlSeconds;
  }
  if (options.spa) body.spaMode = true;
  if (options.coi) body.crossOriginIsolation = true;
  if (options.title || options.description) {
    body.viewer = {};
    if (options.title) body.viewer.title = options.title;
    if (options.description) body.viewer.description = options.description;
  }
  if (options.displayName) body.displayName = options.displayName;
  if (options.displayDescription) {
    body.displayDescription = options.displayDescription;
  }
  if (claimToken) body.claimToken = claimToken;
  if (slug && !options.overwrite && linked?.versionId) {
    body.baseVersionId = linked.versionId;
  }

  const message = await apiRequest(
    settings,
    slug ? `/api/v1/publish/${encodeURIComponent(slug)}` : "/api/v1/publish",
    { method: slug ? "PUT" : "POST", body },
  );
  if (!message.upload?.uploads) {
    throw new Error("Publish response did not include upload targets");
  }
  const fileMap = new Map(collected.files.map((file) => [file.path, file]));
  await uploadAll(message.upload, fileMap);
  const finalizeUrl =
    message.upload.finalizeUrl ||
    `${settings.baseUrl}/api/v1/publish/${encodeURIComponent(
      message.slug,
    )}/finalize`;
  const live = await finalize(settings, finalizeUrl, message.upload.versionId);
  const newLink = {
    ...(linked || {}),
    baseUrl: settings.baseUrl,
    slug: live.slug || message.slug,
    siteUrl: live.siteUrl || message.siteUrl,
    primaryUrl: live.primaryUrl || message.primaryUrl,
    versionId: live.currentVersionId,
    label: message.label || linked?.label || options.label || null,
    path: collected.abs,
    updatedAt: new Date().toISOString(),
    ...(message.claimToken ? { claimToken: message.claimToken } : {}),
    ...(message.claimUrl ? { claimUrl: message.claimUrl } : {}),
    ...(message.expiresAt ? { expiresAt: message.expiresAt } : {}),
  };
  let linkWarning = null;
  try {
    writeLink(target, newLink);
  } catch (error) {
    linkWarning = `Could not write ${linkPathFor(target)}: ${error.message}`;
  }
  return {
    slug: live.slug || message.slug,
    siteUrl: live.siteUrl || message.siteUrl,
    primaryUrl: live.primaryUrl || message.primaryUrl,
    versionId: live.currentVersionId,
    unchanged: Boolean(live.unchanged),
    replayed: Boolean(live.replayed),
    uploaded: message.upload.uploads.length,
    skipped: (message.upload.skipped || []).length,
    label: newLink.label,
    claimToken: message.claimToken || null,
    claimUrl: message.claimUrl || null,
    expiresAt: message.expiresAt || null,
    linkFile: linkPathFor(target),
    linkWarning,
  };
}

export function openUrl(url) {
  const command =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(command, args, {
    stdio: "ignore",
    detached: true,
  });
  child.unref();
}

export function describeError(error) {
  if (error instanceof ApiError) {
    const details = error.details
      ? ` ${JSON.stringify(error.details)}`
      : "";
    return `${error.message} (HTTP ${error.status}, ${error.code})${details}`;
  }
  return error?.message || String(error);
}

export function formatPublishResult(result) {
  return [
    `slug: ${result.slug}`,
    `url: ${result.siteUrl}`,
    result.primaryUrl && result.primaryUrl !== result.siteUrl
      ? `primary: ${result.primaryUrl}`
      : null,
    `version: ${result.versionId}`,
    result.unchanged ? "unchanged: true" : null,
    result.uploaded !== undefined
      ? `uploaded: ${result.uploaded}, skipped: ${result.skipped}`
      : null,
    result.claimUrl ? `claim: ${result.claimUrl}` : null,
    result.linkWarning ? `warning: ${result.linkWarning}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

export function formatBytesCell(value) {
  return formatBytes(value);
}

export const sleepMs = sleep;
