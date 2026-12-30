import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promises as fsp, rmSync } from "node:fs";

import {
  clearGitTriggerError,
  describeGitTrigger,
  fileSignatureFromStat,
  gitChangesMatchTrigger,
  globPathMatches,
  isGitTriggerDue,
  listGitTriggerChanges,
  markGitTriggerPending,
  readGitTriggerState,
  recordGitTriggerError,
  resetGitTrigger
} from "../src/git-recipe-trigger.js";

const temporary = [];
process.on("exit", () => temporary.forEach((item) => rmSync(item, { recursive: true, force: true })));

async function createRepo() {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-trigger-test-"));
  temporary.push(root);
  const git = (args) => new Promise((resolve) => execFile("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false", ...args
  ], { cwd: root }, (error, stdout, stderr) => resolve({ stdout, stderr, code: error ? error.code || 1 : 0 })));
  const signature = async (item) => fileSignatureFromStat(await fsp.lstat(path.join(root, item)).catch(() => null));
  const write = async (item, content) => {
    await fsp.mkdir(path.dirname(path.join(root, item)), { recursive: true });
    await fsp.writeFile(path.join(root, item), content);
  };
  const commit = async (message) => {
    await git(["add", "-A"]);
    assert.equal((await git(["commit", "-m", message])).code, 0);
  };
  assert.equal((await git(["init", "-b", "main"])).code, 0);
  return {
    git, write, commit,
    read: () => readGitTriggerState(git, signature),
    changes: (before, after) => listGitTriggerChanges(before, after, git, signature)
  };
}

const trigger = (paths = [], branch = "") => ({ enabled: true, branch, paths, debounceMinutes: 5 });

test("sees a second edit to a file that was already modified", async () => {
  const repo = await createRepo();
  await repo.write("src/a.js", "one");
  await repo.commit("first");
  await repo.write("src/a.js", "one two");
  const before = await repo.read();
  await repo.write("src/a.js", "one two three");
  assert.deepEqual((await repo.changes(before, await repo.read())).paths, ["src/a.js"]);
});

test("a path filter ignores other edits while a matching file is dirty", async () => {
  const repo = await createRepo();
  await repo.write("src/a.js", "one");
  await repo.commit("first");
  await repo.write("src/a.js", "dirty");
  const before = await repo.read();
  await repo.write("docs/readme.md", "new");
  const changes = await repo.changes(before, await repo.read());
  assert.deepEqual(changes.paths, ["docs/readme.md"]);
  assert.equal(gitChangesMatchTrigger(trigger(["src"]), "main", changes), false);
  assert.equal(gitChangesMatchTrigger(trigger(["docs/**"]), "main", changes), true);
});

test("committing edits that were already seen is not a new change", async () => {
  const repo = await createRepo();
  await repo.write("a.txt", "one");
  await repo.commit("first");
  await repo.write("a.txt", "two!");
  await repo.write("new.txt", "new");
  const before = await repo.read();
  await repo.commit("snapshot");
  const changes = await repo.changes(before, await repo.read());
  assert.deepEqual(changes.paths, []);
  assert.equal(gitChangesMatchTrigger(trigger(), "main", changes), false);
});

test("reports committed, deleted and non-ASCII paths, and the first commit", async () => {
  const repo = await createRepo();
  const empty = await repo.read();
  assert.equal(empty.head, "");
  await repo.write("src/caf\u00e9 menu.js", "one");
  await repo.write("gone.txt", "bye");
  await repo.commit("first");
  const first = await repo.read();
  assert.deepEqual((await repo.changes(empty, first)).paths.sort(), ["gone.txt", "src/caf\u00e9 menu.js"]);
  await repo.git(["rm", "-q", "gone.txt"]);
  await repo.write("src/caf\u00e9 menu.js", "one two");
  await repo.commit("second");
  assert.deepEqual((await repo.changes(first, await repo.read())).paths.sort(), ["gone.txt", "src/caf\u00e9 menu.js"]);
});

test("server-managed files never count as changes", async () => {
  const repo = await createRepo();
  await repo.write("a.txt", "one");
  await repo.commit("first");
  const before = await repo.read();
  await repo.write(".audit-log.jsonl", "{}\n");
  await repo.write(".cache/x", "x");
  assert.deepEqual((await repo.changes(before, await repo.read())).paths, []);
});

test("a Git failure is an error, not a change", async () => {
  const failing = async () => ({ stdout: "", stderr: "", code: 1 });
  await assert.rejects(readGitTriggerState(failing, async () => ""), /git branch failed/);
  const statusTimesOut = async (args) => args[0] === "status"
    ? { stdout: "", stderr: "", code: 1 }
    : { stdout: args[0] === "branch" ? "main\n" : "abc\n", stderr: "", code: 0 };
  await assert.rejects(readGitTriggerState(statusTimesOut, async () => ""), /git status failed/);
  const headTimesOut = async (args) => args[0] === "rev-parse"
    ? { stdout: "", stderr: "", code: 1 }
    : { stdout: args[0] === "branch" ? "main\n" : "## main\0", stderr: "", code: 0 };
  await assert.rejects(readGitTriggerState(headTimesOut, async () => ""), /temporarily unavailable/);
});

test("a lost previous commit runs the recipe rather than missing a change", async () => {
  const repo = await createRepo();
  await repo.write("a.txt", "one");
  await repo.commit("first");
  const current = await repo.read();
  const changes = await repo.changes({ ...current, head: "1".repeat(40) }, current);
  assert.equal(changes.unknown, true);
  assert.equal(gitChangesMatchTrigger(trigger(["src"]), "main", changes), true);
  assert.equal(gitChangesMatchTrigger(trigger([], "release"), "main", changes), false);
});

test("sees changes past the tracked-path limit, without blaming paths that only cross it", async () => {
  const paths = Array.from({ length: 2000 }, (_, index) => `m/${String(index).padStart(4, "0")}.txt`);
  const signatures = {};
  const signature = async (item) => signatures[item] || "same";
  const read = (list, patterns) => readGitTriggerState(async (args) => ({
    stdout: args[0] === "branch" ? "main\n" : args[0] === "rev-parse" ? "abc\n" : `## main\0${list.map((item) => `?? ${item}\0`).join("")}`,
    stderr: "", code: 0
  }), signature, patterns);
  const changes = (before, after) => listGitTriggerChanges(before, after, async () => ({ stdout: "", code: 0 }), signature);

  const before = await read([...paths, "z-old.txt"]);
  assert.equal((await changes(before, await read([...paths, "z-old.txt"]))).unknown, false);
  assert.equal((await changes(before, await read([...paths, "z-new.txt"]))).unknown, true);
  signatures["z-old.txt"] = "edited";
  assert.equal((await changes(before, await read([...paths, "z-old.txt"]))).unknown, true);

  // A new early file pushes the last tracked path over the limit, and back.
  const shifted = await read(["a.txt", ...paths, "z-old.txt"]);
  assert.deepEqual((await changes(before, shifted)).paths, ["a.txt"]);
  assert.deepEqual((await changes(shifted, before)).paths, ["a.txt"]);

  // Files outside the filter are not tracked, so they cannot hide or cause a run.
  const filtered = await read([...paths, "z-old.txt"], ["z-*"]);
  assert.deepEqual(Object.keys(filtered.files), ["z-old.txt"]);
  assert.equal(filtered.overflow, "");
});

test("waits for quiet, but not forever", () => {
  const minute = 60_000;
  const schedule = { gitChange: trigger() };
  assert.equal(isGitTriggerDue(schedule, 0), false);
  markGitTriggerPending(schedule, 0);
  assert.equal(isGitTriggerDue(schedule, 4 * minute), false);
  assert.equal(isGitTriggerDue(schedule, 5 * minute), true);
  for (let at = 2; at <= 28; at += 2) markGitTriggerPending(schedule, at * minute);
  assert.equal(isGitTriggerDue(schedule, 29 * minute), false);
  assert.equal(isGitTriggerDue(schedule, 30 * minute), true);
});

test("errors back off up to 15 minutes and clear on success", () => {
  const schedule = { enabled: true, gitChange: trigger(), gitState: {} };
  recordGitTriggerError(schedule, new Error("boom"), 0);
  assert.equal(Date.parse(schedule.gitRetryAt), 30_000);
  recordGitTriggerError(schedule, new Error("boom"), 0);
  assert.equal(Date.parse(schedule.gitRetryAt), 60_000);
  for (let i = 0; i < 20; i += 1) recordGitTriggerError(schedule, new Error("boom"), 0);
  assert.equal(Date.parse(schedule.gitRetryAt), 15 * 60_000);
  assert.equal(describeGitTrigger(schedule).status, "error");
  assert.equal(clearGitTriggerError(schedule), true);
  assert.equal(clearGitTriggerError(schedule), false);
  assert.equal(describeGitTrigger(schedule).status, "watching");
});

test("a reset drops the pending change and the fields of older versions", () => {
  const schedule = { gitChange: trigger(), gitChangeFingerprint: "x", gitTriggerInFlight: true, gitRunJobId: "job", gitState: {} };
  markGitTriggerPending(schedule, 0);
  resetGitTrigger(schedule);
  assert.equal(schedule.gitState, null);
  assert.equal(schedule.gitRunJobId, null);
  assert.equal(schedule.gitPendingSince, null);
  assert.equal("gitChangeFingerprint" in schedule || "gitTriggerInFlight" in schedule, false);
});

test("glob patterns match folders, wildcards and nested paths", () => {
  assert.equal(globPathMatches("src", "src/deep/a.js"), true);
  assert.equal(globPathMatches("src/", "src/a.js"), true);
  assert.equal(globPathMatches("src", "srcs/a.js"), false);
  assert.equal(globPathMatches("**/*.test.js", "a/b/c.test.js"), true);
  assert.equal(globPathMatches("**/*.test.js", "c.test.js"), true);
  assert.equal(globPathMatches("*.js", "a.ts"), false);
  assert.equal(globPathMatches("src/*.js", "src/a.b.js"), true);
});
