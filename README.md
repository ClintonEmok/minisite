# minisite

A local, here.now-compatible static-site publisher for agents. One daemon
container, generated `word-word-xxxx` slugs, immutable versions, labels,
password gates, anonymous 24-hour sites, and a here.now publish protocol
subset.

See [SETUP.md](SETUP.md) for the full local, OrbStack, Docker, skill-install,
publishing, and troubleshooting guide.

## Screenshots

![minisite live site](docs/screenshots/demo-desktop.png)

![minisite mobile layout](docs/screenshots/demo-mobile.png)

![minisite about page](docs/screenshots/demo-about.png)

```text
https://sites.local                         dashboard + API      (OrbStack)
https://{slug}.sites.local                  canonical site
https://{label}.sites.local                 readable alias
https://{versionId}--{slug}.sites.local     version preview
```

Plain Docker uses `http://127.0.0.1:8787`, `http://{slug}.localhost:8787`.

## Quick start (local Node)

```bash
npm install
npm run build
DATA_DIR=./data node dist/server.js
# in another shell
TOKEN=$(cat data/token)
node dist/cli.js init --base-url http://127.0.0.1:8787 --token "$TOKEN"
node dist/cli.js publish ./examples/hello --label hello
open http://127.0.0.1:8787
```

The default data directory is `~/.minisite` (token at `~/.minisite/token`);
the explicit `DATA_DIR` above keeps the demo token inside the repo.
`minisite init` stores the CLI token in `~/.config/minisite/token`.

Optional, to get a `minisite` command on PATH:

```bash
npm link
```

## Quick start (OrbStack)

OrbStack gives the daemon wildcard hostnames and HTTPS. The compose profile
labels the container with `sites.local` and `*.sites.local`.

```bash
docker compose -f compose.orbstack.yml up -d --build
docker compose -f compose.orbstack.yml exec -T minisite \
  node -e "process.stdout.write(require('fs').readFileSync('/data/token','utf8'))"
```

Then:

```bash
export MINISITE_URL=http://127.0.0.1:8787
export MINISITE_TOKEN=<printed token>
node dist/cli.js init --base-url "$MINISITE_URL" --token "$MINISITE_TOKEN"
node dist/cli.js publish ./examples/hello --label hello
open https://hello.sites.local
```

`https://sites.local` is the browser dashboard; the CLI uses the published
loopback port so Node does not need to trust OrbStack's local CA. Site URLs are
still `https://{slug}.sites.local`. For curl/Node against the HTTPS API
directly, export the OrbStack root CA:

```bash
security find-certificate -a -c 'OrbStack' -p > /tmp/orbstack-ca.pem
curl --cacert /tmp/orbstack-ca.pem https://sites.local/healthz
export NODE_EXTRA_CA_CERTS=/tmp/orbstack-ca.pem
```

## Quick start (plain Docker)

```bash
docker compose -f compose.plain.yml up -d --build
docker compose -f compose.plain.yml exec -T minisite \
  node -e "process.stdout.write(require('fs').readFileSync('/data/token','utf8'))"
export MINISITE_URL=http://127.0.0.1:8787
export MINISITE_TOKEN=<printed token>
node dist/cli.js publish ./examples/hello
open http://127.0.0.1:8787
```

If you switch between the OrbStack and plain-Docker volumes, use `--new`
(or remove `examples/hello/.minisite/`) because both profiles use the same API
base URL but have separate site registries.

## CLI

```bash
minisite init [--orbstack] [--base-url URL] [--token TOKEN]
minisite publish <path> [--slug SLUG] [--label LABEL] [--new]
                        [--anonymous] [--permanent]
                        [--spa] [--coi] [--ttl SECONDS]
                        [--title TEXT] [--description TEXT]
                        [--name TEXT] [--desc TEXT]
                        [--claim-token TOKEN] [--overwrite] [--json]
minisite watch <path> [publish options]
minisite deploy <path> --repo OWNER/REPO [--provider github-pages]
                       [--branch BRANCH] [--create] [--json]
minisite diff <slug> [path]
minisite pull <slug> [dir] [--force]
minisite prune <slug> [--keep N] [--dry-run]
minisite doctor
minisite ls
minisite get <slug>
minisite open <slug> [--version <versionId>]
minisite versions <slug>
minisite rollback <slug> <versionId>
minisite rm <slug>
minisite claim <slug|url> --claim-token TOKEN
minisite password <slug> <password> | --clear
minisite gc [--force]
minisite token
minisite health
minisite serve
minisite mcp
```

`publish` writes `.minisite/site.json` in the published directory. The next
`publish` from that directory updates the same slug unless `--new` is passed.
`--anonymous` publishes without the saved token and returns a 24-hour claim
URL; `--permanent` clears a TTL.

`watch` republishes on file changes. `diff` compares local files with the live
version, `pull` downloads a version into a directory, `prune` removes old
historical versions, and `doctor` checks the daemon, token, disk, and GC.

## Deploy to GitHub Pages

`deploy` is an optional remote target; local `publish` remains the default.

```bash
export GITHUB_TOKEN=...   # repo scope; GH_TOKEN also works
minisite deploy ./site --repo OWNER/REPO
minisite deploy ./site --repo OWNER/REPO --create
```

It commits the collected files to `gh-pages` (with `.nojekyll`), enables
Pages, waits for the build, and prints the site URL. The repository must exist
unless `--create` is passed. Use `--api-url` for GitHub Enterprise and
`--branch` to deploy from another branch. The deploy syncs the branch to
exactly the collected site, so other files on that branch are removed.

GitHub Pages is static-only: password gates, claim tokens, TTL, GC, and local
previews stay in minisite. Project Pages are served under `/<repo>/`, so
root-relative asset URLs (`/assets/app.css`) point at the user site root and
break; use relative paths, a custom domain, or a user/organization root Pages
site. GitHub Pages caps public sites at 1 GB.

See [docs/GITHUB_PAGES.md](docs/GITHUB_PAGES.md) for token scopes, MCP setup,
and troubleshooting.

## GitLab Pages (self-hosted)

A `gitlab-pages` provider is planned but not implemented yet. The manual
setup, administrator checklist, and planned interface are in
[docs/GITLAB_PAGES.md](docs/GITLAB_PAGES.md).

## API subset

```text
POST   /api/v1/publish
PUT    /api/v1/publish/:slug
POST   /api/v1/publish/:slug/finalize
POST   /api/v1/publish/:slug/uploads/refresh
GET    /api/v1/publishes
GET    /api/v1/publish/:slug
GET    /api/v1/publish/:slug/files[/path]
PATCH  /api/v1/publish/:slug/metadata
GET    /api/v1/publish/:slug/versions
POST   /api/v1/publish/:slug/versions/:id/restore
DELETE /api/v1/publish/:slug/versions/:id
POST   /api/v1/publish/:slug/claim
DELETE /api/v1/publish/:slug
POST   /api/v1/gc
PUT    /_uploads/:id?exp=&sig=
GET    /healthz
```

Publishing is here.now's three-call flow: create/update with a manifest,
`PUT` bytes to signed local URLs, then finalize. Supports `hash`-based upload
skipping, idempotent finalize (`replayed`), byte-identical `unchanged`,
`baseVersionId` conflict detection, pending-version replacement, upload
refresh, TTL applied at finalize, anonymous sites + claim, per-site password
protection, and here.now's error/retry shapes.

### Access

`PATCH /api/v1/publish/:slug/metadata` with `{"password": "secret"}` enables a
server-side password gate; `{"password": null}` removes it. The gate covers
the site, label aliases, and preview hosts. The CLI equivalent is:

```bash
minisite password <slug> secret
minisite password <slug> --clear
```

Compatibility with the upstream agent skill is a goal: the published
`here.now/skill` `publish.sh` v1.35.2 can target the daemon with
`--base-url` and `--allow-nonherenow-base-url` (it uses only the four core
calls). The repo's e2e script tries that when the script can be downloaded.

## Configuration

Server environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Listen host (`0.0.0.0` in Docker) |
| `PORT` | `8787` | Listen port |
| `DATA_DIR` | `~/.minisite` | SQLite, blobs, tmp, token |
| `PUBLIC_SCHEME` | `http` | Scheme used in site URLs |
| `PUBLIC_BASE_DOMAIN` | `localhost` | Site domain suffix |
| `PUBLIC_PORT` | `8787` | Port in public URLs; empty for OrbStack |
| `TRUST_PROXY` | `false` | Honor `X-Forwarded-*` (OrbStack) |
| `EXTRA_CONTROL_HOSTS` | — | Additional API hosts (`minisite`) |
| `MINISITE_TOKEN` / `TOKEN` | generated | Local bearer token |
| `TOKEN_FILE` | `$DATA_DIR/token` | Token file |
| `ALLOW_ANONYMOUS` | `true` | Allow anonymous publishes |
| `ANONYMOUS_TTL_SECONDS` | `86400` | Anonymous site lifetime |
| `DEFAULT_TTL_SECONDS` | `0` | TTL for new authenticated sites; `0` = permanent |
| `MAX_FILES` | `2500` | Files per version |
| `MAX_VERSION_BYTES` | `10 GiB` | Version size cap |
| `MAX_FILE_BYTES_ANON` | `250 MiB` | Per-file cap, anonymous |
| `MAX_FILE_BYTES_AUTH` | `5 GiB` | Per-file cap, authenticated |
| `VERSIONS_PER_HOUR` | `60` | Publishes per site/hour |
| `DISK_QUOTA_BYTES` | `10 GiB` | Local blob quota |
| `GC_INTERVAL_MS` | `3600000` | GC interval; `0` disables |
| `UPLOAD_TTL_MS` | `3600000` | Signed upload URL lifetime |

CLI environment: `MINISITE_URL`, `MINISITE_TOKEN`, `MINISITE_CONFIG_DIR`.

## Automatic cleanup

The daemon runs GC at startup and then hourly (`GC_INTERVAL_MS`, default
`3600000`; `0` disables it). It removes:

- expired sites after `EXPIRED_GRACE_MS` (default 1 hour; serving returns 410
  immediately at expiry)
- unfinalized or replaced pending versions older than 24 hours
- expired claim tokens
- unreferenced blobs older than 1 hour
- tombstones older than 30 days
- publish-rate events older than 2 hours and stale temp files

`minisite gc --force` runs it on demand, and `GET /healthz` reports the last
run, next run, and counts.

## Serving rules

- Root `index.html` first.
- Single-file sites get an auto-viewer (image, PDF, video, audio, download).
- Otherwise the first subdirectory `index.html`, then a directory listing.
- Root `404.html` is served with status 404; SPA mode serves `index.html`
  with 200 for unmatched routes.
- `ETag`/304, byte ranges, `HEAD`, `.wasm` MIME, precompressed `.br`/`.gz`
  variants, and optional COOP/COEP are implemented.
- `.herenow/*` manifests are stored but never served in v1.

## Design

- One daemon, not one container per static site.
- SQLite (Node's built-in `node:sqlite`) plus content-addressed blobs.
- Slugs are generated server-side: adjective + noun + 4 Crockford chars.
- 30-day tombstones prevent immediate browser-origin reuse.
- Optional labels are aliases; the canonical slug URL never changes.
- Static-only: no accounts, workspaces, custom domains, Site Data, proxy
  routes, or arbitrary server code in v1.

## Tests

```bash
npm test
npm run e2e
```

The test suite covers publish/finalize semantics, unchanged/conflicts,
anonymous claim, TTL/GC, serving rules, compression/wasm/COI, limits, auth,
password gates, default TTL, and host/traversal safety. `test/e2e.sh` starts a
real daemon, publishes through the CLI, fetches live/preview/label hosts,
exercises rollback, and optionally runs here.now's `publish.sh` against the
daemon.

## Development

Source is TypeScript in `src/`, compiled to `dist/` with `npm run build`.
`npm run dev` runs the server from source via `tsx`. The `minisite` and
`minisite-mcp` bins point at `dist/`, so run `npm run build` (or `npm link`)
before invoking them from a checkout. Runtime dependencies stay at zero;
TypeScript, `tsx` and `@types/node` are dev-only.

## Known v1 limitations

- Restricted email/domain access, folders, workspaces, custom domains, Site
  Data, and proxy routes are not implemented.
- Preview hosts are local-only unless the site has a password; there is no
  separate per-preview access policy.
- v1 is single-tenant: one token, no per-user quotas or audit.
- OrbStack custom domains are `.local` only; use the plain profile elsewhere.
