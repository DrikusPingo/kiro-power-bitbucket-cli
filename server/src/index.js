#!/usr/bin/env node
// Bitbucket Cloud + git MCP server (stdio transport), driven by the Bitbucket
// Cloud REST API 2.0 and `git`.
//
// This power both reads and writes. It can:
//   - read pull requests, diffs, comments, review threads and CI statuses;
//   - review PRs (approve / request changes / comment, inline comments, replies,
//     resolve threads) - the reviewer perspective;
//   - author PRs (create, edit, request reviewers, mark ready, merge) - the
//     author perspective;
//   - run local git operations against the open workspace repo.
//
// Two safety boundaries keep the write surface bounded (see bb-client.js and
// git-client.js): a request/command allow-list, and a deny check that refuses
// DELETE requests, history rewrites, destructive local loss, and merges without
// explicit confirmation.
//
// Authentication is an Atlassian email + Bitbucket API token read from a
// per-user config file (never from the power folder). If it is missing or
// rejected, the server exits at startup with guidance.

// Must run before any HTTPS request so corporate TLS inspection CAs are trusted.
import "./trust-system-ca.js";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { BbClient, readConfig, parseRepo } from "./bb-client.js";
import { GitClient } from "./git-client.js";
import { detectWorkspace } from "./workspace.js";
import {
  summarisePullRequest,
  summariseComment,
  summariseListRow,
  summariseChecks,
  summarisePrFiles,
  summariseRepo,
  buildReviewThreads,
  tidyDiff,
} from "./format.js";
import { saveItem } from "./item-store.js";

// Fail fast if the credentials are missing or rejected.
let config;
try {
  config = readConfig();
} catch (err) {
  process.stderr.write(`[bitbucket-cli] ${err.message}\n`);
  process.exit(1);
}
const client = new BbClient(config);
try {
  await client.checkAuth();
} catch (err) {
  if (err.message.includes("(401)")) {
    process.stderr.write(`[bitbucket-cli] ${err.message}\n`);
    process.exit(1);
  }
  // A missing read:user scope (403) or a network blip should not stop the server.
  process.stderr.write(`[bitbucket-cli] warning: credential check was inconclusive: ${err.message}\n`);
}

// Resolves the git working directory a git tool should act on: an explicit
// repoDir if given, else the workspace Kiro has open.
function resolveRepoDir(repoDir) {
  if (repoDir && repoDir.trim()) return repoDir.trim();
  return detectWorkspace().path ?? null;
}

// Resolves WORKSPACE/REPO from an explicit value, else from the `origin` remote
// of the workspace repo (the way `gh` infers it).
async function resolveRepo(repo, repoDir) {
  const explicit = parseRepo(repo, config.workspace);
  if (explicit) return explicit;
  const dir = resolveRepoDir(repoDir);
  if (dir) {
    try {
      const url = await new GitClient(dir).remoteUrl();
      if (url && /bitbucket\.org/i.test(url)) return parseRepo(url);
    } catch {
      // fall through to the error below
    }
  }
  throw new Error(
    "could not determine the repository. Pass repo as WORKSPACE/REPO_SLUG, or open a project " +
    "whose origin remote is on bitbucket.org."
  );
}

// Turns a reviewer string into the object the API expects: a {uuid} reference
// when wrapped in braces, otherwise an account id.
function reviewerRef(value) {
  const v = value.trim();
  if (!/^[\w:{}.-]+$/.test(v)) throw new Error(`invalid reviewer "${value}". Use a uuid like {...} or an account id.`);
  return v.startsWith("{") ? { uuid: v } : { account_id: v };
}

const server = new McpServer({ name: "bitbucket-cli", version: "1.0.0" });

function toolResult(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}
function textResult(text) {
  return { content: [{ type: "text", text }] };
}
function toolError(message) {
  return { isError: true, content: [{ type: "text", text: message }] };
}

const repoSchema = z
  .string()
  .optional()
  .describe(
    "Repository as WORKSPACE/REPO_SLUG, a bitbucket.org URL, or a bare slug (uses the default " +
    "workspace from the config file). Optional if the open workspace's origin remote is on Bitbucket."
  );
const repoDirSchema = z
  .string()
  .optional()
  .describe("Absolute path to the git repo to act on. Defaults to the open workspace folder.");
const numberSchema = z.string().min(1).describe("The pull request number, e.g. 128");

// =========================================================================
// Reads: pull requests, search, comments
// =========================================================================

server.registerTool(
  "get_pull_request",
  {
    title: "Get Bitbucket pull request",
    description:
      "Fetch a single pull request by number: state, draft flag, source/destination branches, " +
      "reviewers, approvals, review decision, body and comments. Saves it to .bitbucket-items/ in " +
      "the open workspace as Markdown. Calls GET /pullrequests/{id} and its comments.",
    inputSchema: { number: numberSchema, repo: repoSchema },
  },
  async ({ number, repo }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const raw = await client.getPullRequest(cleanRepo, number.trim());
      if (!raw) return toolError(`get_pull_request: no PR data returned for #${number}`);
      const summary = summarisePullRequest(raw);
      const rawComments = await client.getComments(cleanRepo, number.trim());
      const comments = rawComments.filter((c) => !c.deleted).map(summariseComment);
      const saved = saveItem(summary, comments, cleanRepo);
      return toolResult({ repository: cleanRepo, ...summary, comments, saved });
    } catch (err) {
      return toolError(`get_pull_request failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "list_pull_requests",
  {
    title: "List Bitbucket pull requests",
    description:
      "List a repository's pull requests filtered by state, most recently updated first. Returns " +
      "a capped list; saves nothing. Calls GET /pullrequests.",
    inputSchema: {
      repo: repoSchema,
      state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED", "all"]).optional().describe("PR state (default OPEN)"),
      limit: z.number().int().min(1).max(50).optional().describe("Max PRs (1-50, default 25)"),
    },
  },
  async ({ repo, state, limit }) => {
    const cap = Math.min(limit ?? 25, 50);
    try {
      const cleanRepo = await resolveRepo(repo);
      const rows = await client.listPullRequests(cleanRepo, { state: state ?? "OPEN", limit: cap });
      return toolResult({ repository: cleanRepo, returned: rows.length, state: state ?? "OPEN", results: rows.map(summariseListRow) });
    } catch (err) {
      return toolError(`list_pull_requests failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "search_pull_requests",
  {
    title: "Search Bitbucket pull requests",
    description:
      "Search a repository's pull requests with a Bitbucket query (BBQL) filter, e.g. " +
      "title ~ \"login\" or author.display_name ~ \"alex\" or source.branch.name = \"feat/x\". " +
      "Returns a capped list; saves nothing. Calls GET /pullrequests?q=.",
    inputSchema: {
      query: z.string().min(1).describe("A BBQL filter, e.g. title ~ \"login\""),
      repo: repoSchema,
      state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED", "all"]).optional().describe("PR state (default all)"),
      limit: z.number().int().min(1).max(50).optional().describe("Max results (1-50, default 25)"),
    },
  },
  async ({ query, repo, state, limit }) => {
    const cap = Math.min(limit ?? 25, 50);
    try {
      const cleanRepo = await resolveRepo(repo);
      const rows = await client.listPullRequests(cleanRepo, { state: state ?? "all", q: query.trim(), limit: cap });
      return toolResult({ repository: cleanRepo, returned: rows.length, results: rows.map(summariseListRow) });
    } catch (err) {
      return toolError(`search_pull_requests failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "get_pr_comments",
  {
    title: "Get Bitbucket PR comments",
    description:
      "Fetch every comment on a PR, oldest first, both general and inline (inline ones carry " +
      "path and line; replies carry parentId). Use get_pr_reviews for grouped threads. Calls " +
      "GET /pullrequests/{id}/comments.",
    inputSchema: { number: numberSchema, repo: repoSchema },
  },
  async ({ number, repo }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const raw = await client.getComments(cleanRepo, number.trim());
      const comments = raw.filter((c) => !c.deleted).map(summariseComment);
      return toolResult({ repository: cleanRepo, number: number.trim(), returned: comments.length, comments });
    } catch (err) {
      return toolError(`get_pr_comments failed: ${err.message}`);
    }
  }
);

// =========================================================================
// Reviewer perspective
// =========================================================================

server.registerTool(
  "get_pr_diff",
  {
    title: "Get PR diff",
    description:
      "Fetch a pull request's unified diff. Large diffs are capped; use get_pr_files to scope " +
      "a review first. Read-only (calls GET /pullrequests/{id}/diff).",
    inputSchema: { number: numberSchema, repo: repoSchema },
  },
  async ({ number, repo }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const diff = await client.getDiff(cleanRepo, number.trim());
      return textResult(tidyDiff(diff) || "(no differences)");
    } catch (err) {
      return toolError(`get_pr_diff failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "get_pr_files",
  {
    title: "Get PR changed files",
    description:
      "List the files a PR changes, with per-file additions/deletions and change type, plus " +
      "totals. Cheaper than the full diff when you only need to scope a review. Read-only (calls " +
      "GET /pullrequests/{id}/diffstat).",
    inputSchema: { number: numberSchema, repo: repoSchema },
  },
  async ({ number, repo }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const stat = await client.getDiffstat(cleanRepo, number.trim());
      return toolResult(summarisePrFiles(stat));
    } catch (err) {
      return toolError(`get_pr_files failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "get_pr_reviews",
  {
    title: "Get PR reviews and threads",
    description:
      "Fetch a PR's review state (each participant's approved / changes_requested state and the " +
      "overall decision) and its inline review threads with resolved/outdated state and every " +
      "comment. A thread id is its root comment's id, used by reply_to_review_comment and " +
      "resolve_review_thread. Also returns general (non-inline) comments. Read-only.",
    inputSchema: { number: numberSchema, repo: repoSchema },
  },
  async ({ number, repo }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const [pr, rawComments] = await Promise.all([
        client.getPullRequest(cleanRepo, number.trim()),
        client.getComments(cleanRepo, number.trim()),
      ]);
      if (!pr) return toolError("get_pr_reviews: no PR data returned");
      const summary = summarisePullRequest(pr);
      const { threads, generalComments } = buildReviewThreads(rawComments);
      const reviews = (pr.participants ?? [])
        .filter((p) => p.state || p.approved)
        .map((p) => ({
          author: p.user?.display_name ?? null,
          role: p.role ?? null,
          state: p.state ?? (p.approved ? "approved" : null),
          participated: p.participated_on ?? null,
        }));
      return toolResult({
        repository: cleanRepo,
        reviewDecision: summary.reviewDecision,
        reviews,
        threads,
        unresolvedThreads: threads.filter((t) => !t.resolved).length,
        generalComments,
      });
    } catch (err) {
      return toolError(`get_pr_reviews failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "list_review_requests",
  {
    title: "List PRs awaiting my review",
    description:
      "List open pull requests in a repository that list the authenticated user as a reviewer. " +
      "Bitbucket Cloud has no cross-repository reviewer inbox, so this is scoped to one repo " +
      "(inferred from the open workspace if not given). Read-only. Needs the read:user scope.",
    inputSchema: {
      repo: repoSchema,
      limit: z.number().int().min(1).max(50).optional().describe("Max PRs (1-50, default 25)"),
    },
  },
  async ({ repo, limit }) => {
    const cap = Math.min(limit ?? 25, 50);
    try {
      const cleanRepo = await resolveRepo(repo);
      const me = await client.currentUser();
      if (!me?.uuid) return toolError("list_review_requests: could not resolve the authenticated user");
      const rows = await client.listPullRequests(cleanRepo, {
        state: "OPEN",
        q: `reviewers.uuid="${me.uuid}"`,
        limit: cap,
      });
      return toolResult({
        repository: cleanRepo,
        reviewer: me.display_name ?? me.uuid,
        returned: rows.length,
        results: rows.map(summariseListRow),
      });
    } catch (err) {
      return toolError(`list_review_requests failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "create_pr_review",
  {
    title: "Submit a PR review",
    description:
      "Submit a review on a pull request: approve, request changes, or comment. A body is " +
      "required for request-changes and comment. Bitbucket has no review body, so the body is " +
      "posted as a PR comment and then the verdict is recorded. WRITE action (calls " +
      "POST /approve, /request-changes, /comments).",
    inputSchema: {
      number: numberSchema,
      repo: repoSchema,
      event: z.enum(["approve", "request-changes", "comment"]).describe("The review verdict"),
      body: z.string().optional().describe("Review body (required for request-changes and comment)"),
    },
  },
  async ({ number, repo, event, body }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      if ((event === "request-changes" || event === "comment") && !body?.trim()) {
        return toolError(`create_pr_review: a body is required for "${event}"`);
      }
      const n = number.trim();
      if (body?.trim()) await client.addComment(cleanRepo, n, { raw: body });
      if (event === "approve") await client.approve(cleanRepo, n);
      if (event === "request-changes") await client.requestChanges(cleanRepo, n);
      return textResult(`review submitted: ${event}`);
    } catch (err) {
      return toolError(`create_pr_review failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "add_pr_review_comment",
  {
    title: "Add an inline PR review comment",
    description:
      "Post an inline comment on a specific file and line of a PR's diff. WRITE action (calls " +
      "POST /pullrequests/{id}/comments with an inline anchor).",
    inputSchema: {
      number: numberSchema,
      repo: repoSchema,
      path: z.string().min(1).describe("File path as it appears in the diff"),
      line: z.number().int().min(1).describe("Line number in the file (the new side by default)"),
      body: z.string().min(1).describe("The comment text"),
      side: z.enum(["LEFT", "RIGHT"]).optional().describe("Diff side: RIGHT (new, default) or LEFT (old)"),
    },
  },
  async ({ number, repo, path, line, body, side }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const inline = side === "LEFT" ? { path, from: line } : { path, to: line };
      const res = await client.addComment(cleanRepo, number.trim(), { raw: body, inline });
      return toolResult({ posted: true, id: res?.id ?? null, url: res?.links?.html?.href ?? null, path, line });
    } catch (err) {
      return toolError(`add_pr_review_comment failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "reply_to_review_comment",
  {
    title: "Reply to a PR review comment",
    description:
      "Reply to an existing comment thread, identified by the id of the comment to reply to " +
      "(from get_pr_reviews threads[].id or threads[].comments[].id). WRITE action (calls " +
      "POST /pullrequests/{id}/comments with a parent).",
    inputSchema: {
      number: numberSchema,
      repo: repoSchema,
      commentId: z.string().min(1).describe("The numeric id of the comment to reply to"),
      body: z.string().min(1).describe("The reply text"),
    },
  },
  async ({ number, repo, commentId, body }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const res = await client.addComment(cleanRepo, number.trim(), { raw: body, parentId: commentId.trim() });
      return toolResult({ posted: true, id: res?.id ?? null, url: res?.links?.html?.href ?? null });
    } catch (err) {
      return toolError(`reply_to_review_comment failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "resolve_review_thread",
  {
    title: "Resolve a PR review thread",
    description:
      "Mark an inline comment thread resolved, by its root comment id (get_pr_reviews threads[].id). " +
      "Either the author or a reviewer can resolve. WRITE action (calls " +
      "POST /pullrequests/{id}/comments/{comment_id}/resolve).",
    inputSchema: {
      number: numberSchema,
      repo: repoSchema,
      threadId: z.string().min(1).describe("The thread's root comment id (get_pr_reviews threads[].id)"),
    },
  },
  async ({ number, repo, threadId }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const res = await client.resolveComment(cleanRepo, number.trim(), threadId.trim());
      return toolResult({ resolved: true, threadId: threadId.trim(), resolvedOn: res?.created_on ?? null });
    } catch (err) {
      return toolError(`resolve_review_thread failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "add_pr_comment",
  {
    title: "Comment on a PR",
    description:
      "Post a top-level comment on a pull request (not an inline review comment). WRITE action " +
      "(calls POST /pullrequests/{id}/comments).",
    inputSchema: {
      number: numberSchema,
      repo: repoSchema,
      body: z.string().min(1).describe("The comment text"),
    },
  },
  async ({ number, repo, body }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const res = await client.addComment(cleanRepo, number.trim(), { raw: body });
      return toolResult({ posted: true, id: res?.id ?? null, url: res?.links?.html?.href ?? null });
    } catch (err) {
      return toolError(`add_pr_comment failed: ${err.message}`);
    }
  }
);

// =========================================================================
// Author perspective
// =========================================================================

server.registerTool(
  "create_pr",
  {
    title: "Create a pull request",
    description:
      "Open a new pull request. Head defaults to the workspace's current branch and base to the " +
      "repo's main branch. WRITE action (calls POST /pullrequests). Returns the new PR.",
    inputSchema: {
      repo: repoSchema,
      repoDir: repoDirSchema,
      title: z.string().min(1).describe("PR title"),
      body: z.string().optional().describe("PR body / description"),
      base: z.string().optional().describe("Destination branch to merge into (default: repo main branch)"),
      head: z.string().optional().describe("Source branch containing the changes (default: current branch)"),
      draft: z.boolean().optional().describe("Open as a draft PR"),
      closeSourceBranch: z.boolean().optional().describe("Delete the source branch when the PR is merged"),
    },
  },
  async ({ repo, repoDir, title, body, base, head, draft, closeSourceBranch }) => {
    try {
      const cleanRepo = await resolveRepo(repo, repoDir);
      let source = head?.trim();
      if (!source) {
        const dir = resolveRepoDir(repoDir);
        source = dir ? await new GitClient(dir).currentBranch() : null;
      }
      if (!source) return toolError("create_pr: no head branch given and the current branch could not be determined");
      const pr = await client.createPullRequest(cleanRepo, {
        title,
        description: body,
        head: source,
        base: base?.trim() || undefined,
        draft,
        closeSourceBranch,
      });
      return toolResult({ repository: cleanRepo, ...summarisePullRequest(pr) });
    } catch (err) {
      return toolError(`create_pr failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "update_pr",
  {
    title: "Update a pull request",
    description:
      "Edit a PR's title, body, or destination branch, and/or mark a draft ready for review. " +
      "WRITE action (calls PUT /pullrequests/{id}).",
    inputSchema: {
      number: numberSchema,
      repo: repoSchema,
      title: z.string().optional().describe("New title"),
      body: z.string().optional().describe("New body"),
      base: z.string().optional().describe("New destination branch"),
      markReady: z.boolean().optional().describe("Mark a draft PR ready for review"),
    },
  },
  async ({ number, repo, title, body, base, markReady }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const fields = {};
      if (title !== undefined) fields.title = title;
      if (body !== undefined) fields.description = body;
      if (base !== undefined) fields.destination = { branch: { name: base } };
      if (markReady) fields.draft = false;
      if (Object.keys(fields).length === 0) {
        return toolError("update_pr: nothing to change (provide title, body, base, or markReady)");
      }
      const pr = await client.updatePullRequest(cleanRepo, number.trim(), fields);
      return textResult(`pull request updated: ${pr?.links?.html?.href ?? `#${number.trim()}`}`);
    } catch (err) {
      return toolError(`update_pr failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "request_reviewers",
  {
    title: "Request PR reviewers",
    description:
      "Add one or more reviewers to a PR, keeping the existing ones. Reviewers are given as a " +
      "uuid in braces (e.g. {1234-...}, shown by get_pull_request reviewers[].uuid) or an " +
      "Atlassian account id. WRITE action (calls PUT /pullrequests/{id}).",
    inputSchema: {
      number: numberSchema,
      repo: repoSchema,
      reviewers: z.array(z.string().min(1)).min(1).describe("Reviewer uuids ({...}) or account ids"),
    },
  },
  async ({ number, repo, reviewers }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const pr = await client.getPullRequest(cleanRepo, number.trim());
      // The API replaces the whole reviewer list, so send existing ones back too.
      const merged = (pr?.reviewers ?? []).map((r) => (r.uuid ? { uuid: r.uuid } : { account_id: r.account_id }));
      const has = (ref) => merged.some((m) => (ref.uuid && m.uuid === ref.uuid) || (ref.account_id && m.account_id === ref.account_id));
      for (const r of reviewers.map(reviewerRef)) if (!has(r)) merged.push(r);
      const updated = await client.updatePullRequest(cleanRepo, number.trim(), { reviewers: merged });
      const names = (updated?.reviewers ?? []).map((r) => r.display_name).filter(Boolean);
      return textResult(`reviewers now: ${names.join(", ") || "(none)"}`);
    } catch (err) {
      return toolError(`request_reviewers failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "get_pr_checks",
  {
    title: "Get PR CI checks",
    description:
      "Fetch the build/commit statuses for a PR with a pass/fail/pending rollup. Read-only " +
      "(calls GET /pullrequests/{id}/statuses).",
    inputSchema: { number: numberSchema, repo: repoSchema },
  },
  async ({ number, repo }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const statuses = await client.getStatuses(cleanRepo, number.trim());
      return toolResult(summariseChecks(statuses));
    } catch (err) {
      return toolError(`get_pr_checks failed: ${err.message}`);
    }
  }
);

const MERGE_STRATEGIES = {
  merge: "merge_commit",
  squash: "squash",
  rebase: "rebase_merge",
  "fast-forward": "fast_forward",
};

server.registerTool(
  "merge_pr",
  {
    title: "Merge a pull request",
    description:
      "Merge a pull request. HIGH-IMPACT and irreversible on the remote, so it only runs when " +
      "confirm is true. The repository may restrict which merge methods are allowed. WRITE " +
      "action (calls POST /pullrequests/{id}/merge).",
    inputSchema: {
      number: numberSchema,
      repo: repoSchema,
      method: z.enum(["merge", "squash", "rebase", "fast-forward"]).optional().describe("Merge method (default merge)"),
      closeSourceBranch: z.boolean().optional().describe("Delete the source branch after merging"),
      message: z.string().optional().describe("Merge commit message"),
      confirm: z.boolean().describe("Must be true to actually merge; false refuses"),
    },
  },
  async ({ number, repo, method, closeSourceBranch, message, confirm }) => {
    try {
      if (!confirm) return toolError("merge_pr: refused. Set confirm:true to merge this PR.");
      const cleanRepo = await resolveRepo(repo);
      const res = await client.merge(cleanRepo, number.trim(), {
        strategy: MERGE_STRATEGIES[method ?? "merge"],
        closeSourceBranch,
        message,
        confirmed: true,
      });
      if (res.status === 202) return textResult("merge accepted and still processing; check the PR state shortly");
      return textResult(`merged: ${res.data?.links?.html?.href ?? `#${number.trim()}`} (state ${res.data?.state ?? "unknown"})`);
    } catch (err) {
      return toolError(`merge_pr failed: ${err.message}`);
    }
  }
);

// =========================================================================
// Orientation & bridge (repo info, PR checkout)
// =========================================================================

server.registerTool(
  "get_repo",
  {
    title: "Get repository info",
    description:
      "Fetch repository metadata: main branch, description, visibility, fork parent, URLs and " +
      "clone URLs. Useful for finding the base branch before creating a PR. Read-only (calls " +
      "GET /repositories/{workspace}/{repo}).",
    inputSchema: { repo: repoSchema },
  },
  async ({ repo }) => {
    try {
      const cleanRepo = await resolveRepo(repo);
      const data = await client.getRepo(cleanRepo);
      if (!data) return toolError("get_repo: no data returned");
      return toolResult(summariseRepo(data));
    } catch (err) {
      return toolError(`get_repo failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "pr_checkout",
  {
    title: "Check out a PR locally",
    description:
      "Check out a pull request's source branch into the local workspace repo so its code can be " +
      "run and inspected. Bitbucket Cloud has no PR refs, so this fetches the source branch " +
      "(from origin, or from the fork) and switches to it. An existing local branch is only " +
      "fast-forwarded. Writes a local branch (reversible).",
    inputSchema: { number: numberSchema, repo: repoSchema, repoDir: repoDirSchema },
  },
  async ({ number, repo, repoDir }) => {
    try {
      const dir = resolveRepoDir(repoDir);
      if (!dir) return toolError("pr_checkout: no local repo directory could be determined (open a git project or pass repoDir)");
      const cleanRepo = await resolveRepo(repo, repoDir);
      const pr = await client.getPullRequest(cleanRepo, number.trim());
      const branch = pr?.source?.branch?.name;
      const sourceRepo = pr?.source?.repository?.full_name;
      if (!branch || !sourceRepo) {
        return toolError("pr_checkout: the source branch is gone (merged or deleted), so there is nothing to check out");
      }
      const git = new GitClient(dir);
      await git.assertRepo();

      // Use origin when it points at the PR's source repo, else fetch by URL (forks).
      const originUrl = await git.remoteUrl("origin");
      let originRepo = null;
      try {
        originRepo = originUrl ? parseRepo(originUrl) : null;
      } catch {
        originRepo = null;
      }
      const sameAsOrigin = originRepo && originRepo.toLowerCase() === sourceRepo.toLowerCase();
      const source = sameAsOrigin ? "origin" : `https://bitbucket.org/${parseRepo(sourceRepo)}.git`;
      const localName = sameAsOrigin ? branch : `pr-${Number(number)}-${branch.replace(/[^\w.-]/g, "-")}`;
      const result = await git.checkoutFetchedBranch(source, branch, localName, {
        track: sameAsOrigin ? "origin" : undefined,
      });
      return textResult(`${result}\n(PR #${Number(number)} source branch ${branch} -> local ${localName})`);
    } catch (err) {
      return toolError(`pr_checkout failed: ${err.message}`);
    }
  }
);

// =========================================================================
// Local git
// =========================================================================

// Builds a GitClient for the resolved repo dir and asserts it is a repo. Throws
// a clear error the tool wrapper turns into a tool error.
async function gitFor(repoDir) {
  const dir = resolveRepoDir(repoDir);
  const git = new GitClient(dir);
  await git.assertRepo();
  return git;
}

server.registerTool(
  "git_status",
  {
    title: "git status",
    description:
      "Show the working tree status of the repo (current branch, staged/unstaged/untracked " +
      "files). Read-only (runs `git status`).",
    inputSchema: { repoDir: repoDirSchema },
  },
  async ({ repoDir }) => {
    try {
      const git = await gitFor(repoDir);
      return toolResult(await git.status());
    } catch (err) {
      return toolError(`git_status failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_log",
  {
    title: "git log",
    description: "Show recent commits (hash, author, date, subject). Read-only (runs `git log`).",
    inputSchema: {
      repoDir: repoDirSchema,
      limit: z.number().int().min(1).max(100).optional().describe("How many commits (default 20)"),
    },
  },
  async ({ repoDir, limit }) => {
    try {
      const git = await gitFor(repoDir);
      return toolResult({ commits: await git.log(limit ?? 20) });
    } catch (err) {
      return toolError(`git_log failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_diff",
  {
    title: "git diff",
    description:
      "Show the working-tree or staged diff, optionally narrowed to paths, or just a --stat " +
      "summary. Read-only (runs `git diff`).",
    inputSchema: {
      repoDir: repoDirSchema,
      staged: z.boolean().optional().describe("Show the staged (index) diff instead of unstaged"),
      stat: z.boolean().optional().describe("Show a diffstat summary only"),
      paths: z.array(z.string()).optional().describe("Limit the diff to these paths"),
    },
  },
  async ({ repoDir, staged, stat, paths }) => {
    try {
      const git = await gitFor(repoDir);
      const diff = await git.diff({ staged: Boolean(staged), stat: Boolean(stat), paths: paths ?? [] });
      return textResult(tidyDiff(diff) || "(no differences)");
    } catch (err) {
      return toolError(`git_diff failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_branch",
  {
    title: "git branch",
    description:
      "List local branches, or create and/or switch to a branch. With name and create:true, " +
      "creates a new branch and switches to it. With just name, switches. Runs `git branch` / " +
      "`git switch`.",
    inputSchema: {
      repoDir: repoDirSchema,
      name: z.string().optional().describe("Branch to switch to or create; omit to list branches"),
      create: z.boolean().optional().describe("Create the branch (and switch to it)"),
    },
  },
  async ({ repoDir, name, create }) => {
    try {
      const git = await gitFor(repoDir);
      if (!name) return toolResult({ branches: await git.listBranches() });
      return textResult(await git.branch(name, { create: Boolean(create) }));
    } catch (err) {
      return toolError(`git_branch failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_checkout",
  {
    title: "git checkout",
    description:
      "Check out an existing branch, tag or commit. Does not force (local changes are never " +
      "discarded). Runs `git checkout`.",
    inputSchema: { repoDir: repoDirSchema, ref: z.string().min(1).describe("Branch, tag or commit to check out") },
  },
  async ({ repoDir, ref }) => {
    try {
      const git = await gitFor(repoDir);
      return textResult(await git.checkout(ref));
    } catch (err) {
      return toolError(`git_checkout failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_add",
  {
    title: "git add",
    description:
      "Stage changes for commit. With no paths, stages everything (git add -A). Runs `git add`.",
    inputSchema: {
      repoDir: repoDirSchema,
      paths: z.array(z.string()).optional().describe("Paths to stage; omit to stage all changes"),
    },
  },
  async ({ repoDir, paths }) => {
    try {
      const git = await gitFor(repoDir);
      return textResult(await git.add(paths ?? []));
    } catch (err) {
      return toolError(`git_add failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_commit",
  {
    title: "git commit",
    description:
      "Create a commit with a message. With all:true, stages tracked changes first (git commit " +
      "-a). Runs `git commit`.",
    inputSchema: {
      repoDir: repoDirSchema,
      message: z.string().min(1).describe("Commit message"),
      all: z.boolean().optional().describe("Stage all tracked changes before committing"),
    },
  },
  async ({ repoDir, message, all }) => {
    try {
      const git = await gitFor(repoDir);
      return textResult(await git.commit(message, { all: Boolean(all) }));
    } catch (err) {
      return toolError(`git_commit failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_push",
  {
    title: "git push",
    description:
      "Push commits to a remote. For a new branch, set setUpstream:true to publish it with " +
      "tracking (git push -u). Force pushing is not permitted. Runs `git push`.",
    inputSchema: {
      repoDir: repoDirSchema,
      remote: z.string().optional().describe("Remote name (default origin)"),
      branch: z.string().optional().describe("Branch to push (default current)"),
      setUpstream: z.boolean().optional().describe("Set upstream tracking (-u) when publishing a new branch"),
    },
  },
  async ({ repoDir, remote, branch, setUpstream }) => {
    try {
      const git = await gitFor(repoDir);
      return textResult(await git.push({ remote: remote || "origin", branch, setUpstream: Boolean(setUpstream) }));
    } catch (err) {
      return toolError(`git_push failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_pull",
  {
    title: "git pull",
    description: "Fetch and integrate from a remote. Optionally rebase instead of merge. Runs `git pull`.",
    inputSchema: {
      repoDir: repoDirSchema,
      remote: z.string().optional().describe("Remote name"),
      branch: z.string().optional().describe("Branch to pull"),
      rebase: z.boolean().optional().describe("Rebase local commits on top of the fetched branch"),
    },
  },
  async ({ repoDir, remote, branch, rebase }) => {
    try {
      const git = await gitFor(repoDir);
      return textResult((await git.pull({ remote, branch, rebase: Boolean(rebase) })) || "already up to date");
    } catch (err) {
      return toolError(`git_pull failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_fetch",
  {
    title: "git fetch",
    description: "Download objects and refs from a remote without merging. Runs `git fetch`.",
    inputSchema: {
      repoDir: repoDirSchema,
      remote: z.string().optional().describe("Remote name (default origin)"),
      prune: z.boolean().optional().describe("Prune deleted remote branches"),
    },
  },
  async ({ repoDir, remote, prune }) => {
    try {
      const git = await gitFor(repoDir);
      return textResult(await git.fetch({ remote: remote || "origin", prune: Boolean(prune) }));
    } catch (err) {
      return toolError(`git_fetch failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_merge",
  {
    title: "git merge",
    description:
      "Merge a branch or ref into the current branch. Optionally force a merge commit with " +
      "noFastForward. Runs `git merge`.",
    inputSchema: {
      repoDir: repoDirSchema,
      ref: z.string().min(1).describe("Branch or ref to merge into the current branch"),
      noFastForward: z.boolean().optional().describe("Always create a merge commit (--no-ff)"),
    },
  },
  async ({ repoDir, ref, noFastForward }) => {
    try {
      const git = await gitFor(repoDir);
      return textResult(await git.merge(ref, { noFastForward: Boolean(noFastForward) }));
    } catch (err) {
      return toolError(`git_merge failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_stash",
  {
    title: "git stash",
    description:
      "Stash or restore working changes. action is push (save, default), list, pop, or apply. " +
      "Discarding actions (drop, clear) are not permitted. Runs `git stash`.",
    inputSchema: {
      repoDir: repoDirSchema,
      action: z.enum(["push", "list", "pop", "apply"]).optional().describe("Stash action (default push)"),
      message: z.string().optional().describe("Message for push"),
    },
  },
  async ({ repoDir, action, message }) => {
    try {
      const git = await gitFor(repoDir);
      return textResult(await git.stash(action || "push", { message }));
    } catch (err) {
      return toolError(`git_stash failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_show",
  {
    title: "git show",
    description:
      "Show a single commit (message + diff), or a file's contents at a given ref when path is " +
      "set. Read-only (runs `git show`).",
    inputSchema: {
      repoDir: repoDirSchema,
      ref: z.string().optional().describe("Commit-ish to show (default HEAD)"),
      path: z.string().optional().describe("If set, show this file's contents at that ref instead"),
    },
  },
  async ({ repoDir, ref, path }) => {
    try {
      const git = await gitFor(repoDir);
      const out = await git.show(ref || "HEAD", path);
      return textResult(tidyDiff(out) || "(empty)");
    } catch (err) {
      return toolError(`git_show failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_blame",
  {
    title: "git blame",
    description:
      "Show line-by-line authorship for a file (commit, author, summary, code), optionally for a " +
      "line range. Read-only (runs `git blame`).",
    inputSchema: {
      repoDir: repoDirSchema,
      path: z.string().min(1).describe("File to blame, repo-relative"),
      start: z.number().int().min(1).optional().describe("First line of a range"),
      end: z.number().int().min(1).optional().describe("Last line of a range"),
    },
  },
  async ({ repoDir, path, start, end }) => {
    try {
      const git = await gitFor(repoDir);
      const rows = await git.blame(path, { start, end });
      return toolResult({ path, lines: rows.length, blame: rows });
    } catch (err) {
      return toolError(`git_blame failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_diff_refs",
  {
    title: "git diff between refs",
    description:
      "Diff between two refs or branches (uses the three-dot from...to form, i.e. changes on 'to' " +
      "since it diverged from 'from'). Optionally --stat or path-limited. Read-only (runs " +
      "`git diff`).",
    inputSchema: {
      repoDir: repoDirSchema,
      from: z.string().min(1).describe("Base ref, e.g. main"),
      to: z.string().min(1).describe("Compare ref, e.g. a feature branch or HEAD"),
      stat: z.boolean().optional().describe("Show a diffstat summary only"),
      paths: z.array(z.string()).optional().describe("Limit to these paths"),
    },
  },
  async ({ repoDir, from, to, stat, paths }) => {
    try {
      const git = await gitFor(repoDir);
      const out = await git.diffRefs(from, to, { stat: Boolean(stat), paths: paths ?? [] });
      return textResult(tidyDiff(out) || "(no differences)");
    } catch (err) {
      return toolError(`git_diff_refs failed: ${err.message}`);
    }
  }
);

server.registerTool(
  "git_repo_info",
  {
    title: "git repo info",
    description:
      "Report the current branch, its upstream, the origin remote URL, and ahead/behind counts " +
      "against the upstream. Orientation before pushing/pulling. Read-only.",
    inputSchema: { repoDir: repoDirSchema },
  },
  async ({ repoDir }) => {
    try {
      const git = await gitFor(repoDir);
      return toolResult(await git.repoInfo());
    } catch (err) {
      return toolError(`git_repo_info failed: ${err.message}`);
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write("[bitbucket-cli] read/write MCP server started (Bitbucket API + git)\n");
