// Local git client that shells out to `git`.
//
// Every command runs as `git -C <repoDir> <args...>` via execFile with an
// argument array, so it always operates on an explicit repository directory
// (never the server's own cwd) and user-supplied values cannot break out into
// shell execution.
//
// Scope is bounded two ways, mirroring the Bitbucket client:
//   1. an allow-list of subcommands - anything not listed cannot run;
//   2. a deny check for destructive shapes - history rewrites and irreversible
//      local data loss are refused before they run, with a clear reason.
//
// The repository directory defaults to the workspace Kiro has open (resolved by
// the caller) and must be inside a git work tree, which assertRepo() verifies.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";

const MAX_BUFFER = 10 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

// git subcommands this power may run. Reads and writes both appear here; the
// dangerous edges are handled by denyReason() so the refusal explains itself.
const ALLOWED_SUBCOMMANDS = new Set([
  // Read / inspect.
  "status", "log", "diff", "show", "branch", "remote", "rev-parse",
  "rev-list", "ls-files", "blame", "shortlog", "describe", "tag",
  // Working tree / index (write, reversible).
  "add", "restore", "commit", "switch", "checkout", "stash",
  // Sync with remotes.
  "fetch", "pull", "push", "merge", "rebase", "cherry-pick",
]);

/**
 * Refuses destructive command shapes even when the subcommand is allowed.
 * Returns a reason string when denied, or null to proceed.
 */
function denyReason(args) {
  const sub = args[0];
  const rest = args.slice(1);
  const has = (...flags) => rest.some((a) => flags.includes(a));

  // History rewrite on a shared branch - excluded per the power's safety scope.
  if (sub === "push" && has("--force", "-f", "--force-with-lease")) {
    return "force pushing is not permitted by this power (it rewrites shared history)";
  }
  // Irreversible working-tree / index loss.
  if (sub === "reset") {
    // reset is not on the allow-list at all, but guard in case it is added.
    return "git reset is not permitted by this power";
  }
  if (sub === "checkout" && has("-f", "--force")) {
    return "git checkout --force is not permitted (it discards local changes)";
  }
  if (sub === "switch" && has("-f", "--force", "--discard-changes")) {
    return "git switch --force/--discard-changes is not permitted (it discards local changes)";
  }
  if (sub === "clean") {
    return "git clean is not permitted by this power (it deletes untracked files)";
  }
  if (sub === "branch" && has("-D")) {
    return "git branch -D (force delete) is not permitted by this power";
  }
  if (sub === "branch" && has("-d", "--delete") && has("--force")) {
    return "force-deleting a branch is not permitted by this power";
  }
  if (sub === "stash" && rest[0] === "drop") {
    return "git stash drop is not permitted by this power (it discards a stash)";
  }
  if (sub === "stash" && rest[0] === "clear") {
    return "git stash clear is not permitted by this power (it discards all stashes)";
  }
  if (sub === "rebase" && has("--exec")) {
    return "git rebase --exec is not permitted by this power";
  }
  return null;
}

/**
 * Runs `git -C <repoDir> <args...>` and resolves { stdout, stderr }.
 * @param {string} repoDir absolute path to the repository working directory
 * @param {string[]} args git subcommand and its arguments
 */
export function runGit(repoDir, args) {
  if (!repoDir) return Promise.reject(new Error("a repository directory is required"));
  if (!Array.isArray(args) || args.length === 0) {
    return Promise.reject(new Error("runGit requires a non-empty argument array"));
  }
  const sub = args[0];
  if (!ALLOWED_SUBCOMMANDS.has(sub)) {
    return Promise.reject(new Error(`Refusing to run git subcommand outside this power's allow-list: git ${sub}`));
  }
  const denied = denyReason(args);
  if (denied) return Promise.reject(new Error(`Refused: ${denied}.`));

  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", repoDir, ...args],
      { maxBuffer: MAX_BUFFER, timeout: TIMEOUT_MS, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          if (error.code === "ENOENT") {
            reject(new Error("git was not found on PATH. Install Git and try again."));
            return;
          }
          if (error.killed) {
            reject(new Error(`git timed out after ${TIMEOUT_MS / 1000}s: git ${args.slice(0, 2).join(" ")}`));
            return;
          }
          const detail = (stderr || error.message || "").toString().trim().slice(0, 1200);
          reject(new Error(`git exited with an error: ${detail}`));
          return;
        }
        resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
      }
    );
  });
}

/** Runs git and returns trimmed stdout (the common case). */
async function gitOut(repoDir, args) {
  const { stdout } = await runGit(repoDir, args);
  return stdout;
}

export class GitClient {
  constructor(repoDir) {
    this.repoDir = repoDir;
  }

  /** Verifies the directory exists and is inside a git work tree. */
  async assertRepo() {
    if (!this.repoDir) {
      throw new Error(
        "No repository directory could be determined. Open a git project in Kiro, " +
        "or pass a repoDir to the git tool."
      );
    }
    if (!existsSync(this.repoDir)) {
      throw new Error(`Repository directory does not exist: ${this.repoDir}`);
    }
    try {
      const { stdout } = await runGit(this.repoDir, ["rev-parse", "--is-inside-work-tree"]);
      if (stdout.trim() !== "true") throw new Error("not a work tree");
    } catch {
      throw new Error(`Not a git repository: ${this.repoDir}`);
    }
  }

  // ---- Reads -------------------------------------------------------------

  /** Porcelain status plus current branch, as structured data. */
  async status() {
    const { stdout } = await runGit(this.repoDir, ["status", "--porcelain=v1", "--branch"]);
    const lines = stdout.split("\n").filter(Boolean);
    let branch = null;
    const files = [];
    for (const line of lines) {
      if (line.startsWith("##")) {
        branch = line.slice(2).trim();
        continue;
      }
      files.push({ status: line.slice(0, 2), path: line.slice(3) });
    }
    return { branch, files, clean: files.length === 0 };
  }

  /** Recent commits as structured rows. */
  async log(limit = 20, extraArgs = []) {
    // Unit-separated fields, record-separated commits, so messages with any
    // punctuation parse cleanly.
    const fmt = "%H%x1f%an%x1f%ad%x1f%s%x1e";
    const { stdout } = await runGit(this.repoDir, [
      "log", `-n${Number(limit)}`, "--date=iso", `--pretty=format:${fmt}`, ...extraArgs,
    ]);
    return stdout
      .split("\x1e")
      .map((r) => r.replace(/^\n/, ""))
      .filter(Boolean)
      .map((rec) => {
        const [hash, author, date, subject] = rec.split("\x1f");
        return { hash, author, date, subject };
      });
  }

  /** Diff text. When staged is true, shows the staged diff. */
  async diff({ staged = false, paths = [], stat = false } = {}) {
    const args = ["diff"];
    if (staged) args.push("--staged");
    if (stat) args.push("--stat");
    if (paths.length) args.push("--", ...paths);
    return gitOut(this.repoDir, args);
  }

  /** Lists local branches; marks the current one. */
  async listBranches() {
    const { stdout } = await runGit(this.repoDir, ["branch", "--format=%(HEAD)%(refname:short)"]);
    return stdout.split("\n").filter(Boolean).map((l) => ({
      current: l.startsWith("*"),
      name: l.replace(/^\*/, "").trim(),
    }));
  }

  /**
   * Show a single commit (message + diff), or a file at a ref when path is set.
   * @param {string} ref commit-ish (default HEAD)
   * @param {string} [path] optional file to show at that ref
   */
  async show(ref = "HEAD", path) {
    const args = ["show"];
    if (path) args.push(`${ref}:${path}`);
    else args.push(ref);
    return gitOut(this.repoDir, args);
  }

  /** Line-by-line authorship for a file, optionally a line range. */
  async blame(path, { start, end } = {}) {
    const args = ["blame", "--line-porcelain"];
    if (start && end) args.push("-L", `${Number(start)},${Number(end)}`);
    args.push("--", path);
    const { stdout } = await runGit(this.repoDir, args);
    // Collapse the porcelain output into compact per-line rows.
    const rows = [];
    let cur = null;
    for (const line of stdout.split("\n")) {
      if (/^[0-9a-f]{40} /.test(line)) {
        const [hash, , lineNo] = line.split(" ");
        cur = { hash: hash.slice(0, 12), line: Number(lineNo), author: null, summary: null, code: null };
      } else if (line.startsWith("author ")) {
        if (cur) cur.author = line.slice(7);
      } else if (line.startsWith("summary ")) {
        if (cur) cur.summary = line.slice(8);
      } else if (line.startsWith("\t")) {
        if (cur) { cur.code = line.slice(1); rows.push(cur); cur = null; }
      }
    }
    return rows;
  }

  /** Diff between two refs (e.g. main...feature or main..feature). */
  async diffRefs(from, to, { stat = false, paths = [] } = {}) {
    const args = ["diff", `${from}...${to}`];
    if (stat) args.push("--stat");
    if (paths.length) args.push("--", ...paths);
    return gitOut(this.repoDir, args);
  }

  /** Current branch, upstream tracking, remote origin URL, ahead/behind counts. */
  async repoInfo() {
    const branch = (await gitOut(this.repoDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    let upstream = null;
    try {
      upstream = (await gitOut(this.repoDir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])).trim();
    } catch {
      upstream = null; // no upstream configured
    }
    let originUrl = null;
    try {
      originUrl = (await gitOut(this.repoDir, ["remote", "get-url", "origin"])).trim();
    } catch {
      originUrl = null;
    }
    let ahead = null;
    let behind = null;
    if (upstream) {
      try {
        const counts = (await gitOut(this.repoDir, ["rev-list", "--left-right", "--count", `${upstream}...HEAD`])).trim();
        const [b, a] = counts.split(/\s+/).map((n) => Number(n));
        behind = b;
        ahead = a;
      } catch {
        // rev-list is not on the allow-list; fall through leaving null.
      }
    }
    return { branch, upstream, originUrl, ahead, behind, repoDir: this.repoDir };
  }

  // ---- Writes ------------------------------------------------------------

  async add(paths) {
    const list = paths && paths.length ? paths : ["-A"];
    await runGit(this.repoDir, ["add", ...list]);
    return `staged: ${list.join(", ")}`;
  }

  async commit(message, { all = false } = {}) {
    const args = ["commit", "-m", message];
    if (all) args.push("-a");
    const { stdout } = await runGit(this.repoDir, args);
    return stdout.trim();
  }

  /** Create and/or switch branches. create=true makes a new branch. */
  async branch(name, { create = false } = {}) {
    if (create) {
      const { stdout } = await runGit(this.repoDir, ["switch", "-c", name]);
      return stdout.trim() || `created and switched to ${name}`;
    }
    const { stdout } = await runGit(this.repoDir, ["switch", name]);
    return stdout.trim() || `switched to ${name}`;
  }

  async checkout(ref) {
    const { stdout, stderr } = await runGit(this.repoDir, ["checkout", ref]);
    return (stdout || stderr || "").trim() || `checked out ${ref}`;
  }

  async fetch({ remote = "origin", prune = false } = {}) {
    const args = ["fetch", remote];
    if (prune) args.push("--prune");
    const { stdout, stderr } = await runGit(this.repoDir, args);
    return (stdout || stderr || "").trim() || `fetched ${remote}`;
  }

  async pull({ remote, branch, rebase = false } = {}) {
    const args = ["pull"];
    if (rebase) args.push("--rebase");
    if (remote) args.push(remote);
    if (branch) args.push(branch);
    const { stdout, stderr } = await runGit(this.repoDir, args);
    return (stdout || stderr || "").trim();
  }

  /**
   * Push. For a new branch with no upstream, pass setUpstream to add -u, which
   * is the safe way to publish a fresh branch.
   */
  async push({ remote = "origin", branch, setUpstream = false } = {}) {
    const args = ["push"];
    if (setUpstream) args.push("-u");
    args.push(remote);
    if (branch) args.push(branch);
    const { stdout, stderr } = await runGit(this.repoDir, args);
    return (stdout || stderr || "").trim() || "pushed";
  }

  async merge(ref, { noFastForward = false } = {}) {
    const args = ["merge"];
    if (noFastForward) args.push("--no-ff");
    args.push(ref);
    const { stdout, stderr } = await runGit(this.repoDir, args);
    return (stdout || stderr || "").trim();
  }

  /** The URL of a remote, or null when it is not configured. */
  async remoteUrl(remote = "origin") {
    try {
      return (await gitOut(this.repoDir, ["remote", "get-url", remote])).trim() || null;
    } catch {
      return null;
    }
  }

  /** The current branch name, or null on a detached HEAD. */
  async currentBranch() {
    const name = (await gitOut(this.repoDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    return name && name !== "HEAD" ? name : null;
  }

  /**
   * Fetches `branch` from `source` (a remote name or URL) and switches to a
   * local branch `localName` at its tip. An existing local branch is only
   * fast-forwarded, never reset, so local commits are never lost.
   * Bitbucket Cloud has no pull-request refs, so a PR is checked out by its
   * source branch.
   */
  async checkoutFetchedBranch(source, branch, localName, { track } = {}) {
    // A branch name starting with "-" would be read by git as an option.
    if (branch.startsWith("-") || localName.startsWith("-")) {
      throw new Error(`refusing branch name that looks like an option: ${branch}`);
    }
    await runGit(this.repoDir, ["fetch", source, branch]);
    let exists = true;
    try {
      await runGit(this.repoDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${localName}`]);
    } catch {
      exists = false;
    }
    if (exists) {
      await runGit(this.repoDir, ["switch", localName]);
      const { stdout, stderr } = await runGit(this.repoDir, ["merge", "--ff-only", "FETCH_HEAD"]);
      return (stdout || stderr || "").trim() || `switched to ${localName}`;
    }
    const { stdout, stderr } = await runGit(this.repoDir, ["switch", "-c", localName, "FETCH_HEAD"]);
    if (track) {
      try {
        await runGit(this.repoDir, ["branch", `--set-upstream-to=${track}/${branch}`, localName]);
      } catch {
        // Upstream tracking is a convenience; the checkout itself succeeded.
      }
    }
    return (stdout || stderr || "").trim() || `created and switched to ${localName}`;
  }

  /** Stash actions: push (save), list, pop, apply. Drop/clear are denied. */
  async stash(action = "push", { message } = {}) {
    if (action === "push") {
      const args = ["stash", "push"];
      if (message) args.push("-m", message);
      const { stdout } = await runGit(this.repoDir, args);
      return stdout.trim() || "changes stashed";
    }
    if (["list", "pop", "apply"].includes(action)) {
      const { stdout } = await runGit(this.repoDir, ["stash", action]);
      return stdout.trim() || `stash ${action} done`;
    }
    throw new Error(`unsupported stash action "${action}"`);
  }
}
