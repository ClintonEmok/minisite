import type { IncomingMessage } from "node:http";
import { publicPortSuffix } from "./config.js";
import { isUlid } from "./util.js";
import type { Config } from "./types.js";

export type HostInfo =
  | { kind: "control" }
  | { kind: "site"; slugOrLabel: string; sub: string }
  | { kind: "preview"; versionId: string; slug: string; sub: string }
  | { kind: "unknown" };

export function hostWithoutPort(host: string | string[] | undefined): string {
  if (!host) return "";
  let value = String(host).trim().toLowerCase();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end !== -1) value = value.slice(0, end + 1);
    return value;
  }
  const idx = value.lastIndexOf(":");
  if (idx !== -1 && value.indexOf(":") === idx) value = value.slice(0, idx);
  return value;
}

export function controlHosts(config: Config): Set<string> {
  return new Set([
    config.publicBaseDomain,
    "localhost",
    "127.0.0.1",
    "[::1]",
    ...(config.extraControlHosts || []),
  ]);
}

export function siteHost(config: Config, slug: string): string {
  return `${slug}.${config.publicBaseDomain}${publicPortSuffix(config)}`;
}

export function labelHost(config: Config, label: string): string {
  return `${label}.${config.publicBaseDomain}${publicPortSuffix(config)}`;
}

export function siteOrigin(config: Config, slug: string): string {
  return `${config.publicScheme}://${siteHost(config, slug)}`;
}

export function siteUrl(config: Config, slug: string): string {
  return `${siteOrigin(config, slug)}/`;
}

export function labelUrl(config: Config, label: string): string {
  return `${config.publicScheme}://${labelHost(config, label)}/`;
}

export function previewHost(config: Config, versionId: string, slug: string): string {
  return `${String(versionId).toLowerCase()}--${slug}.${
    config.publicBaseDomain
  }${publicPortSuffix(config)}`;
}

export function previewUrl(config: Config, versionId: string, slug: string): string {
  return `${config.publicScheme}://${previewHost(config, versionId, slug)}/`;
}

export function controlUrl(config: Config): string {
  return `${config.publicScheme}://${config.publicBaseDomain}${publicPortSuffix(
    config,
  )}`;
}

export function claimUrl(config: Config, token: string): string {
  return `${controlUrl(config)}/c/${token}`;
}

export function requestOrigin(req: IncomingMessage, config: Config): string {
  const forwardedHost = config.trustProxy
    ? req.headers["x-forwarded-host"]
    : null;
  const host = forwardedHost || req.headers.host || controlHosts(config).values().next().value;
  const hostname = hostWithoutPort(host);
  let proto = config.publicScheme;
  if (config.trustProxy && req.headers["x-forwarded-proto"]) {
    proto = String(req.headers["x-forwarded-proto"]).split(",")[0].trim();
  } else {
    const isPublic =
      hostname === config.publicBaseDomain ||
      hostname.endsWith(`.${config.publicBaseDomain}`);
    if (!isPublic) proto = "http";
  }
  return `${proto}://${host}`;
}

export function parseHost(host: string | undefined, config: Config): HostInfo {
  const hostname = hostWithoutPort(host);
  if (!hostname) return { kind: "unknown" };

  if (controlHosts(config).has(hostname)) return { kind: "control" };

  const suffixes = [config.publicBaseDomain, "localhost"].filter(
    (value, index, arr) => value && arr.indexOf(value) === index,
  );

  for (const suffix of suffixes) {
    if (!hostname.endsWith(`.${suffix}`)) continue;
    const sub = hostname.slice(0, -(suffix.length + 1));
    if (!sub || sub.includes(".")) continue;
    if (sub.includes("--")) {
      const [versionId, slug, ...rest] = sub.split("--");
      if (versionId && slug && rest.length === 0 && isUlid(versionId)) {
        return { kind: "preview", versionId, slug, sub };
      }
    }
    return { kind: "site", slugOrLabel: sub, sub };
  }

  return { kind: "unknown" };
}
