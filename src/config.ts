import os from "node:os";
import path from "node:path";
import type { Config, ConfigOverrides } from "./types.js";

const bool = (value: unknown, fallback: boolean): boolean => {
  if (value === undefined || value === null || value === "") return fallback;
  return !["0", "false", "no", "off"].includes(String(value).toLowerCase());
};

const int = (value: unknown, fallback: number): number => {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) ? n : fallback;
};

export function loadConfig(overrides: ConfigOverrides = {}): Config {
  const dataDir =
    overrides.dataDir ||
    process.env.DATA_DIR ||
    path.join(os.homedir(), ".minisite");

  const publicBaseDomain =
    overrides.publicBaseDomain ||
    process.env.PUBLIC_BASE_DOMAIN ||
    "localhost";

  const publicScheme =
    overrides.publicScheme || process.env.PUBLIC_SCHEME || "http";

  const publicPortRaw =
    overrides.publicPort !== undefined
      ? overrides.publicPort
      : process.env.PUBLIC_PORT !== undefined
        ? process.env.PUBLIC_PORT
        : "8787";

  const publicPort =
    publicPortRaw === "" || publicPortRaw === null
      ? null
      : int(publicPortRaw, 8787);

  const extraControlHosts = String(
    overrides.extraControlHosts || process.env.EXTRA_CONTROL_HOSTS || "",
  )
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  return {
    host: overrides.host || process.env.HOST || "127.0.0.1",
    port: int(overrides.port ?? process.env.PORT, 8787),
    dataDir,
    publicScheme,
    publicBaseDomain: publicBaseDomain.toLowerCase(),
    publicPort,
    extraControlHosts,
    trustProxy: bool(overrides.trustProxy ?? process.env.TRUST_PROXY, false),
    token:
      overrides.token ||
      process.env.MINISITE_TOKEN ||
      process.env.TOKEN ||
      null,
    tokenFile:
      overrides.tokenFile ||
      process.env.TOKEN_FILE ||
      path.join(dataDir, "token"),
    allowAnonymous: bool(
      overrides.allowAnonymous ?? process.env.ALLOW_ANONYMOUS,
      true,
    ),
    anonymousTtlSeconds: int(
      overrides.anonymousTtlSeconds ?? process.env.ANONYMOUS_TTL_SECONDS,
      86400,
    ),
    defaultTtlSeconds: int(
      overrides.defaultTtlSeconds ?? process.env.DEFAULT_TTL_SECONDS,
      0,
    ),
    maxFiles: int(overrides.maxFiles ?? process.env.MAX_FILES, 2500),
    maxVersionBytes: int(
      overrides.maxVersionBytes ?? process.env.MAX_VERSION_BYTES,
      10 * 1024 * 1024 * 1024,
    ),
    maxFileBytesAnon: int(
      overrides.maxFileBytesAnon ?? process.env.MAX_FILE_BYTES_ANON,
      250 * 1024 * 1024,
    ),
    maxFileBytesAuth: int(
      overrides.maxFileBytesAuth ?? process.env.MAX_FILE_BYTES_AUTH,
      5 * 1024 * 1024 * 1024,
    ),
    versionsPerHour: int(
      overrides.versionsPerHour ?? process.env.VERSIONS_PER_HOUR,
      60,
    ),
    diskQuotaBytes: int(
      overrides.diskQuotaBytes ?? process.env.DISK_QUOTA_BYTES,
      10 * 1024 * 1024 * 1024,
    ),
    pendingTtlMs:
      int(overrides.pendingTtlMs ?? process.env.PENDING_TTL_MS, 24 * 3600_000),
    expiredGraceMs:
      int(overrides.expiredGraceMs ?? process.env.EXPIRED_GRACE_MS, 3600_000),
    tombstoneMs:
      int(
        overrides.tombstoneMs ?? process.env.TOMBSTONE_MS,
        30 * 24 * 3600_000,
      ),
    blobGraceMs:
      int(overrides.blobGraceMs ?? process.env.BLOB_GRACE_MS, 3600_000),
    uploadTtlMs:
      int(overrides.uploadTtlMs ?? process.env.UPLOAD_TTL_MS, 3600_000),
    gcIntervalMs: int(
      overrides.gcIntervalMs ?? process.env.GC_INTERVAL_MS,
      3600_000,
    ),
    finalizeLockMs: int(
      overrides.finalizeLockMs ?? process.env.FINALIZE_LOCK_MS,
      300_000,
    ),
    finalizeDelayMs: int(
      overrides.finalizeDelayMs ?? process.env.FINALIZE_DELAY_MS,
      0,
    ),
    logLevel: overrides.logLevel || process.env.LOG_LEVEL || "info",
    version: "1.0.0",
  };
}

export function publicPortSuffix(config: Config): string {
  return config.publicPort ? `:${config.publicPort}` : "";
}

export function controlOrigin(config: Config): string {
  return `${config.publicScheme}://${config.publicBaseDomain}${publicPortSuffix(config)}`;
}
