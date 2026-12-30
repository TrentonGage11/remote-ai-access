import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createNightlyWorkspaceBackup, readNightlyBackupConfig } from "../src/nightly-workspace-backup.js";

const linuxOnly = { skip: process.platform !== "linux" && "Requires Linux prlimit and flock" };
const logger = { log() {}, error() {} };
const date = new Date("2026-12-09T03:00:00Z");
const bundleName = "2026-12-09.bundle";

async function setup(t, env = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "raa-nightly-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const config = readNightlyBackupConfig({ ENABLE_NIGHTLY_WORKSPACE_BACKUP: "true", ...env }, { sandboxRoot: root });
  await fs.mkdir(config.workspacesRoot);
  return { root, config };
}

function git(repo, ...args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function createRepo(config, code, content = "backup test") {
  const repo = path.join(config.workspacesRoot, code);
  await fs.mkdir(repo);
  git(repo, "init", "-b", "main");
  await fs.writeFile(path.join(repo, "file"), content);
  git(repo, "add", "file");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "test");
  return repo;
}

async function gitWrapper(root, body) {
  const dir = path.join(root, "bin");
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, "git"), `#!/bin/sh\n${body}\nexec /usr/bin/git "$@"\n`, { mode: 0o700 });
  return `${dir}:${process.env.PATH}`;
}

function useGitWrapper(t, wrapperPath) {
  const previous = process.env.PATH;
  process.env.PATH = wrapperPath;
  t.after(() => { process.env.PATH = previous; });
}

async function waitFor(check, { timeoutMs = 5_000, details = () => "" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out waiting for test process\n${details()}`);
}

test("nightly backups and pruning require explicit opt-in", async () => {
  const config = readNightlyBackupConfig({}, { sandboxRoot: os.tmpdir() });
  assert.equal(config.enabled, false);
  assert.equal(config.pruneOld, false);
  assert.equal(config.maxBytes, 64 * 1024 * 1024);
  assert.equal(config.nightlyMaxBytes, 256 * 1024 * 1024);
  const backup = createNightlyWorkspaceBackup(config, {
    logger,
    setTimer: () => assert.fail("disabled backup registered a timer")
  });
  backup.schedule();
  assert.deepEqual(await backup.run(), { status: "disabled", results: [] });
  const invalidConfig = readNightlyBackupConfig({
    ENABLE_NIGHTLY_WORKSPACE_BACKUP: " TRUE ", WORKSPACE_BACKUP_UTC_HOUR: "invalid",
    WORKSPACE_BACKUP_TIMEOUT_MS: "0", WORKSPACE_BACKUP_GIT_MEMORY_BYTES: "999999999"
  }, { sandboxRoot: os.tmpdir() });
  assert.equal(invalidConfig.enabled, true);
  assert.equal(invalidConfig.utcHour, 3);
  assert.equal(invalidConfig.timeoutMs, 60_000);
  assert.equal(invalidConfig.gitMemoryBytes, 256 * 1024 * 1024);
});

test("a slow bundle times out and its pack subprocess stops before the next run", linuxOnly, async (t) => {
  const { root, config } = await setup(t, { WORKSPACE_BACKUP_TIMEOUT_MS: "500" });
  const repo = await createRepo(config, "slow");
  const wrapperPath = await gitWrapper(root, `
sleep 1.5 &
(sleep 1.2; touch "$PWD/continued") &
echo started > "$PWD/started"
wait
`);
  useGitWrapper(t, wrapperPath);
  const backup = createNightlyWorkspaceBackup(config, { logger });
  const result = await backup.run(date);
  assert.equal(result.results[0].reason, "timeout");
  assert.equal(result.results[0].signal, "SIGKILL");
  await fs.access(path.join(repo, "started"));
  await sleep(1_250);
  await assert.rejects(fs.access(path.join(repo, "continued")), { code: "ENOENT" });
  assert.deepEqual(await fs.readdir(path.join(config.backupRoot, "slow")), []);
});

test("a large real Git bundle hits the kernel size cap and the next workspace succeeds", linuxOnly, async (t) => {
  const { config } = await setup(t, { WORKSPACE_BACKUP_MAX_BYTES: "4096" });
  await createRepo(config, "a-large", randomBytes(128 * 1024));
  await createRepo(config, "b-small");
  const { results } = await createNightlyWorkspaceBackup(config, { logger }).run(date);
  assert.equal(results[0].workspace, "a-large");
  assert.equal(results[0].reason, "bundle-too-large");
  assert.equal(results[0].bytesWritten, 4096);
  assert.deepEqual(await fs.readdir(path.join(config.backupRoot, "a-large")), []);
  assert.equal(results[1].status, "ok");
  await fs.access(path.join(config.backupRoot, "b-small", bundleName));
});

test("a filesystem failure remains local and a valid standalone bundle restores local heads", linuxOnly, async (t) => {
  const { root, config } = await setup(t);
  await createRepo(config, "a-blocked");
  const repo = await createRepo(config, "b-healthy");
  git(repo, "branch", "session/test");
  git(repo, "tag", "excluded-tag");
  git(repo, "update-ref", "refs/remotes/origin/excluded", "HEAD");
  const backupDir = path.join(config.backupRoot, "b-healthy");
  await fs.mkdir(backupDir, { recursive: true });
  await fs.writeFile(path.join(config.backupRoot, "a-blocked"), "");
  const oldBundle = path.join(backupDir, "2000-01-01.bundle");
  await fs.writeFile(oldBundle, "existing backup");
  await fs.utimes(oldBundle, new Date("2000-01-01"), new Date("2000-01-01"));

  const backup = createNightlyWorkspaceBackup(config, { logger });
  const { results } = await backup.run(date);
  assert.equal(results[0].reason, "filesystem-error");
  assert.equal(results[1].status, "ok");
  assert.equal(results[1].exitCode, 0);
  const bundle = path.join(backupDir, bundleName);
  assert.deepEqual(git(repo, "bundle", "list-heads", bundle).split("\n").map((line) => line.split(" ")[1]).sort(),
    ["refs/heads/main", "refs/heads/session/test"]);
  const restore = path.join(root, "restore");
  await fs.mkdir(restore);
  git(restore, "init");
  git(restore, "bundle", "verify", bundle);
  git(restore, "fetch", "--no-tags", bundle, "refs/heads/*:refs/raa-import/test/heads/*");
  assert.equal(git(restore, "show", "refs/raa-import/test/heads/main:file"), "backup test");
  assert.equal(await fs.readFile(oldBundle, "utf8"), "existing backup");
  const initialBundle = await fs.readFile(bundle);
  const retry = await backup.run(date);
  assert.equal(retry.results[1].reason, "already-backed-up");
  assert.deepEqual(await fs.readFile(bundle), initialBundle);
});

test("the nightly byte budget includes failed partial output and prevents further writes", linuxOnly, async (t) => {
  const { config } = await setup(t, { WORKSPACE_BACKUP_NIGHTLY_MAX_BYTES: "1024" });
  for (const code of ["a-large", "b-small"]) await createRepo(config, code, randomBytes(4096));
  const result = await createNightlyWorkspaceBackup(config, { logger }).run(date);
  assert.equal(result.bytesWritten, 1024);
  assert.deepEqual(result.results.map(({ reason, bytesWritten }) => [reason, bytesWritten]),
    [["nightly-size-budget", 1024], ["nightly-size-budget", 0]]);
});

test("a shallow workspace cannot publish a bundle with missing parents", linuxOnly, async (t) => {
  const { root, config } = await setup(t);
  const repo = await createRepo(config, "original");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@local", "commit", "--allow-empty", "-m", "new head");
  await fs.rename(repo, path.join(root, "original"));
  const shallow = path.join(config.workspacesRoot, "shallow");
  git(root, "clone", "--depth=1", pathToFileURL(path.join(root, "original")).href, shallow);
  const { results } = await createNightlyWorkspaceBackup(config, { logger }).run(date);
  assert.equal(results[0].reason, "incomplete-history");
  assert.deepEqual(await fs.readdir(path.join(config.backupRoot, "shallow")), []);
});

test("the nightly deadline caps Git and skips later workspaces", linuxOnly, async (t) => {
  const { root, config } = await setup(t, { WORKSPACE_BACKUP_NIGHTLY_TIMEOUT_MS: "300" });
  for (const code of ["a-slow", "b-next"]) await createRepo(config, code);
  useGitWrapper(t, await gitWrapper(root, "exec sleep 5"));
  const result = await createNightlyWorkspaceBackup(config, { logger }).run(date);
  assert.deepEqual(result.results.map(({ reason }) => reason), ["timeout", "nightly-time-budget"]);
});

test("scheduler registration is idempotent and even a second runner cannot overlap", linuxOnly, async (t) => {
  const { root, config } = await setup(t);
  const repo = await createRepo(config, "slow");
  useGitWrapper(t, await gitWrapper(root, `
touch "$PWD/started"
while [ ! -f "$PWD/release" ]; do sleep 0.05; done
`));

  const timers = [];
  const backup = createNightlyWorkspaceBackup(config, { logger, setTimer: (fn) => timers.push(fn) });
  backup.schedule();
  backup.schedule();
  assert.equal(timers.length, 1);
  const scheduledRun = timers.shift()();
  try {
    await waitFor(() => fs.access(path.join(repo, "started")).then(() => true, () => false));
    assert.equal((await backup.run(date)).status, "already-running");
    assert.equal((await createNightlyWorkspaceBackup(config, { logger }).run(date)).status, "already-running");
  } finally {
    await fs.writeFile(path.join(repo, "release"), "");
    await scheduledRun;
  }
  assert.equal(timers.length, 1);
});

test("oversized stderr aborts the child and log text stays bounded", linuxOnly, async (t) => {
  const { root, config } = await setup(t);
  await createRepo(config, "noisy");
  useGitWrapper(t, await gitWrapper(root, "exec yes diagnostic >&2"));
  const messages = [];
  const { results } = await createNightlyWorkspaceBackup(config, { logger: {
    ...logger, log: (...message) => messages.push(message)
  } }).run(date);
  assert.equal(results[0].reason, "output-limit");
  assert.equal(results[0].signal, "SIGKILL");
  assert.ok(results[0].error.startsWith("diagnostic") && results[0].error.length <= 512);
  assert.deepEqual(JSON.parse(messages[0][1]), results[0]);
});

test("the real HTTP service stays alive when scheduled Git reaches its memory limit", linuxOnly, async (t) => {
  const { root, config } = await setup(t);
  await createRepo(config, "a-memory");
  await createRepo(config, "z-healthy");
  const wrapperPath = await gitWrapper(root, `
case "$PWD:$*" in
  *a-memory*'bundle create'*)
    exec /usr/bin/python3 -c '
import sys
try:
    bytearray(512 * 1024 * 1024)
except MemoryError:
    sys.exit("fatal: out of memory (expected test allocation failure)")
'
esac
`);
  const preload = path.join(root, "schedule.cjs");
  await fs.writeFile(preload, `
const http = require("node:http");
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (...args) {
  this.once("listening", () => console.log("TEST_PORT=" + this.address().port));
  return listen.apply(this, args);
};
const original = global.setTimeout;
let accelerated = false;
global.setTimeout = function (fn, delay, ...args) {
  if (!accelerated && fn.name === "runScheduledBackup") {
    accelerated = true;
    delay = 25;
  }
  return original(fn, delay, ...args);
};
`);
  const server = fileURLToPath(new URL("../src/server.js", import.meta.url));
  const child = spawn(process.execPath, ["--require", preload, server], {
    cwd: root,
    env: {
      PATH: wrapperPath, HOME: root, PORT: "0", SANDBOX_ROOT: root, OPENAI_API_KEY: "test-key",
      ENABLE_NIGHTLY_WORKSPACE_BACKUP: "true", WORKSPACE_BACKUP_GIT_MEMORY_BYTES: "33554432"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  t.after(async () => {
    child.kill("SIGKILL");
    await closed;
  });
  function serviceOutput(pattern) {
    assert.equal(child.exitCode, null, output);
    return pattern.exec(output);
  }
  const [, port] = await waitFor(() => serviceOutput(/TEST_PORT=(\d+)/), { timeoutMs: 35_000, details: () => output });
  await waitFor(() => serviceOutput(/Nightly workspace backup run \{"status":"completed"/), { details: () => output });
  assert.match(output, /"workspace":"a-memory","status":"skipped","reason":"git-memory-limit"/);
  assert.match(output, /"workspace":"z-healthy","status":"ok"/);
  const health = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(health.status, 200, output);
  assert.deepEqual(await health.json(), { ok: true });
  assert.equal(child.exitCode, null);

  await t.test("ordinary ZIP and portable file exports exclude Git metadata", {
    skip: ["zip", "unzip"].some((tool) => spawnSync(tool, ["-v"]).error?.code === "ENOENT")
  }, async () => {
    const source = path.join(config.workspacesRoot, "default", "export-test");
    await fs.mkdir(path.join(source, ".GiT"), { recursive: true });
    await fs.writeFile(path.join(source, ".GiT", "private"), "exclude");
    await fs.writeFile(path.join(source, ".git"), "exclude");
    await fs.writeFile(path.join(source, "visible"), "include");

    const baseUrl = `http://127.0.0.1:${port}`;
    const zip = await fetch(`${baseUrl}/api/files/download?path=export-test`);
    assert.equal(zip.status, 200, await zip.clone().text());
    const archive = path.join(root, "download.zip");
    await fs.writeFile(archive, Buffer.from(await zip.arrayBuffer()));
    const entries = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" }).trim().split("\n");
    assert.deepEqual(entries.sort(), ["export-test/", "export-test/visible"]);

    const post = (operation, payload) => fetch(`${baseUrl}/api/files/bundles/${operation}`, {
      method: "POST", headers: { "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ password: "test-only-passphrase", ...payload })
    });
    const exported = await post("export", { paths: ["export-test"] });
    const { bundle, ...exportResult } = await exported.json();
    assert.equal(exported.status, 200, JSON.stringify(exportResult));
    const preview = await post("preview", { bundle });
    const data = await preview.json();
    assert.equal(preview.status, 200, JSON.stringify(data));
    assert.deepEqual(data.files.map(({ path: file }) => file), ["export-test/visible"]);
  });
});
