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

test("accepts single Git revisions and rejects options, ranges and paths", async () => {
  const { assertGitRevision } = await import("../src/input-guards.js");
  for (const ok of ["HEAD", "HEAD~1", "HEAD^2", "HEAD@{1}", "main", "feature/x", "v1.2.3", "53ac889", "a".repeat(40)]) {
    assert.equal(assertGitRevision(ok), ok);
  }
  for (const bad of ["", "-x", "--no-index", "--output=out.txt", "main..dev", "HEAD:file.txt", "a b", "/etc/hosts", "x".repeat(201)]) {
    assert.throws(() => assertGitRevision(bad), /single Git revision/, bad);
  }
});

test("checks archive entry names before unpacking", async () => {
  const { assertSafeArchiveEntryNames, zipinfoLineIsSymbolicLink } = await import("../src/input-guards.js");
  assert.deepEqual(assertSafeArchiveEntryNames(["a.txt", "dir/", "dir\\b.txt", "dir/.gitignore"]), ["a.txt", "dir/", "dir/b.txt", "dir/.gitignore"]);
  for (const bad of ["../a.txt", "dir/../../a.txt", "/abs.txt", "C:/abs.txt", ".git/config", "dir/.GIT/hooks/x", "a\u0001b", ""]) {
    assert.throws(() => assertSafeArchiveEntryNames([bad]), /archive/, JSON.stringify(bad));
  }
  assert.throws(() => assertSafeArchiveEntryNames(["a", "b", "c"], { limit: 2 }), /more than 2 entries/);
  assert.equal(zipinfoLineIsSymbolicLink("lrwxrwxrwx  3.0 unx       11 bx stor 24-Jan-01 00:00 link"), true);
  assert.equal(zipinfoLineIsSymbolicLink("-rw-r--r--  3.0 unx       11 tx stor 24-Jan-01 00:00 file"), false);
  assert.equal(zipinfoLineIsSymbolicLink("drwxr-xr-x  3.0 unx        0 bx stor 24-Jan-01 00:00 dir/"), false);
});

test("warns about an archive that import would refuse", async () => {
  const { ARCHIVE_ENTRY_LIMIT, archiveEntryLimitWarning } = await import("../src/input-guards.js");
  assert.equal(archiveEntryLimitWarning(ARCHIVE_ENTRY_LIMIT), "");
  assert.equal(archiveEntryLimitWarning(NaN), "");
  assert.match(archiveEntryLimitWarning(ARCHIVE_ENTRY_LIMIT + 1), /cannot restore this ZIP/);
});

test("reads link names from a listing and matches them literally", async () => {
  const { unzipLiteralPattern, zipinfoLineEntryName } = await import("../src/input-guards.js");
  assert.equal(zipinfoLineEntryName("lrwxrwxrwx  3.0 unx       11 bx stor 24-Jan-01 00:00 dir/a  link"), "dir/a  link");
  assert.equal(zipinfoLineEntryName("lrwxrwxrwx"), "");
  assert.equal(unzipLiteralPattern("-a*[b]?\\c"), "[-]a[*][[]b][?]\\\\c");
});

test("lists unpacked regular files and refuses links", async (t) => {
  const { listUnpackedFiles } = await import("../src/input-guards.js");
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-unpacked-"));
  try {
    await fsp.mkdir(path.join(root, "dir", "deep"), { recursive: true });
    await fsp.writeFile(path.join(root, "a.txt"), "a");
    await fsp.writeFile(path.join(root, "dir", "deep", "b.txt"), "b");
    await fsp.mkdir(path.join(root, "dir", "empty"));
    const emptyFolders = [];
    assert.deepEqual(await listUnpackedFiles(root, { emptyFolders }), ["a.txt", "dir/deep/b.txt"]);
    assert.deepEqual(emptyFolders, ["dir/empty"]);
    try {
      await fsp.symlink(path.join(root, "a.txt"), path.join(root, "dir", "link"));
    } catch {
      t.diagnostic("symbolic links are not available here");
      return;
    }
    await assert.rejects(listUnpackedFiles(root), /symbolic link/);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("chooses response headers for workspace files by type", async () => {
  const { userContentHeaders } = await import("../src/input-guards.js");
  for (const passive of ["image/png", "video/mp4", "audio/mpeg", "application/pdf"]) {
    const headers = userContentHeaders(passive);
    assert.equal(headers["Content-Type"], passive);
    assert.equal(headers["Content-Security-Policy"], undefined);
    assert.equal(headers["X-Content-Type-Options"], "nosniff");
  }
  for (const active of ["text/html; charset=utf-8", "image/svg+xml", "application/octet-stream", "text/plain; charset=utf-8"]) {
    const headers = userContentHeaders(active);
    assert.equal(headers["Content-Type"], active);
    assert.match(headers["Content-Security-Policy"], /^sandbox; default-src 'none'/);
  }
  assert.equal(userContentHeaders("text/javascript; charset=utf-8")["Content-Type"], "text/plain; charset=utf-8");
  assert.equal(userContentHeaders("text/css; charset=utf-8")["Content-Type"], "text/plain; charset=utf-8");
  assert.match(userContentHeaders("")["Content-Security-Policy"], /sandbox/);
});
