import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.js";
import { collectFiles } from "../src/client.js";

export const TOKEN = "test-token-0123456789";

export async function startTestApp(overrides = {}) {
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
  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(0, "127.0.0.1", () => {
      app.server.off("error", reject);
      resolve();
    });
  });
  const port = app.server.address().port;
  app.config.publicPort = port;
  return {
    ...app,
    port,
    dataDir,
    async stop() {
      await new Promise((resolve) => app.server.close(resolve));
      app.store.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export function request(
  port,
  {
    method = "GET",
    path: requestPath = "/",
    host = `localhost:${port}`,
    headers = {},
    body,
  } = {},
) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        headers: { host, ...headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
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

export async function jsonRequest(port, options = {}) {
  const headers = { ...(options.headers || {}) };
  let body;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const res = await request(port, { ...options, headers, body });
  let json = null;
  try {
    json = JSON.parse(res.text);
  } catch {
    json = null;
  }
  return { ...res, json };
}

export function makeFiles(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
}

export async function uploadTarget(port, target, filePath) {
  const url = new URL(target.url);
  const body = fs.readFileSync(filePath);
  return new Promise((resolve, reject) => {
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
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

export async function publishDir(
  app,
  dir,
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
  } = {},
) {
  const collected = await collectFiles(dir);
  const body = {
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

export function hostFor(slug, port) {
  return `${slug}.localhost:${port}`;
}

export function previewHostFor(versionId, slug, port) {
  return `${versionId.toLowerCase()}--${slug}.localhost:${port}`;
}
