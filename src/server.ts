import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import crypto from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { loadConfig } from "./config.js";
import { openStore } from "./db.js";
import type { Store } from "./db.js";
import type { Config, ConfigOverrides, GcResult, GcState } from "./types.js";
import {
  HttpError,
  ensureDir,
  errorBody,
  escapeHtml,
  iso,
  isValidSha256,
  normalizeClient,
  objectPath,
  randomId,
  safeRelativePath,
  sha256,
  timingSafeEqual,
} from "./util.js";
import {
  claimAnonymousSite,
  createPublication,
  deleteSite,
  deleteVersion,
  ensureUploadSecret,
  finalizePublication,
  gcStore,
  listPublications,
  patchMetadata,
  publicationDetails,
  publicationFile,
  publicationFiles,
  refreshUploadUrls,
  restoreVersion,
  updatePublication,
  verifyUploadSignature,
} from "./publish.js";
import { parseHost, previewUrl, requestOrigin, siteUrl } from "./urls.js";
import { serveBlob, sendHtml, sendJson, sendText, serveSite } from "./serve.js";
import { handleUnlock } from "./access.js";

const MAX_JSON = 5 * 1024 * 1024;

interface AuthState {
  supplied: boolean;
  authed: boolean;
}

function authOf(req: IncomingMessage, config: Config): AuthState {
  const header = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(String(header).trim());
  if (!match) return { supplied: false, authed: false };
  return {
    supplied: true,
    authed: timingSafeEqual(match[1].trim(), config.token),
  };
}

function requireAuth(req: IncomingMessage, config: Config): AuthState {
  const auth = authOf(req, config);
  if (!auth.authed) {
    throw new HttpError(401, "unauthorized", "A valid local bearer token is required");
  }
  return auth;
}

function assertAuthHeader(auth: AuthState): void {
  if (auth.supplied && !auth.authed) {
    throw new HttpError(401, "unauthorized", "The bearer token is invalid");
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, any>> {
  const declared = Number(req.headers["content-length"] || 0);
  if (declared > MAX_JSON) {
    throw new HttpError(413, "payload_too_large", "JSON request body is too large", {
      limit: MAX_JSON,
    });
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JSON) {
      throw new HttpError(413, "payload_too_large", "JSON request body is too large", {
        limit: MAX_JSON,
      });
    }
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (!chunks.length) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("not an object");
    }
    return value;
  } catch {
    throw new HttpError(400, "invalid_request", "Request body must be a JSON object");
  }
}

function sendError(res: ServerResponse, error: unknown): void {
  const err =
    error instanceof HttpError
      ? error
      : new HttpError(500, "internal_error", "Internal server error");
  if (!(error instanceof HttpError)) {
    console.error("[minisite]", error);
  }
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const headers: Record<string, string> = {};
  if (err.retryAfter) headers["Retry-After"] = String(err.retryAfter);
  if (err.code === "finalize_in_flight") headers["Retry-After"] = "1";
  sendJson(res, err.status || 500, errorBody(err), headers);
}

function ensureToken(config: Config): string {
  if (config.token) return config.token;
  try {
    const existing = fs.readFileSync(config.tokenFile, "utf8").trim();
    if (existing) {
      config.token = existing;
      return existing;
    }
  } catch {
    // generate below
  }
  const token = crypto.randomBytes(32).toString("hex");
  ensureDir(path.dirname(config.tokenFile));
  fs.writeFileSync(config.tokenFile, `${token}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(config.tokenFile, 0o600);
  } catch {
    // best effort
  }
  config.token = token;
  return token;
}

function buildVersionList(
  store: Store,
  config: Config,
  slug: string,
) {
  const site = store.site(slug);
  if (!site) throw new HttpError(404, "not_found", "Site not found");
  return {
    slug,
    currentVersionId: site.current_version,
    versions: store
      .versionsFor(slug)
      .filter((version) => version.status === "live" || version.status === "historical")
      .map((version) => ({
        versionId: version.id,
        createdAt: iso(version.created_at),
        source: version.source,
        fileCount: version.file_count,
        totalBytes: version.total_bytes,
        restoredFromVersionId: null,
        clientSource: version.client,
        clientLabel: version.client,
        current: version.id === site.current_version,
        previewUrl: previewUrl(config, version.id, slug),
      })),
  };
}

function dashboardHtml(config: Config, store: Store): string {
  const sites = store.sites();
  const rows = sites
    .map((site) => {
      const url = siteUrl(config, site.slug);
      const status =
        site.expires_at && site.expires_at < Date.now()
          ? "expired"
          : site.current_version
            ? "active"
            : "pending";
      const versions = store.versionsFor(site.slug).length;
      return `<tr>
        <td><a href="${escapeHtml(url)}">${escapeHtml(site.label || site.slug)}</a><br><span class="muted">${escapeHtml(url)}</span></td>
        <td>${escapeHtml(status)}</td>
        <td>${versions}</td>
        <td>${escapeHtml(site.expires_at ? new Date(site.expires_at).toLocaleString() : "never")}</td>
      </tr>`;
    })
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>minisite</title>
<style>
:root{color-scheme:light dark}body{font:15px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;max-width:1000px;margin:40px auto;padding:0 20px}
h1{font-size:1.5rem}a{color:inherit}table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:8px 10px;border-bottom:1px solid rgba(128,128,128,.25)}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}.muted{opacity:.65;font-size:.9em}
</style></head><body>
<h1>minisite</h1>
<p class="muted">Local here.now-compatible static sites. API at <code>${escapeHtml(
    config.publicScheme,
  )}://${escapeHtml(config.publicBaseDomain)}${
    config.publicPort ? `:${config.publicPort}` : ""
  }</code>.</p>
${
  sites.length
    ? `<table><thead><tr><th>Site</th><th>Status</th><th>Versions</th><th>Expires</th></tr></thead><tbody>${rows}</tbody></table>`
    : `<p>No sites yet. Publish one with <code>minisite publish ./dist</code>.</p>`
}
</body></html>`;
}

function claimPage(
  config: Config,
  store: Store,
  token: string,
) {
  const claim = store.claimByHash(sha256(token));
  if (!claim) {
    return {
      status: 404,
      html: `<h1>Claim link not found</h1><p>This claim link is invalid or has expired.</p>`,
    };
  }
  const site = store.site(claim.site);
  if (!site) {
    return {
      status: 404,
      html: `<h1>Site not found</h1><p>The site for this claim link no longer exists.</p>`,
    };
  }
  if (site.ownership === "personal") {
    return {
      status: 200,
      html: `<h1>Already claimed</h1><p><a href="${escapeHtml(
        siteUrl(config, site.slug),
      )}">${escapeHtml(siteUrl(config, site.slug))}</a></p>`,
    };
  }
  if (claim.expires_at < Date.now()) {
    return {
      status: 410,
      html: `<h1>Claim link expired</h1><p>This site can no longer be claimed.</p>`,
    };
  }
  return {
    status: 200,
    html: `<h1>Claim ${escapeHtml(site.slug)}</h1>
<p>Keep this site permanently by claiming it with the local token.</p>
<p><a href="${escapeHtml(siteUrl(config, site.slug))}">${escapeHtml(
      siteUrl(config, site.slug),
    )}</a></p>
<pre>minisite claim ${escapeHtml(siteUrl(config, site.slug))} --claim-token ${escapeHtml(
      token,
    )}</pre>`,
  };
}

function parseApiSegments(pathname: string): string[] {
  return pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        throw new HttpError(400, "invalid_request", "Invalid URL encoding");
      }
    });
}

async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  config: Config,
  store: Store,
  locks: Set<string>,
  url: URL,
): Promise<void> {
  const segments = parseApiSegments(url.pathname);
  const method = req.method;
  if (req.headers["x-herenow-account"]) {
    throw new HttpError(
      400,
      "account_not_supported",
      "Workspace accounts are not part of minisite v1",
    );
  }
  const auth = authOf(req, config);

  // /api/v1/publish
  if (segments.length === 3 && segments[2] === "publish") {
    if (method !== "POST") {
      throw new HttpError(405, "method_not_allowed", "Use POST");
    }
    assertAuthHeader(auth);
    const body = await readJson(req);
    const origin = requestOrigin(req, config);
    const result = createPublication(store, config, body, {
      authed: auth.authed,
      client: normalizeClient(req.headers["x-herenow-client"]),
      origin,
    });
    sendJson(res, 200, result);
    return;
  }

  // /api/v1/publishes
  if (segments.length === 3 && segments[2] === "publishes") {
    if (method !== "GET") {
      throw new HttpError(405, "method_not_allowed", "Use GET");
    }
    requireAuth(req, config);
    sendJson(res, 200, listPublications(store, config));
    return;
  }

  // /api/v1/gc
  if (segments.length === 3 && segments[2] === "gc") {
    if (method !== "POST") {
      throw new HttpError(405, "method_not_allowed", "Use POST");
    }
    requireAuth(req, config);
    const body = await readJson(req);
    sendJson(res, 200, gcStore(store, config, { force: Boolean(body.force) }));
    return;
  }

  if (segments.length < 4 || segments[2] !== "publish") {
    throw new HttpError(404, "not_found", "Not found");
  }

  const slug = segments[3];
  const tail = segments.slice(4);

  if (tail.length === 0) {
    if (method === "GET") {
      requireAuth(req, config);
      sendJson(res, 200, publicationDetails(store, config, slug));
      return;
    }
    if (method === "PUT") {
      assertAuthHeader(auth);
      const body = await readJson(req);
      const origin = requestOrigin(req, config);
      const result = updatePublication(store, config, slug, body, {
        authed: auth.authed,
        client: normalizeClient(req.headers["x-herenow-client"]),
        origin,
      });
      sendJson(res, 200, result);
      return;
    }
    if (method === "DELETE") {
      requireAuth(req, config);
      sendJson(res, 200, deleteSite(store, slug));
      return;
    }
    throw new HttpError(405, "method_not_allowed", "Unsupported method");
  }

  if (tail[0] === "finalize" && tail.length === 1) {
    if (method !== "POST") {
      throw new HttpError(405, "method_not_allowed", "Use POST");
    }
    assertAuthHeader(auth);
    const body = await readJson(req);
    if (!body.versionId || typeof body.versionId !== "string") {
      throw new HttpError(400, "invalid_request", "versionId is required");
    }
    const result = await finalizePublication(store, config, slug, body.versionId, {
      authed: auth.authed,
      claimToken: body.claimToken,
      locks,
    });
    sendJson(res, 200, result);
    return;
  }

  if (tail[0] === "uploads" && tail[1] === "refresh" && tail.length === 2) {
    if (method !== "POST") {
      throw new HttpError(405, "method_not_allowed", "Use POST");
    }
    assertAuthHeader(auth);
    const body = await readJson(req);
    const result = refreshUploadUrls(store, config, slug, {
      authed: auth.authed,
      claimToken: body.claimToken,
      origin: requestOrigin(req, config),
    });
    sendJson(res, 200, result);
    return;
  }

  if (tail[0] === "metadata" && tail.length === 1) {
    if (method !== "PATCH") {
      throw new HttpError(405, "method_not_allowed", "Use PATCH");
    }
    requireAuth(req, config);
    const body = await readJson(req);
    sendJson(res, 200, patchMetadata(store, config, slug, body));
    return;
  }

  if (tail[0] === "claim" && tail.length === 1) {
    if (method !== "POST") {
      throw new HttpError(405, "method_not_allowed", "Use POST");
    }
    requireAuth(req, config);
    const body = await readJson(req);
    sendJson(
      res,
      200,
      claimAnonymousSite(store, config, slug, body.claimToken, {
        authed: true,
      }),
    );
    return;
  }

  if (tail[0] === "files") {
    requireAuth(req, config);
    if (tail.length === 1) {
      if (method !== "GET") {
        throw new HttpError(405, "method_not_allowed", "Use GET");
      }
      sendJson(res, 200, publicationFiles(store, config, slug));
      return;
    }
    if (method !== "GET" && method !== "HEAD") {
      throw new HttpError(405, "method_not_allowed", "Use GET or HEAD");
    }
    const filePath = safeRelativePath(tail.slice(1).join("/"));
    if (!filePath) {
      throw new HttpError(400, "invalid_request", "Invalid file path");
    }
    const { version, file } = publicationFile(store, slug, filePath);
    serveBlob(req, res, config, file, {
      contentType: file.content_type,
      cacheControl: "private, no-store",
      versionId: version.id,
      coi: false,
      method: req.method,
    });
    return;
  }

  if (tail[0] === "versions") {
    requireAuth(req, config);
    if (tail.length === 1) {
      if (method !== "GET") {
        throw new HttpError(405, "method_not_allowed", "Use GET");
      }
      sendJson(res, 200, buildVersionList(store, config, slug));
      return;
    }
    if (tail.length === 2) {
      if (method !== "DELETE") {
        throw new HttpError(405, "method_not_allowed", "Use DELETE");
      }
      sendJson(res, 200, deleteVersion(store, slug, tail[1]));
      return;
    }
    if (tail.length === 3 && tail[2] === "restore") {
      if (method !== "POST") {
        throw new HttpError(405, "method_not_allowed", "Use POST");
      }
      sendJson(res, 200, restoreVersion(store, config, slug, tail[1]));
      return;
    }
  }

  throw new HttpError(404, "not_found", "Not found");
}

async function handleUpload(
  req: IncomingMessage,
  res: ServerResponse,
  config: Config,
  store: Store,
  url: URL,
): Promise<void> {
  if (req.method !== "PUT") {
    throw new HttpError(405, "method_not_allowed", "Uploads use PUT");
  }
  const match = /^\/_uploads\/([a-f0-9]+)$/.exec(url.pathname);
  if (!match) throw new HttpError(404, "not_found", "Upload not found");
  const upload = store.upload(match[1]);
  if (!upload) throw new HttpError(404, "not_found", "Upload not found");
  if (
    !verifyUploadSignature(
      store,
      upload,
      url.searchParams.get("exp"),
      url.searchParams.get("sig"),
    )
  ) {
    throw new HttpError(403, "forbidden", "Upload URL is invalid or expired");
  }

  if (upload.received_at) {
    const actualHash = upload.actual_hash;
    const blob = actualHash ? store.blob(actualHash) : null;
    if (blob && actualHash && fs.existsSync(objectPath(config.dataDir, actualHash))) {
      req.resume();
      sendJson(res, 200, {
        ok: true,
        path: upload.path,
        hash: upload.actual_hash,
        size: upload.bytes,
      });
      return;
    }
    store.clearUploadReceived(upload.id);
  }

  const version = store.version(upload.version_id);
  const site = version ? store.site(version.site) : null;
  if (!site) throw new HttpError(404, "not_found", "Version not found");
  const maxFile =
    site.ownership === "anonymous"
      ? config.maxFileBytesAnon
      : config.maxFileBytesAuth;
  const declared = Number(req.headers["content-length"] || 0);
  if (declared > maxFile) {
    req.resume();
    throw new HttpError(413, "file_too_large", "Uploaded file is too large", {
      limit: maxFile,
    });
  }

  const tmpDir = path.join(config.dataDir, "tmp");
  ensureDir(tmpDir);
  const tmp = path.join(tmpDir, `${upload.id}.${randomId(4)}.part`);
  const hash = crypto.createHash("sha256");
  let size = 0;
  let tooLarge = false;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > maxFile) {
        tooLarge = true;
        callback(new HttpError(413, "file_too_large", "Uploaded file is too large"));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(req, meter, fs.createWriteStream(tmp, { mode: 0o600 }));
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    if (tooLarge) {
      throw new HttpError(413, "file_too_large", "Uploaded file is too large", {
        limit: maxFile,
      });
    }
    throw error;
  }

  const actualHash = hash.digest("hex");
  if (upload.expected_size !== size) {
    fs.rmSync(tmp, { force: true });
    throw new HttpError(400, "size_mismatch", "Uploaded size does not match the manifest", {
      expected: upload.expected_size,
      received: size,
    });
  }
  if (upload.expected_hash && upload.expected_hash !== actualHash) {
    fs.rmSync(tmp, { force: true });
    throw new HttpError(400, "hash_mismatch", "Uploaded hash does not match the manifest", {
      expected: upload.expected_hash,
      received: actualHash,
    });
  }

  const finalPath = objectPath(config.dataDir, actualHash);
  ensureDir(path.dirname(finalPath));
  if (fs.existsSync(finalPath)) fs.rmSync(tmp, { force: true });
  else fs.renameSync(tmp, finalPath);
  store.insertBlob(actualHash, size);
  store.markUploadReceived(upload.id, actualHash, size);
  sendJson(res, 200, { ok: true, path: upload.path, hash: actualHash, size });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  config: Config,
  store: Store,
  locks: Set<string>,
  gcState: GcState,
): Promise<void> {
  try {
    const url = new URL(req.url || "/", "http://minisite.invalid");
    const host = parseHost(req.headers.host, config);

    if (url.pathname === "/healthz") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        throw new HttpError(405, "method_not_allowed", "Use GET");
      }
      sendJson(res, 200, {
        ok: true,
        service: "minisite",
        version: config.version,
        uptime: Math.round(process.uptime()),
        sites: store.sites().length,
        disk: {
          usage: store.diskUsage(),
          quota: config.diskQuotaBytes,
        },
        gc: gcState
          ? {
              intervalMs: gcState.intervalMs,
              runs: gcState.runs,
              lastRunAt: iso(gcState.lastRunAt),
              nextRunAt: iso(gcState.nextRunAt),
              lastResult: gcState.lastResult,
              lastError: gcState.lastError,
            }
          : null,
        time: iso(Date.now()),
      });
      return;
    }

    if (host.kind === "control") {
      if (url.pathname.startsWith("/_uploads/")) {
        await handleUpload(req, res, config, store, url);
        return;
      }
      if (url.pathname.startsWith("/api/v1/")) {
        await handleApi(req, res, config, store, locks, url);
        return;
      }
      if (url.pathname.startsWith("/c/")) {
        let token;
        try {
          token = decodeURIComponent(url.pathname.slice(3));
        } catch {
          throw new HttpError(400, "invalid_request", "Invalid claim token");
        }
        const page = claimPage(config, store, token);
        sendHtml(req, res, page.status, page.html);
        return;
      }
      if (url.pathname === "/skill.md") {
        try {
          const skillPath = fileURLToPath(new URL("../SKILL.md", import.meta.url));
          sendTextFile(req, res, skillPath, "text/markdown; charset=utf-8");
        } catch {
          throw new HttpError(404, "not_found", "Skill not found");
        }
        return;
      }
      if (url.pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === "/" || url.pathname === "") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          throw new HttpError(405, "method_not_allowed", "Use GET");
        }
        sendHtml(req, res, 200, dashboardHtml(config, store));
        return;
      }
      throw new HttpError(404, "not_found", "Not found");
    }

    if (host.kind === "site" || host.kind === "preview") {
      let site: ReturnType<Store["site"]>;
      let version: ReturnType<Store["version"]> | null = null;
      if (host.kind === "preview") {
        site = store.site(host.slug);
        version = store.version(String(host.versionId).toUpperCase()) ?? null;
        if (!site || !version || version.site !== site.slug || version.status === "pending") {
          sendText(req, res, 404, "Not found", { "Cache-Control": "no-store" });
          return;
        }
      } else {
        site =
          store.site(host.slugOrLabel) ||
          store.siteByLabel(host.slugOrLabel);
        if (!site) {
          sendText(req, res, 404, "Not found", { "Cache-Control": "no-store" });
          return;
        }
        version = site.current_version
          ? (store.version(site.current_version) ?? null)
          : null;
      }
      if (url.pathname === "/__unlock" && req.method === "POST") {
        await handleUnlock(req, res, config, store, site);
        return;
      }
      serveSite(req, res, config, store, site, version);
      return;
    }

    sendText(req, res, 404, "Not found", { "Cache-Control": "no-store" });
  } catch (error) {
    sendError(res, error);
  }
}

function sendTextFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  contentType: string,
): void {
  const body = fs.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": body.length,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  if (req.method === "HEAD") res.end();
  else res.end(body);
}

export interface App {
  config: Config;
  store: Store;
  locks: Set<string>;
  server: http.Server;
  gcState: GcState;
  runGc: (reason?: string) => GcResult | null;
  close: () => Promise<void>;
}

export function createApp(overrides: ConfigOverrides = {}): App {
  const config = loadConfig(overrides);
  ensureToken(config);
  const store = openStore(config.dataDir);
  ensureUploadSecret(store);
  if (!store.meta("cookie_secret")) store.setMeta("cookie_secret", randomId(32));
  ensureDir(path.join(config.dataDir, "objects"));
  ensureDir(path.join(config.dataDir, "tmp"));
  const locks = new Set<string>();
  const gcState: GcState = {
    intervalMs: config.gcIntervalMs,
    runs: 0,
    lastRunAt: null,
    nextRunAt: null,
    lastResult: null,
    lastError: null,
  };
  let timer: NodeJS.Timeout | null = null;

  const runGc = (reason = "scheduled"): GcResult | null => {
    try {
      const result = gcStore(store, config);
      const now = Date.now();
      gcState.runs += 1;
      gcState.lastRunAt = now;
      gcState.lastResult = result;
      gcState.lastError = null;
      gcState.nextRunAt =
        config.gcIntervalMs > 0 ? now + config.gcIntervalMs : null;
      console.log(`[minisite] gc ${reason} ${JSON.stringify(result)}`);
      return result;
    } catch (error) {
      gcState.runs += 1;
      gcState.lastRunAt = Date.now();
      gcState.lastError = error instanceof Error ? error.message : String(error);
      gcState.nextRunAt =
        config.gcIntervalMs > 0
          ? gcState.lastRunAt + config.gcIntervalMs
          : null;
      console.error("[minisite] gc failed", error);
      return null;
    }
  };

  if (config.gcIntervalMs > 0) {
    runGc("startup");
    timer = setInterval(() => runGc("scheduled"), config.gcIntervalMs);
    timer.unref?.();
  }

  const server = http.createServer((req, res) => {
    handle(req, res, config, store, locks, gcState).catch((error) =>
      sendError(res, error),
    );
  });

  return {
    config,
    store,
    locks,
    server,
    gcState,
    runGc,
    close: () =>
      new Promise<void>((resolve) => {
        if (timer) clearInterval(timer);
        server.close(() => {
          store.close();
          resolve();
        });
      }),
  };
}

export async function startServer(overrides: ConfigOverrides = {}): Promise<App> {
  const app = createApp(overrides);
  await new Promise<void>((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(app.config.port, app.config.host, () => {
      app.server.off("error", reject);
      resolve();
    });
  });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : app.config.port;
  if (!overrides.publicPort && process.env.PUBLIC_PORT === undefined) {
    app.config.publicPort = port;
  }
  console.log(
    `minisite listening on http://${app.config.host}:${port} · public ${app.config.publicScheme}://${app.config.publicBaseDomain}${
      app.config.publicPort ? `:${app.config.publicPort}` : ""
    } · data ${app.config.dataDir}`,
  );
  return app;
}

async function main() {
  const app = await startServer();
  const shutdown = async () => {
    console.log("minisite shutting down");
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error("[minisite] failed to start", error);
    process.exit(1);
  });
}

export { ensureToken, handleApi, handleUpload };
