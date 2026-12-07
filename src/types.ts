export type Ownership = "anonymous" | "personal";
export type AccessMode = "anyone_with_link" | "password";
export type VersionStatus = "pending" | "live" | "historical" | "replaced";
export type TtlAction = "preserve" | "set" | "clear";

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  publicScheme: string;
  publicBaseDomain: string;
  publicPort: number | null;
  extraControlHosts: string[];
  trustProxy: boolean;
  token: string | null;
  tokenFile: string;
  allowAnonymous: boolean;
  anonymousTtlSeconds: number;
  defaultTtlSeconds: number;
  maxFiles: number;
  maxVersionBytes: number;
  maxFileBytesAnon: number;
  maxFileBytesAuth: number;
  versionsPerHour: number;
  diskQuotaBytes: number;
  pendingTtlMs: number;
  expiredGraceMs: number;
  tombstoneMs: number;
  blobGraceMs: number;
  uploadTtlMs: number;
  gcIntervalMs: number;
  finalizeLockMs: number;
  finalizeDelayMs: number;
  logLevel: string;
  version: string;
}

export interface ConfigOverrides {
  host?: string;
  port?: number | string;
  dataDir?: string;
  publicScheme?: string;
  publicBaseDomain?: string;
  publicPort?: number | string | null;
  extraControlHosts?: string | string[];
  trustProxy?: boolean | string;
  token?: string | null;
  tokenFile?: string;
  allowAnonymous?: boolean | string;
  anonymousTtlSeconds?: number | string;
  defaultTtlSeconds?: number | string;
  maxFiles?: number | string;
  maxVersionBytes?: number | string;
  maxFileBytesAnon?: number | string;
  maxFileBytesAuth?: number | string;
  versionsPerHour?: number | string;
  diskQuotaBytes?: number | string;
  pendingTtlMs?: number | string;
  expiredGraceMs?: number | string;
  tombstoneMs?: number | string;
  blobGraceMs?: number | string;
  uploadTtlMs?: number | string;
  gcIntervalMs?: number | string;
  finalizeLockMs?: number | string;
  finalizeDelayMs?: number | string;
  logLevel?: string;
}

export interface SiteRow {
  slug: string;
  label: string | null;
  ownership: Ownership;
  current_version: string | null;
  pending_version: string | null;
  display_name: string | null;
  display_description: string | null;
  access_mode: AccessMode;
  password_hash: string | null;
  password_salt: string | null;
  expires_at: number | null;
  claimed_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface NewSite {
  slug: string;
  label?: string | null;
  ownership: Ownership;
  current_version?: string | null;
  pending_version?: string | null;
  display_name?: string | null;
  display_description?: string | null;
  expires_at?: number | null;
  claimed_at?: number | null;
  created_at: number;
  updated_at: number;
}

export interface VersionRow {
  id: string;
  site: string;
  seq: number;
  created_at: number;
  finalized_at: number | null;
  source: string;
  client: string | null;
  manifest_digest: string;
  file_count: number;
  total_bytes: number;
  viewer_json: string | null;
  spa_mode: number;
  cross_origin_isolation: number;
  ttl_action: TtlAction;
  ttl_seconds: number | null;
  base_version_id: string | null;
  status: VersionStatus;
}

export interface NewVersion {
  id: string;
  site: string;
  seq: number;
  created_at: number;
  finalized_at?: number | null;
  source?: string;
  client?: string | null;
  manifest_digest?: string;
  file_count?: number;
  total_bytes?: number;
  viewer_json?: string | null;
  spa_mode?: boolean | number;
  cross_origin_isolation?: boolean | number;
  ttl_action?: TtlAction;
  ttl_seconds?: number | null;
  base_version_id?: string | null;
  status?: VersionStatus;
}

export interface VersionFileRow {
  path: string;
  hash: string;
  size: number;
  content_type: string;
}

export interface VersionFileInput {
  path: string;
  hash: string;
  size: number;
  content_type?: string;
  contentType?: string;
  version_id?: string;
}

export interface UploadRow {
  id: string;
  version_id: string;
  path: string;
  expected_hash: string | null;
  expected_size: number;
  content_type: string;
  expires_at: number;
  received_at: number | null;
  bytes: number | null;
  actual_hash: string | null;
}

export interface NewUpload {
  id: string;
  version_id: string;
  path: string;
  expected_hash?: string | null;
  expected_size: number;
  content_type: string;
  expires_at: number;
  received_at?: number | null;
  bytes?: number | null;
  actual_hash?: string | null;
}

export interface ClaimRow {
  token_hash: string;
  site: string;
  created_at: number;
  expires_at: number;
}

export interface BlobRow {
  hash: string;
  size: number;
  created_at: number;
}

export interface Viewer {
  title?: string;
  description?: string;
  ogImagePath?: string;
}

export interface PublishStatus {
  requestAuth: "api_key" | "session" | "claim_token" | "none";
  ownership: Ownership;
  accountId: string | null;
  persistence: "permanent" | "expiring";
  expiresAt: string | null;
  state: "pending" | "live";
}

export interface ManifestFile {
  path: string;
  hash: string | null;
  size: number;
  contentType: string;
}

export interface FinalizedManifestFile extends ManifestFile {
  hash: string;
}

export interface GcResult {
  success: boolean;
  expiredSites: number;
  pendingVersions: number;
  expiredClaims: number;
  blobs: number;
  tombstones: number;
  events: number;
  tempFiles: number;
}

export interface GcState {
  intervalMs: number;
  runs: number;
  lastRunAt: number | null;
  nextRunAt: number | null;
  lastResult: GcResult | null;
  lastError: string | null;
}

export interface ApiErrorBody {
  error?: string;
  code?: string;
  message?: string;
  details?: unknown;
  retry_after?: number;
}
