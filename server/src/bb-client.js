// Bitbucket Cloud client over the REST API 2.0.
//
// Unlike GitHub there is no first-party pull request CLI for Bitbucket Cloud, so
// this power talks to https://api.bitbucket.org/2.0 directly. Authentication is
// HTTP Basic with the user's Atlassian account email and an API token (app
// passwords are retired). Credentials live in a per-user config file outside the
// power folder, exactly like the Jira power.
//
// This client performs BOTH reads and writes, bounded two ways:
//   1. an allow-list of (method, path) shapes - anything else cannot run;
//   2. a deny check - DELETE is never allowed, and a merge without an explicit
//      confirm flag is refused before the request is sent.
//
// Credentials are only ever sent to api.bitbucket.org. Pagination `next` links
// are followed only when they point at that same origin.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const API_ORIGIN = "https://api.bitbucket.org";
const API_PREFIX = "/2.0";
const TIMEOUT_MS = 60_000;

// Where the power keeps its config and fallback data. Outside the power folder,
// which is wiped and recopied on every update. PLUGIN_DATA is the host-provided
// per-plugin directory; fall back to the Kiro powers data dir when absent.
export const DATA_DIR = join(homedir(), ".kiro", "powers", "data", "kiro-power-bitbucket-cli");

function resolveConfigDir(env = process.env) {
  const pluginData = (env.PLUGIN_DATA ?? "").trim();
  if (pluginData && !pluginData.startsWith("${")) return pluginData;
  return DATA_DIR;
}

export const CONFIG_DIR = resolveConfigDir();
export const CONFIG_PATH = join(CONFIG_DIR, "config.json");

const CONFIG_TEMPLATE = { email: "", apiToken: "", workspace: "" };

function ensureConfigFile() {
  if (existsSync(CONFIG_PATH)) return false;
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(CONFIG_TEMPLATE, null, 2) + "\n", "utf8");
  return true;
}

function readConfigFile() {
  if (!existsSync(CONFIG_PATH)) return {};
  let raw;
  try {
    raw = readFileSync(CONFIG_PATH, "utf8");
  } catch (err) {
    throw new Error(`Could not read config file ${CONFIG_PATH}: ${err.message}`);
  }
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    throw new Error(`Config file ${CONFIG_PATH} is not valid JSON. Expected keys: email, apiToken, workspace.`);
  }
}

/**
 * Resolves the Bitbucket credentials. The config file wins, environment
 * variables are the fallback. `workspace` is optional: it is the default
 * workspace used when a repo is given as a bare slug.
 *
 * @returns {{ email: string, apiToken: string, workspace: string }}
 */
export function readConfig(env = process.env) {
  const created = ensureConfigFile();
  const file = readConfigFile();

  // Ignore unsubstituted "${VAR}" placeholders some launchers pass literally.
  const clean = (value) => {
    const str = (value ?? "").toString().trim();
    return str.startsWith("${") ? "" : str;
  };

  const email = clean(file.email) || clean(env.BITBUCKET_EMAIL);
  const apiToken = clean(file.apiToken) || clean(env.BITBUCKET_API_TOKEN);
  const workspace = clean(file.workspace) || clean(env.BITBUCKET_WORKSPACE);

  const missing = [];
  if (!email) missing.push("email");
  if (!apiToken) missing.push("apiToken");

  if (missing.length > 0) {
    const lead = created
      ? `Created a new config file at ${CONFIG_PATH}.`
      : `Config file ${CONFIG_PATH} is missing value(s): ${missing.join(", ")}.`;
    throw new Error(
      `${lead} Open it and fill in:\n` +
      `  email     - your Atlassian account email\n` +
      `  apiToken  - a Bitbucket API token (id.atlassian.com > Security > API tokens > Create API token with scopes)\n` +
      `  workspace - optional default workspace slug, used when a repo is given as a bare slug\n` +
      `Then reconnect the bitbucket-cli server.`
    );
  }
  return { email, apiToken, workspace };
}

// ---- Repo references ------------------------------------------------------

const NAME_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Normalises a repo reference to "workspace/slug". Accepts "workspace/slug", a
 * bitbucket.org https or ssh URL, or a bare slug (uses defaultWorkspace).
 * Returns null when nothing usable is given; throws on a malformed value.
 */
export function parseRepo(value, defaultWorkspace) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  let v = String(value).trim();
  const urlMatch = v.match(/bitbucket\.org[/:]([^/]+)\/([^/?#]+?)(?:\.git)?(?:[/?#].*)?$/i);
  if (urlMatch) v = `${urlMatch[1]}/${urlMatch[2]}`;
  const parts = v.split("/");
  if (parts.length === 1 && defaultWorkspace) parts.unshift(defaultWorkspace);
  if (parts.length !== 2 || !parts.every((p) => NAME_RE.test(p))) {
    throw new Error(
      `Invalid repository "${value}". Use WORKSPACE/REPO_SLUG, a bitbucket.org URL, or a bare slug ` +
      `with a default workspace set in ${CONFIG_PATH}.`
    );
  }
  return `${parts[0]}/${parts[1]}`;
}

/** Splits a normalised "workspace/slug" and URL-encodes each part for a path. */
function repoPath(repo) {
  const [ws, slug] = repo.split("/");
  return `/repositories/${encodeURIComponent(ws)}/${encodeURIComponent(slug)}`;
}

// ---- Allow-list and deny check --------------------------------------------

const SEG = "[^/]+";
const PRS = `^/repositories/${SEG}/${SEG}/pullrequests`;
const ALLOWED = [
  ["GET", /^\/user$/],
  ["GET", new RegExp(`^/repositories/${SEG}/${SEG}$`)],
  ["GET", new RegExp(`${PRS}$`)],
  ["POST", new RegExp(`${PRS}$`)],
  ["GET", new RegExp(`${PRS}/\\d+$`)],
  ["PUT", new RegExp(`${PRS}/\\d+$`)],
  ["GET", new RegExp(`${PRS}/\\d+/(comments|diff|diffstat|statuses)$`)],
  ["POST", new RegExp(`${PRS}/\\d+/(comments|approve|request-changes|merge)$`)],
  ["POST", new RegExp(`${PRS}/\\d+/comments/\\d+/resolve$`)],
];

function isAllowed(method, path) {
  return ALLOWED.some(([m, re]) => m === method && re.test(path));
}

function denyReason(method, path, confirmed) {
  if (method === "DELETE") return "DELETE requests are not permitted by this power";
  if (method === "POST" && /\/merge$/.test(path) && !confirmed) {
    return "merge requires explicit confirmation (set confirm:true on the merge tool)";
  }
  return null;
}

// ---- Client ---------------------------------------------------------------

export class BbClient {
  constructor(config) {
    this.config = config;
    this.authHeader = "Basic " + Buffer.from(`${config.email}:${config.apiToken}`).toString("base64");
  }

  /** Sends one request. Returns { status, data } with JSON parsed, or text when accept is "text". */
  async _send(method, urlOrPath, { query, body, accept = "json", confirmed = false } = {}) {
    const url = urlOrPath.startsWith("https://")
      ? new URL(urlOrPath)
      : new URL(API_ORIGIN + API_PREFIX + urlOrPath);
    if (url.origin !== API_ORIGIN) {
      throw new Error(`Refusing to send credentials to ${url.origin}; only ${API_ORIGIN} is permitted.`);
    }
    const path = url.pathname.startsWith(API_PREFIX) ? url.pathname.slice(API_PREFIX.length) : url.pathname;
    if (!isAllowed(method, path)) {
      throw new Error(`Refusing to run Bitbucket request outside this power's allow-list: ${method} ${path}`);
    }
    const denied = denyReason(method, path, confirmed);
    if (denied) throw new Error(`Refused: ${denied}.`);

    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) v.forEach((item) => url.searchParams.append(k, String(item)));
      else url.searchParams.set(k, String(v));
    }

    const headers = {
      Authorization: this.authHeader,
      Accept: accept === "text" ? "text/plain, */*" : "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if (err?.name === "TimeoutError") throw new Error(`Bitbucket request timed out after ${TIMEOUT_MS / 1000}s: ${method} ${path}`);
      throw new Error(`Could not reach Bitbucket (${method} ${path}): ${err.cause?.message ?? err.message}`);
    }

    const text = await res.text();
    if (!res.ok) throw new Error(describeHttpError(res.status, text, method, path));
    if (accept === "text") return { status: res.status, data: text };
    if (!text.trim()) return { status: res.status, data: null };
    try {
      return { status: res.status, data: JSON.parse(text) };
    } catch {
      throw new Error(`Bitbucket returned a non-JSON response for ${method} ${path}`);
    }
  }

  /** Follows `next` links (same origin only) until `max` items are collected. */
  async _paged(path, query = {}, max = 100) {
    const values = [];
    let next = null;
    let first = true;
    while (values.length < max) {
      const { data } = first
        ? await this._send("GET", path, { query: { pagelen: Math.min(max, 100), ...query } })
        : await this._send("GET", next);
      first = false;
      values.push(...(data?.values ?? []));
      next = data?.next ?? null;
      if (!next) break;
    }
    return values.slice(0, max);
  }

  // ---- Auth / discovery -----------------------------------------------------

  /** Confirms the credentials work. Throws on 401; other failures (scopes) are tolerated by the caller. */
  async checkAuth() {
    return (await this._send("GET", "/user")).data;
  }

  async currentUser() {
    return (await this._send("GET", "/user")).data;
  }

  // ---- Reads ----------------------------------------------------------------

  async getRepo(repo) {
    return (await this._send("GET", repoPath(repo))).data;
  }

  async getPullRequest(repo, id) {
    return (await this._send("GET", `${repoPath(repo)}/pullrequests/${Number(id)}`)).data;
  }

  /** state is OPEN|MERGED|DECLINED|SUPERSEDED|all. q is an optional BBQL filter. */
  async listPullRequests(repo, { state = "OPEN", q, limit = 25 } = {}) {
    const states = state === "all" ? ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"] : [state];
    return this._paged(`${repoPath(repo)}/pullrequests`, { state: states, q, sort: "-updated_on" }, limit);
  }

  /** All comments (inline and general, with replies), oldest first. */
  async getComments(repo, id, max = 500) {
    return this._paged(`${repoPath(repo)}/pullrequests/${Number(id)}/comments`, { sort: "created_on" }, max);
  }

  async getDiff(repo, id) {
    return (await this._send("GET", `${repoPath(repo)}/pullrequests/${Number(id)}/diff`, { accept: "text" })).data;
  }

  async getDiffstat(repo, id) {
    return this._paged(`${repoPath(repo)}/pullrequests/${Number(id)}/diffstat`, {}, 500);
  }

  async getStatuses(repo, id) {
    return this._paged(`${repoPath(repo)}/pullrequests/${Number(id)}/statuses`, {}, 200);
  }

  // ---- Reviewer writes ------------------------------------------------------

  async approve(repo, id) {
    return (await this._send("POST", `${repoPath(repo)}/pullrequests/${Number(id)}/approve`)).data;
  }

  async requestChanges(repo, id) {
    return (await this._send("POST", `${repoPath(repo)}/pullrequests/${Number(id)}/request-changes`)).data;
  }

  /**
   * Post a comment. Pass `inline` ({ path, to } or { path, from }) for a diff
   * comment and `parentId` to reply within a thread.
   */
  async addComment(repo, id, { raw, inline, parentId }) {
    const body = { content: { raw } };
    if (inline) body.inline = inline;
    if (parentId) body.parent = { id: Number(parentId) };
    return (await this._send("POST", `${repoPath(repo)}/pullrequests/${Number(id)}/comments`, { body })).data;
  }

  async resolveComment(repo, id, commentId) {
    return (
      await this._send("POST", `${repoPath(repo)}/pullrequests/${Number(id)}/comments/${Number(commentId)}/resolve`)
    ).data;
  }

  // ---- Author writes --------------------------------------------------------

  async createPullRequest(repo, { title, description, head, base, draft, closeSourceBranch, reviewers }) {
    const body = { title, source: { branch: { name: head } } };
    if (description) body.description = description;
    if (base) body.destination = { branch: { name: base } };
    if (draft) body.draft = true;
    if (closeSourceBranch) body.close_source_branch = true;
    if (reviewers?.length) body.reviewers = reviewers;
    return (await this._send("POST", `${repoPath(repo)}/pullrequests`, { body })).data;
  }

  /** Partial update. Only the keys present in `fields` are sent. */
  async updatePullRequest(repo, id, fields) {
    return (await this._send("PUT", `${repoPath(repo)}/pullrequests/${Number(id)}`, { body: fields })).data;
  }

  /** Gated: the merge tool sets `confirmed` only after the caller opts in. */
  async merge(repo, id, { strategy, closeSourceBranch, message, confirmed }) {
    const body = { merge_strategy: strategy };
    if (closeSourceBranch !== undefined) body.close_source_branch = closeSourceBranch;
    if (message) body.message = message;
    return this._send("POST", `${repoPath(repo)}/pullrequests/${Number(id)}/merge`, { body, confirmed });
  }
}

function describeHttpError(status, text, method, path) {
  let detail = text.trim().slice(0, 800);
  try {
    const j = JSON.parse(text);
    detail = j?.error?.message ?? j?.message ?? detail;
    if (j?.error?.fields) detail += ` (${JSON.stringify(j.error.fields).slice(0, 400)})`;
  } catch {
    // keep raw text
  }
  const where = `${method} ${path}`;
  if (status === 401) {
    return `Bitbucket rejected the credentials (401) for ${where}. Check email and apiToken in ${CONFIG_PATH}.`;
  }
  if (status === 403) {
    return `Bitbucket denied access (403) for ${where}: ${detail}. The API token may be missing a scope (read:repository, read:pullrequest, write:pullrequest, read:user).`;
  }
  if (status === 404) {
    return `Not found (404) for ${where}. Check the repository and number, and that the token can see this repository.`;
  }
  return `Bitbucket returned ${status} for ${where}: ${detail}`;
}
