#!/usr/bin/env node
import { parseArgs } from "node:util";
import path from "node:path";

import {
  ApiError,
  apiRequest,
  describeError,
  formatPublishResult,
  generateToken,
  loadClientSettings,
  openUrl,
  publishTarget,
  saveClientSettings,
  settingsPath,
  slugFromTarget,
  tokenFilePath,
} from "./client.js";
import { startServer } from "./server.js";
import { formatBytes } from "./util.js";

const HELP = `minisite — local here.now-compatible static sites

Usage:
  minisite init [--orbstack] [--base-url URL] [--token TOKEN]
  minisite publish [path] [options]
  minisite ls
  minisite get <slug>
  minisite open <slug> [--version <versionId>]
  minisite versions <slug>
  minisite rollback <slug> <versionId>
  minisite rm <slug>
  minisite claim <slug|url> --claim-token TOKEN
  minisite gc [--force]
  minisite token
  minisite health
  minisite serve
  minisite mcp

Publish options:
  --slug SLUG          Update an existing site by canonical slug
  --label LABEL        Optional readable alias ({label}.sites.local)
  --new                Create a new site instead of updating the linked one
  --spa                Enable SPA routing
  --coi                Enable COOP/COEP for threaded WebAssembly
  --ttl SECONDS        Expiry for authenticated sites
  --title TEXT         Viewer title (single-file / listing pages)
  --description TEXT   Viewer description
  --name TEXT          Owner-facing display name
  --desc TEXT          Owner-facing display description
  --claim-token TOKEN  Claim token for anonymous updates
  --overwrite          Skip baseVersionId conflict checking
  --json               Machine-readable output

Global options:
  --base-url URL       API base (default: http://localhost:8787)
  --token TOKEN        Local bearer token
  --help               Show this help

Environment:
  MINISITE_URL, MINISITE_TOKEN, MINISITE_CONFIG_DIR
`;

function parseIntOption(value, name) {
  if (value === undefined) return undefined;
  const n = Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer`);
  return n;
}

function printTable(rows, columns) {
  if (!rows.length) {
    console.log("No results.");
    return;
  }
  const widths = columns.map((column) =>
    Math.max(
      column.label.length,
      ...rows.map((row) => String(row[column.key] ?? "").length),
    ),
  );
  console.log(
    columns.map((column, i) => column.label.padEnd(widths[i])).join("  "),
  );
  console.log(columns.map((_, i) => "-".repeat(widths[i])).join("  "));
  for (const row of rows) {
    console.log(
      columns
        .map((column, i) => String(row[column.key] ?? "").padEnd(widths[i]))
        .join("  "),
    );
  }
}

async function commandInit(values) {
  const settings = loadClientSettings({
    baseUrl: values["base-url"],
    token: values.token,
  });
  const baseUrl = values.orbstack
    ? "http://localhost:8787"
    : values["base-url"] || settings.baseUrl;
  const token = values.token || settings.token || generateToken();
  saveClientSettings({ baseUrl, token });
  console.log(`config: ${settingsPath()}`);
  console.log(`token file: ${tokenFilePath()}`);
  console.log(`base url: ${baseUrl.replace(/\/+$/, "")}`);
  if (values.orbstack) {
    console.log("site urls: https://{slug}.sites.local (OrbStack wildcard)");
    console.log(
      "https note: export NODE_EXTRA_CA_CERTS to use the OrbStack HTTPS API from Node",
    );
  }
  console.log(`token: ${token}`);
}

async function commandPublish(values, positionals) {
  const settings = loadClientSettings(values);
  const target = positionals[1] || ".";
  const ttl = parseIntOption(values.ttl, "--ttl");
  const result = await publishTarget(settings, {
    target,
    slug: values.slug,
    label: values.label,
    claimToken: values["claim-token"],
    newSite: Boolean(values.new),
    spa: Boolean(values.spa),
    coi: Boolean(values.coi),
    ttlSeconds: ttl,
    title: values.title,
    description: values.description,
    displayName: values.name,
    displayDescription: values.desc,
    overwrite: Boolean(values.overwrite),
  });
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.siteUrl);
    console.error(formatPublishResult(result));
  }
}

async function commandList(values) {
  const settings = loadClientSettings(values);
  const data = await apiRequest(settings, "/api/v1/publishes");
  if (values.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  printTable(
    data.publishes.map((site) => ({
      slug: site.slug,
      label: site.label || "",
      status: site.status,
      version: site.currentVersionId || "",
      expires: site.expiresAt || "never",
      url: site.siteUrl,
    })),
    [
      { key: "slug", label: "SLUG" },
      { key: "label", label: "LABEL" },
      { key: "status", label: "STATUS" },
      { key: "version", label: "VERSION" },
      { key: "expires", label: "EXPIRES" },
      { key: "url", label: "URL" },
    ],
  );
}

async function commandGet(values, positionals) {
  const settings = loadClientSettings(values);
  const slug = positionals[1];
  if (!slug) throw new Error("Usage: minisite get <slug>");
  const data = await apiRequest(settings, `/api/v1/publish/${encodeURIComponent(slug)}`);
  if (values.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  console.log(`slug: ${data.slug}`);
  console.log(`url: ${data.siteUrl}`);
  if (data.primaryUrl && data.primaryUrl !== data.siteUrl) {
    console.log(`primary: ${data.primaryUrl}`);
  }
  console.log(`status: ${data.status}`);
  console.log(`current: ${data.currentVersionId || "none"}`);
  console.log(`pending: ${data.pendingVersionId || "none"}`);
  console.log(`expires: ${data.expiresAt || "never"}`);
  console.log(`files: ${data.manifest.length} (${formatBytes(data.manifest.reduce((sum, f) => sum + f.size, 0))})`);
  if (data.displayName) console.log(`name: ${data.displayName}`);
}

async function commandOpen(values, positionals) {
  const settings = loadClientSettings(values);
  const slug = positionals[1];
  if (!slug) throw new Error("Usage: minisite open <slug> [--version ID]");
  const details = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}`,
  );
  let url = details.siteUrl;
  if (values.version) {
    const versions = await apiRequest(
      settings,
      `/api/v1/publish/${encodeURIComponent(slug)}/versions`,
    );
    const version = versions.versions.find(
      (entry) => entry.versionId === values.version,
    );
    if (!version) throw new Error(`Version not found: ${values.version}`);
    url = version.previewUrl;
  }
  console.log(url);
  openUrl(url);
}

async function commandVersions(values, positionals) {
  const settings = loadClientSettings(values);
  const slug = positionals[1];
  if (!slug) throw new Error("Usage: minisite versions <slug>");
  const data = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}/versions`,
  );
  if (values.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  printTable(
    data.versions.map((version) => ({
      version: version.versionId,
      created: version.createdAt,
      files: version.fileCount,
      bytes: formatBytes(version.totalBytes),
      current: version.current ? "*" : "",
      source: version.source,
    })),
    [
      { key: "current", label: "" },
      { key: "version", label: "VERSION" },
      { key: "created", label: "CREATED" },
      { key: "files", label: "FILES" },
      { key: "bytes", label: "SIZE" },
      { key: "source", label: "SOURCE" },
    ],
  );
}

async function commandRollback(values, positionals) {
  const settings = loadClientSettings(values);
  const slug = positionals[1];
  const versionId = positionals[2] || values.version;
  if (!slug || !versionId) {
    throw new Error("Usage: minisite rollback <slug> <versionId>");
  }
  const data = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}/versions/${encodeURIComponent(
      versionId,
    )}/restore`,
    { method: "POST", body: {} },
  );
  if (values.json) console.log(JSON.stringify(data, null, 2));
  else console.log(`restored ${data.slug} to ${data.currentVersionId}`);
}

async function commandRm(values, positionals) {
  const settings = loadClientSettings(values);
  const slug = positionals[1];
  if (!slug) throw new Error("Usage: minisite rm <slug>");
  await apiRequest(settings, `/api/v1/publish/${encodeURIComponent(slug)}`, {
    method: "DELETE",
  });
  console.log(`deleted ${slug}`);
}

async function commandClaim(values, positionals) {
  const settings = loadClientSettings(values);
  const target = positionals[1] || values.slug;
  if (!target) throw new Error("Usage: minisite claim <slug|url> --claim-token TOKEN");
  const claimToken = values["claim-token"];
  if (!claimToken) throw new Error("--claim-token is required");
  const slug = slugFromTarget(target);
  const data = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}/claim`,
    { method: "POST", body: { claimToken } },
  );
  if (values.json) console.log(JSON.stringify(data, null, 2));
  else console.log(`claimed ${data.slug}: ${data.siteUrl}`);
}

async function commandGc(values) {
  const settings = loadClientSettings(values);
  const data = await apiRequest(settings, "/api/v1/gc", {
    method: "POST",
    body: { force: Boolean(values.force) },
  });
  console.log(JSON.stringify(data, null, 2));
}

async function commandHealth(values) {
  const settings = loadClientSettings(values);
  const data = await apiRequest(settings, "/healthz");
  console.log(JSON.stringify(data, null, 2));
}

async function commandToken(values) {
  const settings = loadClientSettings(values);
  if (!settings.token) throw new Error("No token configured. Run: minisite init");
  console.log(settings.token);
}

async function commandServe(values) {
  const app = await startServer({
    port: parseIntOption(values.port, "--port"),
    host: values.host,
    dataDir: values["data-dir"],
    publicBaseDomain: values["base-domain"],
    publicScheme: values.scheme,
    publicPort: values["public-port"],
  });
  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main() {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: "boolean" },
      json: { type: "boolean" },
      "base-url": { type: "string" },
      token: { type: "string" },
      slug: { type: "string" },
      label: { type: "string" },
      ttl: { type: "string" },
      title: { type: "string" },
      description: { type: "string" },
      name: { type: "string" },
      desc: { type: "string" },
      "claim-token": { type: "string" },
      version: { type: "string" },
      force: { type: "boolean" },
      new: { type: "boolean" },
      spa: { type: "boolean" },
      coi: { type: "boolean" },
      overwrite: { type: "boolean" },
      orbstack: { type: "boolean" },
      port: { type: "string" },
      host: { type: "string" },
      "data-dir": { type: "string" },
      "base-domain": { type: "string" },
      scheme: { type: "string" },
      "public-port": { type: "string" },
    },
  });
  const values = parsed.values;
  const positionals = parsed.positionals;
  const command = positionals[0] || (values.help ? "help" : "help");

  if (values.help || command === "help") {
    console.log(HELP);
    return;
  }

  switch (command) {
    case "init":
      await commandInit(values);
      return;
    case "publish":
      await commandPublish(values, positionals);
      return;
    case "ls":
      await commandList(values);
      return;
    case "get":
      await commandGet(values, positionals);
      return;
    case "open":
      await commandOpen(values, positionals);
      return;
    case "versions":
      await commandVersions(values, positionals);
      return;
    case "rollback":
      await commandRollback(values, positionals);
      return;
    case "rm":
      await commandRm(values, positionals);
      return;
    case "claim":
      await commandClaim(values, positionals);
      return;
    case "gc":
      await commandGc(values);
      return;
    case "health":
      await commandHealth(values);
      return;
    case "token":
      await commandToken(values);
      return;
    case "serve":
      await commandServe(values);
      return;
    case "mcp": {
      const { runMcp } = await import("./mcp.js");
      await runMcp();
      return;
    }
    default:
      throw new Error(`Unknown command: ${command}\n\n${HELP}`);
  }
}

main().catch((error) => {
  console.error(`error: ${describeError(error)}`);
  if (error instanceof ApiError && error.status === 401) {
    console.error("hint: run `minisite init` or pass --token");
  }
  process.exit(1);
});
