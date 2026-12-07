import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  BlobRow,
  ClaimRow,
  NewSite,
  NewUpload,
  NewVersion,
  SiteRow,
  UploadRow,
  VersionFileInput,
  VersionFileRow,
  VersionRow,
} from "./types.js";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sites (
  slug TEXT PRIMARY KEY,
  label TEXT UNIQUE,
  ownership TEXT NOT NULL DEFAULT 'anonymous'
    CHECK (ownership IN ('anonymous', 'personal')),
  current_version TEXT,
  pending_version TEXT,
  display_name TEXT,
  display_description TEXT,
  access_mode TEXT NOT NULL DEFAULT 'anyone_with_link',
  password_hash TEXT,
  password_salt TEXT,
  expires_at INTEGER,
  claimed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS versions (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL REFERENCES sites(slug) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  finalized_at INTEGER,
  source TEXT NOT NULL DEFAULT 'publish-finalize',
  client TEXT,
  manifest_digest TEXT NOT NULL DEFAULT '',
  file_count INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT 0,
  viewer_json TEXT,
  spa_mode INTEGER NOT NULL DEFAULT 0,
  cross_origin_isolation INTEGER NOT NULL DEFAULT 0,
  ttl_action TEXT NOT NULL DEFAULT 'preserve'
    CHECK (ttl_action IN ('preserve', 'set', 'clear')),
  ttl_seconds INTEGER,
  base_version_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'live', 'historical', 'replaced')),
  UNIQUE (site, seq)
);

CREATE INDEX IF NOT EXISTS versions_site ON versions(site);
CREATE INDEX IF NOT EXISTS versions_status ON versions(status);

CREATE TABLE IF NOT EXISTS version_files (
  version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  PRIMARY KEY (version_id, path)
);

CREATE INDEX IF NOT EXISTS version_files_hash ON version_files(hash);

CREATE TABLE IF NOT EXISTS blobs (
  hash TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  expected_hash TEXT,
  expected_size INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  received_at INTEGER,
  bytes INTEGER,
  actual_hash TEXT,
  UNIQUE (version_id, path)
);

CREATE INDEX IF NOT EXISTS uploads_version ON uploads(version_id);
CREATE INDEX IF NOT EXISTS uploads_expires ON uploads(expires_at);

CREATE TABLE IF NOT EXISTS claims (
  token_hash TEXT PRIMARY KEY,
  site TEXT NOT NULL REFERENCES sites(slug) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tombstones (
  slug TEXT PRIMARY KEY,
  deleted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS publish_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS publish_events_site_at
  ON publish_events(site, at);

CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT,
  type TEXT NOT NULL,
  at INTEGER NOT NULL,
  meta TEXT
);
`;

const SITE_FIELDS = new Set([
  "label",
  "ownership",
  "current_version",
  "pending_version",
  "display_name",
  "display_description",
  "access_mode",
  "password_hash",
  "password_salt",
  "expires_at",
  "claimed_at",
]);

function ensureColumn(
  db: DatabaseSync,
  table: string,
  column: string,
  definition: string,
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export class Store {
  db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private row<T>(sql: string, ...params: any[]): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  private rows<T>(sql: string, ...params: any[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  static open(dataDir: string): Store {
    fs.mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(path.join(dataDir, "here.db"));
    db.exec(SCHEMA);
    ensureColumn(db, "sites", "access_mode", "TEXT NOT NULL DEFAULT 'anyone_with_link'");
    ensureColumn(db, "sites", "password_hash", "TEXT");
    ensureColumn(db, "sites", "password_salt", "TEXT");
    return new Store(db);
  }

  close() {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failures
      }
      throw error;
    }
  }

  meta(key: string): string | undefined {
    return this.row<{ value: string }>(
      "SELECT value FROM meta WHERE key = ?",
      key,
    )?.value;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, String(value));
  }

  site(slug: string): SiteRow | undefined {
    return this.row<SiteRow>("SELECT * FROM sites WHERE slug = ?", slug);
  }

  siteByLabel(label: string): SiteRow | undefined {
    return this.row<SiteRow>("SELECT * FROM sites WHERE label = ?", label);
  }

  sites(): SiteRow[] {
    return this.rows<SiteRow>("SELECT * FROM sites ORDER BY updated_at DESC");
  }

  insertSite(site: NewSite): SiteRow {
    this.db
      .prepare(
        `INSERT INTO sites
          (slug, label, ownership, current_version, pending_version,
           display_name, display_description, expires_at, claimed_at,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        site.slug,
        site.label ?? null,
        site.ownership,
        site.current_version ?? null,
        site.pending_version ?? null,
        site.display_name ?? null,
        site.display_description ?? null,
        site.expires_at ?? null,
        site.claimed_at ?? null,
        site.created_at,
        site.updated_at,
      );
    return this.site(site.slug)!;
  }

  updateSite(slug: string, fields: Partial<SiteRow>): SiteRow | undefined {
    const keys = Object.keys(fields).filter((key) => SITE_FIELDS.has(key));
    if (!keys.length) return this.site(slug);
    const assignments = keys.map((key) => `${key} = ?`).join(", ");
    this.db
      .prepare(
        `UPDATE sites SET ${assignments}, updated_at = ? WHERE slug = ?`,
      )
      .run(...keys.map((key) => (fields as any)[key]), Date.now(), slug);
    return this.site(slug);
  }

  deleteSite(slug: string): void {
    this.db.prepare("DELETE FROM sites WHERE slug = ?").run(slug);
  }

  insertVersion(version: NewVersion): VersionRow {
    this.db
      .prepare(
        `INSERT INTO versions
          (id, site, seq, created_at, finalized_at, source, client,
           manifest_digest, file_count, total_bytes, viewer_json,
           spa_mode, cross_origin_isolation, ttl_action, ttl_seconds,
           base_version_id, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        version.id,
        version.site,
        version.seq,
        version.created_at,
        version.finalized_at ?? null,
        version.source ?? "publish-finalize",
        version.client ?? null,
        version.manifest_digest ?? "",
        version.file_count ?? 0,
        version.total_bytes ?? 0,
        version.viewer_json ?? null,
        version.spa_mode ? 1 : 0,
        version.cross_origin_isolation ? 1 : 0,
        version.ttl_action ?? "preserve",
        version.ttl_seconds ?? null,
        version.base_version_id ?? null,
        version.status ?? "pending",
      );
    return this.version(version.id)!;
  }

  version(id: string): VersionRow | undefined {
    return this.row<VersionRow>("SELECT * FROM versions WHERE id = ?", id);
  }

  versionsFor(site: string): VersionRow[] {
    return this.rows<VersionRow>(
      "SELECT * FROM versions WHERE site = ? ORDER BY seq DESC",
      site,
    );
  }

  nextSeq(site: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM versions WHERE site = ?")
      .get(site);
    return Number(row?.seq ?? 1);
  }

  updateVersion(id: string, fields: Partial<VersionRow>): void {
    const allowed = new Set([
      "finalized_at",
      "manifest_digest",
      "file_count",
      "total_bytes",
      "viewer_json",
      "spa_mode",
      "cross_origin_isolation",
      "ttl_action",
      "ttl_seconds",
      "status",
    ]);
    const keys = Object.keys(fields).filter((key) => allowed.has(key));
    if (!keys.length) return;
    const assignments = keys.map((key) => `${key} = ?`).join(", ");
    this.db
      .prepare(`UPDATE versions SET ${assignments} WHERE id = ?`)
      .run(...keys.map((key) => (fields as any)[key]), id);
  }

  deleteVersion(id: string): void {
    this.db.prepare("DELETE FROM versions WHERE id = ?").run(id);
  }

  filesFor(versionId: string): VersionFileRow[] {
    return this.rows<VersionFileRow>(
      "SELECT path, hash, size, content_type FROM version_files WHERE version_id = ? ORDER BY path",
      versionId,
    );
  }

  file(versionId: string, filePath: string): VersionFileRow | undefined {
    return this.row<VersionFileRow>(
      "SELECT path, hash, size, content_type FROM version_files WHERE version_id = ? AND path = ?",
      versionId,
      filePath,
    );
  }

  fileCount(versionId: string): number {
    return Number(
      this.db
        .prepare("SELECT COUNT(*) AS count FROM version_files WHERE version_id = ?")
        .get(versionId)?.count ?? 0,
    );
  }

  hasWasm(versionId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 AS present FROM version_files WHERE version_id = ? AND path LIKE '%.wasm' LIMIT 1",
        )
        .get(versionId),
    );
  }

  firstSubdirectoryIndex(versionId: string): string | undefined {
    return this.row<{ path: string }>(
      "SELECT path FROM version_files WHERE version_id = ? AND path LIKE '%/index.html' AND path NOT LIKE '.herenow/%' ORDER BY path LIMIT 1",
      versionId,
    )?.path;
  }

  hasPrefix(versionId: string, prefix: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 AS present FROM version_files WHERE version_id = ? AND path LIKE ? LIMIT 1",
        )
        .get(versionId, `${prefix}/%`),
    );
  }

  insertUpload(upload: NewUpload): UploadRow {
    this.db
      .prepare(
        `INSERT INTO uploads
          (id, version_id, path, expected_hash, expected_size, content_type,
           expires_at, received_at, bytes, actual_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        upload.id,
        upload.version_id,
        upload.path,
        upload.expected_hash ?? null,
        upload.expected_size,
        upload.content_type,
        upload.expires_at,
        upload.received_at ?? null,
        upload.bytes ?? null,
        upload.actual_hash ?? null,
      );
    return this.upload(upload.id)!;
  }

  upload(id: string): UploadRow | undefined {
    return this.row<UploadRow>("SELECT * FROM uploads WHERE id = ?", id);
  }

  uploadsFor(versionId: string): UploadRow[] {
    return this.rows<UploadRow>(
      "SELECT * FROM uploads WHERE version_id = ? ORDER BY path",
      versionId,
    );
  }

  markUploadReceived(
    id: string,
    hash: string,
    size: number,
    receivedAt = Date.now(),
  ): void {
    this.db
      .prepare(
        "UPDATE uploads SET received_at = ?, actual_hash = ?, bytes = ? WHERE id = ?",
      )
      .run(receivedAt, hash, size, id);
  }

  clearUploadReceived(id: string): void {
    this.db
      .prepare(
        "UPDATE uploads SET received_at = NULL, actual_hash = NULL, bytes = NULL WHERE id = ?",
      )
      .run(id);
  }

  deleteUploadsFor(versionId: string): void {
    this.db.prepare("DELETE FROM uploads WHERE version_id = ?").run(versionId);
  }

  insertVersionFile(versionId: string, file: VersionFileInput): void {
    this.db
      .prepare(
        `INSERT INTO version_files (version_id, path, hash, size, content_type)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        versionId,
        file.path,
        file.hash,
        file.size,
        file.content_type ?? file.contentType ?? "application/octet-stream",
      );
  }

  insertBlob(hash: string, size: number, createdAt = Date.now()): BlobRow | undefined {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO blobs (hash, size, created_at) VALUES (?, ?, ?)",
      )
      .run(hash, size, createdAt);
    return this.blob(hash);
  }

  blob(hash: string): BlobRow | undefined {
    return this.row<BlobRow>("SELECT * FROM blobs WHERE hash = ?", hash);
  }

  diskUsage(): number {
    return Number(
      this.db.prepare("SELECT COALESCE(SUM(size), 0) AS bytes FROM blobs").get()
        ?.bytes ?? 0,
    );
  }

  insertClaim(
    tokenHash: string,
    site: string,
    expiresAt: number,
    createdAt = Date.now(),
  ): void {
    this.db
      .prepare(
        "INSERT INTO claims (token_hash, site, created_at, expires_at) VALUES (?, ?, ?, ?)",
      )
      .run(tokenHash, site, createdAt, expiresAt);
  }

  claimByHash(tokenHash: string): ClaimRow | undefined {
    return this.row<ClaimRow>(
      "SELECT * FROM claims WHERE token_hash = ?",
      tokenHash,
    );
  }

  claimsForSite(site: string): ClaimRow[] {
    return this.rows<ClaimRow>("SELECT * FROM claims WHERE site = ?", site);
  }

  deleteClaimsForSite(site: string): void {
    this.db.prepare("DELETE FROM claims WHERE site = ?").run(site);
  }

  deleteExpiredClaims(now = Date.now()): number {
    return Number(
      this.db.prepare("DELETE FROM claims WHERE expires_at < ?").run(now).changes,
    );
  }

  tombstone(slug: string, at = Date.now()): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO tombstones (slug, deleted_at) VALUES (?, ?)",
      )
      .run(slug, at);
  }

  isSlugTaken(slug: string): boolean {
    if (this.db.prepare("SELECT 1 AS x FROM sites WHERE slug = ?").get(slug))
      return true;
    if (this.db.prepare("SELECT 1 AS x FROM sites WHERE label = ?").get(slug))
      return true;
    if (
      this.db.prepare("SELECT 1 AS x FROM tombstones WHERE slug = ?").get(slug)
    )
      return true;
    return false;
  }

  isLabelTaken(label: string, exceptSlug: string | null = null): boolean {
    const row = this.row<{ slug: string }>(
      "SELECT slug FROM sites WHERE label = ?",
      label,
    );
    if (row && row.slug !== exceptSlug) return true;
    const asSlug = this.row<{ slug: string }>(
      "SELECT slug FROM sites WHERE slug = ?",
      label,
    );
    if (asSlug && asSlug.slug !== exceptSlug) return true;
    return false;
  }

  addPublishEvent(site: string, at = Date.now()): void {
    this.db
      .prepare("INSERT INTO publish_events (site, at) VALUES (?, ?)")
      .run(site, at);
  }

  publishEventsSince(site: string, since: number): Array<{ at: number }> {
    return this.rows<{ at: number }>(
      "SELECT at FROM publish_events WHERE site = ? AND at >= ? ORDER BY at ASC",
      site,
      since,
    );
  }

  prunePublishEvents(before: number): number {
    return Number(
      this.db.prepare("DELETE FROM publish_events WHERE at < ?").run(before)
        .changes,
    );
  }

  addActivity(
    site: string,
    type: string,
    meta: unknown = null,
    at = Date.now(),
  ): void {
    this.db
      .prepare(
        "INSERT INTO activity (site, type, at, meta) VALUES (?, ?, ?, ?)",
      )
      .run(site, type, at, meta == null ? null : JSON.stringify(meta));
  }

  addLabelIsFree(label: string): boolean {
    return !this.isLabelTaken(label);
  }
}

export function openStore(dataDir: string): Store {
  return Store.open(dataDir);
}
