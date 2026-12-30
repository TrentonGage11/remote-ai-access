import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fsp } from "node:fs";
import {
  assertGitBranchName,
  assertGitRemoteName,
  decodeCookieValue,
  listProjectTestFiles
} from "../src/input-guards.js";

test("remote names accept configured-remote style names", () => {
  for (const name of ["origin", "sandbox-remote", "up_stream.2"]) {
    assert.equal(assertGitRemoteName(` ${name} `), name);
  }
});

test("remote names reject options, URLs and paths", () => {
  for (const name of ["", "-u", "--upload-pack=x", "https://example.com/repo.git", "/srv/repo.git", "../repo", "a b", "ext::sh", "a..b"]) {
    assert.throws(() => assertGitRemoteName(name), /remoteName/);
  }
});

test("branch names accept ordinary branches", () => {
  for (const name of ["main", "feature/login-form", "session/default-2026-12-30", "v1.2_fix"]) {
    assert.equal(assertGitBranchName(name), name);
  }
});

test("branch names reject options and revision expressions", () => {
  for (const name of ["", "-f", "--receive-pack=x", "main --force", "a..b", "a//b", "main@{1}", "main:other", "feature/", "x.lock", "x.", "+main", "a;b"]) {
    assert.throws(() => assertGitBranchName(name), /branch/);
  }
});

test("cookie values decode when valid and survive when malformed", () => {
  assert.equal(decodeCookieValue("a%20b"), "a b");
  assert.equal(decodeCookieValue("%"), "%");
  assert.equal(decodeCookieValue("%E0%A4%A"), "%E0%A4%A");
  assert.equal(decodeCookieValue(undefined), "");
});

test("project test files are listed explicitly and only from the tests folder", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-input-guards-"));
  try {
    await fsp.mkdir(path.join(root, "tests", "nested"), { recursive: true });
    await fsp.mkdir(path.join(root, "sandbox", "workspaces", "default"), { recursive: true });
    await fsp.writeFile(path.join(root, "tests", "b.test.mjs"), "");
    await fsp.writeFile(path.join(root, "tests", "a.test.js"), "");
    await fsp.writeFile(path.join(root, "tests", "helper.mjs"), "");
    await fsp.writeFile(path.join(root, "tests", "-flag.test.js"), "");
    await fsp.writeFile(path.join(root, "tests", "nested", "c.test.mjs"), "");
    await fsp.writeFile(path.join(root, "sandbox", "workspaces", "default", "d.test.js"), "");
    assert.deepEqual(await listProjectTestFiles(root), ["tests/a.test.js", "tests/b.test.mjs"]);
    assert.deepEqual(await listProjectTestFiles(path.join(root, "missing")), []);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
