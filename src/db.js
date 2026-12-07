import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export class Store {
  constructor(db) {
    this.db = db;
  }

  static open(dataDir) {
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

  transaction(fn) {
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

  meta(key) {
    return this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key)
      ?.value;
  }

  setMeta(key, value) {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, String(value));
  }

  site(slug) {
    return this.db.prepare("SELECT * FROM sites WHERE slug = ?").get(slug);
  }

  siteByLabel(label) {
    return this.db.prepare("SELECT * FROM sites WHERE label = ?").get(label);
  }

  sites() {
    return this.db
      .prepare("SELECT * FROM sites ORDER BY updated_at DESC")
      .all();
  }

  insertSite(site) {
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
    return this.site(site.slug);
  }

  updateSite(slug, fields) {
    const keys = Object.keys(fields).filter((key) => SITE_FIELDS.has(key));
    if (!keys.length) return this.site(slug);
    const assignments = keys.map((key) => `${key} = ?`).join(", ");
    this.db
      .prepare(
        `UPDATE sites SET ${assignments}, updated_at = ? WHERE slug = ?`,
      )
      .run(...keys.map((key) => fields[key]), Date.now(), slug);
    return this.site(slug);
  }

  deleteSite(slug) {
    this.db.prepare("DELETE FROM sites WHERE slug = ?").run(slug);
  }

  insertVersion(version) {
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
    return this.version(version.id);
  }

  version(id) {
    return this.db.prepare("SELECT * FROM versions WHERE id = ?").get(id);
  }

  versionsFor(site) {
    return this.db
      .prepare("SELECT * FROM versions WHERE site = ? ORDER BY seq DESC")
      .all(site);
  }

  nextSeq(site) {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM versions WHERE site = ?")
      .get(site);
    return Number(row?.seq ?? 1);
  }

  updateVersion(id, fields) {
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
      .run(...keys.map((key) => fields[key]), id);
  }

  deleteVersion(id) {
    this.db.prepare("DELETE FROM versions WHERE id = ?").run(id);
  }

  filesFor(versionId) {
    return this.db
      .prepare(
        "SELECT path, hash, size, content_type FROM version_files WHERE version_id = ? ORDER BY path",
      )
      .all(versionId);
  }

  file(versionId, filePath) {
    return this.db
      .prepare(
        "SELECT path, hash, size, content_type FROM version_files WHERE version_id = ? AND path = ?",
      )
      .get(versionId, filePath);
  }

  fileCount(versionId) {
    return Number(
      this.db
        .prepare("SELECT COUNT(*) AS count FROM version_files WHERE version_id = ?")
        .get(versionId)?.count ?? 0,
    );
  }

  hasWasm(versionId) {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 AS present FROM version_files WHERE version_id = ? AND path LIKE '%.wasm' LIMIT 1",
        )
        .get(versionId),
    );
  }

  firstSubdirectoryIndex(versionId) {
    return this.db
      .prepare(
        "SELECT path FROM version_files WHERE version_id = ? AND path LIKE '%/index.html' AND path NOT LIKE '.herenow/%' ORDER BY path LIMIT 1",
      )
      .get(versionId)?.path;
  }

  hasPrefix(versionId, prefix) {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 AS present FROM version_files WHERE version_id = ? AND path LIKE ? LIMIT 1",
        )
        .get(versionId, `${prefix}/%`),
    );
  }

  insertUpload(upload) {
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
    return this.upload(upload.id);
  }

  upload(id) {
    return this.db.prepare("SELECT * FROM uploads WHERE id = ?").get(id);
  }

  uploadsFor(versionId) {
    return this.db
      .prepare("SELECT * FROM uploads WHERE version_id = ? ORDER BY path")
      .all(versionId);
  }

  markUploadReceived(id, hash, size, receivedAt = Date.now()) {
    this.db
      .prepare(
        "UPDATE uploads SET received_at = ?, actual_hash = ?, bytes = ? WHERE id = ?",
      )
      .run(receivedAt, hash, size, id);
  }

  clearUploadReceived(id) {
    this.db
      .prepare(
        "UPDATE uploads SET received_at = NULL, actual_hash = NULL, bytes = NULL WHERE id = ?",
      )
      .run(id);
  }

  deleteUploadsFor(versionId) {
    this.db.prepare("DELETE FROM uploads WHERE version_id = ?").run(versionId);
  }

  insertVersionFile(versionId, file) {
    this.db
      .prepare(
        `INSERT INTO version_files (version_id, path, hash, size, content_type)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(versionId, file.path, file.hash, file.size, file.contentType);
  }

  insertBlob(hash, size, createdAt = Date.now()) {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO blobs (hash, size, created_at) VALUES (?, ?, ?)",
      )
      .run(hash, size, createdAt);
    return this.blob(hash);
  }

  blob(hash) {
    return this.db.prepare("SELECT * FROM blobs WHERE hash = ?").get(hash);
  }

  diskUsage() {
    return Number(
      this.db.prepare("SELECT COALESCE(SUM(size), 0) AS bytes FROM blobs").get()
        ?.bytes ?? 0,
    );
  }

  insertClaim(tokenHash, site, expiresAt, createdAt = Date.now()) {
    this.db
      .prepare(
        "INSERT INTO claims (token_hash, site, created_at, expires_at) VALUES (?, ?, ?, ?)",
      )
      .run(tokenHash, site, createdAt, expiresAt);
  }

  claimByHash(tokenHash) {
    return this.db
      .prepare("SELECT * FROM claims WHERE token_hash = ?")
      .get(tokenHash);
  }

  claimsForSite(site) {
    return this.db.prepare("SELECT * FROM claims WHERE site = ?").all(site);
  }

  deleteClaimsForSite(site) {
    this.db.prepare("DELETE FROM claims WHERE site = ?").run(site);
  }

  deleteExpiredClaims(now = Date.now()) {
    return this.db
      .prepare("DELETE FROM claims WHERE expires_at < ?")
      .run(now).changes;
  }

  tombstone(slug, at = Date.now()) {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO tombstones (slug, deleted_at) VALUES (?, ?)",
      )
      .run(slug, at);
  }

  isSlugTaken(slug) {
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

  isLabelTaken(label, exceptSlug = null) {
    const row = this.db
      .prepare("SELECT slug FROM sites WHERE label = ?")
      .get(label);
    if (row && row.slug !== exceptSlug) return true;
    const asSlug = this.db
      .prepare("SELECT slug FROM sites WHERE slug = ?")
      .get(label);
    if (asSlug && asSlug.slug !== exceptSlug) return true;
    return false;
  }

  addPublishEvent(site, at = Date.now()) {
    this.db
      .prepare("INSERT INTO publish_events (site, at) VALUES (?, ?)")
      .run(site, at);
  }

  publishEventsSince(site, since) {
    return this.db
      .prepare(
        "SELECT at FROM publish_events WHERE site = ? AND at >= ? ORDER BY at ASC",
      )
      .all(site, since);
  }

  prunePublishEvents(before) {
    return this.db
      .prepare("DELETE FROM publish_events WHERE at < ?")
      .run(before).changes;
  }

  addActivity(site, type, meta = null, at = Date.now()) {
    this.db
      .prepare(
        "INSERT INTO activity (site, type, at, meta) VALUES (?, ?, ?, ?)",
      )
      .run(site, type, at, meta == null ? null : JSON.stringify(meta));
  }

  addLabelIsFree(label) {
    return !this.isLabelTaken(label);
  }
}

export function openStore(dataDir) {
  return Store.open(dataDir);
}
