import test from "node:test";
import assert from "node:assert/strict";

import { parseRepo } from "../src/github-pages.js";

test("github pages repository parsing", () => {
  assert.deepEqual(parseRepo("ClintonEmok/minisite-pages-demo"), {
    owner: "ClintonEmok",
    name: "minisite-pages-demo",
  });
  assert.deepEqual(parseRepo("https://github.com/owner/repo.git"), {
    owner: "owner",
    name: "repo",
  });
  assert.throws(() => parseRepo("owner"), /OWNER\/REPO/);
  assert.throws(() => parseRepo("owner/repo/extra"), /OWNER\/REPO/);
});
