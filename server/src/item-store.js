// Persists fetched pull requests so they are visible in the project you are
// working in.
//
// Layout, inside the detected workspace folder:
//   <workspace>/.bitbucket-items/
//     .gitignore                       - ignores everything here, so items are never committed
//     <WORKSPACE>-<REPO>-<NUMBER>/
//       <WORKSPACE>-<REPO>-<NUMBER>.md - details, body and comments as Markdown
//
// If the workspace cannot be determined, the same structure is written under the
// power's own data directory instead, so a fetch never silently loses data.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { DATA_DIR } from "./bb-client.js";
import { detectWorkspace } from "./workspace.js";

const ITEMS_DIRNAME = ".bitbucket-items";

/** Makes a string safe to use as a file or folder name on Windows and POSIX. */
function safeName(name, fallback) {
  const cleaned = (name ?? "").toString().trim().replace(/[^\w.\- ]/g, "_").trim();
  return cleaned || fallback;
}

function resolveItemRoot() {
  const ws = detectWorkspace();
  if (ws.path) {
    return {
      root: join(ws.path, ITEMS_DIRNAME),
      inWorkspace: true,
      workspace: ws.path,
      assumed: ws.assumed,
      reason: ws.reason,
    };
  }
  return {
    root: DATA_DIR,
    inWorkspace: false,
    workspace: null,
    assumed: false,
    reason: `${ws.reason}; saved to the power data folder instead`,
  };
}

/** Writes a .gitignore inside the items folder once; an existing file is left alone. */
function ensureGitignore(root) {
  const path = join(root, ".gitignore");
  if (existsSync(path)) return;
  const body =
    "# Pull request data fetched by the bitbucket-cli Kiro power.\n" +
    "# Local working context - not intended to be committed.\n" +
    "*\n" +
    "!.gitignore\n";
  writeFileSync(path, body, "utf8");
}

/** Derives a stable folder name like "acme-widgets-42" from a repo and number. */
function folderKey(repo, number) {
  const repoPart = safeName((repo ?? "unknown").replace("/", "-"), "unknown");
  const numPart = safeName(String(number ?? "0"), "0");
  return `${repoPart}-${numPart}`;
}

/** Renders a PR summary to Markdown, including comments. */
function renderMarkdown(summary, comments, repo) {
  const lines = [];
  lines.push(`# ${repo ?? ""}#${summary.number} - ${summary.title ?? "(no title)"}`);
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Type | PR${summary.isDraft ? " (draft)" : ""} |`);
  lines.push(`| State | ${summary.state ?? ""} |`);
  lines.push(`| Author | ${summary.author ?? ""} |`);
  lines.push(`| Reviewers | ${(summary.reviewers ?? []).map((r) => r.name).join(", ")} |`);
  lines.push(`| Base <- Head | ${summary.baseRef ?? "?"} <- ${summary.headRef ?? "?"} |`);
  lines.push(`| Review | ${summary.reviewDecision ?? ""} |`);
  if (summary.approvedBy?.length) lines.push(`| Approved by | ${summary.approvedBy.join(", ")} |`);
  if (summary.changesRequestedBy?.length) lines.push(`| Changes requested by | ${summary.changesRequestedBy.join(", ")} |`);
  lines.push(`| Created | ${summary.created ?? ""} |`);
  lines.push(`| Updated | ${summary.updated ?? ""} |`);
  if (summary.mergeCommit) lines.push(`| Merge commit | ${summary.mergeCommit} |`);
  if (summary.closedBy) lines.push(`| Closed by | ${summary.closedBy} |`);
  lines.push(`| URL | ${summary.url ?? ""} |`);
  lines.push("");
  lines.push("## Description");
  lines.push("");
  lines.push(summary.body?.trim() ? summary.body : "_(no description)_");
  lines.push("");

  lines.push("## Comments");
  lines.push("");
  if (!comments || comments.length === 0) {
    lines.push("_(none)_");
  } else {
    lines.push(`${comments.length} comment(s), oldest first.`);
    lines.push("");
    for (const c of comments) {
      const where = c.path ? ` on ${c.path}${c.line ? `:${c.line}` : ""}` : "";
      lines.push(`### ${c.author ?? "Unknown"} - ${c.created ?? ""}${where}`);
      lines.push("");
      lines.push(c.body?.trim() ? c.body : "_(empty)_");
      lines.push("");
    }
  }

  lines.push(`_Saved ${new Date().toISOString()} by the bitbucket-cli power._`);
  lines.push("");
  return lines.join("\n");
}

/**
 * Writes a fetched PR to disk: creates <root>/<WORKSPACE-REPO-NUMBER>/ and
 * writes a Markdown file with the details, body and comments.
 *
 * @param {object} summary a shaped PR summary (from format.js)
 * @param {Array} comments shaped comment objects (from format.js)
 * @param {string} repo WORKSPACE/REPO the PR belongs to
 */
export function saveItem(summary, comments, repo) {
  const target = resolveItemRoot();
  const key = folderKey(repo, summary.number);

  const itemDir = join(target.root, key);
  mkdirSync(itemDir, { recursive: true });

  // Only the workspace items folder needs ignoring; the data dir is outside any repo.
  if (target.inWorkspace) ensureGitignore(target.root);

  const markdownPath = join(itemDir, `${key}.md`);
  writeFileSync(markdownPath, renderMarkdown(summary, comments, repo), "utf8");

  return {
    itemDir,
    markdownPath,
    commentsSaved: Array.isArray(comments) ? comments.length : 0,
    savedInWorkspace: target.inWorkspace,
    workspace: target.workspace,
    locationAssumed: target.assumed,
    locationReason: target.reason,
  };
}
