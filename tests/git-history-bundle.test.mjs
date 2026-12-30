import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promises as fsp, rmSync } from "node:fs";

import {
  describeGitHistory,
  exportGitHistory,
  importGitHistory,
  parseGitBundleHeader,
  removeImportedGitHistory
} from "../src/git-history-bundle.js";

const temporary = [];
process.on("exit", () => temporary.forEach((item) => rmSync(item, { recursive: true, force: true })));

async function createRepo({ commit = true } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-history-test-"));
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-history-temp-"));
  temporary.push(root, temp);
  const git = (args) => new Promise((resolve) => execFile("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args
  ], { cwd: root }, (error, stdout, stderr) => resolve({ stdout, stderr, code: error ? error.code || 1 : 0 })));
  await git(["init", "-b", "main"]);
  if (commit) {
    await fsp.writeFile(path.join(root, "a.txt"), `${root}\n`);
    await git(["add", "-A"]);
    assert.equal((await git(["commit", "-m", "first"])).code, 0);
  }
  return { root, temp, git, refs: async () => (await git(["for-each-ref", "--format=%(refname) %(objectname)"])).stdout.trim().split("\n").filter(Boolean) };
}

test("moves branches and tags without touching the target's own work", async () => {
  const source = await createRepo();
  await source.git(["branch", "feature/x"]);
  await source.git(["tag", "-a", "v1", "-m", "v1"]);
  const target = await createRepo();
  await fsp.writeFile(path.join(target.root, "a.txt"), "unsaved work");
  const before = await target.refs();

  const exported = await exportGitHistory(source.git, { tempRoot: source.temp });
  assert.equal(exported.branches, 2);
  assert.equal(exported.tags, 1);
  const imported = await importGitHistory(target.git, exported, { tempRoot: target.temp });
  assert.deepEqual({ branches: imported.branches, tags: imported.tags, again: imported.alreadyImported }, { branches: 2, tags: 1, again: false });

  const after = await target.refs();
  assert.deepEqual(after.filter((ref) => !ref.startsWith("refs/raa-import/")), before);
  assert.ok(after.some((ref) => ref.startsWith(`${imported.namespace}/heads/feature/x `)));
  assert.equal(await fsp.readFile(path.join(target.root, "a.txt"), "utf8"), "unsaved work");
  assert.deepEqual(await fsp.readdir(source.temp), []);
  assert.deepEqual(await fsp.readdir(target.temp), []);

  assert.equal((await importGitHistory(target.git, exported, { tempRoot: target.temp })).alreadyImported, true);
  assert.deepEqual(await target.refs(), after);

  const reexported = await exportGitHistory(target.git, { tempRoot: target.temp });
  assert.equal(reexported.branches, 1);
  assert.equal(parseGitBundleHeader(Buffer.from(reexported.content, "base64")).refs.some((ref) => ref.includes("raa-import")), false);

  await removeImportedGitHistory(target.git, imported.namespace);
  assert.deepEqual(await target.refs(), before);
});

test("imports into a workspace without commits", async () => {
  const source = await createRepo();
  const target = await createRepo({ commit: false });
  const imported = await importGitHistory(target.git, await exportGitHistory(source.git));
  assert.equal(imported.branches, 1);
});

test("a damaged pack leaves no refs and no temporary files", async () => {
  const source = await createRepo();
  const target = await createRepo();
  const before = await target.refs();
  const exported = await exportGitHistory(source.git);
  const bytes = Buffer.from(exported.content, "base64");
  bytes[bytes.length - 40] ^= 0xff;
  await assert.rejects(importGitHistory(target.git, { content: bytes.toString("base64"), bytes: bytes.length }, { tempRoot: target.temp }));
  assert.deepEqual(await target.refs(), before);
  assert.deepEqual(await fsp.readdir(target.temp), []);
});

test("explains why history cannot be imported", async () => {
  const source = await createRepo();
  const exported = await exportGitHistory(source.git);
  const encode = (text) => ({ content: Buffer.from(text).toString("base64") });
  const sha = "a".repeat(40);
  assert.equal(describeGitHistory(exported).ok, true);
  assert.equal(describeGitHistory(null), null);
  assert.match(describeGitHistory({ ...exported, bytes: exported.bytes + 1 }).error, /truncated/);
  assert.match(describeGitHistory(encode("hello")).error, /not a Git bundle/);
  assert.match(describeGitHistory(encode(`# v2 git bundle\n-${sha} base\n${sha} refs/heads/main\n\nPACK`)).error, /incomplete/);
  assert.match(describeGitHistory(encode(`# v3 git bundle\n@filter=blob:none\n${sha} refs/heads/main\n\nPACK`)).error, /partial clone/);
  const many = Array.from({ length: 1001 }, (_, index) => `${sha} refs/heads/b${index}`).join("\n");
  assert.match(describeGitHistory(encode(`# v2 git bundle\n${many}\n\nPACK`)).error, /more than 1000/);
  await assert.rejects(importGitHistory(source.git, null), /no Git history/);
});

test("export says why history was left out", async () => {
  const source = await createRepo();
  assert.match((await exportGitHistory(source.git, { maxBytes: 10 })).reason, /MiB is left/);
  const empty = await createRepo({ commit: false });
  assert.match((await exportGitHistory(empty.git)).reason, /no commits/);
  assert.equal((await exportGitHistory(async () => ({ stdout: "", stderr: "fatal: broken\n", code: 128 }))).reason, "fatal: broken");
});
