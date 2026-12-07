import test from "node:test";
import assert from "node:assert/strict";

import {
  isGeneratedSlugShape,
  isReservedSlug,
  normalizeLabel,
} from "../src/slugs.js";
import {
  controlHosts,
  parseHost,
  previewUrl,
  siteUrl,
} from "../src/urls.js";
import {
  isValidSha256,
  manifestDigest,
  normalizeClient,
  safeRelativePath,
  sha256,
  ulid,
} from "../src/util.js";
import { guessContentType } from "../src/mime.js";
import { loadConfig } from "../src/config.js";

const config = loadConfig({
  publicScheme: "https",
  publicBaseDomain: "sites.local",
  publicPort: null,
  extraControlHosts: [],
});

test("slug shape, labels and reserved names", () => {
  assert.equal(isGeneratedSlugShape("bright-canvas-a7k2"), true);
  assert.equal(isGeneratedSlugShape("checkout"), false);
  assert.equal(isReservedSlug("api"), true);
  assert.equal(isReservedSlug("_private"), true);
  assert.equal(isReservedSlug("checkout"), false);
  assert.equal(normalizeLabel("Checkout"), "checkout");
  assert.equal(normalizeLabel("my-report-2026"), null);
  assert.equal(normalizeLabel("my-site"), "my-site");
  assert.equal(normalizeLabel("bad_label"), null);
  assert.equal(normalizeLabel("api"), null);
});

test("ULIDs are valid and unique", () => {
  const a = ulid();
  const b = ulid();
  assert.match(a, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.notEqual(a, b);
});

test("manifest digest is canonical and content-sensitive", () => {
  const files = [
    { path: "b.txt", hash: sha256("b"), size: 1, contentType: "text/plain" },
    { path: "a.txt", hash: sha256("a"), size: 1, contentType: "text/plain" },
  ];
  const reversed = [...files].reverse();
  assert.equal(manifestDigest(files), manifestDigest(reversed));
  const changed = [{ ...files[0], hash: sha256("changed") }, files[1]];
  assert.notEqual(manifestDigest(files), manifestDigest(changed));
});

test("paths, hashes and client attribution", () => {
  assert.equal(safeRelativePath("a/b.txt"), "a/b.txt");
  assert.equal(safeRelativePath("../x"), null);
  assert.equal(safeRelativePath("/x"), null);
  assert.equal(safeRelativePath("a//b"), null);
  assert.equal(isValidSha256(sha256("x")), true);
  assert.equal(isValidSha256("ABC"), false);
  assert.equal(normalizeClient("TestHarness/Agent"), "testharness/agent");
});

test("mime types", () => {
  assert.equal(guessContentType("index.html"), "text/html; charset=utf-8");
  assert.equal(guessContentType("app.wasm"), "application/wasm");
  assert.equal(guessContentType("blob.bin"), "application/octet-stream");
});

test("host parsing and URLs", () => {
  assert.equal(parseHost("sites.local", config).kind, "control");
  assert.equal(parseHost("minisite:8787", { ...config, extraControlHosts: ["minisite"] }).kind, "control");
  const site = parseHost("bright-canvas-a7k2.sites.local", config);
  assert.equal(site.kind, "site");
  assert.equal(site.slugOrLabel, "bright-canvas-a7k2");
  const preview = parseHost(
    "01j2abcdefghjkmnpqrstvwxyz--bright-canvas-a7k2.sites.local",
    config,
  );
  assert.equal(preview.kind, "preview");
  assert.equal(preview.slug, "bright-canvas-a7k2");
  assert.equal(parseHost("evil.example", config).kind, "unknown");
  assert.equal(parseHost("foo--bar.sites.local", config).kind, "site");
  assert.equal(
    siteUrl(config, "bright-canvas-a7k2"),
    "https://bright-canvas-a7k2.sites.local/",
  );
  assert.equal(
    previewUrl(config, "01J2ABCDEFGHJKMNPQRSTVWXYZ", "bright-canvas-a7k2"),
    "https://01j2abcdefghjkmnpqrstvwxyz--bright-canvas-a7k2.sites.local/",
  );
  assert.ok(controlHosts(config).has("localhost"));
});
