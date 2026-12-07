#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  apiRequest,
  describeError,
  loadClientSettings,
  publishTarget,
} from "./client.js";
import type { Settings } from "./client.js";
import { deployToGitHubPages } from "./github-pages.js";

const TOOLS = [
  {
    name: "publish_site",
    description:
      "Publish a local file or directory to minisite. Updates the linked site for this directory unless slug or new is set. Returns the live URL and version.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Local file or directory to publish" },
        slug: { type: "string", description: "Update this canonical slug" },
        label: { type: "string", description: "Optional readable alias label" },
        new: { type: "boolean", description: "Create a new site instead of updating the linked one" },
        anonymous: { type: "boolean", description: "Publish without the saved token (24h + claim URL)" },
        permanent: { type: "boolean", description: "Clear any TTL and keep the site permanent" },
        spa: { type: "boolean", description: "Enable SPA routing" },
        coi: { type: "boolean", description: "Enable COOP/COEP headers" },
        ttlSeconds: { type: "integer", description: "Expiry in seconds (authenticated sites)" },
        title: { type: "string", description: "Viewer title" },
        description: { type: "string", description: "Viewer description" },
        name: { type: "string", description: "Owner-facing display name" },
        desc: { type: "string", description: "Owner-facing display description" },
        claimToken: { type: "string", description: "Claim token for anonymous updates" },
        overwrite: { type: "boolean", description: "Skip baseVersionId conflict checking" },
      },
      required: ["path"],
    },
  },
  {
    name: "deploy_site",
    description:
      "Deploy a local file or directory to GitHub Pages. Requires GITHUB_TOKEN or GH_TOKEN with repo access. Commits to the branch, enables Pages, waits for the build, and returns the live URL.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Local file or directory to deploy" },
        repo: { type: "string", description: "GitHub repository as OWNER/REPO" },
        provider: {
          type: "string",
          enum: ["github-pages"],
          description: "Deploy provider (default github-pages)",
        },
        branch: { type: "string", description: "Pages branch (default gh-pages)" },
        create: {
          type: "boolean",
          description: "Create the GitHub repository if it does not exist",
        },
        apiUrl: {
          type: "string",
          description: "GitHub API base URL for GitHub Enterprise",
        },
      },
      required: ["path", "repo"],
    },
  },
  {
    name: "list_sites",
    description: "List local minisite sites.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_site",
    description: "Get details and the file manifest for one site.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },
  {
    name: "get_versions",
    description: "List a site's immutable versions.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },
  {
    name: "delete_site",
    description: "Delete a site and its versions.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
  },
  {
    name: "rollback_site",
    description: "Restore an earlier version as the live version.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        versionId: { type: "string" },
      },
      required: ["slug", "versionId"],
    },
  },
  {
    name: "claim_site",
    description: "Claim an anonymous site with its claim token, making it permanent.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        claimToken: { type: "string" },
      },
      required: ["slug", "claimToken"],
    },
  },
  {
    name: "set_metadata",
    description: "Update site metadata, TTL, password, label, SPA mode, or cross-origin isolation.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        ttlSeconds: { type: ["integer", "null"] },
        password: { type: ["string", "null"] },
        label: { type: ["string", "null"] },
        displayName: { type: "string" },
        displayDescription: { type: "string" },
        spaMode: { type: "boolean" },
        crossOriginIsolation: { type: "boolean" },
      },
      required: ["slug"],
    },
  },
  {
    name: "delete_version",
    description: "Permanently delete one historical version (not the live version).",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        versionId: { type: "string" },
      },
      required: ["slug", "versionId"],
    },
  },
];

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id: string | number | null | undefined, value: unknown): void {
  send({ jsonrpc: "2.0", id, result: value });
}

function rpcError(
  id: string | number | null | undefined,
  code: number,
  message: string,
  data: unknown = undefined,
): void {
  send({
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  });
}

async function callTool(
  name: string,
  args: Record<string, any>,
  settings: Settings,
): Promise<unknown> {
  switch (name) {
    case "publish_site": {
      if (!args.path) throw new Error("path is required");
      const effectiveSettings = args.anonymous
        ? { ...settings, token: null }
        : settings;
      return publishTarget(effectiveSettings, {
        target: args.path,
        slug: args.slug,
        label: args.label,
        claimToken: args.claimToken,
        newSite: Boolean(args.new),
        permanent: Boolean(args.permanent),
        spa: Boolean(args.spa),
        coi: Boolean(args.coi),
        ttlSeconds: args.ttlSeconds,
        title: args.title,
        description: args.description,
        displayName: args.name,
        displayDescription: args.desc,
        overwrite: Boolean(args.overwrite),
      });
    }
    case "deploy_site": {
      if (!args.path) throw new Error("path is required");
      if (!args.repo) throw new Error("repo is required");
      const provider = args.provider || "github-pages";
      if (provider !== "github-pages") {
        throw new Error(`Unsupported deploy provider: ${provider}`);
      }
      return deployToGitHubPages({
        target: args.path,
        repo: args.repo,
        branch: args.branch,
        apiUrl: args.apiUrl,
        create: Boolean(args.create),
      });
    }
    case "list_sites":
      return apiRequest(settings, "/api/v1/publishes");
    case "get_site":
      if (!args.slug) throw new Error("slug is required");
      return apiRequest(
        settings,
        `/api/v1/publish/${encodeURIComponent(args.slug)}`,
      );
    case "get_versions":
      if (!args.slug) throw new Error("slug is required");
      return apiRequest(
        settings,
        `/api/v1/publish/${encodeURIComponent(args.slug)}/versions`,
      );
    case "delete_site":
      if (!args.slug) throw new Error("slug is required");
      await apiRequest(
        settings,
        `/api/v1/publish/${encodeURIComponent(args.slug)}`,
        { method: "DELETE" },
      );
      return { success: true, slug: args.slug };
    case "rollback_site":
      if (!args.slug || !args.versionId) {
        throw new Error("slug and versionId are required");
      }
      return apiRequest(
        settings,
        `/api/v1/publish/${encodeURIComponent(args.slug)}/versions/${encodeURIComponent(
          args.versionId,
        )}/restore`,
        { method: "POST", body: {} },
      );
    case "claim_site":
      if (!args.slug || !args.claimToken) {
        throw new Error("slug and claimToken are required");
      }
      return apiRequest(
        settings,
        `/api/v1/publish/${encodeURIComponent(args.slug)}/claim`,
        { method: "POST", body: { claimToken: args.claimToken } },
      );
    case "set_metadata": {
      if (!args.slug) throw new Error("slug is required");
      const body = {};
      for (const key of [
        "ttlSeconds",
        "password",
        "label",
        "displayName",
        "displayDescription",
        "spaMode",
        "crossOriginIsolation",
      ]) {
        if (Object.prototype.hasOwnProperty.call(args, key))
          (body as Record<string, unknown>)[key] = args[key];
      }
      return apiRequest(
        settings,
        `/api/v1/publish/${encodeURIComponent(args.slug)}/metadata`,
        { method: "PATCH", body },
      );
    }
    case "delete_version":
      if (!args.slug || !args.versionId) {
        throw new Error("slug and versionId are required");
      }
      return apiRequest(
        settings,
        `/api/v1/publish/${encodeURIComponent(args.slug)}/versions/${encodeURIComponent(
          args.versionId,
        )}`,
        { method: "DELETE" },
      );
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function runMcp() {
  const settings = loadClientSettings();
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
    terminal: false,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let message: any;
    try {
      message = JSON.parse(trimmed);
    } catch {
      rpcError(null, -32700, "Parse error");
      continue;
    }
    const { id, method, params } = message;
    if (method === undefined) continue;

    if (method === "initialize") {
      result(id, {
        protocolVersion: params?.protocolVersion || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "minisite", version: "1.0.0" },
      });
      continue;
    }
    if (method === "notifications/initialized") continue;
    if (method === "ping") {
      result(id, {});
      continue;
    }
    if (method === "tools/list") {
      result(id, { tools: TOOLS });
      continue;
    }
    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments || {};
      try {
        const value = await callTool(name, args, settings);
        result(id, {
          content: [
            {
              type: "text",
              text: JSON.stringify(value, null, 2),
            },
          ],
        });
      } catch (error) {
        result(id, {
          content: [{ type: "text", text: `error: ${describeError(error)}` }],
          isError: true,
        });
      }
      continue;
    }
    if (method === "shutdown") {
      result(id, null);
      continue;
    }
    if (method === "exit") {
      process.exit(0);
    }
    if (id !== undefined) rpcError(id, -32601, `Method not found: ${method}`);
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runMcp().catch((error) => {
    console.error(`[minisite-mcp] ${error.message}`);
    process.exit(1);
  });
}
