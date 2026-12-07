import fs from "node:fs";
import path from "node:path";

import { collectFiles } from "./client.js";
import type { CollectedFile } from "./client.js";
import { sleep } from "./util.js";

const DEFAULT_API_URL = "https://api.github.com";
const API_VERSION = "2022-11-28";
const MAX_FILES = 2000;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const BUILD_TIMEOUT_MS = 120_000;

export interface GitHubPagesDeployOptions {
  target: string;
  repo: string;
  branch?: string;
  token?: string;
  apiUrl?: string;
  create?: boolean;
  wait?: boolean;
  waitMs?: number;
}

export interface GitHubPagesDeployResult {
  provider: "github-pages";
  repo: string;
  branch: string;
  siteUrl: string;
  commit: string;
  files: number;
  bytes: number;
  status: string;
  createdRepo: boolean;
  linkFile: string | null;
  linkWarning: string | null;
}

interface GitHubErrorBody {
  message?: string;
  documentation_url?: string;
  errors?: unknown;
}

export class GitHubPagesError extends Error {
  status: number;
  body: GitHubErrorBody;

  constructor(status: number, message: string, body: GitHubErrorBody = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

interface GitHubRepository {
  default_branch?: string | null;
  html_url?: string;
  full_name?: string;
}

interface GitHubReference {
  object: { sha: string; type: string };
}

interface GitHubCommit {
  sha: string;
  tree: { sha: string };
}

interface GitHubTree {
  sha: string;
  truncated?: boolean;
  tree: Array<{ path: string; mode: string; type: string; sha: string }>;
}

interface GitHubPagesSite {
  html_url?: string;
  status?: string | null;
  source?: { branch?: string; path?: string };
  cname?: string | null;
}

interface GitHubPagesBuild {
  status?: string;
  commit?: string;
  error?: { message?: string };
}

interface TreeEntry {
  path: string;
  mode: "100644";
  type: "blob";
  sha: string | null;
}

async function request<T>(
  token: string,
  apiUrl: string,
  method: string,
  endpoint: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${apiUrl}${endpoint}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "user-agent": "minisite",
      "x-github-api-version": API_VERSION,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }
  }
  if (!response.ok) {
    const error = data as GitHubErrorBody;
    throw new GitHubPagesError(
      response.status,
      `${method} ${endpoint}: ${error?.message || `HTTP ${response.status}`}`,
      error || {},
    );
  }
  return data as T;
}

async function optional<T>(
  token: string,
  apiUrl: string,
  endpoint: string,
): Promise<T | null> {
  try {
    return await request<T>(token, apiUrl, "GET", endpoint);
  } catch (error) {
    if (error instanceof GitHubPagesError && error.status === 404) return null;
    throw error;
  }
}

async function optionalRef(
  token: string,
  apiUrl: string,
  endpoint: string,
): Promise<GitHubReference | null> {
  try {
    return await request<GitHubReference>(token, apiUrl, "GET", endpoint);
  } catch (error) {
    if (error instanceof GitHubPagesError && error.status === 404) return null;
    if (
      error instanceof GitHubPagesError &&
      error.status === 409 &&
      /empty/i.test(error.message)
    ) {
      return null;
    }
    throw error;
  }
}

async function repoIsEmpty(
  token: string,
  apiUrl: string,
  owner: string,
  name: string,
): Promise<boolean> {
  try {
    const commits = await request<Array<{ sha: string }>>(
      token,
      apiUrl,
      "GET",
      `/repos/${owner}/${name}/commits?per_page=1`,
    );
    return commits.length === 0;
  } catch (error) {
    if (
      error instanceof GitHubPagesError &&
      error.status === 409 &&
      /empty/i.test(error.message)
    ) {
      return true;
    }
    throw error;
  }
}

function parseRepo(value: string): { owner: string; name: string } {
  const trimmed = value
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error("--repo must be OWNER/REPO, for example ClintonEmok/minisite-pages-demo");
  }
  return { owner: parts[0], name: parts[1] };
}

function deployLinkPath(root: string): string {
  return path.join(root, ".minisite", "deploy.json");
}

function writeDeployLink(
  root: string,
  result: Omit<GitHubPagesDeployResult, "linkFile" | "linkWarning">,
): string {
  const file = deployLinkPath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify(
      {
        provider: result.provider,
        repo: result.repo,
        branch: result.branch,
        siteUrl: result.siteUrl,
        commit: result.commit,
        status: result.status,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  return file;
}

async function createBlob(
  token: string,
  apiUrl: string,
  owner: string,
  name: string,
  content: Buffer,
): Promise<string> {
  const data = await request<{ sha: string }>(
    token,
    apiUrl,
    "POST",
    `/repos/${owner}/${name}/git/blobs`,
    { content: content.toString("base64"), encoding: "base64" },
  );
  return data.sha;
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let index = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (true) {
        const current = index;
        index += 1;
        if (current >= items.length) return;
        results[current] = await fn(items[current]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

async function ensurePages(
  token: string,
  apiUrl: string,
  owner: string,
  name: string,
  branch: string,
): Promise<GitHubPagesSite> {
  const current = await optional<GitHubPagesSite>(
    token,
    apiUrl,
    `/repos/${owner}/${name}/pages`,
  );
  if (!current) {
    try {
      return await request<GitHubPagesSite>(
        token,
        apiUrl,
        "POST",
        `/repos/${owner}/${name}/pages`,
        { source: { branch, path: "/" } },
      );
    } catch (error) {
      if (error instanceof GitHubPagesError && error.status === 409) {
        const existing = await optional<GitHubPagesSite>(
          token,
          apiUrl,
          `/repos/${owner}/${name}/pages`,
        );
        if (existing) return existing;
      }
      throw error;
    }
  }
  if (current.source?.branch === branch && current.source?.path === "/") {
    return current;
  }
  return request<GitHubPagesSite>(
    token,
    apiUrl,
    "PUT",
    `/repos/${owner}/${name}/pages`,
    { source: { branch, path: "/" } },
  );
}

async function waitForPages(
  token: string,
  apiUrl: string,
  owner: string,
  name: string,
  commit: string,
  waitMs: number,
): Promise<string> {
  const deadline = Date.now() + waitMs;
  let status = "unknown";
  while (Date.now() < deadline) {
    const build = await optional<GitHubPagesBuild>(
      token,
      apiUrl,
      `/repos/${owner}/${name}/pages/builds/latest`,
    );
    if (build?.commit === commit) {
      status = build.status || "unknown";
      if (status === "built") return status;
      if (status === "errored") {
        throw new Error(
          `GitHub Pages build failed${build.error?.message ? `: ${build.error.message}` : ""}`,
        );
      }
    } else {
      const pages = await optional<GitHubPagesSite>(
        token,
        apiUrl,
        `/repos/${owner}/${name}/pages`,
      );
      status = pages?.status || status;
      if (status === "errored") {
        throw new Error("GitHub Pages build failed");
      }
    }
    await sleep(3000);
  }
  return status;
}

export async function deployToGitHubPages(
  options: GitHubPagesDeployOptions,
): Promise<GitHubPagesDeployResult> {
  const token =
    options.token ||
    process.env.GITHUB_TOKEN ||
    process.env.GH_TOKEN ||
    process.env.MINISITE_GITHUB_TOKEN;
  if (!token) {
    throw new Error(
      "Set GITHUB_TOKEN or GH_TOKEN with repository access before deploying to GitHub Pages",
    );
  }
  const { owner, name } = parseRepo(options.repo);
  const apiUrl = (
    options.apiUrl ||
    process.env.GITHUB_API_URL ||
    DEFAULT_API_URL
  ).replace(/\/+$/, "");
  const branch = options.branch || "gh-pages";

  let createdRepo = false;
  let repository = await optional<GitHubRepository>(
    token,
    apiUrl,
    `/repos/${owner}/${name}`,
  );
  if (!repository) {
    if (!options.create) {
      throw new Error(
        `GitHub repository ${owner}/${name} was not found; create it or pass --create`,
      );
    }
    const user = await request<{ login: string }>(token, apiUrl, "GET", "/user");
    const createPath =
      user.login.toLowerCase() === owner.toLowerCase()
        ? "/user/repos"
        : `/orgs/${owner}/repos`;
    repository = await request<GitHubRepository>(
      token,
      apiUrl,
      "POST",
      createPath,
      {
        name,
        private: false,
        auto_init: false,
        description: "Static site published with minisite",
      },
    );
    createdRepo = true;
  }

  if (await repoIsEmpty(token, apiUrl, owner, name)) {
    await request(
      token,
      apiUrl,
      "PUT",
      `/repos/${owner}/${name}/contents/.nojekyll`,
      { message: "Initialize GitHub Pages", content: "" },
    );
    repository = await request<GitHubRepository>(
      token,
      apiUrl,
      "GET",
      `/repos/${owner}/${name}`,
    );
  }

  const ref = await optionalRef(
    token,
    apiUrl,
    `/repos/${owner}/${name}/git/ref/heads/${branch}`,
  );
  let baseCommit: string | null = null;
  let baseTree: string | null = null;
  if (ref) {
    baseCommit = ref.object.sha;
    const commit = await request<GitHubCommit>(
      token,
      apiUrl,
      "GET",
      `/repos/${owner}/${name}/git/commits/${baseCommit}`,
    );
    baseTree = commit.tree.sha;
  }

  const collected = await collectFiles(options.target);
  const filesByPath = new Map<string, CollectedFile>();
  let totalBytes = 0;
  for (const file of collected.files) {
    if (file.size > MAX_FILE_BYTES) {
      throw new Error(
        `${file.path} is ${file.size} bytes; GitHub Pages deploys support at most ${MAX_FILE_BYTES} bytes per file`,
      );
    }
    totalBytes += file.size;
    filesByPath.set(file.path, file);
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw new Error(
      `The site is ${totalBytes} bytes; GitHub Pages supports at most ${MAX_TOTAL_BYTES} bytes`,
    );
  }
  if (filesByPath.size > MAX_FILES) {
    throw new Error(
      `The site has ${filesByPath.size} files; GitHub Pages deploys support at most ${MAX_FILES}`,
    );
  }

  const files = [...filesByPath.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  const nextPaths = new Set(files.map((file) => file.path));
  nextPaths.add(".nojekyll");

  const existingPaths = new Set<string>();
  if (baseTree) {
    const tree = await request<GitHubTree>(
      token,
      apiUrl,
      "GET",
      `/repos/${owner}/${name}/git/trees/${baseTree}?recursive=1`,
    );
    if (tree.truncated) {
      throw new Error(
        "The existing gh-pages tree is too large to sync through the GitHub API",
      );
    }
    for (const entry of tree.tree) {
      if (entry.type === "blob") existingPaths.add(entry.path);
    }
  }

  const blobShas = await mapLimit(files, 6, (file) =>
    createBlob(token, apiUrl, owner, name, fs.readFileSync(file.abs)),
  );
  const nojekyllFile = filesByPath.get(".nojekyll");
  const nojekyllSha = nojekyllFile
    ? blobShas[files.indexOf(nojekyllFile)]
    : await createBlob(token, apiUrl, owner, name, Buffer.alloc(0));

  const treeEntries: TreeEntry[] = files.map((file, index) => ({
    path: file.path,
    mode: "100644",
    type: "blob",
    sha: blobShas[index],
  }));
  if (!filesByPath.has(".nojekyll")) {
    treeEntries.push({
      path: ".nojekyll",
      mode: "100644",
      type: "blob",
      sha: nojekyllSha,
    });
  }
  for (const existing of existingPaths) {
    if (nextPaths.has(existing)) continue;
    treeEntries.push({
      path: existing,
      mode: "100644",
      type: "blob",
      sha: null,
    });
  }

  const tree = await request<GitHubTree>(
    token,
    apiUrl,
    "POST",
    `/repos/${owner}/${name}/git/trees`,
    baseTree ? { base_tree: baseTree, tree: treeEntries } : { tree: treeEntries },
  );
  const commit = await request<GitHubCommit>(
    token,
    apiUrl,
    "POST",
    `/repos/${owner}/${name}/git/commits`,
    {
      message: `Deploy ${path.basename(collected.abs)} with minisite`,
      tree: tree.sha,
      parents: baseCommit ? [baseCommit] : [],
    },
  );

  if (ref) {
    await request(
      token,
      apiUrl,
      "PATCH",
      `/repos/${owner}/${name}/git/refs/heads/${branch}`,
      { sha: commit.sha, force: false },
    );
  } else {
    await request(
      token,
      apiUrl,
      "POST",
      `/repos/${owner}/${name}/git/refs`,
      { ref: `refs/heads/${branch}`, sha: commit.sha },
    );
  }

  let pages = await ensurePages(token, apiUrl, owner, name, branch);
  const waitMs = options.waitMs ?? BUILD_TIMEOUT_MS;
  const status =
    options.wait === false
      ? pages.status || "unknown"
      : await waitForPages(token, apiUrl, owner, name, commit.sha, waitMs);
  if (!pages.html_url) {
    pages = await ensurePages(token, apiUrl, owner, name, branch);
  }
  const siteUrl =
    pages.html_url || `https://${owner.toLowerCase()}.github.io/${name}/`;

  const result: Omit<GitHubPagesDeployResult, "linkFile" | "linkWarning"> = {
    provider: "github-pages",
    repo: `${owner}/${name}`,
    branch,
    siteUrl,
    commit: commit.sha,
    files: files.length,
    bytes: totalBytes,
    status,
    createdRepo,
  };
  let linkFile: string | null = null;
  let linkWarning: string | null = null;
  try {
    linkFile = writeDeployLink(collected.root, result);
  } catch (error) {
    linkWarning = `Could not write ${deployLinkPath(collected.root)}: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }
  return { ...result, linkFile, linkWarning };
}

export { parseRepo };
