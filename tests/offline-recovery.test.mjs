import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  LAST_WORKSPACE_KEY,
  OFFLINE_DRAFT_MAX_CHARS,
  OFFLINE_DRAFT_TTL_MS,
  offlineDraftKey,
  pruneOfflineDrafts,
  readOfflineDraft,
  recallWorkspace,
  rememberWorkspace,
  writeOfflineDraft
} from "../public/offline-drafts.js";
import { createReliabilityTelemetry } from "../src/reliability-telemetry.js";

function memoryStorage() {
  const items = new Map();
  return {
    get length() { return items.size; },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => { items.set(key, String(value)); },
    removeItem: (key) => { items.delete(key); }
  };
}

test("drafts are kept per workspace for seven days", () => {
  const storage = memoryStorage();
  assert.equal(writeOfflineDraft(storage, "alpha", "hello", 0), "saved");
  assert.equal(readOfflineDraft(storage, "alpha", OFFLINE_DRAFT_TTL_MS - 1), "hello");
  assert.equal(readOfflineDraft(storage, "beta", 1), "");
  assert.equal(readOfflineDraft(storage, "alpha", OFFLINE_DRAFT_TTL_MS), "");
  assert.equal(writeOfflineDraft(storage, "alpha", "  ", 0), "cleared");
  assert.equal(storage.length, 0);
});

test("says when a draft was cut or not saved", () => {
  const storage = memoryStorage();
  assert.equal(writeOfflineDraft(storage, "a", "x".repeat(OFFLINE_DRAFT_MAX_CHARS + 1), 0), "truncated");
  assert.equal(readOfflineDraft(storage, "a", 1).length, OFFLINE_DRAFT_MAX_CHARS);
  assert.equal(writeOfflineDraft({ setItem() { throw new Error("quota"); } }, "a", "x"), "failed");
  assert.equal(writeOfflineDraft(null, "a", "x"), "failed");
  assert.equal(readOfflineDraft(null, "a"), "");
});

test("prunes expired and damaged drafts of every workspace, and nothing else", () => {
  const storage = memoryStorage();
  writeOfflineDraft(storage, "old", "x", 0);
  writeOfflineDraft(storage, "new", "y", OFFLINE_DRAFT_TTL_MS);
  storage.setItem(offlineDraftKey("damaged"), "{}");
  storage.setItem(offlineDraftKey("legacy"), "plain text");
  storage.setItem("unrelated", "{}");
  assert.equal(pruneOfflineDrafts(storage, OFFLINE_DRAFT_TTL_MS + 1), 2);
  assert.equal(readOfflineDraft(storage, "new", OFFLINE_DRAFT_TTL_MS + 1), "y");
  assert.equal(readOfflineDraft(storage, "legacy"), "plain text");
  assert.equal(storage.getItem("unrelated"), "{}");
});

test("remembers the workspace for an offline start", () => {
  const storage = memoryStorage();
  assert.equal(recallWorkspace(storage), "");
  rememberWorkspace(storage, "alpha");
  assert.equal(storage.getItem(LAST_WORKSPACE_KEY), "alpha");
  assert.equal(recallWorkspace(storage), "alpha");
  assert.equal(recallWorkspace(null), "");
});

test("the offline cache holds the exact files that the chat page loads", async () => {
  const read = (name) => readFile(new URL(`../public/${name}`, import.meta.url), "utf8");
  const [sw, html, app] = await Promise.all([read("sw.js"), read("index.html"), read("app.js")]);
  const shell = new Set(JSON.parse(/const SHELL = (\[[^\]]*\]);/.exec(sw)[1]));
  const base = "https://app.invalid/";
  const wanted = [
    ...[...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g), ...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((match) => match[1]),
    ...[...app.matchAll(/^(?:import .*?|\} )from "([^"]+)";/gm)].map((match) => match[1])
  ].map((item) => new URL(item, base)).filter((url) => url.origin === new URL(base).origin);
  assert.ok(wanted.length >= 7);
  assert.match(html, /rel="manifest"[^>]*crossorigin="use-credentials"/, "without cookies the manifest gets a 401");
  assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)/, "the Content Security Policy blocks inline scripts");
  for (const url of wanted) assert.ok(shell.has(url.pathname + url.search), `${url.pathname}${url.search} is missing from SHELL`);
});

test("telemetry counts known events per workspace", () => {
  const telemetry = createReliabilityTelemetry(() => new Date(0));
  assert.equal(telemetry.record("alpha", "draft-recovered"), true);
  assert.equal(telemetry.record("alpha", "draft-recovered"), true);
  assert.equal(telemetry.record("alpha", "__proto__"), false);
  assert.equal(telemetry.summary("alpha").events["draft-recovered"].count, 2);
  assert.deepEqual(telemetry.summary("beta").events, {});
});
