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

export interface Settings {
  baseUrl: string;
  token: string | null;
  configDir: string;
  settingsPath: string;
}

export interface SiteLink {
  baseUrl: string;
  slug: string;
  siteUrl: string;
  primaryUrl?: string;
  versionId: string;
  label?: string | null;
  claimToken?: string;
  claimUrl?: string;
  expiresAt?: string | null;
  path: string;
  updatedAt: string;
}

export interface CollectedFile {
  path: string;
  abs: string;
  size: number;
  hash: string;
  contentType: string;
}

export interface CollectedFiles {
  abs: string;
  root: string;
  files: CollectedFile[];
}

export interface UploadTarget {
  path: string;
  method: "PUT";
  url: string;
  headers?: Record<string, string>;
}

export interface PublishTargetOptions {
  target: string;
  slug?: string;
  label?: string;
  claimToken?: string;
  newSite?: boolean;
  permanent?: boolean;
  spa?: boolean;
  coi?: boolean;
  ttlSeconds?: number;
  title?: string;
  description?: string;
  displayName?: string;
  displayDescription?: string;
  overwrite?: boolean;
}

export interface PublishResult {
  slug: string;
  siteUrl: string;
  primaryUrl?: string;
  versionId: string;
  unchanged: boolean;
  replayed: boolean;
  uploaded: number;
  skipped: number;
  label: string | null;
  claimToken: string | null;
  claimUrl: string | null;
  expiresAt: string | null;
  linkFile: string;
  linkWarning: string | null;
}

export interface DiffResult {
  slug: string;
  currentVersionId: string | null;
  added: string[];
  removed: string[];
  changed: string[];
  unchanged: string[];
}

export interface PullResult {
  slug: string;
  dir: string;
  files: number;
  currentVersionId: string | null;
}

export interface PruneResult {
  slug: string;
  kept: string[];
  deleted: string[];
  dryRun: boolean;
}

interface ApiRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export class ApiError extends Error {
  status: number;
  body: Record<string, any>;
  code: string;
  details: unknown;
  retryAfter?: number;

  constructor(status: number, body: Record<string, any>, message?: string) {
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

export function loadClientSettings(
  overrides: { baseUrl?: string; token?: string | null } = {},
): Settings {
  let fileConfig: { baseUrl?: string } = {};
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
    const candidates: string[] = [];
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

export function saveClientSettings({
  baseUrl,
  token,
}: {
  baseUrl?: string;
  token?: string;
}): void {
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

async function parseResponse(res: Response): Promise<any> {
  const text = await res.text();
  let body: any = null;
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

export async function apiRequest(
  settings: Settings,
  requestPath: string,
  options: ApiRequestOptions = {},
): Promise<any> {
  const url = requestPath.startsWith("http")
    ? requestPath
    : `${settings.baseUrl}${requestPath.startsWith("/") ? "" : "/"}${requestPath}`;
  return apiRequestAbsolute(settings, url, options);
}

export async function apiRequestAbsolute(
  settings: Settings,
  url: string,
  options: ApiRequestOptions = {},
): Promise<any> {
  const headers: Record<string, string> = { ...(options.headers || {}) };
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

export function linkPathFor(target: string): string {
  const stat = fs.statSync(target);
  const root = stat.isDirectory() ? target : path.dirname(target);
  return path.join(root, ".minisite", "site.json");
}

export function readLink(target: string): SiteLink | null {
  try {
    const value = JSON.parse(fs.readFileSync(linkPathFor(target), "utf8"));
    if (!value || typeof value !== "object") return null;
    return value as SiteLink;
  } catch {
    return null;
  }
}

export function writeLink(target: string, link: SiteLink): void {
  const file = linkPathFor(target);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(link, null, 2)}\n`);
}

function isIgnored(name: string): boolean {
  return (
    name === ".DS_Store" ||
    name === ".git" ||
    name === ".minisite" ||
    name === "node_modules"
  );
}

export async function collectFiles(target: string): Promise<CollectedFiles> {
  const abs = path.resolve(target);
  const stat = fs.statSync(abs);
  const root = stat.isDirectory() ? abs : path.dirname(abs);
  const found: Array<{ abs: string; rel: string; size: number }> = [];
  if (stat.isFile()) {
    found.push({
      abs,
      rel: path.basename(abs),
      size: stat.size,
    });
  } else if (stat.isDirectory()) {
    const walk = (dir: string): void => {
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
  const files: CollectedFile[] = [];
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

function putFile(
  uploadUrl: string,
  filePath: string,
  contentType: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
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
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) {
            resolve();
          } else {
            let body: any;
            try {
              body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            } catch {
              body = { error: Buffer.concat(chunks).toString("utf8") };
            }
            reject(
              new ApiError(
                status,
                body,
                `Upload failed for ${filePath} (HTTP ${status})`,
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

async function uploadAll(
  upload: { uploads?: UploadTarget[]; skipped?: string[] },
  fileMap: Map<string, CollectedFile>,
  concurrency = 6,
): Promise<void> {
  const queue: UploadTarget[] = [...(upload.uploads || [])];
  const errors: Error[] = [];
  const workers = Array.from(
    { length: Math.min(concurrency, queue.length) },
    async () => {
      while (queue.length) {
        const item = queue.shift();
        if (!item) continue;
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
          errors.push(error instanceof Error ? error : new Error(String(error)));
        }
      }
    },
  );
  await Promise.all(workers);
  if (errors.length) throw errors[0];
}

async function finalize(
  settings: Settings,
  finalizeUrl: string,
  versionId: string,
): Promise<any> {
  let lastError: unknown;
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

export async function fetchRaw(
  settings: Settings,
  url: string,
): Promise<Buffer> {
  const headers: Record<string, string> = {};
  if (settings.token) headers.authorization = `Bearer ${settings.token}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const text = await res.text();
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      body = { error: text };
    }
    throw new ApiError(res.status, body);
  }
  return Buffer.from(await res.arrayBuffer());
}

export async function diffSite(
  settings: Settings,
  slug: string,
  target: string,
): Promise<DiffResult> {
  const local = await collectFiles(target);
  const live: any = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}/files`,
  );
  const localMap = new Map(
    local.files.map((file) => [file.path, file] as const),
  );
  const liveMap = new Map<string, any>(
    live.files.map((file: any) => [file.path, file] as const),
  );
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  const unchanged: string[] = [];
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

export async function pullSite(
  settings: Settings,
  slug: string,
  target: string,
  { force = false }: { force?: boolean } = {},
): Promise<PullResult> {
  const details: any = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}`,
  );
  const listing: any = await apiRequest(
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
  settings: Settings,
  slug: string,
  { keep = 5, dryRun = false }: { keep?: number; dryRun?: boolean } = {},
): Promise<PruneResult> {
  if (!Number.isInteger(keep) || keep < 1) {
    throw new Error("--keep must be a positive integer");
  }
  const data: any = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}/versions`,
  );
  const historical: any[] = data.versions.filter((version: any) => !version.current);
  const remove = historical.slice(keep);
  const deleted: string[] = [];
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

export function normalizeBaseUrl(value: unknown): string {
  return String(value || DEFAULT_BASE_URL).replace(/\/+$/, "");
}

export function slugFromTarget(value: unknown): string | null {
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

export async function publishTarget(
  settings: Settings,
  options: PublishTargetOptions,
): Promise<PublishResult> {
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
  const body: Record<string, any> = {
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

  const message: any = await apiRequest(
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
  const live: any = await finalize(settings, finalizeUrl, message.upload.versionId);
  const newLink: SiteLink = {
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
  let linkWarning: string | null = null;
  try {
    writeLink(target, newLink);
  } catch (error) {
    linkWarning = `Could not write ${linkPathFor(target)}: ${
      error instanceof Error ? error.message : String(error)
    }`;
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
    label: newLink.label ?? null,
    claimToken: message.claimToken || null,
    claimUrl: message.claimUrl || null,
    expiresAt: message.expiresAt || null,
    linkFile: linkPathFor(target),
    linkWarning,
  };
}

export function openUrl(url: string): void {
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

export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    const details = error.details
      ? ` ${JSON.stringify(error.details)}`
      : "";
    return `${error.message} (HTTP ${error.status}, ${error.code})${details}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export function formatPublishResult(result: PublishResult): string {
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

export function formatBytesCell(value: number | string): string {
  return formatBytes(value);
}

export const sleepMs = sleep;
