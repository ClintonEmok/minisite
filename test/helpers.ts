import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.js";
import type { App } from "../src/server.js";
import { collectFiles } from "../src/client.js";
import type { CollectedFiles, UploadTarget } from "../src/client.js";
import type { ConfigOverrides, ManifestFile } from "../src/types.js";

export const TOKEN = "test-token-0123456789";

export interface TestApp extends App {
  port: number;
  dataDir: string;
  stop: () => Promise<void>;
}

export async function startTestApp(
  overrides: ConfigOverrides = {},
): Promise<TestApp> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "minisite-test-"));
  const app = createApp({
    dataDir,
    token: TOKEN,
    host: "127.0.0.1",
    port: 0,
    publicScheme: "http",
    publicBaseDomain: "localhost",
    publicPort: 0,
    gcIntervalMs: 0,
    ...overrides,
  });
  await new Promise<void>((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", () => {
      app.server.off("error", reject);
      resolve();
    });
  });
  const address = app.server.address();
  if (typeof address !== "object" || !address) {
    throw new Error("Test server did not bind");
  }
  const port = address.port;
  app.config.publicPort = port;
  return {
    ...app,
    port,
    dataDir,
    async stop() {
      await new Promise<void>((resolve) => app.server.close(() => resolve()));
      app.store.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export interface RequestOptions {
  method?: string;
  path?: string;
  host?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

export interface TestResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: string;
}

export function request(
  port: number,
  {
    method = "GET",
    path: requestPath = "/",
    host = `localhost:${port}`,
    headers = {},
    body,
  }: RequestOptions = {},
): Promise<TestResponse> {
  return new Promise<TestResponse>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers: { host, ...headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export interface JsonResponse extends TestResponse {
  json: any;
}

export interface JsonRequestOptions {
  method?: string;
  path?: string;
  host?: string;
  headers?: Record<string, string>;
  body?: unknown;
  token?: string | null;
}

export async function jsonRequest(
  port: number,
  options: JsonRequestOptions = {},
): Promise<JsonResponse> {
  const headers: Record<string, string> = { ...(options.headers || {}) };
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const { token: _token, ...requestOptions } = options;
  const res = await request(port, { ...requestOptions, headers, body });
  let json: any = null;
  try {
    json = JSON.parse(res.text);
  } catch {
    json = null;
  }
  return { ...res, json };
}

export function makeFiles(
  dir: string,
  files: Record<string, string | Buffer>,
): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

export async function uploadTarget(
  port: number,
  target: UploadTarget,
  filePath: string,
): Promise<{ status: number; text: string }> {
  const url = new URL(target.url);
  const body = fs.readFileSync(filePath);
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "PUT",
        path: `${url.pathname}${url.search}`,
        headers: {
          host: url.host,
          "content-type": target.headers?.["Content-Type"] || "application/octet-stream",
          "content-length": body.length,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

export interface PublishDirOptions {
  token?: string | null;
  label?: string;
  ttlSeconds?: number;
  spaMode?: boolean;
  coi?: boolean;
  viewer?: Record<string, string>;
  displayName?: string;
  claimToken?: string;
  baseVersionId?: string;
  slug?: string;
  skipUploads?: boolean;
}

export interface PublishDirResult {
  create: JsonResponse;
  final?: JsonResponse;
  uploadError?: { status: number; text: string };
  collected: CollectedFiles;
}

export async function publishDir(
  app: TestApp,
  dir: string,
  {
    token = TOKEN,
    label,
    ttlSeconds,
    spaMode,
    coi,
    viewer,
    displayName,
    claimToken,
    baseVersionId,
    slug,
    skipUploads = false,
  }: PublishDirOptions = {},
): Promise<PublishDirResult> {
  const collected = await collectFiles(dir);
  const body: Record<string, any> = {
    files: collected.files.map((file) => ({
      path: file.path,
      size: file.size,
      contentType: file.contentType,
      hash: file.hash,
    })),
  };
  if (label) body.label = label;
  if (ttlSeconds !== undefined) body.ttlSeconds = ttlSeconds;
  if (spaMode) body.spaMode = true;
  if (coi) body.crossOriginIsolation = true;
  if (viewer) body.viewer = viewer;
  if (displayName) body.displayName = displayName;
  if (claimToken) body.claimToken = claimToken;
  if (baseVersionId) body.baseVersionId = baseVersionId;
  const create = await jsonRequest(app.port, {
    method: slug ? "PUT" : "POST",
    path: slug
      ? `/api/v1/publish/${encodeURIComponent(slug)}`
      : "/api/v1/publish",
    body,
    token: token || null,
  });
  if (create.status !== 200) return { create, collected };
  if (!skipUploads) {
    const fileMap = new Map(collected.files.map((file) => [file.path, file]));
    for (const target of create.json.upload.uploads) {
      const file = fileMap.get(target.path);
      if (!file) return { create, uploadError: { status: 404, text: "missing" }, collected };
      const uploaded = await uploadTarget(app.port, target, file.abs);
      if (uploaded.status !== 200) {
        return { create, uploadError: uploaded, collected };
      }
    }
  }
  const final = await jsonRequest(app.port, {
    method: "POST",
    path: `/api/v1/publish/${encodeURIComponent(create.json.slug)}/finalize`,
    body: { versionId: create.json.upload.versionId },
    token: token || null,
  });
  return { create, final, collected };
}

export function hostFor(slug: string, port: number): string {
  return `${slug}.localhost:${port}`;
}

export function previewHostFor(
  versionId: string,
  slug: string,
  port: number,
): string {
  return `${versionId.toLowerCase()}--${slug}.localhost:${port}`;
}
