---
name: minisite
description: >
  Publish static sites and files to a local here.now-compatible minisite
  daemon. Use when asked to publish, host, preview, or share a site locally,
  when a local URL like https://{slug}.sites.local is needed, or when updating
  or rolling back an agent-built static site. Supports here.now's
  create/upload/finalize protocol, generated slugs, immutable versions,
  labels, password protection, anonymous 24-hour sites, and claim tokens.
---

# minisite

minisite is a local, here.now-compatible static site publisher. It runs as one
Docker/OrbStack container and serves:

```text
https://sites.local                         dashboard + API
https://{slug}.sites.local                  canonical site
https://{label}.sites.local                 readable alias
https://{versionId}--{slug}.sites.local     immutable version preview
```

The generic profile uses `http://127.0.0.1:8787` and
`http://{slug}.localhost:8787`.

If the `minisite` binary is not installed, run the repo CLI as
`node <repo>/dist/cli.js` after `npm run build`. The repo helper
`scripts/publish-site.sh` wraps `minisite publish` and honours
`MINISITE_BIN`. The full setup guide is `SETUP.md`; install this skill with
`bash scripts/install-skill.sh`.

## When to use

Use minisite when the user wants a local preview, a shareable URL on this Mac,
or an agent-built static site kept as immutable versions. Do not use it for
server-side compute, accounts, custom domains, or public internet hosting in
v1.

## Configuration

The CLI reads `MINISITE_URL` and `MINISITE_TOKEN`, or settings from
`~/.config/minisite/`. Initialize once:

```bash
minisite init --base-url http://127.0.0.1:8787 --token "$MINISITE_TOKEN"
```

The CLI talks to the API on loopback (the OrbStack compose profile publishes
that port). Site URLs are still `https://{slug}.sites.local`.

OrbStack profile:

```bash
docker compose -f compose.orbstack.yml up -d --build
docker compose -f compose.orbstack.yml exec -T minisite \
  node -e "process.stdout.write(require('fs').readFileSync('/data/token','utf8'))"
export MINISITE_TOKEN=<printed token>
export MINISITE_URL=http://127.0.0.1:8787
```

Open the returned `https://{slug}.sites.local` URL in a browser. For Node/curl
to call the HTTPS API directly, export the OrbStack root CA with
`NODE_EXTRA_CA_CERTS` (or use the localhost API).

Plain Docker profile:

```bash
docker compose -f compose.plain.yml up -d --build
export MINISITE_URL=http://127.0.0.1:8787
```

## Publish

```bash
minisite publish ./dist --label checkout
```

The command hashes files, sends the manifest, uploads only changed files, and
finalizes. It prints the live URL on stdout. The source directory gets a
`.minisite/site.json` link, so publishing it again updates the same slug.

Useful flags:

```text
--slug SLUG          update a specific site
--label LABEL        readable alias
--new                create a new site instead of updating the linked one
--anonymous          publish without the saved token (24h + claim URL)
--permanent          clear a TTL and keep the site permanent
--spa                SPA fallback to index.html
--coi                COOP/COEP for threaded WebAssembly
--ttl SECONDS        expiry for authenticated sites
--title/--description  viewer metadata for single-file/listing pages
--name/--desc        owner-facing display metadata
--claim-token TOKEN  update an anonymous site
--overwrite          skip baseVersionId conflict checking
--json               machine-readable result
```

## here.now HTTP protocol

If the CLI is unavailable, use the compatible subset:

1. `POST /api/v1/publish` with
   `{files:[{path,size,contentType,hash}]}` (or `PUT /api/v1/publish/:slug`
   to update). Read `upload.versionId`, `upload.uploads[]`,
   `upload.finalizeUrl`, `siteUrl`, and `claimToken`/`claimUrl` for anonymous
   sites.
2. `PUT` each file's bytes to its `upload.uploads[].url` with the listed
   `Content-Type`.
3. `POST` the `finalizeUrl` with `{versionId}`.

Keep `Authorization: Bearer $MINISITE_TOKEN` for permanent sites. Without a
token the site is anonymous and expires in 24 hours; save the returned claim
token and claim it with `POST /api/v1/publish/:slug/claim`.

Send `X-HereNow-Client: <harness>/<detail>` for attribution. Upload URLs expire
after one hour; `POST /api/v1/publish/:slug/uploads/refresh` refreshes them.

## Versions and rollback

```bash
minisite versions <slug>
minisite open <slug> --version <versionId>
minisite rollback <slug> <versionId>
minisite prune <slug> --keep 5
minisite rm <slug>
```

Every publish is immutable. Byte-identical content returns `unchanged: true`
and keeps the live version. `baseVersionId` detects concurrent edits with
`409 version_conflict`; do not silently overwrite another agent's work.

## Watch, diff and pull

```bash
minisite watch ./site --new
minisite diff <slug> ./site
minisite pull <slug> ./restored --force
minisite doctor
```

`watch` republishes on change. `diff` compares local files with the live
version. `pull` downloads the live version and writes a `.minisite` link, which
is the reconciliation path after a conflict.

## Deploy to GitHub Pages

```bash
export GITHUB_TOKEN=...   # repo scope; GH_TOKEN also works
minisite deploy ./site --repo OWNER/REPO
minisite deploy ./site --repo OWNER/REPO --create
```

`deploy` commits the site to `gh-pages` with `.nojekyll`, enables Pages, waits
for the build, and returns the URL. It writes `.minisite/deploy.json`. This is
static hosting only; password gates, TTL, claim tokens, and local previews are
not part of GitHub Pages. Project Pages live under `/<repo>/`, so root-relative
asset URLs break unless you use relative paths or a custom domain. The deploy
syncs the branch to exactly the collected site, removing other files there.

## Access

```bash
minisite password <slug> secret
minisite password <slug> --clear
```

The server-side gate covers the canonical URL, label aliases, and preview
hosts. It uses an HttpOnly signed cookie. Do not treat a slug as a secret; set
a password before sharing a site that is not meant to be public.

## MCP

The stdio server exposes:

```text
publish_site  deploy_site  list_sites  get_site  get_versions
claim_site    set_metadata  rollback_site  delete_version  delete_site
```

`publish_site` accepts `anonymous`, `permanent`, `slug`, `label`, `spa`,
`coi`, `ttlSeconds`, metadata, and `claimToken`. `set_metadata` accepts
`password`, `ttlSeconds`, `label`, display metadata, SPA mode, and COI.
`deploy_site` accepts `path`, `repo`, `branch`, `create`, and `apiUrl`; it
requires `GITHUB_TOKEN` or `GH_TOKEN` in the MCP server environment.

## Reads and limits

```bash
curl -H "Authorization: Bearer $MINISITE_TOKEN" \
  "$MINISITE_URL/api/v1/publishes"
curl -H "Authorization: Bearer $MINISITE_TOKEN" \
  "$MINISITE_URL/api/v1/publish/<slug>/files/index.html"
```

Limits: 2,500 files/version, 10 GB/version, 250 MB per file anonymous, 5 GB
authenticated, 60 versions/site/hour. A local bearer token is required for
owner operations. `DEFAULT_TTL_SECONDS` can make new authenticated sites
expire by default; `--permanent` clears a TTL.

Expired sites return 410 immediately; automatic cleanup removes them after a
one-hour grace period, along with old pending versions, unreferenced blobs,
expired claims, tombstones older than 30 days, and stale temp files. Run
`minisite gc --force` for an immediate sweep; `GET /healthz` reports the last
and next runs.

## Errors

Errors are JSON: `{error, code, message, details?, retry_after?}`. Important
codes: `version_conflict`, `finalize_in_flight`, `missing_files`,
`rate_limit_exceeded`, `label_taken`, `insufficient_storage`.

## What not to do

- Do not deploy public sites or custom domains in v1.
- Do not add per-site runtime containers; minisite serves static files only.
- Do not edit `.herenow/` manifests expecting Site Data or proxy routes; those
  are not implemented in v1.
- Do not commit `.minisite/`, tokens, or `.herenow/state.json`.
