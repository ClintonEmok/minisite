# minisite setup guide

This guide covers the local Node setup, OrbStack, plain Docker, installing the
agent skill, publishing, and day-to-day operations.

Replace `<repo>` with the path to this project.

## 1. Requirements

- macOS with Node 26 (for the local setup), or
- Docker with OrbStack (recommended) or plain Docker
- Optional for here.now `publish.sh` compatibility: `curl`, `jq`, `file`

The daemon has no npm dependencies. The CLI is plain Node ESM.

## 2. Local Node (fastest)

Terminal 1:

```bash
cd <repo>
DATA_DIR=./data node src/server.js
```

The server prints its listening URL and writes the token to
`./data/token`.

Terminal 2:

```bash
cd <repo>
TOKEN=$(cat data/token)
node src/cli.js init --base-url http://127.0.0.1:8787 --token "$TOKEN"
node src/cli.js publish ./examples/hello --label hello
```

Open `http://127.0.0.1:8787` for the dashboard, or the URL printed by
`publish`.

Optional, to get a `minisite` command on PATH:

```bash
cd <repo>
npm link
```

After that, use `minisite` instead of `node src/cli.js`.

## 3. OrbStack (recommended local setup)

Start the daemon:

```bash
cd <repo>
docker compose -f compose.orbstack.yml up -d --build
```

The compose profile:

- labels the container with `sites.local` and `*.sites.local`
- exposes the API on `127.0.0.1:8787`
- serves sites over HTTPS through OrbStack
- keeps data in the `minisite_minisite-data` volume

Get the token:

```bash
docker compose -f compose.orbstack.yml exec -T minisite \
  node -e "process.stdout.write(require('fs').readFileSync('/data/token','utf8'))"
```

Configure the CLI. Use the loopback API so Node does not need OrbStack’s CA:

```bash
export MINISITE_URL=http://127.0.0.1:8787
export MINISITE_TOKEN=<printed token>
node src/cli.js init --base-url "$MINISITE_URL" --token "$MINISITE_TOKEN"
```

Publish:

```bash
node src/cli.js publish ./examples/hello --label hello
```

URLs:

```text
https://hello.sites.local/                         readable label
https://{slug}.sites.local/                        canonical slug
http://hello.localhost:8787/                       local HTTP alias
http://127.0.0.1:8787/                             dashboard
```

### OrbStack HTTPS and certificates

OrbStack generates local certificates. Browsers normally prompt or trust them;
curl and Node use their own CA stores. To verify or use the HTTPS API from a
CLI:

```bash
security find-certificate -a -c 'OrbStack' -p > /tmp/orbstack-ca.pem
curl --cacert /tmp/orbstack-ca.pem https://sites.local/healthz
export NODE_EXTRA_CA_CERTS=/tmp/orbstack-ca.pem
```

If you only need the CLI, keep `MINISITE_URL=http://127.0.0.1:8787`; the site
URLs still use HTTPS.

## 4. Plain Docker

```bash
cd <repo>
docker compose -f compose.plain.yml up -d --build
docker compose -f compose.plain.yml exec -T minisite \
  node -e "process.stdout.write(require('fs').readFileSync('/data/token','utf8'))"
```

Configure:

```bash
export MINISITE_URL=http://127.0.0.1:8787
export MINISITE_TOKEN=<printed token>
node src/cli.js init --base-url "$MINISITE_URL" --token "$MINISITE_TOKEN"
node src/cli.js publish ./examples/hello
```

Sites are at `http://{slug}.localhost:8787/`; the dashboard is
`http://127.0.0.1:8787/`.

## 5. Install the agent skill

The repo ships `SKILL.md` and a helper at
`scripts/publish-site.sh`. Install them for your user:

```bash
cd <repo>
bash scripts/install-skill.sh
```

Default destination:

```text
~/.config/opencode/skills/minisite/SKILL.md
~/.config/opencode/skills/minisite/scripts/publish-site.sh
```

Start a new agent session to pick up the skill. The current session may need a
reload. The skill tells agents how to publish, update, preview, roll back, and
use the local API.

If `minisite` is not on PATH, run `npm link` in the repo (or use
`node <repo>/src/cli.js`).

For a team, commit `SKILL.md` and `scripts/` to the shared repo or copy them
through your organization’s skill distribution mechanism. Do not put tokens in
the skill.

## 6. Publish a site

A publishable directory usually looks like:

```text
my-site/
  index.html
  assets/
    style.css
  404.html
```

Publish and update:

```bash
minisite publish ./my-site --label my-site
minisite publish ./my-site              # same slug, new version
```

`publish` writes `.minisite/site.json` in the source directory. The next
publish from that directory updates the same site. Use `--new` to create a
fresh site instead.

Options:

```bash
--label NAME        readable alias
--new               new site instead of updating the linked one
--anonymous         publish without the saved token (24h + claim URL)
--permanent         clear a TTL and keep the site permanent
--spa               serve index.html for unknown paths
--coi               COOP/COEP for threaded WebAssembly
--ttl SECONDS       expiry for authenticated sites
--title/--description  viewer metadata
--name/--desc       owner-facing metadata
--overwrite         skip baseVersionId conflict checking
--json              machine-readable output
```

Watch, compare, restore, and prune:

```bash
minisite watch ./my-site --new       # republish on change
minisite diff <slug> ./my-site       # local vs live
minisite pull <slug> ./restored --force
minisite prune <slug> --keep 5
minisite doctor
```

Versions:

```bash
minisite versions <slug>
minisite open <slug> --version <versionId>
minisite rollback <slug> <versionId>
```

TTL and anonymous sites:

```bash
# authenticated, expires 24h after finalize
minisite publish ./my-site --ttl 86400

# clear a TTL and keep it permanent
minisite publish ./my-site --permanent

# anonymous, 24h + claim URL
minisite publish ./my-site --new --anonymous
```

Set `DEFAULT_TTL_SECONDS` on the daemon to give every new authenticated site
a TTL by default; `0` keeps the here.now default of permanent.

Anonymous sites expire after 24 hours and return a one-time claim URL. Claim
them to keep them permanently:

```bash
minisite claim <slug> --claim-token <token>
```

## 6a. Access

Password-protect a site:

```bash
minisite password <slug> secret
minisite password <slug> --clear
```

The server-side gate covers the canonical slug URL, label aliases, and
preview hosts. It uses an HttpOnly signed cookie and scrypt password hashing.
Restricted email/domain access is still out of scope for v1.

## 7. Operate

Health and GC:

```bash
curl -s http://127.0.0.1:8787/healthz | jq .
minisite gc --force
```

`/healthz` reports the last and next GC run. GC runs at startup and hourly.

Logs:

```bash
docker compose -f compose.orbstack.yml logs -f
```

Back up the volume:

```bash
docker run --rm -v minisite_minisite-data:/data -v "$PWD":/backup \
  alpine tar czf /backup/minisite-data.tgz -C /data .
```

Stop and remove:

```bash
docker compose -f compose.orbstack.yml down      # stop, keep data
docker compose -f compose.orbstack.yml down -v   # stop, delete sites
```

## 8. Troubleshooting

**401 unauthorized**
The CLI is using the wrong token. Re-run `minisite init` with the daemon token
or export `MINISITE_TOKEN`.

**Site URL 404**
Use the exact `siteUrl` returned by publish. If you switched between OrbStack
and plain Docker, the volumes have different registries; use `--new` or remove
the source `.minisite/` link.

**HTTPS certificate error**
The browser/CLI does not trust OrbStack’s CA. Use the HTTP alias, import the
OrbStack CA, or set `NODE_EXTRA_CA_CERTS` for Node.

**Port 8787 already in use**
Stop the other daemon/container or change the published port and
`PUBLIC_PORT` consistently.

**`missing_files` on finalize**
An upload failed or was interrupted. Run
`POST /api/v1/publish/<slug>/uploads/refresh`, upload again, and finalize with
the same `versionId`.

**`version_conflict`**
Another publish moved the live version. Reconcile with
`GET /api/v1/publish/<slug>/files`, republish with the live
`currentVersionId` as `baseVersionId`, or use `--overwrite` deliberately.

**`rate_limit_exceeded`**
A site accepts 60 published versions per rolling hour. Batch edits and wait
for the `retry_after` window.

**Password loop**
If a password-protected site keeps showing the password form, the browser is
not sending the cookie. Check the site host, clear cookies for that host, and
unlock again. `minisite password <slug> --clear` removes the gate.

## 9. Security notes

- The daemon binds to loopback in the provided local profiles. It is not
  reachable from the LAN by default.
- Site reads are public by default; add a password before sharing links.
- Mutations require the local token. Do not expose the anonymous publish
  endpoint to an untrusted network.
- v1 is single-tenant: one token, no per-user quotas or audit. Password
  protection exists, but restricted email/domain access does not. Use one
  instance per team if you need isolation.
- Static files only. No server-side execution.

## 10. Team/ZPA note

For an org, run it on an internal Linux VM or Kubernetes, put a TLS reverse
proxy in front, use corporate DNS and a wildcard certificate, and publish it
through ZPA or LAN firewall rules. The current single token is not an org auth
system; put SSO or an identity-aware proxy in front and disable anonymous
publishing. See the deployment discussion in the README and the platform-team
questions in the project notes.
