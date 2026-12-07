import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  encodedPath,
  escapeHtml,
  formatBytes,
  normalizePathname,
  objectPath,
} from "./util.js";
import {
  guessContentType,
  isAudioType,
  isHtmlType,
  isImageType,
  isPdfType,
  isPrecompressible,
  isVideoType,
} from "./mime.js";
import {
  isAuthorized,
  isPasswordProtected,
  passwordPage,
} from "./access.js";
import type { Store } from "./db.js";
import type {
  Config,
  SiteRow,
  VersionFileRow,
  VersionRow,
} from "./types.js";

interface ListingChild {
  name: string;
  path: string;
  dir: boolean;
  size: number;
  contentType: string;
}

interface ServeBlobOptions {
  status?: number;
  contentType?: string;
  cacheControl?: string;
  versionId?: string | null;
  headers?: Record<string, string | number>;
  coi?: boolean;
  method?: string;
}

interface SendFileOptions {
  status?: number;
  cache?: string;
}

function parseRange(
  value: string | string[] | undefined,
  size: number,
): { start: number; end: number } | { invalid: true } {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(value).trim());
  if (!match) return { invalid: true };
  let start;
  let end;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Number(match[2]);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return { invalid: true };
  if (start >= size || end < start || start < 0) return { invalid: true };
  return { start, end: Math.min(end, size - 1) };
}

function etagMatches(
  header: string | string[] | undefined,
  etag: string,
): boolean {
  if (!header) return false;
  return String(header)
    .split(",")
    .map((part) => part.trim())
    .some((part) => part === "*" || part === etag || part === `W/${etag}`);
}

export function sendHtml(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  html: string,
  headers: Record<string, string | number> = {},
): void {
  const body = Buffer.from(html);
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  if (req.method === "HEAD") res.end();
  else res.end(body);
}

export function sendJson(
  res: ServerResponse,
  status: number,
  value: unknown,
  headers: Record<string, string | number> = {},
): void {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(body);
}

export function sendText(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  text: string,
  headers: Record<string, string | number> = {},
): void {
  const body = Buffer.from(text);
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": body.length,
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  if (req.method === "HEAD") res.end();
  else res.end(body);
}

function crossOriginHeaders(
  version: VersionRow | null | undefined,
): Record<string, string> {
  if (!version?.cross_origin_isolation) return {};
  return {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
  };
}

function siteCacheControl(
  version: VersionRow & { hasWasm?: boolean },
  filePath: string,
  isPrivate = false,
): string {
  const prefix = isPrivate ? "private, " : "";
  if (version && version.hasWasm) return `${prefix}no-cache`;
  if (isHtmlType(guessContentType(filePath))) return `${prefix}no-cache`;
  return isPrivate ? "private, max-age=3600" : "public, max-age=3600";
}

function pickVariant(
  store: Store,
  version: VersionRow,
  filePath: string,
  acceptEncoding: string | string[] | undefined,
): { encoding: string; file: VersionFileRow } | null {
  if (!isPrecompressible(filePath)) return null;
  const accepts = String(acceptEncoding || "").toLowerCase();
  for (const encoding of ["br", "gzip"]) {
    if (encoding === "br" && !/(^|,)\s*br\s*(;|,|$)/.test(accepts)) continue;
    if (encoding === "gzip" && !/(^|,)\s*gzip\s*(;|,|$)/.test(accepts)) continue;
    const variant = store.file(version.id, `${filePath}.${encoding}`);
    if (variant) return { encoding, file: variant };
  }
  return null;
}

export function serveBlob(
  req: IncomingMessage,
  res: ServerResponse,
  config: Config,
  blob: { hash: string },
  options: ServeBlobOptions = {},
): void {
  const {
    status = 200,
    contentType = "application/octet-stream",
    cacheControl = "no-cache",
    versionId = null,
    headers = {},
    coi = false,
    method = req.method,
  } = options;
  const fullPath = objectPath(config.dataDir, blob.hash);
  let stat;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    sendText(req, res, 404, "Not found", { "Cache-Control": "no-store" });
    return;
  }
  const size = stat.size;
  const etag = `"${blob.hash}"`;
  const baseHeaders = {
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
    "Accept-Ranges": "bytes",
    ETag: etag,
    "Cache-Control": cacheControl,
    ...(versionId ? { "X-Minisite-Version": versionId } : {}),
    ...(coi
      ? {
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
        }
      : {}),
    ...headers,
  };

  if (etagMatches(req.headers["if-none-match"], etag)) {
    res.writeHead(304, baseHeaders);
    res.end();
    return;
  }

  let range = null;
  if (req.headers.range) {
    range = parseRange(req.headers.range, size);
    if ("invalid" in range) {
      res.writeHead(416, {
        ...baseHeaders,
        "Content-Range": `bytes */${size}`,
        "Content-Length": 0,
      });
      res.end();
      return;
    }
  }

  if (range) {
    const length = range.end - range.start + 1;
    res.writeHead(206, {
      ...baseHeaders,
      "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
      "Content-Length": length,
    });
    if (method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(fullPath, { start: range.start, end: range.end }).pipe(res);
    return;
  }

  res.writeHead(status, {
    ...baseHeaders,
    "Content-Length": size,
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  fs.createReadStream(fullPath).pipe(res);
}

function pageShell(title: string, body: string, extraHead = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
${extraHead}
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif; max-width: 860px; margin: 40px auto; padding: 0 20px; }
  h1 { font-size: 1.5rem; }
  a { color: inherit; }
  table { border-collapse: collapse; width: 100%; }
  td, th { text-align: left; padding: 6px 10px; border-bottom: 1px solid rgba(128,128,128,.25); }
  code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .muted { opacity: .65; }
  .gallery { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 12px; }
  .gallery img { width: 100%; height: 120px; object-fit: cover; border-radius: 8px; }
</style>
</head>
<body>
${body}
</body>
</html>`;
}

function viewerHtml(
  site: SiteRow,
  version: VersionRow,
  file: VersionFileRow,
): string {
  const viewer = version.viewer_json ? JSON.parse(version.viewer_json) : {};
  const title = viewer.title || site.display_name || site.slug;
  const description = viewer.description || site.display_description || "";
  const href = `/${encodedPath(file.path)}`;
  const type = file.content_type;
  let media = "";
  if (isImageType(type)) {
    media = `<p><img src="${href}" alt="" style="max-width:100%;height:auto"></p>`;
  } else if (isPdfType(type)) {
    media = `<p><iframe src="${href}" style="width:100%;height:75vh;border:1px solid rgba(128,128,128,.3)"></iframe></p>`;
  } else if (isVideoType(type)) {
    media = `<p><video controls src="${href}" style="max-width:100%"></video></p>`;
  } else if (isAudioType(type)) {
    media = `<p><audio controls src="${href}"></audio></p>`;
  }
  const og = viewer.ogImagePath
    ? `<meta property="og:image" content="/${encodedPath(viewer.ogImagePath)}">`
    : "";
  return pageShell(
    title,
    `<h1>${escapeHtml(title)}</h1>
${description ? `<p class="muted">${escapeHtml(description)}</p>` : ""}
${media}
<p><a href="${href}">Download ${escapeHtml(file.path)}</a> <span class="muted">(${formatBytes(file.size)})</span></p>`,
    og,
  );
}

function listingHtml(
  site: SiteRow,
  version: VersionRow,
  dir: string,
  children: ListingChild[],
): string {
  const viewer = version.viewer_json ? JSON.parse(version.viewer_json) : {};
  const title =
    (dir ? `${dir}/` : "") + (viewer.title || site.display_name || site.slug);
  const rows = [];
  if (dir) {
    const parent = dir.split("/").slice(0, -1).join("/");
    rows.push(
      `<tr><td><a href="/${encodedPath(parent)}${parent ? "/" : ""}">../</a></td><td></td></tr>`,
    );
  }
  for (const child of children) {
    const href = `/${encodedPath(child.path)}${child.dir ? "/" : ""}`;
    rows.push(
      `<tr><td><a href="${href}">${escapeHtml(child.name)}${
        child.dir ? "/" : ""
      }</a></td><td class="muted">${
        child.dir ? "" : formatBytes(child.size)
      }</td></tr>`,
    );
  }
  const images = children
    .filter((child) => !child.dir && isImageType(child.contentType))
    .slice(0, 24);
  const gallery = images.length
    ? `<h2>Images</h2><div class="gallery">${images
        .map(
          (child) =>
            `<a href="/${encodedPath(child.path)}"><img loading="lazy" src="/${encodedPath(
              child.path,
            )}" alt="${escapeHtml(child.name)}"></a>`,
        )
        .join("")}</div>`
    : "";
  return pageShell(
    title,
    `<h1>${escapeHtml(title)}</h1>
<p class="muted">${version.file_count} files · ${formatBytes(version.total_bytes)}</p>
${gallery}
<table>${rows.join("")}</table>`,
  );
}

function placeholderHtml(site: SiteRow): string {
  return pageShell(
    site.slug,
    `<h1>${escapeHtml(site.slug)}</h1>
<p>This site exists but has no live version yet. Publish and finalize content to make it live.</p>`,
  );
}

function notFoundHtml(site: SiteRow, version: VersionRow): string {
  return pageShell(
    "Not found",
    `<h1>Not found</h1>
<p class="muted">No file matches this path on ${escapeHtml(site.label || site.slug)}.</p>`,
  );
}

export function serveSite(
  req: IncomingMessage,
  res: ServerResponse,
  config: Config,
  store: Store,
  site: SiteRow,
  version: VersionRow | null,
): void {
  if (site.expires_at && site.expires_at < Date.now()) {
    sendText(req, res, 410, "Gone", { "Cache-Control": "no-store" });
    return;
  }
  const passwordProtected = isPasswordProtected(site);
  if (passwordProtected && !isAuthorized(req, store, site)) {
    if (req.method === "GET" || req.method === "HEAD") {
      const url = new URL(req.url || "/", "http://minisite.invalid");
      sendHtml(
        req,
        res,
        401,
        passwordPage(site, `${url.pathname}${url.search}`),
        { "Cache-Control": "no-store" },
      );
    } else {
      sendText(req, res, 401, "Password required", {
        "Cache-Control": "no-store",
      });
    }
    return;
  }
  if (!version) {
    sendHtml(req, res, 200, placeholderHtml(site), {
      "Cache-Control": "no-store",
    });
    return;
  }

  const hasWasm = store.hasWasm(version.id);
  const versionMeta = { ...version, hasWasm };
  const coi = Boolean(version.cross_origin_isolation);
  const url = new URL(req.url || "/", "http://minisite.invalid");
  let filePath;
  try {
    filePath = normalizePathname(url.pathname).replace(/^\/+/, "");
  } catch {
    sendText(req, res, 400, "Bad request");
    return;
  }
  if (filePath.endsWith("/")) filePath = filePath.slice(0, -1);
  const trailingSlash = url.pathname.endsWith("/");
  const segments = filePath ? filePath.split("/") : [];
  if (
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    sendText(req, res, 404, "Not found", {
      "Cache-Control": "no-store",
      ...crossOriginHeaders(version),
    });
    return;
  }
  if (filePath === ".herenow" || filePath.startsWith(".herenow/")) {
    sendText(req, res, 404, "Not found", {
      "Cache-Control": "no-store",
      ...crossOriginHeaders(version),
    });
    return;
  }

  const fileHeaders = (extra = {}) => ({
    ...crossOriginHeaders(version),
    ...extra,
  });

  const sendFile = (
    file: VersionFileRow,
    { status = 200, cache }: SendFileOptions = {},
  ): void => {
    const variant = pickVariant(
      store,
      version,
      file.path,
      req.headers["accept-encoding"],
    );
    const selected = variant ? variant.file : file;
    const type = variant
      ? guessContentType(file.path)
      : file.content_type;
    const headers: Record<string, string> = {};
    if (variant) {
      headers["Content-Encoding"] = variant.encoding;
      headers.Vary = "Accept-Encoding";
    }
    return serveBlob(req, res, config, selected, {
      status,
      contentType: type,
      cacheControl:
        cache ??
        (status === 404
          ? "no-store"
          : siteCacheControl(versionMeta, file.path, passwordProtected)),
      versionId: version.id,
      headers: fileHeaders(headers),
      coi,
    });
  };

  const sendNotFound = () => {
    const custom = store.file(version.id, "404.html");
    if (custom) {
      sendFile(custom, { status: 404, cache: "no-store" });
    } else {
      sendText(req, res, 404, "Not found", {
        "Cache-Control": "no-store",
        ...crossOriginHeaders(version),
      });
    }
  };

  const rootIndex = store.file(version.id, "index.html");

  if (!filePath) {
    if (rootIndex) {
      sendFile(rootIndex);
      return;
    }
    const count = store.fileCount(version.id);
    if (count === 1) {
      const single = store.filesFor(version.id)[0];
      if (!single || single.path === ".herenow" || single.path.startsWith(".herenow/")) {
        sendText(req, res, 404, "Not found", {
          "Cache-Control": "no-store",
          ...crossOriginHeaders(version),
        });
        return;
      }
      sendHtml(
        req,
        res,
        200,
        viewerHtml(site, version, single),
        fileHeaders({
          "Cache-Control": passwordProtected
            ? "private, no-cache"
            : "no-cache",
        }),
      );
      return;
    }
    const subIndex = store.firstSubdirectoryIndex(version.id);
    if (subIndex) {
      const subFile = store.file(version.id, subIndex);
      if (subFile) {
        sendFile(subFile);
        return;
      }
    }
    const children = listChildren(store, version.id, "");
    if (!children.length) {
      sendNotFound();
      return;
    }
    sendHtml(
      req,
      res,
      200,
      listingHtml(site, version, "", children),
      fileHeaders({
        "Cache-Control": passwordProtected
          ? "private, no-cache"
          : "no-cache",
      }),
    );
    return;
  }

  const exact = store.file(version.id, filePath);
  if (exact) {
    sendFile(exact);
    return;
  }

  const dirIndex = store.file(version.id, `${filePath}/index.html`);
  if (dirIndex) {
    if (!trailingSlash) {
      res.writeHead(301, {
        Location: `${url.pathname}/${url.search}`,
        ...fileHeaders(),
      });
      res.end();
      return;
    }
    sendFile(dirIndex);
    return;
  }

  if (store.hasPrefix(version.id, filePath)) {
    if (!trailingSlash) {
      res.writeHead(301, {
        Location: `${url.pathname}/${url.search}`,
        ...fileHeaders(),
      });
      res.end();
      return;
    }
    const children = listChildren(store, version.id, filePath);
    if (children.length) {
      sendHtml(
        req,
        res,
        200,
        listingHtml(site, version, filePath, children),
        fileHeaders({
          "Cache-Control": passwordProtected
            ? "private, no-cache"
            : "no-cache",
        }),
      );
      return;
    }
  }

  if (version.spa_mode && rootIndex) {
    sendFile(rootIndex);
    return;
  }

  sendNotFound();
}

function listChildren(
  store: Store,
  versionId: string,
  dir: string,
): ListingChild[] {
  const prefix = dir ? `${dir}/` : "";
  const children = new Map<string, ListingChild>();
  for (const file of store.filesFor(versionId)) {
    if (file.path === ".herenow" || file.path.startsWith(".herenow/")) continue;
    if (!file.path.startsWith(prefix)) continue;
    const rest = file.path.slice(prefix.length);
    if (!rest) continue;
    const slash = rest.indexOf("/");
    if (slash === -1) {
      children.set(rest, {
        name: rest,
        path: file.path,
        dir: false,
        size: file.size,
        contentType: file.content_type,
      });
    } else {
      const name = rest.slice(0, slash);
      children.set(name, {
        name,
        path: `${prefix}${name}`,
        dir: true,
        size: 0,
        contentType: "",
      });
    }
  }
  return [...children.values()].sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}
