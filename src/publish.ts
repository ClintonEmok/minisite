import fs from "node:fs";
import crypto from "node:crypto";
import {
  HttpError,
  ensureDir,
  hmac,
  iso,
  isValidSha256,
  manifestDigest,
  normalizeClient,
  objectPath,
  randomId,
  randomToken,
  safeRelativePath,
  sha256,
  ulid,
} from "./util.js";
import { generateSlug, normalizeLabel } from "./slugs.js";
import { guessContentType } from "./mime.js";
import { hashPassword, isPasswordProtected } from "./access.js";
import type { Store } from "./db.js";
import type {
  Config,
  FinalizedManifestFile,
  GcResult,
  ManifestFile,
  Ownership,
  PublishStatus,
  SiteRow,
  TtlAction,
  UploadRow,
  VersionRow,
  Viewer,
} from "./types.js";

type JsonBody = Record<string, any>;
type SiteWithConfig = SiteRow & { _config: Config };
type RequestAuth = "api_key" | "claim_token" | "none";
import {
  claimUrl,
  controlUrl,
  labelUrl,
  siteUrl,
  previewUrl,
} from "./urls.js";

const CLAIM_WARNING =
  "IMPORTANT: Save the claimToken and claimUrl. They are returned only once and cannot be recovered. Share the claimUrl with the user as a clickable link, copied byte-for-byte. A modified claim link will not work.";

function has(obj: JsonBody, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function bad(
  message: string,
  code = "invalid_request",
  details: unknown = null,
): never {
  throw new HttpError(400, code, message, details);
}

function validateFiles(
  input: unknown,
  config: Config,
  ownership: Ownership,
): { files: ManifestFile[]; totalBytes: number } {
  if (!Array.isArray(input) || input.length === 0) {
    bad("files must be a non-empty array");
  }
  if (input.length > config.maxFiles) {
    throw new HttpError(
      400,
      "too_many_files",
      `A version can include at most ${config.maxFiles} files`,
      { limit: config.maxFiles, received: input.length },
    );
  }
  const maxFile =
    ownership === "anonymous"
      ? config.maxFileBytesAnon
      : config.maxFileBytesAuth;
  const seen = new Set<string>();
  let total = 0;
  const files: ManifestFile[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") bad("Each file must be an object");
    const path = safeRelativePath(raw.path);
    if (!path) bad(`Invalid file path: ${String(raw.path)}`);
    if (seen.has(path)) bad(`Duplicate file path: ${path}`);
    seen.add(path);
    if (!Number.isInteger(raw.size) || raw.size < 0) {
      bad(`Invalid size for ${path}`);
    }
    if (raw.size > maxFile) {
      throw new HttpError(
        413,
        "file_too_large",
        `${path} exceeds the ${maxFile} byte limit`,
        { path, limit: maxFile, size: raw.size },
      );
    }
    total += raw.size;
    if (total > config.maxVersionBytes) {
      throw new HttpError(
        413,
        "version_too_large",
        `A version can include at most ${config.maxVersionBytes} bytes`,
        { limit: config.maxVersionBytes, received: total },
      );
    }
    if (raw.hash !== undefined && raw.hash !== null && !isValidSha256(raw.hash)) {
      bad(`Invalid hash for ${path}`);
    }
    files.push({
      path,
      size: raw.size,
      contentType: guessContentType(path, raw.contentType),
      hash: raw.hash || null,
    });
  }
  return { files, totalBytes: total };
}

function mergeViewer(
  current: Viewer | null | undefined,
  input: unknown,
): Viewer | null {
  if (input === undefined) return current ?? null;
  if (input === null) return null;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    bad("viewer must be an object or null");
  }
  const next: Viewer = { ...(current || {}) };
  const fields: Array<[keyof Viewer, number]> = [
    ["title", 200],
    ["description", 2000],
    ["ogImagePath", 1024],
  ];
  for (const [key, max] of fields) {
    if (!has(input as JsonBody, key)) continue;
    const value = (input as JsonBody)[key];
    if (value === null) {
      delete next[key];
      continue;
    }
    if (typeof value !== "string" || !value.length || value.length > max) {
      bad(`Invalid viewer.${key}`);
    }
    next[key] = value;
  }
  return Object.keys(next).length ? next : null;
}

function booleanSetting(
  input: JsonBody,
  key: string,
  fallback: boolean,
): boolean {
  if (!has(input, key)) return fallback;
  if (input[key] === null) return false;
  if (typeof input[key] !== "boolean") bad(`${key} must be a boolean`);
  return input[key];
}

function ttlIntent(
  body: JsonBody,
  creating: boolean,
  ownership: Ownership,
  config: Config,
): { action: TtlAction; seconds: number | null } {
  if (!has(body, "ttlSeconds")) {
    if (creating) {
      if (ownership !== "personal") {
        return { action: "preserve", seconds: null };
      }
      return {
        action: "set",
        seconds: config.defaultTtlSeconds > 0 ? config.defaultTtlSeconds : null,
      };
    }
    return { action: "preserve", seconds: null };
  }
  const value = body.ttlSeconds;
  if (value === null) return { action: "clear", seconds: null };
  if (!Number.isInteger(value) || value < 1) {
    bad("ttlSeconds must be a positive integer or null");
  }
  return { action: "set", seconds: value };
}

function labelInput(
  body: JsonBody,
  store: Store,
  slug: string | null = null,
): { changed: boolean; label: string | null } {
  if (!has(body, "label")) return { changed: false, label: null };
  if (body.label === null) return { changed: true, label: null };
  const label = normalizeLabel(body.label);
  if (!label) {
    throw new HttpError(
      400,
      "invalid_label",
      "Labels must be DNS-safe, cannot be reserved, and cannot look like generated slugs",
    );
  }
  if (store.isLabelTaken(label, slug)) {
    throw new HttpError(409, "label_taken", "That label is already in use", {
      label,
    });
  }
  return { changed: true, label };
}

function displayInput(body: JsonBody): Partial<SiteRow> {
  const fields: Partial<Pick<SiteRow, "display_name" | "display_description">> = {};
  const definitions: Array<[
    string,
    "display_name" | "display_description",
    number,
  ]> = [
    ["displayName", "display_name", 80],
    ["displayDescription", "display_description", 280],
  ];
  for (const [key, column, max] of definitions) {
    if (!has(body, key)) continue;
    const value = body[key];
    if (value === null) {
      fields[column] = null;
      continue;
    }
    if (typeof value !== "string" || !value.length || value.length > max) {
      bad(`Invalid ${key}`);
    }
    fields[column] = value;
  }
  return fields;
}

function pendingExpiry(site: SiteRow, version: VersionRow): number | null {
  if (site.ownership === "anonymous") return site.expires_at;
  if (version.ttl_action === "clear") return null;
  if (version.ttl_action === "set") {
    return version.ttl_seconds
      ? Date.now() + version.ttl_seconds * 1000
      : null;
  }
  return site.expires_at;
}

function publishStatus(
  site: SiteRow,
  requestAuth: RequestAuth,
  expiresAt: number | null,
): PublishStatus {
  return {
    requestAuth,
    ownership: site.ownership,
    accountId: site.ownership === "personal" ? "local" : null,
    persistence: expiresAt ? "expiring" : "permanent",
    expiresAt: iso(expiresAt),
    state: site.pending_version ? "pending" : "live",
  };
}

function siteUrls(site: SiteWithConfig) {
  const canonical = siteUrl(site._config, site.slug);
  if (!site.label) {
    return {
      siteUrl: canonical,
      primaryUrl: canonical,
      urls: [{ url: canonical, kind: "slug" }],
    };
  }
  const readable = labelUrl(site._config, site.label);
  return {
    siteUrl: canonical,
    primaryUrl: readable,
    urls: [
      { url: readable, kind: "label" },
      { url: canonical, kind: "slug" },
    ],
  };
}

function attachConfig(site: SiteRow, config: Config): SiteWithConfig {
  const attached = site as SiteWithConfig;
  attached._config = config;
  return attached;
}

function signUpload(store: Store, upload: UploadRow): string {
  const secret = store.meta("upload_secret");
  if (!secret) throw new Error("Upload secret missing");
  const value = `${upload.id}.${upload.expires_at}`;
  return hmac(secret, value);
}

function uploadTarget(
  store: Store,
  upload: UploadRow,
  origin: string,
): { path: string; method: "PUT"; url: string; headers: Record<string, string> } {
  const sig = signUpload(store, upload);
  return {
    path: upload.path,
    method: "PUT",
    url: `${origin}/_uploads/${upload.id}?exp=${upload.expires_at}&sig=${encodeURIComponent(sig)}`,
    headers: { "Content-Type": upload.content_type },
  };
}

interface PendingResponseOptions {
  store: Store;
  config: Config;
  site: SiteRow;
  version: VersionRow;
  uploads: UploadRow[];
  claimToken?: string | null;
  requestAuth: RequestAuth;
  origin: string;
}

function pendingResponse({
  store,
  config,
  site,
  version,
  uploads,
  claimToken = null,
  requestAuth,
  origin,
}: PendingResponseOptions) {
  const expiresAt = pendingExpiry(site, version);
  const skipped = uploads
    .filter((u) => u.received_at)
    .map((u) => u.path);
  const targets = uploads
    .filter((u) => !u.received_at)
    .map((u) => uploadTarget(store, u, origin));
  const urls = siteUrls(attachConfig(site, config));
  return {
    slug: site.slug,
    siteUrl: urls.siteUrl,
    status: "pending",
    isLive: Boolean(site.current_version),
    requiresFinalize: true,
    note: "Upload the files, then call finalize.",
    upload: {
      versionId: version.id,
      uploads: targets,
      skipped,
      finalizeUrl: `${origin}/api/v1/publish/${site.slug}/finalize`,
      expiresInSeconds: Math.round(config.uploadTtlMs / 1000),
    },
    ...(claimToken
      ? {
          claimToken,
          claimUrl: claimUrl(config, claimToken),
          warning: CLAIM_WARNING,
        }
      : {}),
    expiresAt: iso(expiresAt),
    anonymous: site.ownership === "anonymous",
    displayName: site.display_name || undefined,
    displayDescription: site.display_description || undefined,
    label: site.label || undefined,
    primaryUrl: urls.primaryUrl,
    urls: urls.urls,
    publishStatus: publishStatus(site, requestAuth, expiresAt),
    folder: null,
  };
}

function assertCanPublish(config: Config, authed: boolean): void {
  if (!authed && !config.allowAnonymous) {
    throw new HttpError(
      401,
      "unauthorized",
      "Anonymous publishing is disabled; provide the local bearer token",
    );
  }
}

function rejectUnsupported(body: JsonBody): void {
  if (body.account) {
    throw new HttpError(
      400,
      "account_not_supported",
      "Workspace accounts are not part of minisite v1",
    );
  }
  if (body.workspaceLabel) {
    throw new HttpError(
      400,
      "workspace_not_supported",
      "Workspace labels are not part of minisite v1",
    );
  }
  if (body.folder !== undefined && body.folder !== null) {
    throw new HttpError(
      400,
      "folders_not_supported",
      "Folders are not part of minisite v1",
    );
  }
  if (body.password !== undefined) {
    throw new HttpError(
      501,
      "not_supported",
      "Password and restricted access are planned for v1.1",
    );
  }
}

function validateClaimToken(
  store: Store,
  site: SiteRow,
  claimToken: unknown,
): boolean {
  if (typeof claimToken !== "string" || !claimToken) return false;
  const claim = store.claimByHash(sha256(claimToken));
  if (!claim || claim.site !== site.slug) return false;
  if (claim.expires_at < Date.now()) return false;
  return true;
}

function ensureQuota(
  store: Store,
  config: Config,
  files: ManifestFile[],
): void {
  const usage = store.diskUsage();
  const seen = new Set();
  let add = 0;
  for (const file of files) {
    if (file.hash && store.blob(file.hash)) continue;
    const key = file.hash || `path:${file.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    add += file.size;
  }
  if (usage + add > config.diskQuotaBytes) {
    throw new HttpError(
      507,
      "insufficient_storage",
      "The local minisite disk quota would be exceeded",
      { usage, needed: add, quota: config.diskQuotaBytes },
    );
  }
}

interface CreatePendingOptions {
  creating: boolean;
  client: string | null;
}

function createPendingVersion(
  store: Store,
  config: Config,
  site: SiteRow,
  body: JsonBody,
  { creating, client }: CreatePendingOptions,
): { version: VersionRow; uploads: UploadRow[]; site: SiteRow; totalBytes: number } {
  const ownership = site.ownership;
  const { files, totalBytes } = validateFiles(body.files, config, ownership);
  ensureQuota(store, config, files);

  const current = site.current_version ? store.version(site.current_version) : null;
  const currentViewer = current?.viewer_json ? safeJson(current.viewer_json) : null;
  const viewer = mergeViewer(currentViewer, body.viewer);
  const spa = booleanSetting(body, "spaMode", Boolean(current?.spa_mode));
  const coi = booleanSetting(
    body,
    "crossOriginIsolation",
    Boolean(current?.cross_origin_isolation),
  );
  const ttl = ttlIntent(body, creating, ownership, config);
  if (body.baseVersionId !== undefined && creating) {
    bad("baseVersionId is only valid on updates");
  }
  const baseVersionId =
    body.baseVersionId !== undefined && body.baseVersionId !== null
      ? String(body.baseVersionId)
      : null;

  const version = store.insertVersion({
    id: ulid(),
    site: site.slug,
    seq: store.nextSeq(site.slug),
    created_at: Date.now(),
    source: "publish-finalize",
    client: normalizeClient(client),
    viewer_json: viewer ? JSON.stringify(viewer) : null,
    spa_mode: spa,
    cross_origin_isolation: coi,
    ttl_action: ttl.action,
    ttl_seconds: ttl.seconds,
    base_version_id: baseVersionId,
    status: "pending",
  });

  const uploads: UploadRow[] = [];
  for (const file of files) {
    let reusable = false;
    if (file.hash) {
      const blob = store.blob(file.hash);
      reusable =
        Boolean(blob) &&
        blob!.size === file.size &&
        fs.existsSync(objectPath(config.dataDir, file.hash));
    }
    const upload = store.insertUpload({
      id: randomId(12),
      version_id: version.id,
      path: file.path,
      expected_hash: file.hash,
      expected_size: file.size,
      content_type: file.contentType,
      expires_at: Date.now() + config.uploadTtlMs,
      received_at: reusable ? Date.now() : null,
      bytes: reusable ? file.size : null,
      actual_hash: reusable ? file.hash : null,
    });
    uploads.push(upload);
  }

  store.updateSite(site.slug, { pending_version: version.id });
  const fresh = store.site(site.slug)!;
  return { version, uploads, site: fresh, totalBytes };
}

function safeJson(value: string | null): any {
  if (value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function applyTtl(
  store: Store,
  site: SiteRow,
  version: VersionRow,
  now = Date.now(),
): number | null {
  if (site.ownership === "anonymous") return site.expires_at;
  let expiresAt = site.expires_at;
  if (version.ttl_action === "set") {
    expiresAt = version.ttl_seconds ? now + version.ttl_seconds * 1000 : null;
  } else if (version.ttl_action === "clear") {
    expiresAt = null;
  }
  store.updateSite(site.slug, { expires_at: expiresAt });
  return expiresAt;
}

function assertRateLimit(
  store: Store,
  config: Config,
  slug: string,
  now: number,
): void {
  const since = now - 3600_000;
  const events = store.publishEventsSince(slug, since);
  if (events.length >= config.versionsPerHour) {
    const oldest = events[0]?.at || now;
    const retryAfter = Math.max(1, Math.ceil((oldest + 3600_000 - now) / 1000));
    throw new HttpError(
      429,
      "rate_limit_exceeded",
      "This site has reached its publish rate limit",
      {
        limit: config.versionsPerHour,
        count: events.length,
        resets_at: new Date(oldest + 3600_000).toISOString(),
      },
      retryAfter,
    );
  }
}

function finalizePayload(
  store: Store,
  config: Config,
  site: SiteRow,
  version: VersionRow,
  extras: {
    currentVersionId?: string | null;
    previousVersionId?: string | null;
    unchanged?: boolean;
    replayed?: boolean;
    requestAuth?: RequestAuth;
    warnings?: string[];
  } = {},
) {
  const urls = siteUrls(attachConfig(site, config));
  return {
    success: true,
    slug: site.slug,
    siteUrl: urls.siteUrl,
    primaryUrl: urls.primaryUrl,
    urls: urls.urls,
    previousVersionId: extras.previousVersionId ?? null,
    currentVersionId: extras.currentVersionId ?? site.current_version,
    ...(extras.unchanged ? { unchanged: true } : {}),
    ...(extras.replayed ? { replayed: true } : {}),
    ...(extras.warnings?.length ? { warnings: extras.warnings } : {}),
    publishStatus: publishStatus(
      site,
      extras.requestAuth || "none",
      site.expires_at,
    ),
  };
}

interface PublishOptions {
  authed: boolean;
  client: string | null;
  origin: string;
}

export function createPublication(
  store: Store,
  config: Config,
  body: JsonBody,
  { authed, client, origin }: PublishOptions,
) {
  assertCanPublish(config, authed);
  rejectUnsupported(body);
  const ownership = authed ? "personal" : "anonymous";
  // Validate the manifest and label before creating any rows.
  validateFiles(body.files, config, ownership);
  const label = has(body, "label") ? labelInput(body, store) : { changed: false, label: null };
  const display = displayInput(body);
  const now = Date.now();
  const slug = generateSlug((candidate) => store.isSlugTaken(candidate));
  const expiresAt =
    ownership === "anonymous" ? now + config.anonymousTtlSeconds * 1000 : null;
  const claimToken = ownership === "anonymous" ? randomToken(12) : null;

  const result = store.transaction(() => {
    store.insertSite({
      slug,
      label: label.changed ? label.label : null,
      ownership,
      display_name: display.display_name ?? null,
      display_description: display.display_description ?? null,
      expires_at: expiresAt,
      created_at: now,
      updated_at: now,
    });
    if (claimToken) {
      store.insertClaim(sha256(claimToken!), slug, expiresAt!, now);
    }
    const site = store.site(slug)!;
    const pending = createPendingVersion(store, config, site, body, {
      creating: true,
      client,
    });
    return pending;
  });

  return pendingResponse({
    store,
    config,
    site: result.site,
    version: result.version,
    uploads: result.uploads,
    claimToken,
    requestAuth: authed ? "api_key" : "none",
    origin,
  });
}

export function updatePublication(
  store: Store,
  config: Config,
  slug: string,
  body: JsonBody,
  { authed, client, origin }: PublishOptions,
) {
  const site = store.site(slug);
  if (!site) throw new HttpError(404, "not_found", "Site not found");
  if (site.expires_at && site.expires_at < Date.now()) {
    throw new HttpError(410, "gone", "This site has expired");
  }
  rejectUnsupported(body);
  if (site.ownership === "anonymous") {
    if (!validateClaimToken(store, site, body.claimToken)) {
      throw new HttpError(
        401,
        "unauthorized",
        "Anonymous sites require the claim token for updates",
      );
    }
  } else if (!authed) {
    throw new HttpError(401, "unauthorized", "This site requires the local bearer token");
  }
  if (body.baseVersionId !== undefined && body.baseVersionId !== null) {
    if (body.baseVersionId !== site.current_version) {
      const current = site.current_version ? store.version(site.current_version) : null;
      throw new HttpError(
        409,
        "version_conflict",
        "The live site changed since this base version",
        {
          currentVersionId: site.current_version,
          currentVersionSource: current?.source ?? null,
          currentVersionCreatedAt: iso(current?.created_at),
        },
      );
    }
  }
  validateFiles(body.files, config, site.ownership);
  const label = has(body, "label")
    ? labelInput(body, store, slug)
    : { changed: false, label: null };
  const display = displayInput(body);

  const result = store.transaction(() => {
    if (label.changed || Object.keys(display).length) {
      const fields = { ...display };
      if (label.changed) fields.label = label.label;
      store.updateSite(slug, fields);
    }
    if (site.pending_version) {
      store.updateVersion(site.pending_version, { status: "replaced" });
      store.updateSite(slug, { pending_version: null });
    }
    const fresh = store.site(slug)!;
    return createPendingVersion(store, config, fresh, body, {
      creating: false,
      client,
    });
  });

  return pendingResponse({
    store,
    config,
    site: result.site,
    version: result.version,
    uploads: result.uploads,
    requestAuth: authed ? "api_key" : "claim_token",
    origin,
  });
}

export async function finalizePublication(
  store: Store,
  config: Config,
  slug: string,
  versionId: string,
  {
    authed,
    claimToken,
    locks,
  }: { authed: boolean; claimToken?: string; locks: Set<string> },
): Promise<Record<string, unknown>> {
  const site = store.site(slug);
  if (!site) throw new HttpError(404, "not_found", "Site not found");
  if (site.expires_at && site.expires_at < Date.now()) {
    throw new HttpError(410, "gone", "This site has expired");
  }
  const version = store.version(versionId);
  if (!version || version.site !== slug) {
    throw new HttpError(404, "not_found", "Version not found");
  }

  let requestAuth: RequestAuth = "none";
  if (site.ownership === "personal") {
    if (!authed) {
      throw new HttpError(401, "unauthorized", "This site requires the local bearer token");
    }
    requestAuth = "api_key";
  } else if (claimToken && validateClaimToken(store, site, claimToken)) {
    requestAuth = "claim_token";
  }

  if (version.status === "live" && site.current_version === version.id) {
    return finalizePayload(store, config, site, version, {
      replayed: true,
      currentVersionId: version.id,
      previousVersionId: version.id,
      requestAuth,
    });
  }
  if (version.status === "historical") {
    return finalizePayload(store, config, site, version, {
      replayed: true,
      currentVersionId: site.current_version,
      previousVersionId: site.current_version,
      requestAuth,
    });
  }
  if (version.status === "replaced") {
    throw new HttpError(
      409,
      "conflict",
      "This pending version was replaced by a newer publish",
      { currentVersionId: site.current_version },
    );
  }
  if (version.status !== "pending" || site.pending_version !== version.id) {
    throw new HttpError(
      409,
      "conflict",
      "This pending version was replaced by a newer publish",
      { currentVersionId: site.current_version },
    );
  }
  if (locks.has(slug)) {
    throw new HttpError(
      409,
      "finalize_in_flight",
      "A finalize is already running for this site",
      null,
      1,
    );
  }

  locks.add(slug);
  // Yield once so concurrent finalize requests can observe the lock and
  // receive the documented finalize_in_flight response.
  await new Promise((resolve) => setImmediate(resolve));
  if (config.finalizeDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, config.finalizeDelayMs));
  }
  const started = Date.now();
  try {
    assertRateLimit(store, config, slug, started);
    if (
      version.base_version_id &&
      version.base_version_id !== site.current_version
    ) {
      const current = site.current_version ? store.version(site.current_version) : null;
      throw new HttpError(
        409,
        "version_conflict",
        "The live site changed since this version was staged",
        {
          currentVersionId: site.current_version,
          currentVersionSource: current?.source ?? null,
          currentVersionCreatedAt: iso(current?.created_at),
        },
      );
    }

    const uploads = store.uploadsFor(version.id);
    const missing = [];
    for (const upload of uploads) {
      const blob = upload.actual_hash ? store.blob(upload.actual_hash) : null;
      const actualHash = upload.actual_hash;
      const present =
        Boolean(upload.received_at) &&
        Boolean(blob) &&
        Boolean(actualHash) &&
        fs.existsSync(objectPath(config.dataDir, actualHash!));
      if (!present) {
        if (upload.received_at) store.clearUploadReceived(upload.id);
        missing.push(upload.path);
      }
    }
    if (missing.length) {
      throw new HttpError(
        400,
        "missing_files",
        "Some files were not uploaded",
        { missingFiles: missing },
      );
    }

    const files: FinalizedManifestFile[] = uploads.map((upload) => ({
      path: upload.path,
      hash: upload.actual_hash!,
      size: Number(upload.bytes),
      contentType: upload.content_type,
    }));
    const digest = manifestDigest(files);
    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    ensureQuota(store, config, files);

    const current = site.current_version
      ? store.version(site.current_version)
      : null;

    if (current && current.manifest_digest === digest) {
      store.transaction(() => {
        store.updateVersion(current.id, {
          viewer_json: version.viewer_json,
          spa_mode: version.spa_mode,
          cross_origin_isolation: version.cross_origin_isolation,
        });
        applyTtl(store, site, version, Date.now());
        store.updateSite(slug, { pending_version: null });
        store.deleteVersion(version.id);
        store.addPublishEvent(slug, Date.now());
        store.addActivity(slug, "publish-unchanged", {
          versionId: current.id,
        });
      });
      const fresh = store.site(slug)!;
      return finalizePayload(store, config, fresh, current, {
        currentVersionId: current.id,
        previousVersionId: current.id,
        unchanged: true,
        requestAuth,
      });
    }

    store.transaction(() => {
      for (const file of files) {
        store.insertVersionFile(version.id, file);
      }
      store.updateVersion(version.id, {
        status: "live",
        finalized_at: Date.now(),
        manifest_digest: digest,
        file_count: files.length,
        total_bytes: totalBytes,
      });
      if (current) store.updateVersion(current.id, { status: "historical" });
      applyTtl(store, site, version, Date.now());
      store.updateSite(slug, {
        current_version: version.id,
        pending_version: null,
      });
      store.deleteUploadsFor(version.id);
      store.addPublishEvent(slug, Date.now());
      store.addActivity(slug, "publish", { versionId: version.id });
    });

    const fresh = store.site(slug)!;
    return finalizePayload(store, config, fresh, store.version(version.id)!, {
      currentVersionId: version.id,
      previousVersionId: current?.id ?? null,
      requestAuth,
    });
  } finally {
    locks.delete(slug);
  }
}

export function refreshUploadUrls(
  store: Store,
  config: Config,
  slug: string,
  {
    authed,
    claimToken,
    origin,
  }: { authed: boolean; claimToken?: string; origin: string },
) {
  const site = store.site(slug);
  if (!site) throw new HttpError(404, "not_found", "Site not found");
  if (site.expires_at && site.expires_at < Date.now()) {
    throw new HttpError(410, "gone", "This site has expired");
  }
  if (site.ownership === "anonymous") {
    if (!validateClaimToken(store, site, claimToken)) {
      throw new HttpError(401, "unauthorized", "Claim token required");
    }
  } else if (!authed) {
    throw new HttpError(401, "unauthorized", "Bearer token required");
  }
  if (!site.pending_version) {
    throw new HttpError(409, "conflict", "There is no pending version to refresh");
  }
  const version = store.version(site.pending_version)!;
  const uploads = store.uploadsFor(version.id);
  const expiresAt = Date.now() + config.uploadTtlMs;
  for (const upload of uploads) {
    if (!upload.received_at) {
      store.db
        .prepare("UPDATE uploads SET expires_at = ? WHERE id = ?")
        .run(expiresAt, upload.id);
    }
  }
  const freshUploads = store.uploadsFor(version.id);
  return pendingResponse({
    store,
    config,
    site,
    version,
    uploads: freshUploads,
    requestAuth: authed ? "api_key" : "claim_token",
    origin,
  });
}

export function claimAnonymousSite(
  store: Store,
  config: Config,
  slug: string,
  claimToken: unknown,
  { authed }: { authed: boolean },
) {
  if (!authed) {
    throw new HttpError(401, "unauthorized", "Bearer token required to claim a site");
  }
  const site = store.site(slug);
  if (!site) throw new HttpError(404, "not_found", "Site not found");
  if (site.expires_at && site.expires_at < Date.now()) {
    throw new HttpError(410, "gone", "This site has expired");
  }
  if (site.ownership === "personal") {
    return {
      success: true,
      slug,
      siteUrl: siteUrl(config, slug),
      alreadyOwned: true,
      expiresAt: null,
    };
  }
  const claim = store.claimByHash(sha256(String(claimToken || "")));
  if (!claim || claim.site !== slug) {
    throw new HttpError(403, "forbidden", "Invalid claim token");
  }
  if (claim.expires_at < Date.now()) {
    throw new HttpError(410, "gone", "The claim token has expired");
  }
  store.transaction(() => {
    store.updateSite(slug, {
      ownership: "personal",
      expires_at: null,
      claimed_at: Date.now(),
    });
    store.deleteClaimsForSite(slug);
    store.addActivity(slug, "claim", null);
  });
  return {
    success: true,
    slug,
    siteUrl: siteUrl(config, slug),
    alreadyOwned: false,
    expiresAt: null,
  };
}

export function patchMetadata(
  store: Store,
  config: Config,
  slug: string,
  body: JsonBody,
) {
  const site = store.site(slug);
  if (!site) throw new HttpError(404, "not_found", "Site not found");
  if (site.expires_at && site.expires_at < Date.now()) {
    throw new HttpError(410, "gone", "This site has expired");
  }
  if (has(body, "folder") && body.folder !== null && body.folder !== undefined) {
    throw new HttpError(400, "folders_not_supported", "Folders are not part of minisite v1");
  }
  const current = site.current_version ? store.version(site.current_version) : null;
  if (!current) {
    throw new HttpError(409, "conflict", "This site has no live version yet");
  }

  const siteFields: Partial<SiteRow> = {};
  const display = displayInput(body);
  Object.assign(siteFields, display);
  if (has(body, "password")) {
    if (body.password === null) {
      siteFields.access_mode = "anyone_with_link";
      siteFields.password_hash = null;
      siteFields.password_salt = null;
    } else if (
      typeof body.password === "string" &&
      body.password.length >= 1 &&
      body.password.length <= 128
    ) {
      const password = hashPassword(body.password);
      siteFields.access_mode = "password";
      siteFields.password_hash = password.hash;
      siteFields.password_salt = password.salt;
    } else {
      bad("password must be a string of 1 to 128 characters, or null");
    }
  }
  if (has(body, "ttlSeconds")) {
    if (body.ttlSeconds === null) siteFields.expires_at = null;
    else if (Number.isInteger(body.ttlSeconds) && body.ttlSeconds >= 1) {
      siteFields.expires_at = Date.now() + body.ttlSeconds * 1000;
    } else bad("ttlSeconds must be a positive integer or null");
  }
  if (has(body, "label")) {
    const label = body.label === null ? null : normalizeLabel(body.label);
    if (body.label !== null && !label) {
      throw new HttpError(400, "invalid_label", "Invalid label");
    }
    if (label && store.isLabelTaken(label, slug)) {
      throw new HttpError(409, "label_taken", "That label is already in use");
    }
    siteFields.label = label;
  }
  if (Object.keys(siteFields).length) store.updateSite(slug, siteFields);

  const versionFields: Partial<VersionRow> = {};
  if (has(body, "viewer")) {
    const viewer = mergeViewer(
      current.viewer_json ? safeJson(current.viewer_json) : null,
      body.viewer,
    );
    versionFields.viewer_json = viewer ? JSON.stringify(viewer) : null;
  }
  if (has(body, "spaMode")) {
    versionFields.spa_mode = booleanSetting(body, "spaMode", false) ? 1 : 0;
  }
  if (has(body, "crossOriginIsolation")) {
    versionFields.cross_origin_isolation = booleanSetting(
      body,
      "crossOriginIsolation",
      false,
    )
      ? 1
      : 0;
  }
  if (Object.keys(versionFields).length) store.updateVersion(current.id, versionFields);

  const fresh = store.site(slug)!;
  const freshVersion = store.version(current.id)!;
  return {
    success: true,
    passwordProtected: isPasswordProtected(fresh),
    spaMode: Boolean(freshVersion.spa_mode),
    crossOriginIsolation: Boolean(freshVersion.cross_origin_isolation),
    metadata: {
      displayName: fresh.display_name,
      displayDescription: fresh.display_description,
    },
    folder: null,
    label: fresh.label,
  };
}

export function restoreVersion(
  store: Store,
  config: Config,
  slug: string,
  versionId: string,
) {
  const site = store.site(slug);
  if (!site) throw new HttpError(404, "not_found", "Site not found");
  if (site.pending_version) {
    throw new HttpError(
      409,
      "finalize_in_flight",
      "A publish is in flight for this site; finalize or abandon it first",
      { pendingVersionId: site.pending_version },
      1,
    );
  }
  const target = store.version(versionId);
  if (!target || target.site !== slug) {
    throw new HttpError(404, "not_found", "Version not found");
  }
  if (target.status === "pending" || target.status === "replaced") {
    throw new HttpError(409, "conflict", "That staged version cannot be restored");
  }
  if (site.current_version === target.id) {
    throw new HttpError(409, "conflict", "That version is already live");
  }
  const eventVersionId = ulid();
  store.transaction(() => {
    if (site.current_version) {
      store.updateVersion(site.current_version, { status: "historical" });
    }
    store.updateVersion(target.id, { status: "live" });
    store.updateSite(slug, { current_version: target.id });
    store.addActivity(slug, "restore", { versionId: target.id });
  });
  return {
    success: true,
    slug,
    siteUrl: siteUrl(config, slug),
    currentVersionId: target.id,
    eventVersionId,
  };
}

export function deleteVersion(
  store: Store,
  slug: string,
  versionId: string,
) {
  const site = store.site(slug);
  if (!site) throw new HttpError(404, "not_found", "Site not found");
  const version = store.version(versionId);
  if (!version || version.site !== slug) {
    throw new HttpError(404, "not_found", "Version not found");
  }
  if (version.id === site.current_version) {
    throw new HttpError(409, "conflict", "The live version cannot be deleted");
  }
  if (version.status === "pending") {
    throw new HttpError(409, "conflict", "Pending versions cannot be deleted this way");
  }
  store.deleteVersion(version.id);
  return { success: true, deleted: true };
}

export function deleteSite(store: Store, slug: string) {
  const site = store.site(slug);
  if (!site) throw new HttpError(404, "not_found", "Site not found");
  store.transaction(() => {
    store.tombstone(slug);
    store.deleteSite(slug);
    store.addActivity(slug, "delete", null);
  });
  return { success: true, deleted: true };
}

export function listPublications(store: Store, config: Config) {
  const now = Date.now();
  return {
    publishes: store.sites().map((site) => {
      const urls = siteUrls(attachConfig(site, config));
      const status =
        site.expires_at && site.expires_at < now
          ? "expired"
          : site.current_version
            ? "active"
            : "pending";
      return {
        slug: site.slug,
        siteUrl: urls.siteUrl,
        primaryUrl: urls.primaryUrl,
        updatedAt: iso(site.updated_at),
        expiresAt: iso(site.expires_at),
        status,
        currentVersionId: site.current_version,
        pendingVersionId: site.pending_version,
        displayName: site.display_name,
        displayDescription: site.display_description,
        ownership: site.ownership,
        label: site.label,
        passwordProtected: isPasswordProtected(site),
        folder: null,
      };
    }),
  };
}

export function publicationDetails(
  store: Store,
  config: Config,
  slug: string,
) {
  const site = store.site(slug);
  if (!site) throw new HttpError(404, "not_found", "Site not found");
  const current = site.current_version ? store.version(site.current_version) : null;
  const urls = siteUrls(attachConfig(site, config));
  const manifest = current
    ? store.filesFor(current.id).map((file) => ({
        path: file.path,
        size: file.size,
        contentType: file.content_type,
        hash: file.hash,
      }))
    : [];
  return {
    slug: site.slug,
    siteUrl: urls.siteUrl,
    primaryUrl: urls.primaryUrl,
    urls: urls.urls,
    label: site.label,
    status: current ? "active" : "pending",
    createdAt: iso(site.created_at),
    updatedAt: iso(site.updated_at),
    expiresAt: iso(site.expires_at),
    currentVersionId: site.current_version,
    currentVersionSource: current?.source ?? null,
    currentVersionCreatedAt: iso(current?.created_at),
    pendingVersionId: site.pending_version,
    displayName: site.display_name,
    displayDescription: site.display_description,
    metadata: {
      displayName: site.display_name,
      displayDescription: site.display_description,
      displayNameSource: site.display_name ? "caller" : null,
      displayDescriptionSource: site.display_description ? "caller" : null,
    },
    folder: null,
    crossOriginIsolation: Boolean(current?.cross_origin_isolation),
    passwordProtected: isPasswordProtected(site),
    accessMode: site.access_mode || "anyone_with_link",
    manifest,
    ownership: site.ownership,
  };
}

export function publicationFiles(
  store: Store,
  config: Config,
  slug: string,
) {
  const site = store.site(slug);
  if (!site) throw new HttpError(404, "not_found", "Site not found");
  if (!site.current_version) {
    throw new HttpError(409, "conflict", "This site has no live version yet");
  }
  const files = store.filesFor(site.current_version).map((file) => ({
    path: file.path,
    size: file.size,
    contentType: file.content_type,
    hash: file.hash,
    url: `${controlUrl(config)}/api/v1/publish/${encodeURIComponent(slug)}/files/${file.path
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`,
  }));
  return { slug, currentVersionId: site.current_version, files };
}

export function publicationFile(
  store: Store,
  slug: string,
  filePath: string,
) {
  const site = store.site(slug);
  if (!site) throw new HttpError(404, "not_found", "Site not found");
  if (!site.current_version) {
    throw new HttpError(409, "conflict", "This site has no live version yet");
  }
  const file = store.file(site.current_version, filePath);
  if (!file) throw new HttpError(404, "not_found", "File not found");
  return { site, version: store.version(site.current_version)!, file };
}

export function gcStore(
  store: Store,
  config: Config,
  { force = false }: { force?: boolean } = {},
): GcResult {
  const now = Date.now();
  const counts = {
    expiredSites: 0,
    pendingVersions: 0,
    expiredClaims: 0,
    blobs: 0,
    tombstones: 0,
    events: 0,
    tempFiles: 0,
  };
  const cutoff = force ? now : now - config.expiredGraceMs;
  const expired = store.db
    .prepare(
      "SELECT slug FROM sites WHERE expires_at IS NOT NULL AND expires_at < ?",
    )
    .all(cutoff) as Array<{ slug: string }>;
  for (const row of expired) {
    store.transaction(() => {
      store.tombstone(row.slug);
      store.deleteSite(row.slug);
    });
    counts.expiredSites++;
  }

  const pendingCutoff = now - config.pendingTtlMs;
  const pending = store.db
    .prepare(
      "SELECT id, site, status FROM versions WHERE status IN ('pending', 'replaced') AND created_at < ?",
    )
    .all(pendingCutoff) as Array<{ id: string; site: string; status: string }>;
  for (const row of pending) {
    const site = store.site(row.site);
    if (site?.pending_version === row.id) {
      store.updateSite(site.slug, { pending_version: null });
    }
    store.deleteVersion(row.id);
    counts.pendingVersions++;
  }

  counts.expiredClaims = store.deleteExpiredClaims(now);

  const oldBlobs = store.db
    .prepare("SELECT hash, size FROM blobs WHERE created_at < ?")
    .all(now - (force ? 0 : config.blobGraceMs)) as Array<{
    hash: string;
    size: number;
  }>;
  for (const blob of oldBlobs) {
    const referenced =
      store.db
        .prepare("SELECT 1 AS x FROM version_files WHERE hash = ? LIMIT 1")
        .get(blob.hash) ||
      store.db
        .prepare("SELECT 1 AS x FROM uploads WHERE actual_hash = ? LIMIT 1")
        .get(blob.hash);
    if (referenced) continue;
    try {
      fs.unlinkSync(objectPath(config.dataDir, blob.hash));
    } catch {
      // already gone
    }
    store.db.prepare("DELETE FROM blobs WHERE hash = ?").run(blob.hash);
    counts.blobs++;
  }

  counts.tombstones = Number(
    store.db
      .prepare("DELETE FROM tombstones WHERE deleted_at < ?")
      .run(now - config.tombstoneMs).changes,
  );
  counts.events = store.prunePublishEvents(now - 2 * 3600_000);

  const tmpDir = `${config.dataDir}/tmp`;
  try {
    for (const name of fs.readdirSync(tmpDir)) {
      const full = `${tmpDir}/${name}`;
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs < now - 2 * 3600_000) {
          fs.rmSync(full, { force: true, recursive: true });
          counts.tempFiles++;
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // no tmp dir
  }

  return { success: true, ...counts };
}

export function ensureUploadSecret(store: Store): void {
  if (!store.meta("upload_secret")) {
    store.setMeta("upload_secret", randomId(32));
  }
}

export function verifyUploadSignature(
  store: Store,
  upload: UploadRow,
  exp: unknown,
  sig: unknown,
): boolean {
  if (Number(exp) !== Number(upload.expires_at)) return false;
  if (upload.expires_at < Date.now()) return false;
  const expected = signUpload(store, upload);
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(sig || "")));
  } catch {
    return false;
  }
}

export function pendingVersionFor(
  store: Store,
  slug: string,
): VersionRow | null {
  const site = store.site(slug);
  if (!site || !site.pending_version) return null;
  return store.version(site.pending_version) ?? null;
}

export { pendingResponse, publishStatus, siteUrls, attachConfig };
