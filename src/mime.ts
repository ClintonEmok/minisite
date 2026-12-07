const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  cjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
  br: "application/octet-stream",
  yaml: "text/yaml; charset=utf-8",
  yml: "text/yaml; charset=utf-8",
  toml: "text/plain; charset=utf-8",
  vtt: "text/vtt; charset=utf-8",
  webmanifest: "application/manifest+json",
};

export function extensionOf(filePath: string): string {
  const base = filePath.split("/").pop() || "";
  const idx = base.lastIndexOf(".");
  return idx <= 0 ? "" : base.slice(idx + 1).toLowerCase();
}

export function guessContentType(filePath: string, provided?: string | null): string {
  const ext = extensionOf(filePath);
  if (ext && TYPES[ext]) return TYPES[ext];
  if (typeof provided === "string" && provided.trim()) {
    const value = provided.trim();
    if (!/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+(?:\s*;.*)?$/.test(value)) {
      return "application/octet-stream";
    }
    if (
      value === "application/octet-stream" ||
      value === "binary/octet-stream"
    ) {
      return "application/octet-stream";
    }
    return value;
  }
  return "application/octet-stream";
}

export function isHtmlType(type: string): boolean {
  return /^text\/html\b/i.test(type);
}

export function isTextType(type: string): boolean {
  return (
    /^text\//i.test(type) ||
    /^application\/(json|xml|javascript|wasm)\b/i.test(type)
  );
}

export function isImageType(type: string): boolean {
  return /^image\//i.test(type);
}

export function isVideoType(type: string): boolean {
  return /^video\//i.test(type);
}

export function isAudioType(type: string): boolean {
  return /^audio\//i.test(type);
}

export function isPdfType(type: string): boolean {
  return /^application\/pdf\b/i.test(type);
}

const PRECOMPRESSIBLE = new Set([
  ".wasm",
  ".js",
  ".mjs",
  ".css",
  ".data",
  ".pck",
  ".symbols.json",
]);

export function isPrecompressible(filePath: string): boolean {
  for (const ext of PRECOMPRESSIBLE) {
    if (filePath.endsWith(ext)) return true;
  }
  return false;
}
