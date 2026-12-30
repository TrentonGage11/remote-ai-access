export const OFFLINE_DRAFT_KEY_PREFIX = "remote-ai-access-offline-draft-v1:";
export const LAST_WORKSPACE_KEY = "remote-ai-access-last-workspace-v1";
export const OFFLINE_DRAFT_MAX_CHARS = 50_000;
export const OFFLINE_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function offlineDraftKey(workspaceCode) {
  return `${OFFLINE_DRAFT_KEY_PREFIX}${workspaceCode}`;
}

/** Returns "saved", "truncated", "cleared" or "failed". */
export function writeOfflineDraft(storage, workspaceCode, value, now = Date.now()) {
  const text = String(value || "");
  try {
    if (!text.trim()) {
      storage.removeItem(offlineDraftKey(workspaceCode));
      return "cleared";
    }
    storage.setItem(offlineDraftKey(workspaceCode), JSON.stringify({
      value: text.slice(0, OFFLINE_DRAFT_MAX_CHARS),
      savedAt: now,
      expiresAt: now + OFFLINE_DRAFT_TTL_MS
    }));
    return text.length > OFFLINE_DRAFT_MAX_CHARS ? "truncated" : "saved";
  } catch {
    return "failed";
  }
}

function parseDraft(raw, now) {
  if (!raw) return { value: "", expired: false };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.value !== "string") return { value: "", expired: true };
    return Number(parsed.expiresAt) > now ? { value: parsed.value, expired: false } : { value: "", expired: true };
  } catch {
    // Drafts from the first release were stored as plain text.
    return { value: raw, expired: false };
  }
}

export function readOfflineDraft(storage, workspaceCode, now = Date.now()) {
  try {
    return parseDraft(storage.getItem(offlineDraftKey(workspaceCode)), now).value;
  } catch {
    return "";
  }
}

/** Removes expired drafts of every workspace and returns how many there were. */
export function pruneOfflineDrafts(storage, now = Date.now()) {
  let removed = 0;
  try {
    const keys = [];
    for (let index = 0; index < storage.length; index += 1) keys.push(storage.key(index));
    for (const key of keys) {
      if (!String(key || "").startsWith(OFFLINE_DRAFT_KEY_PREFIX)) continue;
      if (!parseDraft(storage.getItem(key), now).expired) continue;
      storage.removeItem(key);
      removed += 1;
    }
  } catch {
    // Storage can be blocked by the browser.
  }
  return removed;
}

/** The server names the workspace, so an offline page has to remember it. */
export function rememberWorkspace(storage, workspaceCode) {
  try { storage.setItem(LAST_WORKSPACE_KEY, workspaceCode); } catch { /* Storage can be blocked. */ }
}

export function recallWorkspace(storage) {
  try { return storage.getItem(LAST_WORKSPACE_KEY) || ""; } catch { return ""; }
}
