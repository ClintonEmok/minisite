import crypto from "node:crypto";

const ADJECTIVES = [
  "amber", "bold", "brave", "bright", "brisk", "calm", "clear", "clever",
  "cool", "coral", "cosmic", "crisp", "dawn", "dewy", "eager", "ember",
  "fair", "fresh", "frosty", "gentle", "golden", "grand", "green", "happy",
  "hazel", "hollow", "humble", "icy", "ivory", "jade", "jolly", "keen",
  "kind", "lively", "lunar", "lucky", "maple", "mellow", "mint", "misty",
  "nimble", "noble", "olive", "opal", "pearl", "pine", "plain", "proud",
  "quiet", "rapid", "ready", "river", "rosy", "rustic", "sandy", "silver",
  "snowy", "solar", "sonic", "spark", "steady", "sunny", "swift", "tidal",
  "tiny", "velvet", "vivid", "warm", "wild", "windy", "wise", "young",
];

const NOUNS = [
  "anchor", "arbor", "atlas", "badge", "basin", "beach", "birch", "bloom",
  "breeze", "brook", "canyon", "cedar", "cliff", "cloud", "coast", "comet",
  "creek", "crest", "delta", "dune", "echo", "ember", "fern", "field",
  "fjord", "forest", "fox", "garden", "glade", "glen", "grove", "harbor",
  "haven", "heath", "hill", "hollow", "island", "isle", "jungle", "lagoon",
  "lake", "lane", "leaf", "ledge", "lily", "marsh", "meadow", "mesa",
  "mist", "moon", "moss", "nest", "oak", "ocean", "orchid", "park",
  "peak", "pine", "plain", "pond", "prairie", "rain", "reef", "ridge",
  "river", "rock", "rose", "shore", "sky", "slope", "snow", "spring",
  "star", "stone", "stream", "sun", "surf", "tide", "trail", "vale",
  "valley", "vine", "wave", "willow", "wind", "wood",
];

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

export const RESERVED_SLUGS = new Set([
  "www", "api", "admin", "app", "assets", "static", "health", "here",
  "minisite", "sites", "localhost", "mail", "ftp", "ns", "dns", "root",
  "dashboard", "claim", "uploads", "_",
]);

function suffix(length = 4): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    out += CROCKFORD[crypto.randomInt(CROCKFORD.length)];
  }
  return out;
}

export function isGeneratedSlugShape(value: string): boolean {
  return /^[a-z]+-[a-z]+-[0-9a-z]{4}$/.test(value);
}

export function isReservedSlug(value: string): boolean {
  return RESERVED_SLUGS.has(value) || value.startsWith("_");
}

export function normalizeLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim().toLowerCase();
  if (!label || label.length > 63) return null;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return null;
  if (isReservedSlug(label)) return null;
  if (isGeneratedSlugShape(label)) return null;
  return label;
}

export function generateSlug(isTaken: (slug: string) => boolean): string {
  for (let attempt = 0; attempt < 80; attempt++) {
    const candidate = `${ADJECTIVES[crypto.randomInt(ADJECTIVES.length)]}-${
      NOUNS[crypto.randomInt(NOUNS.length)]
    }-${suffix(4)}`;
    if (!isReservedSlug(candidate) && !isTaken(candidate)) return candidate;
  }
  throw new Error("Unable to allocate a unique slug");
}

export function generatedSlugExample(): string {
  return `${ADJECTIVES[0]}-${NOUNS[0]}-${suffix(4)}`;
}
