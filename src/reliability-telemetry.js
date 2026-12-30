export const CLIENT_RELIABILITY_EVENTS = Object.freeze([
  "draft-recovered",
  "draft-recovered-offline",
  "draft-expired",
  "draft-save-failed"
]);

const SERVER_EVENTS = Object.freeze([
  "git-trigger-run",
  "git-trigger-error",
  "git-trigger-recovered",
  "git-history-export",
  "git-history-export-skipped",
  "git-history-import",
  "git-history-import-failed"
]);
const KNOWN_EVENTS = new Set([...CLIENT_RELIABILITY_EVENTS, ...SERVER_EVENTS]);
const MAX_WORKSPACES = 500;

/** Counts only: no paths, prompts or names are kept. Counters restart with the server. */
export function createReliabilityTelemetry(now = () => new Date()) {
  const startedAt = now().toISOString();
  const workspaces = new Map();
  return {
    record(workspaceCode, event) {
      if (!KNOWN_EVENTS.has(event)) return false;
      const code = String(workspaceCode || "");
      let counters = workspaces.get(code);
      if (!counters) {
        if (workspaces.size >= MAX_WORKSPACES) workspaces.delete(workspaces.keys().next().value);
        counters = {};
        workspaces.set(code, counters);
      }
      const entry = counters[event] || { count: 0, lastAt: null };
      counters[event] = { count: entry.count + 1, lastAt: now().toISOString() };
      return true;
    },
    summary(workspaceCode) {
      return { since: startedAt, events: { ...(workspaces.get(String(workspaceCode || "")) || {}) } };
    }
  };
}
