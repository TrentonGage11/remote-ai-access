import { isManagedGitPath, parseGitStatusPorcelain } from "./git-change-center.js";
import { normalizeGitChangeTrigger } from "./agent-recipe-schedule.js";

const MAX_TRACKED_PATHS = 2000;
const MAX_WAIT_DEBOUNCE_MULTIPLIER = 6;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 15 * 60_000;
const DELETED = "deleted";

export function normalizeGitTriggerPath(value) {
  const parts = [];
  for (const part of String(value || "").replaceAll("\\", "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

export function globPathMatches(patternValue, pathValue) {
  const pattern = normalizeGitTriggerPath(patternValue);
  const target = normalizeGitTriggerPath(pathValue);
  if (!pattern || !target) return false;
  const patternParts = pattern.split("/");
  const targetParts = target.split("/");
  const memo = new Map();
  const segmentMatches = (segment, text) => {
    let si = 0, ti = 0, star = -1, backtrack = 0;
    while (ti < text.length) {
      if (si < segment.length && segment[si] === "*") { star = si++; backtrack = ti; continue; }
      if (si < segment.length && segment[si] === text[ti]) { si += 1; ti += 1; continue; }
      if (star < 0) return false;
      si = star + 1;
      ti = ++backtrack;
    }
    while (si < segment.length && segment[si] === "*") si += 1;
    return si === segment.length;
  };
  const match = (pi, ti) => {
    // A pattern that is used up matches the path itself and everything below it.
    if (pi === patternParts.length) return true;
    const key = `${pi}:${ti}`;
    if (memo.has(key)) return memo.get(key);
    let result = false;
    if (patternParts[pi] === "**") result = match(pi + 1, ti) || (ti < targetParts.length && match(pi, ti + 1));
    else if (ti < targetParts.length) result = segmentMatches(patternParts[pi], targetParts[ti]) && match(pi + 1, ti + 1);
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

function requireGit(result, label) {
  if (result?.code) throw new Error(`${label} failed: ${String(result.stderr || "git returned an error").trim().slice(0, 200)}`);
  return String(result?.stdout || "");
}

/**
 * Reads the workspace Git state. Throws when Git cannot answer, so that a
 * timeout or a locked repository is never mistaken for a change.
 * runGit(args) resolves to { stdout, stderr, code }; signature(path) resolves
 * to a string that changes when the file's content does.
 */
export async function readGitTriggerState(runGit, signature) {
  const branch = requireGit(await runGit(["branch", "--show-current"]), "git branch").trim();
  const headResult = await runGit(["rev-parse", "--verify", "-q", "HEAD"]);
  // An unborn branch exits non-zero without a message.
  if (headResult.code && String(headResult.stderr || "").trim()) requireGit(headResult, "git rev-parse");
  const head = headResult.code ? "" : String(headResult.stdout || "").trim();
  const status = requireGit(await runGit(["status", "--porcelain=v1", "-z", "--branch", "--untracked-files=all"]), "git status");
  if (!head && !status.startsWith("## No commits yet")) throw new Error("git HEAD is temporarily unavailable");
  const paths = [...new Set(parseGitStatusPorcelain(status).files
    .flatMap((item) => [item.path, item.originalPath])
    .filter(Boolean)
    .map(normalizeGitTriggerPath)
    .filter((item) => item && !isManagedGitPath(item)))].sort();
  const files = {};
  for (const item of paths.slice(0, MAX_TRACKED_PATHS)) files[item] = await signature(item);
  return { branch, head, files, overflow: Math.max(0, paths.length - MAX_TRACKED_PATHS) };
}

/**
 * Lists the paths whose content changed between two states. A commit of edits
 * that were already seen is not a new change.
 */
export async function listGitTriggerChanges(previous, current, runGit, signature) {
  const changed = new Set();
  let unknown = false;
  const headChanged = previous.head !== current.head;
  if (headChanged && previous.head && !current.head) throw new Error("git HEAD is temporarily unavailable");
  const committed = new Set();
  if (headChanged && current.head) {
    const result = previous.head
      ? await runGit(["diff", "--name-only", "--no-renames", "-z", previous.head, current.head])
      : await runGit(["ls-tree", "-r", "-z", "--name-only", current.head]);
    // The old commit can be gone after a history rewrite.
    if (result.code) unknown = true;
    else for (const item of String(result.stdout || "").split("\0")) {
      const normalized = normalizeGitTriggerPath(item);
      if (normalized && !isManagedGitPath(normalized)) committed.add(normalized);
    }
  }
  for (const item of committed) {
    const seen = previous.files[item];
    if (seen === undefined || seen !== await signature(item)) changed.add(item);
  }
  for (const [item, value] of Object.entries(current.files)) {
    if (previous.files[item] !== value && !(previous.files[item] === undefined && committed.has(item))) changed.add(item);
  }
  for (const item of Object.keys(previous.files)) {
    if (current.files[item] === undefined && !committed.has(item)) changed.add(item);
  }
  if ((previous.overflow || 0) !== (current.overflow || 0)) unknown = true;
  return { paths: [...changed], unknown, branchChanged: previous.branch !== current.branch };
}

export function gitChangesMatchTrigger(gitChange, branch, changes) {
  const trigger = normalizeGitChangeTrigger(gitChange);
  if (!trigger.enabled || (trigger.branch && trigger.branch !== branch)) return false;
  if (changes.unknown) return true;
  if (!trigger.paths.length) return changes.paths.length > 0 || changes.branchChanged;
  return changes.paths.some((item) => trigger.paths.some((pattern) => globPathMatches(pattern, item)));
}

export function markGitTriggerPending(schedule, nowMs) {
  const now = new Date(nowMs).toISOString();
  schedule.gitPendingSince = now;
  schedule.gitPendingFirstAt = schedule.gitPendingFirstAt || now;
}

export function clearGitTriggerPending(schedule) {
  schedule.gitPendingSince = null;
  schedule.gitPendingFirstAt = null;
}

/** A workspace that never goes quiet still runs after six debounce periods. */
export function isGitTriggerDue(schedule, nowMs) {
  if (!schedule.gitPendingSince) return false;
  const debounceMs = normalizeGitChangeTrigger(schedule.gitChange).debounceMinutes * 60_000;
  const firstMs = Date.parse(schedule.gitPendingFirstAt || schedule.gitPendingSince);
  return nowMs - Date.parse(schedule.gitPendingSince) >= debounceMs
    || nowMs - firstMs >= debounceMs * MAX_WAIT_DEBOUNCE_MULTIPLIER;
}

/** Forgets the baseline, so the next poll starts watching from that moment. */
export function resetGitTrigger(schedule) {
  schedule.gitState = null;
  schedule.gitRunJobId = null;
  schedule.gitErrorCount = 0;
  schedule.gitLastError = null;
  schedule.gitRetryAt = null;
  clearGitTriggerPending(schedule);
  for (const legacy of ["gitChangeFingerprint", "gitHead", "gitPendingFingerprint", "gitTriggerInFlight"]) delete schedule[legacy];
}

export function recordGitTriggerError(schedule, error, nowMs) {
  schedule.gitErrorCount = Number(schedule.gitErrorCount || 0) + 1;
  schedule.gitLastError = String(error?.message || error).slice(0, 240);
  const backoff = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.min(10, schedule.gitErrorCount - 1));
  schedule.gitRetryAt = new Date(nowMs + backoff).toISOString();
}

export function clearGitTriggerError(schedule) {
  if (!schedule.gitErrorCount && !schedule.gitLastError && !schedule.gitRetryAt) return false;
  schedule.gitErrorCount = 0;
  schedule.gitLastError = null;
  schedule.gitRetryAt = null;
  return true;
}

export function describeGitTrigger(schedule) {
  if (!schedule?.gitChange?.enabled) return null;
  let status = "watching";
  if (!schedule.enabled) status = "disabled";
  else if (schedule.gitErrorCount) status = "error";
  else if (schedule.gitRunJobId) status = "running";
  else if (schedule.gitPendingSince) status = "pending";
  else if (!schedule.gitState) status = "starting";
  return {
    status,
    pendingSince: schedule.gitPendingSince || null,
    lastTriggeredAt: schedule.lastGitChangeAt || null,
    runs: Number(schedule.gitRunCount || 0),
    errors: Number(schedule.gitErrorCount || 0),
    lastError: schedule.gitLastError || null,
    retryAt: schedule.gitRetryAt || null
  };
}

export function fileSignatureFromStat(stat) {
  return stat ? `${stat.size}:${Math.trunc(stat.mtimeMs)}:${stat.mode & 0o111 ? "x" : "-"}` : DELETED;
}
