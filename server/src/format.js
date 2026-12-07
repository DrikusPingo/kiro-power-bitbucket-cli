// Helpers that trim Bitbucket Cloud REST payloads into compact, context-friendly
// shapes. Bitbucket returns comment and description bodies as raw Markdown, so we
// only normalise punctuation and bound the length.

/** Trims, normalises punctuation, and caps the length of a text body. */
export function tidyText(text, maxLength = 4000) {
  const cleaned = (text ?? "")
    .replace(/\r/g, "")
    // Normalise common non-ASCII punctuation to plain ASCII so the output stays
    // clean UTF-8 without stray smart-quote / dash / nbsp artifacts.
    .replace(/\u00a0/g, " ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) + "\n...[truncated]" : cleaned;
}

/** Display name of a Bitbucket user object, tolerating nulls. */
function userName(user) {
  if (!user || typeof user !== "object") return null;
  return user.display_name ?? user.nickname ?? user.username ?? null;
}

/** A user as { name, uuid } so reviewers can be referenced in later calls. */
function userRef(user) {
  if (!user || typeof user !== "object") return null;
  return { name: userName(user), uuid: user.uuid ?? null, accountId: user.account_id ?? null };
}

/** Reduces participants to approval / changes-requested name lists and a decision. */
function reviewState(pr) {
  const participants = Array.isArray(pr.participants) ? pr.participants : [];
  const approvedBy = participants.filter((p) => p.state === "approved" || p.approved).map((p) => userName(p.user));
  const changesRequestedBy = participants.filter((p) => p.state === "changes_requested").map((p) => userName(p.user));
  const reviewerCount = Array.isArray(pr.reviewers) ? pr.reviewers.length : 0;
  let decision = "REVIEW_REQUIRED";
  if (changesRequestedBy.length > 0) decision = "CHANGES_REQUESTED";
  else if (approvedBy.length > 0 && (reviewerCount === 0 || approvedBy.length >= reviewerCount)) decision = "APPROVED";
  return { approvedBy, changesRequestedBy, decision };
}

/** Shapes a raw pull request payload into a compact summary object. */
export function summarisePullRequest(pr) {
  const review = reviewState(pr);
  return {
    kind: "pull_request",
    number: pr.id ?? null,
    title: pr.title ?? null,
    state: pr.state ?? null,
    isDraft: Boolean(pr.draft),
    author: userName(pr.author),
    reviewers: (pr.reviewers ?? []).map(userRef),
    approvedBy: review.approvedBy,
    changesRequestedBy: review.changesRequestedBy,
    reviewDecision: review.decision,
    baseRef: pr.destination?.branch?.name ?? null,
    headRef: pr.source?.branch?.name ?? null,
    sourceRepo: pr.source?.repository?.full_name ?? null,
    destinationRepo: pr.destination?.repository?.full_name ?? null,
    headCommit: pr.source?.commit?.hash ?? null,
    closeSourceBranch: Boolean(pr.close_source_branch),
    commentCount: pr.comment_count ?? 0,
    taskCount: pr.task_count ?? 0,
    created: pr.created_on ?? null,
    updated: pr.updated_on ?? null,
    mergeCommit: pr.merge_commit?.hash ?? null,
    closedBy: userName(pr.closed_by),
    declineReason: pr.reason || undefined,
    url: pr.links?.html?.href ?? null,
    body: tidyText(pr.description),
  };
}

/** Shapes a list row (pull request) into a compact object. */
export function summariseListRow(pr) {
  return {
    number: pr.id ?? null,
    title: pr.title ?? null,
    state: pr.state ?? null,
    isDraft: pr.draft === undefined ? undefined : Boolean(pr.draft),
    author: userName(pr.author),
    repository: pr.destination?.repository?.full_name ?? null,
    baseRef: pr.destination?.branch?.name ?? null,
    headRef: pr.source?.branch?.name ?? null,
    comments: pr.comment_count ?? undefined,
    updated: pr.updated_on ?? null,
    url: pr.links?.html?.href ?? null,
  };
}

/** Shapes a single comment into a compact object. */
export function summariseComment(c) {
  return {
    id: c.id ?? null,
    author: userName(c.user),
    created: c.created_on ?? null,
    updated: c.updated_on ?? null,
    parentId: c.parent?.id ?? null,
    path: c.inline?.path ?? null,
    line: c.inline ? (c.inline.to ?? c.inline.from ?? null) : null,
    resolved: c.resolution ? true : undefined,
    url: c.links?.html?.href ?? null,
    body: tidyText(c.content?.raw, 2000),
  };
}

/**
 * Splits a flat comment list into inline review threads and general
 * conversation comments. Bitbucket has no thread object: a thread is a root
 * inline comment plus every reply that points (directly or transitively) at it.
 * The thread id is the root comment's id, which is what resolve_review_thread
 * and reply_to_review_comment take.
 */
export function buildReviewThreads(comments) {
  const live = (Array.isArray(comments) ? comments : []).filter((c) => !c.deleted);
  const byId = new Map(live.map((c) => [c.id, c]));

  const rootOf = (c) => {
    let cur = c;
    const seen = new Set();
    while (cur.parent?.id && byId.has(cur.parent.id) && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = byId.get(cur.parent.id);
    }
    return cur;
  };

  const threads = new Map();
  const general = [];
  for (const c of live) {
    const root = rootOf(c);
    if (!root.inline) {
      general.push(summariseComment(c));
      continue;
    }
    if (!threads.has(root.id)) {
      threads.set(root.id, {
        id: root.id,
        path: root.inline.path ?? null,
        line: root.inline.to ?? root.inline.from ?? null,
        side: root.inline.to != null ? "RIGHT" : "LEFT",
        resolved: Boolean(root.resolution),
        outdated: Boolean(root.inline.outdated),
        comments: [],
      });
    }
    threads.get(root.id).comments.push(summariseComment(c));
  }
  return { threads: [...threads.values()], generalComments: general };
}

/** Maps a Bitbucket commit status state to a normalised bucket. */
const BUCKETS = { SUCCESSFUL: "pass", FAILED: "fail", INPROGRESS: "pending", STOPPED: "cancel" };

/** Rolls a pull request's commit statuses up into counts plus per-check rows. */
export function summariseChecks(statuses) {
  const rows = Array.isArray(statuses) ? statuses : [];
  const counts = {};
  for (const s of rows) {
    const bucket = BUCKETS[s.state] ?? "unknown";
    counts[bucket] = (counts[bucket] ?? 0) + 1;
  }
  return {
    total: rows.length,
    counts,
    checks: rows.map((s) => ({
      name: s.name ?? s.key ?? null,
      state: s.state ?? null,
      bucket: BUCKETS[s.state] ?? "unknown",
      link: s.url ?? null,
      completed: s.updated_on ?? null,
    })),
  };
}

/** Shapes a diffstat list into a compact summary plus per-file rows. */
export function summarisePrFiles(diffstat) {
  const files = Array.isArray(diffstat) ? diffstat : [];
  let additions = 0;
  let deletions = 0;
  const rows = files.map((f) => {
    additions += f.lines_added ?? 0;
    deletions += f.lines_removed ?? 0;
    return {
      path: f.new?.path ?? f.old?.path ?? null,
      oldPath: f.status === "renamed" ? (f.old?.path ?? null) : undefined,
      changeType: f.status ?? null,
      additions: f.lines_added ?? null,
      deletions: f.lines_removed ?? null,
    };
  });
  return { changedFiles: rows.length, additions, deletions, files: rows };
}

/** Shapes repository metadata into a compact object. */
export function summariseRepo(repo) {
  return {
    fullName: repo?.full_name ?? null,
    description: tidyText(repo?.description, 500),
    defaultBranch: repo?.mainbranch?.name ?? null,
    isPrivate: Boolean(repo?.is_private),
    isFork: Boolean(repo?.parent),
    parent: repo?.parent?.full_name ?? undefined,
    project: repo?.project?.name ?? undefined,
    url: repo?.links?.html?.href ?? null,
    cloneUrls: (repo?.links?.clone ?? []).map((c) => c.href).filter(Boolean),
  };
}

/**
 * Caps a raw unified diff so a huge PR cannot flood the model context. Keeps
 * whole lines and reports how much was dropped.
 */
export function tidyDiff(diff, maxLength = 60000) {
  const text = (diff ?? "").replace(/\r/g, "");
  if (text.length <= maxLength) return text;
  const kept = text.slice(0, maxLength);
  const lastNl = kept.lastIndexOf("\n");
  const clipped = lastNl > 0 ? kept.slice(0, lastNl) : kept;
  const droppedBytes = text.length - clipped.length;
  return `${clipped}\n...[diff truncated, ~${droppedBytes} more characters. Narrow with a path filter to see the rest.]`;
}
