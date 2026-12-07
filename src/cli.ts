#!/usr/bin/env node
import { parseArgs } from "node:util";
import fs from "node:fs";
import path from "node:path";

import {
  ApiError,
  apiRequest,
  describeError,
  diffSite,
  formatPublishResult,
  generateToken,
  loadClientSettings,
  openUrl,
  pruneSite,
  publishTarget,
  pullSite,
  readLink,
  saveClientSettings,
  settingsPath,
  slugFromTarget,
  tokenFilePath,
} from "./client.js";
import { startServer } from "./server.js";
import { deployToGitHubPages } from "./github-pages.js";
import { formatBytes } from "./util.js";

type CliValues = Record<string, string | boolean | undefined>;
type TableRow = Record<string, unknown>;

function str(values: CliValues, key: string): string | undefined {
  const value = values[key];
  return typeof value === "string" ? value : undefined;
}

function settingsFrom(values: CliValues) {
  return loadClientSettings({
    baseUrl: str(values, "base-url"),
    token: str(values, "token"),
  });
}

const HELP = `minisite — local here.now-compatible static sites

Usage:
  minisite init [--orbstack] [--base-url URL] [--token TOKEN]
  minisite publish [path] [options]
  minisite watch [path] [options]
  minisite deploy [path] --repo OWNER/REPO [--provider github-pages]
                  [--branch BRANCH] [--create] [--json]
  minisite diff <slug> [path]
  minisite pull <slug> [dir] [--force]
  minisite prune <slug> [--keep N] [--dry-run]
  minisite doctor
  minisite ls
  minisite get <slug>
  minisite open <slug> [--version <versionId>]
  minisite versions <slug>
  minisite rollback <slug> <versionId>
  minisite rm <slug>
  minisite claim <slug|url> --claim-token TOKEN
  minisite password <slug> <password> | --clear
  minisite gc [--force]
  minisite token
  minisite health
  minisite serve
  minisite mcp

Publish options:
  --slug SLUG          Update an existing site by canonical slug
  --label LABEL        Optional readable alias ({label}.sites.local)
  --new                Create a new site instead of updating the linked one
  --anonymous          Publish without the saved token (24h + claim URL)
  --permanent          Clear any TTL and keep the site permanent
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

Deploy options:
  --provider github-pages  Deploy provider (default)
  --repo OWNER/REPO        GitHub repository
  --branch BRANCH          Pages branch (default: gh-pages)
  --create                 Create the repository if missing
  --api-url URL            GitHub API base (GitHub Enterprise)
  GITHUB_TOKEN / GH_TOKEN  Token with repo access

Global options:
  --base-url URL       API base (default: http://127.0.0.1:8787)
  --token TOKEN        Local bearer token
  --help               Show this help

Environment:
  MINISITE_URL, MINISITE_TOKEN, MINISITE_CONFIG_DIR
`;

function parseIntOption(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number.parseInt(String(value), 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer`);
  return n;
}

function printTable(
  rows: TableRow[],
  columns: Array<{ key: string; label: string }>,
): void {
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

async function commandInit(values: CliValues): Promise<void> {
  const settings = loadClientSettings({
    baseUrl: str(values, "base-url"),
    token: str(values, "token"),
  });
  const baseUrl = values.orbstack
    ? "http://127.0.0.1:8787"
    : str(values, "base-url") || settings.baseUrl;
  const token = str(values, "token") || settings.token || generateToken();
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

function publishOptions(values: CliValues) {
  return {
    slug: str(values, "slug"),
    label: str(values, "label"),
    claimToken: str(values, "claim-token"),
    newSite: Boolean(values.new),
    permanent: Boolean(values.permanent),
    spa: Boolean(values.spa),
    coi: Boolean(values.coi),
    ttlSeconds: parseIntOption(values.ttl, "--ttl"),
    title: str(values, "title"),
    description: str(values, "description"),
    displayName: str(values, "name"),
    displayDescription: str(values, "desc"),
    overwrite: Boolean(values.overwrite),
  };
}

async function commandPublish(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const settings = settingsFrom(values);
  if (values.anonymous) settings.token = null;
  const target = positionals[1] || ".";
  const result = await publishTarget(settings, {
    ...publishOptions(values),
    target,
  });
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.siteUrl);
    console.error(formatPublishResult(result));
  }
}

async function commandDeploy(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const provider = str(values, "provider") || "github-pages";
  if (provider !== "github-pages") {
    throw new Error(`Unsupported deploy provider: ${provider}`);
  }
  const repo = str(values, "repo");
  if (!repo) throw new Error("--repo OWNER/REPO is required");
  const result = await deployToGitHubPages({
    target: positionals[1] || ".",
    repo,
    branch: str(values, "branch"),
    apiUrl: str(values, "api-url"),
    create: Boolean(values.create),
  });
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(result.siteUrl);
  console.error(`repo: ${result.repo} (${result.branch})`);
  console.error(`commit: ${result.commit}`);
  console.error(`status: ${result.status}`);
  console.error(`files: ${result.files} (${formatBytes(result.bytes)})`);
  if (result.createdRepo) console.error("created repository");
  if (result.status !== "built") {
    console.error(
      `warning: Pages build status is ${result.status}; the URL may not be live yet`,
    );
  }
  if (result.linkWarning) console.error(`warning: ${result.linkWarning}`);
}

async function commandWatch(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const settings = settingsFrom(values);
  if (values.anonymous) settings.token = null;
  const target = path.resolve(positionals[1] || ".");
  const stat = fs.statSync(target);
  const watchDir = stat.isDirectory() ? target : path.dirname(target);
  const options = publishOptions(values);
  let running = false;
  let pending = false;
  let timer: NodeJS.Timeout | null = null;
  let created = false;

  const publish = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      const result = await publishTarget(settings, {
        ...options,
        newSite: options.newSite && !created,
        target,
      });
      created = true;
      console.log(
        `${new Date().toLocaleTimeString()} ${result.siteUrl} ${result.versionId}${
          result.unchanged ? " unchanged" : ""
        }`,
      );
    } catch (error) {
      console.error(`publish failed: ${describeError(error)}`);
    } finally {
      running = false;
      if (pending) {
        pending = false;
        setTimeout(publish, 250);
      }
    }
  };

  await publish();
  const watcher = fs.watch(watchDir, { recursive: true }, (_event, filename) => {
    if (!filename) return;
    const rel = String(filename);
    if (
      rel === ".DS_Store" ||
      rel.endsWith("/.DS_Store") ||
      /(^|\/)(\.git|\.minisite|node_modules)(\/|$)/.test(rel)
    ) {
      return;
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(publish, 300);
  });
  watcher.on("error", (error: Error) =>
    console.error(`watch error: ${error.message}`),
  );
  console.log(`watching ${watchDir} (Ctrl-C to stop)`);
  await new Promise<void>(() => {});
}

async function commandDiff(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const settings = settingsFrom(values);
  const link = readLink(process.cwd());
  const slug = positionals[1] || link?.slug;
  if (!slug) throw new Error("Usage: minisite diff <slug> [path]");
  const target = positionals[2] || ".";
  const result = await diffSite(settings, slug, target);
  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  for (const [label, files] of [
    ["added", result.added],
    ["removed", result.removed],
    ["changed", result.changed],
    ["unchanged", result.unchanged],
  ]) {
    console.log(`${label}: ${files.length}`);
    for (const file of files) console.log(`  ${file}`);
  }
}

async function commandPull(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const settings = settingsFrom(values);
  const slug = positionals[1];
  if (!slug) throw new Error("Usage: minisite pull <slug> [dir]");
  const dir = positionals[2] || slug;
  const result = await pullSite(settings, slug, dir, {
    force: Boolean(values.force),
  });
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`pulled ${result.files} files into ${result.dir}`);
}

async function commandPrune(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const settings = settingsFrom(values);
  const slug = positionals[1];
  if (!slug) throw new Error("Usage: minisite prune <slug> [--keep N]");
  const keep = parseIntOption(values.keep ?? "5", "--keep") ?? 5;
  const result = await pruneSite(settings, slug, {
    keep,
    dryRun: Boolean(values["dry-run"]),
  });
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`kept: ${result.kept.length}`);
    console.log(`deleted: ${result.deleted.length}${result.dryRun ? " (dry run)" : ""}`);
    for (const versionId of result.deleted) console.log(`  ${versionId}`);
  }
}

async function commandDoctor(values: CliValues): Promise<void> {
  const settings = settingsFrom(values);
  let ok = true;
  console.log(`base url: ${settings.baseUrl}`);
  console.log(`token: ${settings.token ? "present" : "missing"}`);
  if (!settings.token) ok = false;
  try {
    const health = await apiRequest(settings, "/healthz");
    console.log(`health: ok (${health.service} ${health.version})`);
    console.log(
      `sites: ${health.sites}, disk: ${health.disk.usage}/${health.disk.quota}`,
    );
    if (health.gc) {
      console.log(
        `gc: interval=${health.gc.intervalMs}ms runs=${health.gc.runs} next=${health.gc.nextRunAt}`,
      );
      if (health.gc.lastError) {
        ok = false;
        console.log(`gc error: ${health.gc.lastError}`);
      }
    }
  } catch (error) {
    ok = false;
    console.log(`health: FAILED — ${describeError(error)}`);
  }
  try {
    const list = await apiRequest(settings, "/api/v1/publishes");
    console.log(`auth: ok (${list.publishes.length} sites)`);
  } catch (error) {
    ok = false;
    console.log(`auth: FAILED — ${describeError(error)}`);
  }
  if (!ok) process.exitCode = 1;
}

async function commandList(values: CliValues): Promise<void> {
  const settings = settingsFrom(values);
  const data: any = await apiRequest(settings, "/api/v1/publishes");
  if (values.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  printTable(
    data.publishes.map((site: any) => ({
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

async function commandGet(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const settings = settingsFrom(values);
  const slug = positionals[1];
  if (!slug) throw new Error("Usage: minisite get <slug>");
  const data: any = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}`,
  );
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
  console.log(
    `files: ${data.manifest.length} (${formatBytes(
      data.manifest.reduce((sum: number, f: any) => sum + f.size, 0),
    )})`,
  );
  if (data.displayName) console.log(`name: ${data.displayName}`);
}

async function commandOpen(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const settings = settingsFrom(values);
  const slug = positionals[1];
  if (!slug) throw new Error("Usage: minisite open <slug> [--version ID]");
  const details: any = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}`,
  );
  let url = details.siteUrl;
  if (values.version) {
    const versions: any = await apiRequest(
      settings,
      `/api/v1/publish/${encodeURIComponent(slug)}/versions`,
    );
    const version = versions.versions.find(
      (entry: any) => entry.versionId === values.version,
    );
    if (!version) throw new Error(`Version not found: ${values.version}`);
    url = version.previewUrl;
  }
  console.log(url);
  openUrl(url);
}

async function commandVersions(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const settings = settingsFrom(values);
  const slug = positionals[1];
  if (!slug) throw new Error("Usage: minisite versions <slug>");
  const data: any = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}/versions`,
  );
  if (values.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  printTable(
    data.versions.map((version: any) => ({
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

async function commandRollback(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const settings = settingsFrom(values);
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

async function commandRm(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const settings = settingsFrom(values);
  const slug = positionals[1];
  if (!slug) throw new Error("Usage: minisite rm <slug>");
  await apiRequest(settings, `/api/v1/publish/${encodeURIComponent(slug)}`, {
    method: "DELETE",
  });
  console.log(`deleted ${slug}`);
}

async function commandClaim(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const settings = settingsFrom(values);
  const target = positionals[1] || str(values, "slug");
  if (!target) throw new Error("Usage: minisite claim <slug|url> --claim-token TOKEN");
  const claimToken = str(values, "claim-token");
  if (!claimToken) throw new Error("--claim-token is required");
  const slug = slugFromTarget(target);
  if (!slug) throw new Error("Could not determine slug");
  const data: any = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}/claim`,
    { method: "POST", body: { claimToken } },
  );
  if (values.json) console.log(JSON.stringify(data, null, 2));
  else console.log(`claimed ${data.slug}: ${data.siteUrl}`);
}

async function commandPassword(
  values: CliValues,
  positionals: string[],
): Promise<void> {
  const settings = settingsFrom(values);
  const slug = positionals[1];
  if (!slug) throw new Error("Usage: minisite password <slug> <password> | --clear");
  const password = values.clear ? null : positionals[2];
  if (password === undefined) {
    throw new Error("Provide a password or pass --clear");
  }
  const data: any = await apiRequest(
    settings,
    `/api/v1/publish/${encodeURIComponent(slug)}/metadata`,
    { method: "PATCH", body: { password } },
  );
  if (values.json) console.log(JSON.stringify(data, null, 2));
  else {
    console.log(
      data.passwordProtected
        ? `password set for ${slug}`
        : `password cleared for ${slug}`,
    );
  }
}

async function commandGc(values: CliValues): Promise<void> {
  const settings = settingsFrom(values);
  const data: any = await apiRequest(settings, "/api/v1/gc", {
    method: "POST",
    body: { force: Boolean(values.force) },
  });
  console.log(JSON.stringify(data, null, 2));
}

async function commandHealth(values: CliValues): Promise<void> {
  const settings = settingsFrom(values);
  const data: any = await apiRequest(settings, "/healthz");
  console.log(JSON.stringify(data, null, 2));
}

async function commandToken(values: CliValues): Promise<void> {
  const settings = settingsFrom(values);
  if (!settings.token) throw new Error("No token configured. Run: minisite init");
  console.log(settings.token);
}

async function commandServe(values: CliValues): Promise<void> {
  const app = await startServer({
    port: parseIntOption(values.port, "--port"),
    host: str(values, "host"),
    dataDir: str(values, "data-dir"),
    publicBaseDomain: str(values, "base-domain"),
    publicScheme: str(values, "scheme"),
    publicPort: str(values, "public-port"),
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
      provider: { type: "string" },
      repo: { type: "string" },
      branch: { type: "string" },
      create: { type: "boolean" },
      "api-url": { type: "string" },
      force: { type: "boolean" },
      new: { type: "boolean" },
      anonymous: { type: "boolean" },
      permanent: { type: "boolean" },
      keep: { type: "string" },
      "dry-run": { type: "boolean" },
      clear: { type: "boolean" },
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
  const values = parsed.values as CliValues;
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
    case "watch":
      await commandWatch(values, positionals);
      return;
    case "deploy":
      await commandDeploy(values, positionals);
      return;
    case "diff":
      await commandDiff(values, positionals);
      return;
    case "pull":
      await commandPull(values, positionals);
      return;
    case "prune":
      await commandPrune(values, positionals);
      return;
    case "doctor":
      await commandDoctor(values);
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
    case "password":
      await commandPassword(values, positionals);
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
