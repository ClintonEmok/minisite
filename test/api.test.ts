import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  hostFor,
  jsonRequest,
  makeFiles,
  previewHostFor,
  publishDir,
  request,
  startTestApp,
  TOKEN,
} from "./helpers.js";
import { objectPath } from "../src/util.js";
import { collectFiles } from "../src/client.js";

function tmpSite(files: Record<string, string | Buffer>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minisite-site-"));
  makeFiles(dir, files);
  return dir;
}

test("health reports GC state", async (t) => {
  const app = await startTestApp({ gcIntervalMs: 0 });
  t.after(() => app.stop());
  const health = await request(app.port, {
    host: `localhost:${app.port}`,
    path: "/healthz",
  });
  assert.equal(health.status, 200);
  const body = JSON.parse(health.text);
  assert.equal(body.gc.intervalMs, 0);
  assert.equal(body.gc.runs, 0);
  assert.equal(body.gc.lastRunAt, null);
});

test("publish, serve, label, preview, versions and rollback", async (t) => {
  const app = await startTestApp();
  t.after(() => app.stop());
  const dir = tmpSite({
    "index.html": "<!doctype html><title>One</title><h1>one</h1>",
    "assets/app.js": "console.log(1);",
    "404.html": "<h1>custom missing</h1>",
    "docs/index.html": "<h1>docs</h1>",
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const first = await publishDir(app, dir, { label: "demo" });
  assert.equal(first.create.status, 200, first.create.text);
  assert.equal(first.final!.status, 200, first.final!.text);
  const slug = first.final!.json.slug;
  const version1 = first.final!.json.currentVersionId;
  assert.match(slug, /^[a-z]+-[a-z]+-[a-z0-9]{4}$/);
  assert.equal(first.final!.json.siteUrl, `http://${slug}.localhost:${app.port}/`);
  assert.equal(first.final!.json.primaryUrl, `http://demo.localhost:${app.port}/`);

  const home = await request(app.port, { host: hostFor(slug, app.port) });
  assert.equal(home.status, 200);
  assert.match(home.text, /one/);

  const labelHome = await request(app.port, {
    host: `demo.localhost:${app.port}`,
  });
  assert.equal(labelHome.status, 200);
  assert.match(labelHome.text, /one/);

  const preview = await request(app.port, {
    host: previewHostFor(version1, slug, app.port),
  });
  assert.equal(preview.status, 200);
  assert.match(preview.text, /one/);

  const missing = await request(app.port, {
    host: hostFor(slug, app.port),
    path: "/nope",
  });
  assert.equal(missing.status, 404);
  assert.match(missing.text, /custom missing/);

  const asset = await request(app.port, {
    host: hostFor(slug, app.port),
    path: "/assets/app.js",
  });
  assert.equal(asset.status, 200);
  assert.match(String(asset.headers["content-type"]), /javascript/);
  const etag = asset.headers.etag;
  assert.ok(etag);

  const cached = await request(app.port, {
    host: hostFor(slug, app.port),
    path: "/assets/app.js",
    headers: { "if-none-match": etag },
  });
  assert.equal(cached.status, 304);

  const ranged = await request(app.port, {
    host: hostFor(slug, app.port),
    path: "/assets/app.js",
    headers: { range: "bytes=0-3" },
  });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.text, "cons");

  const list = await jsonRequest(app.port, {
    path: "/api/v1/publishes",
    token: TOKEN,
  });
  assert.equal(list.status, 200);
  assert.equal(list.json.publishes.length, 1);

  const details = await jsonRequest(app.port, {
    path: `/api/v1/publish/${slug}`,
    token: TOKEN,
  });
  assert.equal(details.status, 200);
  assert.equal(details.json.currentVersionId, version1);
  assert.equal(details.json.displayName, null);

  const files = await jsonRequest(app.port, {
    path: `/api/v1/publish/${slug}/files`,
    token: TOKEN,
  });
  assert.equal(files.status, 200);
  assert.ok(files.json.files.some((file: { path: string }) => file.path === "index.html"));
  const file = await request(app.port, {
    host: `localhost:${app.port}`,
    path: `/api/v1/publish/${slug}/files/index.html`,
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(file.status, 200);
  assert.match(file.text, /one/);

  const unchanged = await publishDir(app, dir, { slug });
  assert.equal(unchanged.final!.status, 200, unchanged.final!.text);
  assert.equal(unchanged.final!.json.unchanged, true);
  assert.equal(unchanged.final!.json.currentVersionId, version1);

  makeFiles(dir, { "index.html": "<!doctype html><title>Two</title><h1>two</h1>" });
  const second = await publishDir(app, dir, { slug });
  assert.equal(second.final!.status, 200, second.final!.text);
  const version2 = second.final!.json.currentVersionId;
  assert.notEqual(version2, version1);
  const live2 = await request(app.port, { host: hostFor(slug, app.port) });
  assert.match(live2.text, /two/);

  const versions = await jsonRequest(app.port, {
    path: `/api/v1/publish/${slug}/versions`,
    token: TOKEN,
  });
  assert.equal(versions.status, 200);
  assert.equal(versions.json.versions.length, 2);
  assert.equal(versions.json.versions[0].current, true);

  const oldPreview = await request(app.port, {
    host: previewHostFor(version1, slug, app.port),
  });
  assert.ok(oldPreview.text.includes("one"));

  const restore = await jsonRequest(app.port, {
    path: `/api/v1/publish/${slug}/versions/${version1}/restore`,
    method: "POST",
    body: {},
    token: TOKEN,
  });
  assert.equal(restore.status, 200, restore.text);
  assert.equal(restore.json.currentVersionId, version1);
  const restored = await request(app.port, { host: hostFor(slug, app.port) });
  assert.match(restored.text, /one/);
});

test("version conflicts, pending replacement and replay", async (t) => {
  const app = await startTestApp();
  t.after(() => app.stop());
  const dir = tmpSite({ "index.html": "<h1>v1</h1>" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const v1 = await publishDir(app, dir);
  const slug = v1.final!.json.slug;
  const version1 = v1.final!.json.currentVersionId;
  makeFiles(dir, { "index.html": "<h1>v2</h1>" });
  const v2 = await publishDir(app, dir, { slug });
  const version2 = v2.final!.json.currentVersionId;

  const conflict = await publishDir(app, dir, {
    slug,
    baseVersionId: version1,
  });
  assert.equal(conflict.create.status, 409);
  assert.equal(conflict.create.json.code, "version_conflict");
  assert.equal(conflict.create.json.details.currentVersionId, version2);

  // Stage an update, do not finalize it.
  const collected = await collectFiles(dir);
  const stagedBody = {
    files: collected.files.map((file) => ({
      path: file.path,
      size: file.size,
      contentType: file.contentType,
      hash: file.hash,
    })),
    baseVersionId: version2,
  };
  makeFiles(dir, { "index.html": "<h1>v3</h1>" });
  const staged = await jsonRequest(app.port, {
    method: "PUT",
    path: `/api/v1/publish/${slug}`,
    body: stagedBody,
    token: TOKEN,
  });
  assert.equal(staged.status, 200, staged.text);
  makeFiles(dir, { "index.html": "<h1>v4</h1>" });
  const replaced = await publishDir(app, dir, { slug });
  assert.equal(replaced.final!.status, 200, replaced.final!.text);

  const oldFinalize = await jsonRequest(app.port, {
    method: "POST",
    path: `/api/v1/publish/${slug}/finalize`,
    body: { versionId: staged.json.upload.versionId },
    token: TOKEN,
  });
  assert.equal(oldFinalize.status, 409);
  assert.equal(oldFinalize.json.code, "conflict");

  const replay = await jsonRequest(app.port, {
    method: "POST",
    path: `/api/v1/publish/${slug}/finalize`,
    body: { versionId: replaced.final!.json.currentVersionId },
    token: TOKEN,
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.replayed, true);
});

test("concurrent finalize returns finalize_in_flight", async (t) => {
  const app = await startTestApp({ finalizeDelayMs: 80 });
  t.after(() => app.stop());
  const dir = tmpSite({ "index.html": "<h1>lock</h1>" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pending = await publishDir(app, dir, { skipUploads: true });
  const { uploadTarget } = await import("./helpers.js");
  const target = pending.create.json.upload.uploads[0];
  await uploadTarget(app.port, target, path.join(dir, "index.html"));
  const body = { versionId: pending.create.json.upload.versionId };
  const finalizePath = `/api/v1/publish/${pending.create.json.slug}/finalize`;
  const [a, b] = await Promise.all([
    jsonRequest(app.port, {
      method: "POST",
      path: finalizePath,
      body,
      token: TOKEN,
    }),
    jsonRequest(app.port, {
      method: "POST",
      path: finalizePath,
      body,
      token: TOKEN,
    }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const conflict = a.status === 409 ? a : b;
  assert.equal(conflict.json.code, "finalize_in_flight");
  assert.equal(conflict.json.retry_after, 1);
});

test("missing files, upload refresh and signature checks", async (t) => {
  const app = await startTestApp();
  t.after(() => app.stop());
  const dir = tmpSite({ "index.html": "<h1>upload later</h1>" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const pending = await publishDir(app, dir, { skipUploads: true });
  assert.equal(pending.create.status, 200);
  const slug = pending.create.json.slug;
  const missing = await jsonRequest(app.port, {
    method: "POST",
    path: `/api/v1/publish/${slug}/finalize`,
    body: { versionId: pending.create.json.upload.versionId },
    token: TOKEN,
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.code, "missing_files");
  assert.deepEqual(missing.json.details.missingFiles, ["index.html"]);

  const refreshed = await jsonRequest(app.port, {
    method: "POST",
    path: `/api/v1/publish/${slug}/uploads/refresh`,
    body: {},
    token: TOKEN,
  });
  assert.equal(refreshed.status, 200);
  const target = refreshed.json.upload.uploads[0];
  assert.ok(target);
  const local = path.join(dir, "index.html");
  const { uploadTarget } = await import("./helpers.js");
  const good = await uploadTarget(app.port, target, local);
  assert.equal(good.status, 200, good.text);

  const tampered = await jsonRequest(app.port, {
    method: "POST",
    path: `/api/v1/publish/${slug}/finalize`,
    body: { versionId: pending.create.json.upload.versionId },
    token: TOKEN,
  });
  assert.equal(tampered.status, 200, tampered.text);

  const freshDir = tmpSite({ "index.html": "<h1>bad</h1>" });
  t.after(() => fs.rmSync(freshDir, { recursive: true, force: true }));
  const bad = await publishDir(app, freshDir, { skipUploads: true });
  const badTarget = bad.create.json.upload.uploads[0];
  const badUrl = new URL(badTarget.url);
  badUrl.searchParams.set("sig", "nope");
  const badUpload = await request(app.port, {
    method: "PUT",
    path: `${badUrl.pathname}${badUrl.search}`,
    headers: { "content-type": "text/plain" },
    body: "x",
  });
  assert.equal(badUpload.status, 403);
});

test("anonymous publishing and claim", async (t) => {
  const app = await startTestApp();
  t.after(() => app.stop());
  const dir = tmpSite({ "index.html": "<h1>anon</h1>" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const anon = await publishDir(app, dir, { token: null });
  assert.equal(anon.create.status, 200, anon.create.text);
  assert.equal(anon.create.json.anonymous, true);
  assert.ok(anon.create.json.claimToken);
  assert.match(anon.create.json.claimUrl, /\/c\//);
  const slug = anon.create.json.slug;
  const claimToken = anon.create.json.claimToken;

  const home = await request(app.port, { host: hostFor(slug, app.port) });
  assert.equal(home.status, 200);
  const noAuth = await jsonRequest(app.port, {
    path: `/api/v1/publish/${slug}`,
  });
  assert.equal(noAuth.status, 401);

  makeFiles(dir, { "index.html": "<h1>anon 2</h1>" });
  const noToken = await publishDir(app, dir, { slug: slug, token: null });
  assert.equal(noToken.create.status, 401);

  const withToken = await publishDir(app, dir, {
    slug,
    token: null,
    claimToken,
  });
  assert.equal(withToken.final!.status, 200, withToken.final!.text);

  const claim = await jsonRequest(app.port, {
    method: "POST",
    path: `/api/v1/publish/${slug}/claim`,
    body: { claimToken },
    token: TOKEN,
  });
  assert.equal(claim.status, 200, claim.text);
  assert.equal(claim.json.alreadyOwned, false);
  const again = await jsonRequest(app.port, {
    method: "POST",
    path: `/api/v1/publish/${slug}/claim`,
    body: { claimToken },
    token: TOKEN,
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.alreadyOwned, true);

  const details = await jsonRequest(app.port, {
    path: `/api/v1/publish/${slug}`,
    token: TOKEN,
  });
  assert.equal(details.status, 200);
  assert.equal(details.json.ownership, "personal");
  assert.equal(details.json.expiresAt, null);
});

test("default TTL applies to authenticated creates", async (t) => {
  const app = await startTestApp({ defaultTtlSeconds: 3600 });
  t.after(() => app.stop());
  const dir = tmpSite({ "index.html": "<h1>default ttl</h1>" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pub = await publishDir(app, dir);
  assert.equal(pub.final!.status, 200, pub.final!.text);
  const details = await jsonRequest(app.port, {
    path: `/api/v1/publish/${pub.final!.json.slug}`,
    token: TOKEN,
  });
  assert.equal(details.status, 200);
  assert.ok(details.json.expiresAt);
  assert.ok(new Date(details.json.expiresAt).getTime() > Date.now());
});

test("TTL expiry and GC", async (t) => {
  const app = await startTestApp();
  t.after(() => app.stop());
  const dir = tmpSite({ "index.html": "<h1>ttl</h1>" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const pub = await publishDir(app, dir, { ttlSeconds: 1 });
  assert.equal(pub.final!.status, 200, pub.final!.text);
  const slug = pub.final!.json.slug;
  const hash = pub.collected.files[0].hash;
  assert.ok(fs.existsSync(objectPath(app.dataDir, hash)));
  assert.equal((await request(app.port, { host: hostFor(slug, app.port) })).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const expired = await request(app.port, { host: hostFor(slug, app.port) });
  assert.equal(expired.status, 410);

  const gc = await jsonRequest(app.port, {
    method: "POST",
    path: "/api/v1/gc",
    body: { force: true },
    token: TOKEN,
  });
  assert.equal(gc.status, 200, gc.text);
  assert.equal(gc.json.expiredSites, 1);
  assert.equal(app.store.sites().length, 0);
  assert.equal(fs.existsSync(objectPath(app.dataDir, hash)), false);
});

test("serving rules: SPA, single file, listing, wasm, compression, hidden manifests", async (t) => {
  const app = await startTestApp();
  t.after(() => app.stop());

  const spaDir = tmpSite({ "index.html": "<h1>spa shell</h1>" });
  const listDir = tmpSite({ "a.txt": "a", "b.txt": "b" });
  const singleDir = tmpSite({ "picture.png": "not-a-real-png" });
  const wasmDir = tmpSite({
    "index.html": "<h1>wasm</h1>",
    "app.wasm": Buffer.from([0, 97, 115, 109]),
    "app.js": "console.log(1);",
    "app.js.br": "compressed-bytes",
    ".herenow/data.json": "{}",
  });
  t.after(() => {
    for (const dir of [spaDir, listDir, singleDir, wasmDir]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const spa = await publishDir(app, spaDir, { spaMode: true });
  const spaSlug = spa.final!.json.slug;
  const route = await request(app.port, {
    host: hostFor(spaSlug, app.port),
    path: "/client/route",
  });
  assert.equal(route.status, 200);
  assert.match(route.text, /spa shell/);

  const list = await publishDir(app, listDir);
  const listSlug = list.final!.json.slug;
  const listing = await request(app.port, {
    host: hostFor(listSlug, app.port),
    path: "/",
  });
  assert.equal(listing.status, 200);
  assert.match(listing.text, /a\.txt/);
  assert.match(listing.text, /b\.txt/);

  const single = await publishDir(app, singleDir);
  const singleSlug = single.final!.json.slug;
  const viewer = await request(app.port, {
    host: hostFor(singleSlug, app.port),
    path: "/",
  });
  assert.equal(viewer.status, 200);
  assert.match(viewer.text, /picture\.png/);
  assert.match(viewer.text, /<img/);

  const wasm = await publishDir(app, wasmDir, { coi: true });
  const wasmSlug = wasm.final!.json.slug;
  const wasmFile = await request(app.port, {
    host: hostFor(wasmSlug, app.port),
    path: "/app.wasm",
  });
  assert.equal(wasmFile.status, 200);
  assert.equal(wasmFile.headers["content-type"], "application/wasm");
  assert.equal(wasmFile.headers["cross-origin-opener-policy"], "same-origin");
  assert.equal(wasmFile.headers["cross-origin-embedder-policy"], "require-corp");
  assert.match(String(wasmFile.headers["cache-control"]), /no-cache/);

  const compressed = await request(app.port, {
    host: hostFor(wasmSlug, app.port),
    path: "/app.js",
    headers: { "accept-encoding": "br" },
  });
  assert.equal(compressed.status, 200);
  assert.equal(compressed.headers["content-encoding"], "br");
  assert.match(String(compressed.headers["content-type"]), /javascript/);
  assert.equal(compressed.text, "compressed-bytes");

  const hidden = await request(app.port, {
    host: hostFor(wasmSlug, app.port),
    path: "/.herenow/data.json",
  });
  assert.equal(hidden.status, 404);

  const traversal = await request(app.port, {
    host: hostFor(wasmSlug, app.port),
    path: "/%2e%2e/%2e%2e/etc/passwd",
  });
  assert.equal(traversal.status, 404);

  const badHost = await request(app.port, {
    host: "evil.example",
    path: "/",
  });
  assert.equal(badHost.status, 404);

  const head = await request(app.port, {
    method: "HEAD",
    host: hostFor(wasmSlug, app.port),
    path: "/app.js",
  });
  assert.equal(head.status, 200);
  assert.equal(head.text, "");
});

test("limits: files, file size, quota and publish rate", async (t) => {
  const app = await startTestApp({
    maxFiles: 2,
    maxFileBytesAuth: 10,
    diskQuotaBytes: 10,
    versionsPerHour: 1,
  });
  t.after(() => app.stop());

  const tooManyDir = tmpSite({ "a.txt": "a", "b.txt": "b", "c.txt": "c" });
  t.after(() => fs.rmSync(tooManyDir, { recursive: true, force: true }));
  const tooMany = await publishDir(app, tooManyDir);
  assert.equal(tooMany.create.status, 400);
  assert.equal(tooMany.create.json.code, "too_many_files");

  const tooBigDir = tmpSite({ "a.txt": "12345678901" });
  t.after(() => fs.rmSync(tooBigDir, { recursive: true, force: true }));
  const tooBig = await publishDir(app, tooBigDir);
  assert.equal(tooBig.create.status, 413);
  assert.equal(tooBig.create.json.code, "file_too_large");

  const quotaDir = tmpSite({ "a.txt": "12345678", "b.txt": "87654321" });
  t.after(() => fs.rmSync(quotaDir, { recursive: true, force: true }));
  const quota = await publishDir(app, quotaDir);
  assert.equal(quota.create.status, 507);
  assert.equal(quota.create.json.code, "insufficient_storage");

  const rateDir = tmpSite({ "a.txt": "ok" });
  t.after(() => fs.rmSync(rateDir, { recursive: true, force: true }));
  const first = await publishDir(app, rateDir);
  assert.equal(first.final!.status, 200, first.final!.text);
  makeFiles(rateDir, { "a.txt": "ok2" });
  const second = await publishDir(app, rateDir, { slug: first.final!.json.slug });
  assert.equal(second.final!.status, 429);
  assert.equal(second.final!.json.code, "rate_limit_exceeded");
});

test("metadata, claim page, skill and delete", async (t) => {
  const app = await startTestApp();
  t.after(() => app.stop());
  const dir = tmpSite({ "index.html": "<h1>meta</h1>" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const anon = await publishDir(app, dir, { token: null });
  assert.equal(anon.final!.status, 200, anon.final!.text);
  const slug = anon.create.json.slug;
  const claimToken = anon.create.json.claimToken;

  const page = await request(app.port, {
    host: `localhost:${app.port}`,
    path: `/c/${claimToken}`,
  });
  assert.equal(page.status, 200);
  assert.match(page.text, /minisite claim/);

  const meta = await jsonRequest(app.port, {
    method: "PATCH",
    path: `/api/v1/publish/${slug}/metadata`,
    body: { displayName: "Meta Site", label: "meta", spaMode: true },
    token: TOKEN,
  });
  assert.equal(meta.status, 200, meta.text);
  assert.equal(meta.json.metadata.displayName, "Meta Site");
  assert.equal(meta.json.label, "meta");
  const route = await request(app.port, {
    host: `meta.localhost:${app.port}`,
    path: "/some/route",
  });
  assert.equal(route.status, 200);
  assert.match(route.text, /meta/);

  const lockedMeta = await jsonRequest(app.port, {
    method: "PATCH",
    path: `/api/v1/publish/${slug}/metadata`,
    body: { password: "secret" },
    token: TOKEN,
  });
  assert.equal(lockedMeta.status, 200, lockedMeta.text);
  assert.equal(lockedMeta.json.passwordProtected, true);

  const locked = await request(app.port, {
    host: `meta.localhost:${app.port}`,
    path: "/some/route",
  });
  assert.equal(locked.status, 401);
  assert.match(locked.text, /password protected/i);

  const wrong = await request(app.port, {
    method: "POST",
    host: `meta.localhost:${app.port}`,
    path: "/__unlock",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=wrong&next=%2Fsome%2Froute",
  });
  assert.equal(wrong.status, 401);
  assert.match(wrong.text, /Incorrect password/);

  const unlock = await request(app.port, {
    method: "POST",
    host: `meta.localhost:${app.port}`,
    path: "/__unlock",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "password=secret&next=%2Fsome%2Froute",
  });
  assert.equal(unlock.status, 303);
  const setCookie = unlock.headers["set-cookie"];
  assert.ok(setCookie);
  const cookie = String(setCookie[0] || setCookie).split(";")[0];
  const unlocked = await request(app.port, {
    host: `meta.localhost:${app.port}`,
    path: "/some/route",
    headers: { cookie },
  });
  assert.equal(unlocked.status, 200);
  assert.match(unlocked.text, /meta/);

  const cleared = await jsonRequest(app.port, {
    method: "PATCH",
    path: `/api/v1/publish/${slug}/metadata`,
    body: { password: null },
    token: TOKEN,
  });
  assert.equal(cleared.status, 200, cleared.text);
  assert.equal(cleared.json.passwordProtected, false);
  const openAgain = await request(app.port, {
    host: `meta.localhost:${app.port}`,
    path: "/some/route",
  });
  assert.equal(openAgain.status, 200);

  const skill = await request(app.port, {
    host: `localhost:${app.port}`,
    path: "/skill.md",
  });
  assert.equal(skill.status, 200);
  assert.match(skill.text, /name: minisite/);

  const removed = await jsonRequest(app.port, {
    method: "DELETE",
    path: `/api/v1/publish/${slug}`,
    token: TOKEN,
  });
  assert.equal(removed.status, 200, removed.text);
  const gone = await request(app.port, {
    host: hostFor(slug, app.port),
  });
  assert.equal(gone.status, 404);
});

test("client attribution and dashboard", async (t) => {
  const app = await startTestApp();
  t.after(() => app.stop());
  const dir = tmpSite({ "index.html": "<h1>client</h1>" });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const collected = await collectFiles(dir);
  const create = await jsonRequest(app.port, {
    method: "POST",
    path: "/api/v1/publish",
    token: TOKEN,
    headers: { "x-herenow-client": "TestHarness/Agent" },
    body: {
      files: collected.files.map((file) => ({
        path: file.path,
        size: file.size,
        contentType: file.contentType,
        hash: file.hash,
      })),
    },
  });
  assert.equal(create.status, 200, create.text);
  const { uploadTarget } = await import("./helpers.js");
  for (const target of create.json.upload.uploads) {
    const file = collected.files.find((entry) => entry.path === target.path);
    assert.ok(file, `missing collected file for ${target.path}`);
    const uploaded = await uploadTarget(app.port, target, file.abs);
    assert.equal(uploaded.status, 200, uploaded.text);
  }
  const final = await jsonRequest(app.port, {
    method: "POST",
    path: `/api/v1/publish/${create.json.slug}/finalize`,
    token: TOKEN,
    headers: { "x-herenow-client": "TestHarness/Agent" },
    body: { versionId: create.json.upload.versionId },
  });
  assert.equal(final.status, 200, final.text);
  const versions = await jsonRequest(app.port, {
    path: `/api/v1/publish/${create.json.slug}/versions`,
    token: TOKEN,
  });
  assert.equal(versions.json.versions[0].clientSource, "testharness/agent");
  const dashboard = await request(app.port, { host: `localhost:${app.port}` });
  assert.equal(dashboard.status, 200);
  assert.match(dashboard.text, new RegExp(create.json.slug));
});
