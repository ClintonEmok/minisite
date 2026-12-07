# Deploying to GitHub Pages

`minisite deploy` publishes a local directory to GitHub Pages. It is an
optional remote target; local `minisite publish` remains the default.

## Token

Use a GitHub token with repository contents and Pages access. A classic
personal access token with the `repo` scope is the simplest option. For a
fine-grained token, grant repository contents read/write and Pages read/write;
creating a repository also needs permission to create repositories in the
target account or organization.

```bash
export GITHUB_TOKEN=...   # GH_TOKEN also works
```

The token is read from the environment and is never written to the site
directory or `.minisite/deploy.json`.

## Deploy

```bash
# existing repository
minisite deploy ./site --repo OWNER/REPO

# create a public repository first
minisite deploy ./site --repo OWNER/REPO --create

# GitHub Enterprise
minisite deploy ./site --repo OWNER/REPO --api-url https://github.example.com/api/v3

# another Pages branch
minisite deploy ./site --repo OWNER/REPO --branch gh-pages
```

The command:

1. Collects the site with the same file-selection rules as `publish`.
2. Writes blobs and a tree through the GitHub Git Data API.
3. Commits to the Pages branch with `.nojekyll`.
4. Deletes files that exist on the branch but are no longer in the site.
5. Enables Pages (or updates its source) and waits for the build.
6. Writes `.minisite/deploy.json` and prints the URL.

`--json` returns the full result, including the commit, build status, file
count, and link file.

## MCP

The stdio MCP server exposes `deploy_site`:

```json
{
  "name": "deploy_site",
  "arguments": {
    "path": "./site",
    "repo": "OWNER/REPO",
    "branch": "gh-pages",
    "create": false
  }
}
```

Set `GITHUB_TOKEN` or `GH_TOKEN` in the MCP server environment. The tool
returns the same result object as the CLI.

## Limits and caveats

- Static only: password gates, TTL, claim tokens, GC, and local previews stay
  in minisite.
- The provider caps a deploy at 1 GB total, 100 MB per file, and 2000 files.
  GitHub Pages itself has a 1 GB site limit.
- Project Pages are served under `/<repo>/`. Root-relative asset URLs such as
  `/assets/app.css` resolve to the user site root and break. Use relative
  paths, a custom domain, or a user/organization root Pages site.
- A deploy syncs the branch exactly; other files on that branch are removed.
  Use a dedicated Pages branch or repository.
- A Pages build normally takes 30–60 seconds. `status: built` means the URL is
  ready; a timeout returns the current status and URL, which may still be
  building.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `401` / `403` | Token scopes, repository access, organization SSO authorization |
| `Repository not found` | `--repo OWNER/REPO` spelling, or pass `--create` |
| Pages URL 404 | Pages enabled on the repo, correct branch, build status |
| Build `errored` | Repository Settings → Pages, and the build log |
| Assets 404 | Root-relative paths on a project Pages site |
| Timeout | Pages build queue; open the Pages URL and check again |
