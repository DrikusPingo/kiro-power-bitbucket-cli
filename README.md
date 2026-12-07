# Bitbucket CLI Power (reviews + git)

Drive the full Bitbucket Cloud pull request review lifecycle and your local git
workflow from Kiro. It runs a small local MCP server that calls the Bitbucket
Cloud REST API 2.0 and shells out to `git`.

This is the Bitbucket counterpart of the GitHub CLI power. One difference matters:
GitHub has `gh`, which owns authentication. Bitbucket Cloud has no pull request
CLI, so this power talks to the REST API directly and needs an **API token** that
you put in a small per-user config file (see Setup).

This power **reads and writes**: it can submit reviews, post comments, create and
edit PRs, merge (with confirmation), and run local git operations.

## What it can do

### Read (PRs, context)

| Tool | What it does |
|---|---|
| `get_pull_request` | Fetch one PR (state, branches, reviewers, approvals, review decision, body, comments), saved to `.bitbucket-items/` as Markdown. |
| `list_pull_requests` | List a repo's PRs by state (`OPEN`, `MERGED`, `DECLINED`, `SUPERSEDED`, `all`). |
| `search_pull_requests` | Filter a repo's PRs with a Bitbucket query (BBQL), e.g. `title ~ "login"`. |
| `get_pr_comments` | Every comment on a PR, general and inline, as a flat list. |
| `get_pr_diff` | A PR's unified diff (capped for large PRs). |
| `get_pr_files` | Changed files with per-file additions/deletions and change type. |
| `get_pr_reviews` | Per-participant review state, the overall decision, and inline threads with resolved/outdated state plus general comments. |
| `get_pr_checks` | Build statuses for a PR with a pass/fail/pending rollup. |
| `list_review_requests` | Open PRs in a repo that list **you** as a reviewer. |
| `get_repo` | Main branch, description, visibility, fork parent, clone URLs. |

### Review a PR (reviewer perspective) - writes

| Tool | What it does |
|---|---|
| `create_pr_review` | Approve, request changes, or comment. Bitbucket has no review body, so a body is posted as a PR comment first, then the verdict is recorded. |
| `add_pr_review_comment` | Inline comment on a file and line (`side` `RIGHT` = new, `LEFT` = old). |
| `reply_to_review_comment` | Reply within a thread by comment id. |
| `resolve_review_thread` | Resolve a thread by PR `number` and its root comment id (`threads[].id` from `get_pr_reviews`). |
| `add_pr_comment` | Top-level comment on a PR. |

### Author a PR (author perspective) - writes

| Tool | What it does |
|---|---|
| `create_pr` | Open a PR. Head defaults to the workspace's current branch, base to the repo's main branch. Optional `draft`, `closeSourceBranch` (delete the source branch on merge) and `repoDir`. |
| `update_pr` | Edit title/body/destination and/or mark a draft ready. |
| `request_reviewers` | Add reviewers (uuid like `{...}` or account id), keeping existing ones. |
| `merge_pr` | Merge (`merge`, `squash`, `rebase`, `fast-forward`), with optional `closeSourceBranch` and a merge commit `message`. **Only runs with `confirm: true`.** |

### Bridge review and local code

| Tool | What it does |
|---|---|
| `pr_checkout` | Fetch a PR's source branch (from `origin`, or from the fork by URL) and switch to it. An existing local branch is only fast-forwarded. Accepts `repoDir`. Git uses your own git credentials for the fetch, not the API token. |

### Local git

Identical to the GitHub power: `git_status`, `git_log`, `git_diff`, `git_branch`,
`git_checkout`, `git_add`, `git_commit`, `git_push`, `git_pull`, `git_fetch`,
`git_merge`, `git_stash`, `git_show`, `git_blame`, `git_diff_refs`,
`git_repo_info`. They act on the git repo in the open workspace, or an explicit
`repoDir`.

### Not carried over from the GitHub power

- **Issues** (`get_issue`, `search_issues`, `add_issue_comment`): Bitbucket's issue
  tracker is optional and rarely used with Jira. Tools are PR-only.
- **Cross-repo review inbox**: Bitbucket Cloud has no "PRs awaiting my review across
  all repos" endpoint, so `list_review_requests` is scoped to one repo.
- **GraphQL review threads**: Bitbucket has none. Threads are rebuilt from comment
  `parent` links; a thread's id is its root comment's id.

## Safety boundary

Enforced in code (`server/src/bb-client.js` and `server/src/git-client.js`):

1. **Allow-list** - only the specific (method, path) shapes the tools use can be
   sent to Bitbucket, and only the allow-listed `git` subcommands can run.
2. **Deny check** - refused with a clear reason:
   - **Any `DELETE` request** to Bitbucket.
   - **Merge without confirmation** - `merge_pr` refuses unless `confirm: true`.
   - **Force push**, **`git reset`/`clean`**, **`checkout`/`switch --force`**,
     **`branch -D`**, **`stash drop`/`clear`**.
3. **Credential scoping** - the token is only ever sent to `api.bitbucket.org`.
   Pagination links pointing anywhere else are refused.

Git commands run through `execFile` with argument arrays (never a shell string).
Not exposed at all: decline, unapprove, repository or settings changes.

## Which repository do the tools act on?

The `repo` argument is `WORKSPACE/REPO_SLUG`, a `bitbucket.org` URL (including a
pasted PR URL), or a bare slug (uses the `workspace` from your config file). If
omitted, the repo is inferred from the `origin` remote of the open workspace, the
same way `gh` does. Git tools use the workspace Kiro has open, or `repoDir`.

## Prerequisites

- **A Bitbucket Cloud account** and an **Atlassian API token** with scopes.
- **git** on PATH.
- **Node.js 18+**.

The power ships a prebuilt, self-contained server bundle
(`server/dist/index.js`), so there is no `npm install` at install time.

## Setup

1. Create a token at <https://id.atlassian.com/manage-profile/security/api-tokens>
   with **Create API token with scopes**, app **Bitbucket**, and these scopes:
   - `read:user:bitbucket` (`list_review_requests`; the startup check tolerates it
     being absent and only warns)
   - `read:repository:bitbucket` (`get_repo`; likely also needed by `get_pr_diff`,
     which redirects to a repository diff URL - this has not been verified)
   - `read:pullrequest:bitbucket` (all PR reads, plus posting comments, replies,
     inline comments and resolving threads)
   - `write:pullrequest:bitbucket` (approve, request changes, create, edit,
     request reviewers, merge)

   Atlassian lets `read:pullrequest` post comments, so dropping the write scope does
   **not** make the power read-only: comment tools still work, and only approve,
   request changes, create, update, request reviewers and merge fail with a 403.
2. Install the power and reconnect the `bitbucket-cli` server. On first start it
   creates `config.json` and exits with its path. The folder is the host-provided
   `PLUGIN_DATA` directory, falling back to
   `~/.kiro/powers/data/kiro-power-bitbucket-cli/` when that is not set.
3. Fill it in and reconnect:
   ```json
   {
     "email": "you@example.com",
     "apiToken": "<your token>",
     "workspace": "your-workspace-slug"
   }
   ```
   `workspace` is optional. Environment variables `BITBUCKET_EMAIL`,
   `BITBUCKET_API_TOKEN`, `BITBUCKET_WORKSPACE` are used as a fallback.

The config lives outside the power folder on purpose: that folder is wiped on every
update, and it is what gets published.

## Verifying it works

1. In the **MCP Servers** panel, `bitbucket-cli` should be connected.
2. Read: "get PR 1 from my-workspace/my-repo", "show the diff of PR 1".
3. Reviewer: "list PRs awaiting my review in my-workspace/my-repo".
4. Local git: "what's my git status" (with a git project open).

## Troubleshooting

- **Server exits at startup** - the message names the cause: missing config values,
  or `401` (wrong email or token).
- **`403` on a tool** - the token is missing a scope; see Setup.
- **`404`** - wrong repo or number, or the token cannot see that repository.
- **A write was "Refused: ..."** - it hit the safety boundary. By design.
- **See the real error** - run the bundle directly:
  ```bash
  cd server
  node dist/index.js
  ```
  A clean start prints `[bitbucket-cli] read/write MCP server started (Bitbucket API + git)`.
- **Corporate TLS inspection** - the server merges the OS certificate store into
  Node's trust list when the runtime supports it (Node 22.19+ or 24.5+). On older
  Node, set `NODE_EXTRA_CA_CERTS`.

## Known limits

- Written against the Bitbucket Cloud REST API 2.0 docs and unit-checked for parsing,
  safety gates and thread building, but not exercised end to end against a live
  workspace. Check `create_pr_review`, `request_reviewers` and `merge_pr` on a
  throwaway PR first.
- `update_pr` sends only the fields you pass; `request_reviewers` resends the
  existing reviewer list because the API replaces it wholesale.
- Merge methods are limited to those the repository allows.

## Building from source (maintainers)

```bash
cd server
npm install   # one-time, installs build-time dependencies
npm run build # regenerates server/dist/index.js
```

The build uses esbuild to produce a single self-contained ESM file. The included
Kiro hook rebuilds the bundle whenever a file under `server/src/` is saved.
