# GitLab Pages on a self-hosted GitLab

## Status

The `gitlab-pages` deploy provider is **not implemented yet**. This page covers
the manual GitLab Pages setup you can try now, plus the planned `minisite
deploy` interface. GitHub Pages is available today (see
[GITHUB_PAGES.md](GITHUB_PAGES.md)).

## What the GitLab administrator must provide

GitLab Pages is not available just because GitLab is running. Ask the
administrator to confirm:

- The Pages daemon is enabled.
- `pages_external_url` is set to a Pages domain. Use a domain separate from the
  GitLab web domain; some configurations reject a Pages domain that is a
  subdomain of the GitLab domain when GitLab itself is at the apex. A common
  setup is GitLab at `gitlab.example.com` and Pages at `pages.example.com`.
- Wildcard DNS points at the Pages host (`*.pages.example.com`), or the newer
  single-domain mode (`pages.example.com/namespace/project`) is enabled.
- TLS is configured for the Pages domain.
- At least one CI runner is available to the project. Without a runner, the
  pipeline stays `pending`.
- Pages is enabled for the project, and the project is allowed to publish
  Pages. Self-managed GitLab defaults to a **100 MiB** maximum site size; the
  administrator can raise it.
- If you need private sites, Pages access control is enabled by the
  administrator. Access is based on GitLab project membership, not a shared
  password.

## Manual deployment

This is the path to try before the provider exists.

### 1. Create a project and default branch

Create a project in GitLab (or use an existing dedicated project for the
site). It needs a default branch, usually `main`. A dedicated project is
recommended: the next step replaces the root `.gitlab-ci.yml`, which would
otherwise interfere with an existing CI setup.

### 2. Put the site in `public/`

GitLab Pages publishes the `public/` directory by default. From the directory
that contains the site directory:

```bash
mkdir -p public
cp -R ./site/. ./public/
rm -rf ./public/.minisite
```

The `.minisite` directory contains local link and deploy metadata, including
claim tokens for anonymous sites. Never publish it.

If the site already has a `public/` directory, do not nest it inside itself;
copy the actual site files there instead. A custom `public/404.html` is served
as the Pages 404 page.

### 3. Add `.gitlab-ci.yml`

Commit this at the repository root:

```yaml
pages:
  stage: deploy
  script:
    - echo "minisite static deploy"
  pages:
    publish: public
  artifacts:
    paths:
      - public
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
```

- `pages.publish` is available in GitLab 17.9+; GitLab 17.10+ automatically
  appends it to artifacts. Keep the explicit `artifacts` path for compatibility.
- For older instances, use `pages: true` with the `public/` artifact instead.
- The job must be allowed to run on the default branch. A protected default
  branch may require a token/branch permission change.

### 4. Commit, push, and wait

```bash
git add public .gitlab-ci.yml
git commit -m "Deploy static site with GitLab Pages"
git push origin main
```

Open **Build → Pipelines** and wait for the `pages` job. Then open
**Deploy → Pages** for the URL. The URL is determined by the instance’s Pages
domain and project path, for example:

```text
https://namespace.pages.example.com/project/
```

Use the URL shown by GitLab; do not construct it from the GitLab URL.

## Planned minisite provider

The planned interface mirrors the GitHub provider:

```bash
export GITLAB_TOKEN=...        # api scope
minisite deploy ./site \
  --provider gitlab-pages \
  --gitlab-url https://gitlab.example.com \
  --project group/site
```

Planned behavior:

1. Collect the site.
2. Ensure the project exists (`--create` uses a README-initialized project).
3. Commit the site under `public/` and a minisite-owned `.gitlab-ci.yml`.
4. Poll the commit’s pipeline, then wait for the Pages deployment.
5. Return the Pages URL and write `.minisite/deploy.json`.

The provider should use a dedicated project by default. For an existing
project, it should refuse to overwrite an unmarked `.gitlab-ci.yml`; otherwise
a deploy could destroy the project’s CI.

## Limits and caveats

- Static only: password gates, TTL, claim tokens, local previews, and GC stay
  in minisite.
- GitLab Pages access control is GitLab membership, not a shared password.
- TTL maps only to parallel deployments with `pages.expire_in`; those URLs
  include a path prefix.
- Project Pages live under a subpath. Root-relative asset URLs such as
  `/assets/app.css` break; use relative paths or a custom domain.
- The self-managed default site limit is 100 MiB (admin-configurable). The
  Page file-entry limit is 200,000.
- The commits API has request limits (300 MB maximum; requests over 20 MB are
  rate-limited). Very large sites need a git-push transport.
- Custom domains need administrator/DNS work and, in many setups, a secondary
  IP.
- Self-signed or private CA certificates require `NODE_EXTRA_CA_CERTS`; do not
  disable TLS verification.
- SPA fallback is not guaranteed. A `404.html` shell may be needed.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Pages URL 404 | Pages enabled, pipeline succeeded, deployment exists |
| Pipeline stays `pending` | No runner available to the project |
| Pipeline has no Pages job | `.gitlab-ci.yml` at the default branch and job/rules |
| `pages` job fails | Job log in Build → Pipelines; artifact path is `public/` |
| `pages.publish` unknown | GitLab version too old; use `pages: true` + artifacts |
| Assets 404 | Project Pages subpath; switch to relative paths or a custom domain |
| TLS error | Install the instance CA in `NODE_EXTRA_CA_CERTS` |
| Site too large | Admin maximum Pages size or the 100 MiB default |
