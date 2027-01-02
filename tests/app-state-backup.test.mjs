import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { extractAppStateArchive, inspectAppStateArchive } from "../src/app-state-backup.js";
import { createNightlyWorkspaceBackup, readNightlyBackupConfig } from "../src/nightly-workspace-backup.js";

const linuxOnly = { skip: process.platform !== "linux" && "Requires Linux flock" };
const passphrase = "made-up-backup-key-for-tests";
const date = new Date("2026-12-09T03:00:00Z");
const quiet = { log() {}, error() {} };
const shareFile = `${"ab".repeat(12)}.enc`;
const chatFile = `${"0f".repeat(16)}.json`;
const restoreScript = fileURLToPath(new URL("../src/app-state-restore.js", import.meta.url));
const execFileAsync = promisify(execFile);

async function setup(t, env = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "raa-app-state-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const admin = path.join(root, "_admin");
  const at = (name) => path.join(admin, name);
  const config = readNightlyBackupConfig({
    ENABLE_NIGHTLY_WORKSPACE_BACKUP: "true", WORKSPACE_BACKUP_ENCRYPTION_KEY: passphrase, ...env
  }, {
    sandboxRoot: root,
    appStatePaths: {
      settings: at("settings-db.json"), missionControl: at("mission-control.json"),
      recipeSchedules: at("agent-recipe-schedules.json"), sessionRevocations: at("oidc-revocations.json"),
      fileShares: at("file-shares.json"), chatJobs: at("chat-jobs.json"), chatArchives: at("chat-archives"),
      usageLedger: at("usage.jsonl"), fileShareData: at("file-share-data")
    }
  });
  await fs.mkdir(config.workspacesRoot);
  const write = async (name, content) => {
    await fs.mkdir(path.dirname(at(name)), { recursive: true });
    await fs.writeFile(at(name), typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  };
  const archive = path.join(config.backupRoot, "_app-state", "2026-12-09.raastate");
  return { root, config, write, at, archive, run: () => createNightlyWorkspaceBackup(config, { logger: quiet }).run(date) };
}

test("app data is skipped without a usable key and workspace backups still run", linuxOnly, async (t) => {
  for (const [key, reason] of [["", "encryption-key-not-set"], ["short", "encryption-key-too-short"]]) {
    const { config, write, run } = await setup(t, { WORKSPACE_BACKUP_ENCRYPTION_KEY: key });
    await write("settings-db.json", { apiKeys: ["made-up"] });
    const result = await run();
    assert.equal(result.status, "completed");
    assert.equal(result.appState.status, "skipped");
    assert.equal(result.appState.reason, reason);
    await assert.rejects(fs.access(path.join(config.backupRoot, "_app-state")), { code: "ENOENT" });
  }
});

test("every kind of app data is encrypted, private and restored byte for byte", linuxOnly, async (t) => {
  const { root, write, at, archive, run } = await setup(t);
  const snapshot = randomBytes(700_000);
  await write("settings-db.json", { apiKeys: ["made-up-api-key"] });
  await write("mission-control.json", { goals: [], tasks: [{ id: "task-1", title: "made-up task" }], agents: [] });
  await write("oidc-revocations.json", { version: 1, revoked: {} });
  await write("file-shares.json", { shares: [{ id: "ab".repeat(12), encryptedFile: shareFile }] });
  await write(`chat-archives/${chatFile}`, { encrypted: false, state: { chats: [{ title: "made-up chat" }] } });
  await write("usage.jsonl", '{"totalTokens":1}\n{"totalTokens":2}\n');
  await write(`file-share-data/${shareFile}`, snapshot);
  // Unfinished writes, stray files and links are left out.
  await write(`chat-archives/${chatFile}.1.2.tmp`, "unfinished");
  await write("file-share-data/notes.txt", "stray");
  await write("deployment-approvals.json", { approvals: [] });
  await fs.symlink("/etc/hostname", at(`file-share-data/${"cd".repeat(12)}.enc`));

  const { appState } = await run();
  assert.equal(appState.status, "ok", JSON.stringify(appState));
  assert.equal(appState.files, 7);
  assert.equal((await fs.stat(archive)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readdir(path.dirname(archive)), ["2026-12-09.raastate"]);
  const raw = await fs.readFile(archive);
  for (const text of ["made-up", passphrase, "settings-db"]) assert.equal(raw.includes(text), false);

  const restored = path.join(root, "restored");
  const summary = await extractAppStateArchive(archive, restored, { passphrase });
  assert.equal(summary.files.length, 7);
  assert.equal((await fs.stat(restored)).mode & 0o777, 0o700);
  for (const { name } of summary.files) {
    assert.deepEqual(await fs.readFile(path.join(restored, name)), await fs.readFile(at(name)), name);
    assert.equal((await fs.stat(path.join(restored, name))).mode & 0o777, 0o600);
  }
  await assert.rejects(extractAppStateArchive(archive, restored, { passphrase }), /new or empty/);

  const again = await run();
  assert.equal(again.appState.reason, "already-backed-up");
  assert.deepEqual(await fs.readFile(archive), raw);
});

test("a wrong key or a changed or cut file restores nothing", linuxOnly, async (t) => {
  const { root, write, archive, run } = await setup(t);
  await write("settings-db.json", { note: "x".repeat(5000) });
  await write("usage.jsonl", randomBytes(300_000));
  await run();
  const target = path.join(root, "restored");
  await assert.rejects(extractAppStateArchive(archive, target, { passphrase: "another-made-up-key" }), /wrong encryption key/);
  const raw = await fs.readFile(archive);
  for (const position of [10, 30, 5000, raw.length - 1]) {
    const changed = Buffer.from(raw);
    changed[position] ^= 1;
    await fs.writeFile(path.join(root, "changed"), changed);
    await assert.rejects(extractAppStateArchive(path.join(root, "changed"), target, { passphrase }), /damaged/);
  }
  for (const size of [0, 20, 60, raw.length - 1]) {
    await fs.writeFile(path.join(root, "cut"), raw.subarray(0, size));
    await assert.rejects(inspectAppStateArchive(path.join(root, "cut"), { passphrase }), /backup/);
  }
  assert.deepEqual((await fs.readdir(root)).filter((name) => name.startsWith("restored")), []);
});

test("files over the size limit and damaged files are reported, and old backups are then kept", linuxOnly, async (t) => {
  const { root, write, archive, run } = await setup(t, { WORKSPACE_BACKUP_APP_STATE_MAX_BYTES: "5000", WORKSPACE_BACKUP_PRUNE_OLD: "true" });
  await write("settings-db.json", "{ damaged");
  await write("mission-control.json", { goals: [], tasks: [], agents: [] });
  await write(`file-share-data/${shareFile}`, randomBytes(6000));
  const old = path.join(path.dirname(archive), "2000-01-01.raastate");
  await fs.mkdir(path.dirname(old), { recursive: true });
  await fs.writeFile(old, "old");
  await fs.utimes(old, new Date("2000-01-01"), new Date("2000-01-01"));
  const { appState } = await run();
  assert.equal(appState.status, "partial");
  assert.deepEqual(appState.omitted, [`file-share-data/${shareFile}`]);
  assert.deepEqual(appState.damaged, ["settings-db.json"]);
  const summary = await extractAppStateArchive(archive, path.join(root, "restored"), { passphrase });
  assert.deepEqual(summary.omitted, [{ name: `file-share-data/${shareFile}`, size: 6000 }]);
  assert.equal(await fs.readFile(path.join(root, "restored", "settings-db.json"), "utf8"), "{ damaged");
  await fs.access(old);

  await write("settings-db.json", {});
  await fs.rm(path.join(root, "_admin", "file-share-data"), { recursive: true });
  await fs.unlink(archive);
  assert.equal((await run()).appState.status, "ok");
  await assert.rejects(fs.access(old), { code: "ENOENT" });
});

test("a share created during the backup keeps its snapshot, and a lost snapshot is reported", linuxOnly, async (t) => {
  const { root, write, archive, run } = await setup(t);
  const share = (id, extra) => ({ id, encryptedFile: `${id}.enc`, expiresAt: "2999-01-01T00:00:00.000Z", ...extra });
  const [fresh, lost, revoked, expired] = ["ab", "cd", "ef", "12"].map((pair) => pair.repeat(12));
  // Damaged settings are read again for a while, which leaves time to add the share.
  await write("settings-db.json", "{ damaged");
  const running = run();
  await sleep(150);
  await write(`file-share-data/${fresh}.enc`, "snapshot");
  await write("file-shares.json", { shares: [
    share(fresh), share(lost), share(revoked, { revokedAt: "2026-12-01T00:00:00.000Z" }), share(expired, { expiresAt: "2026-12-01T00:00:00.000Z" })
  ] });
  const { appState } = await running;
  assert.equal(appState.status, "partial");
  assert.deepEqual(appState.damaged, ["settings-db.json", `file-share-data/${lost}.enc`]);
  await extractAppStateArchive(archive, path.join(root, "restored"), { passphrase });
  assert.equal(await fs.readFile(path.join(root, "restored", "file-share-data", `${fresh}.enc`), "utf8"), "snapshot");
});

test("an app data failure leaves no partial file and keeps the run completed", linuxOnly, async (t) => {
  const { config, write, archive, run } = await setup(t, { WORKSPACE_BACKUP_APP_STATE_TIMEOUT_MS: "1" });
  await write("usage.jsonl", randomBytes(8 * 1024 * 1024));
  const timedOut = await run();
  assert.equal(timedOut.status, "completed");
  assert.equal(timedOut.appState.reason, "timeout");
  assert.deepEqual(await fs.readdir(path.dirname(archive)), []);
  config.appStateTimeoutMs = 60_000;
  await fs.mkdir(config.appStatePaths.settings);
  const failed = await run();
  assert.equal(failed.appState.reason, "backup-failed");
  assert.deepEqual(await fs.readdir(path.dirname(archive)), []);
});

test("restored data does not start old work by itself", linuxOnly, async (t) => {
  const { root, write, archive, run } = await setup(t);
  await write("chat-jobs.json", { version: 1, jobs: [
    { id: "job-1", status: "queued", workspaceCode: "default", requestBody: {} },
    { id: "job-2", status: "completed", workspaceCode: "default" },
    { id: "job-3", status: "needs_input", workspaceCode: "default" }
  ] });
  const schedule = (id, extra) => ({ id, workspaceCode: "default", prompt: "made up", enabled: true, nextRunAt: "2026-12-09T04:00:00.000Z", ...extra });
  await write("agent-recipe-schedules.json", { version: 1, schedules: [
    schedule("interval", { kind: "interval", intervalMinutes: 60 }),
    schedule("once", { kind: "once", runAt: "2026-12-09T04:00:00.000Z" }),
    schedule("future", { kind: "once", nextRunAt: "2030-01-01T00:00:00.000Z" }),
    schedule("git", { kind: "interval", nextRunAt: null, gitChange: { enabled: true }, gitState: { head: "old" } })
  ] });
  await run();
  const target = path.join(root, "restored");
  const now = new Date("2026-12-20T00:00:00Z");
  const { notes } = await extractAppStateArchive(archive, target, { passphrase, now });
  assert.equal(notes.length, 3);
  const { jobs } = JSON.parse(await fs.readFile(path.join(target, "chat-jobs.json"), "utf8"));
  assert.deepEqual(jobs.map((job) => job.status), ["cancelled", "completed", "needs_input"]);
  const { schedules } = JSON.parse(await fs.readFile(path.join(target, "agent-recipe-schedules.json"), "utf8"));
  const [interval, once, future, git] = schedules;
  assert.equal(interval.enabled, true);
  assert.equal(interval.nextRunAt, "2026-12-20T01:00:00.000Z");
  assert.equal(once.enabled, false);
  assert.equal(future.nextRunAt, "2030-01-01T00:00:00.000Z");
  assert.equal(git.enabled, true);
  assert.equal(git.gitState, null);
});

test("the running app backs itself up and a fresh copy restores settings, chats, shares and Mission Control", linuxOnly, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "raa-app-state-e2e-"));
  const sandbox = path.join(root, "sandbox");
  const preload = path.join(root, "preload.cjs");
  await fs.writeFile(preload, `
const original = global.setTimeout;
global.setTimeout = function (fn, delay, ...args) {
  if (fn.name === "runScheduledBackup") {
    const timer = setInterval(() => {
      if (!require("node:fs").existsSync(process.env.TEST_BACKUP_SIGNAL)) return;
      clearInterval(timer);
      fn();
    }, 50);
    return timer;
  }
  return original(fn, delay, ...args);
};
`);
  const signal = path.join(root, "start-backup");
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const origin = `http://localhost:${port}`;
  let child;
  let output = "";

  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode) return;
    const closed = new Promise((resolve) => child.once("close", resolve));
    child.kill("SIGKILL");
    await closed;
  }
  t.after(async () => {
    await stop();
    await fs.rm(root, { recursive: true, force: true });
  });
  async function waitFor(check) {
    for (const deadline = Date.now() + 35_000; Date.now() < deadline; await sleep(50)) {
      assert.equal(child.exitCode, null, output);
      const value = await check();
      if (value) return value;
    }
    assert.fail(`Timed out\n${output}`);
  }
  async function start() {
    output = "";
    child = spawn(process.execPath, ["--require", preload, path.join(path.dirname(restoreScript), "server.js")], {
      cwd: root,
      env: {
        PATH: process.env.PATH, HOME: root, PORT: String(port), SANDBOX_ROOT: sandbox, OPENAI_API_KEY: "made-up",
        ENABLE_BASIC_AUTH: "true", BASIC_AUTH_USER: "tester", BASIC_AUTH_PASS: "made-up-password",
        ADMIN_DASHBOARD_TOKEN: "made-up-admin-token", FILE_SHARE_ENCRYPTION_SECRET: "made-up-share-secret",
        ENABLE_NIGHTLY_WORKSPACE_BACKUP: "true", WORKSPACE_BACKUP_ENCRYPTION_KEY: passphrase, TEST_BACKUP_SIGNAL: signal
      },
      stdio: ["ignore", "pipe", "pipe"]
    });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
    await waitFor(() => fetch(`${origin}/health`).then(() => true, () => false));
  }
  async function api(method, url, body) {
    const response = await fetch(`${origin}${url}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from("tester:made-up-password").toString("base64")}`,
        "x-admin-token": "made-up-admin-token", origin, "content-type": "application/json"
      },
      body: body && JSON.stringify(body)
    });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${url}: ${response.status} ${text}`);
    return JSON.parse(text);
  }

  await start();
  assert.equal((await api("GET", "/api/tools")).workspaceBackups.appData, "ready");
  await api("PUT", "/api/admin/security", { apiKeys: ["made-up-client-key"], apiKeyProtectedPathPrefixes: ["/api/files"] });
  await api("PUT", "/api/chat/archive", { payload: { chats: [{ id: "chat-1", title: "Made-up chat" }] } });
  await api("POST", "/api/mission-control/goals", { name: "Made-up goal" });
  const { task } = await api("POST", "/api/mission-control/tasks", { title: "Made-up task", prompt: "Do nothing" });
  await api("POST", `/api/mission-control/tasks/${task.id}/thread`, { type: "note", text: "Made-up note" });
  await fs.writeFile(path.join(sandbox, "workspaces", "default", "shared.txt"), "made-up shared text");
  const { directUrl } = await api("POST", "/api/files/shares", { path: "shared.txt", encrypted: true });
  const shared = `${origin}${new URL(directUrl).pathname}`;
  assert.equal(await (await fetch(shared)).text(), "made-up shared text");

  await fs.writeFile(signal, "");
  await waitFor(() => /Nightly workspace backup run \{"status":"completed".*"appData":"ok"/.test(output));
  assert.equal(output.includes(passphrase), false);
  const backupDir = path.join(sandbox, "_backups", "_app-state");
  const [name] = await fs.readdir(backupDir);
  const archive = path.join(backupDir, name);
  await stop();

  // Lose all app data, then follow the documented restore.
  await fs.rm(path.join(sandbox, "_admin"), { recursive: true });
  await fs.unlink(signal);
  await start();
  assert.equal((await api("GET", "/api/mission-control")).tasks.length, 0);
  assert.equal((await fetch(shared)).ok, false);
  await stop();

  const run = (key, ...args) => execFileAsync(process.execPath, [restoreScript, ...args], {
    cwd: root, env: { PATH: process.env.PATH, WORKSPACE_BACKUP_ENCRYPTION_KEY: key }
  });
  await assert.rejects(run("wrong-made-up-key", "check", archive), /wrong encryption key/);
  assert.match((await run(passphrase, "check", archive)).stdout, /mission-control\.json/);
  const restored = path.join(root, "restored");
  assert.match((await run(passphrase, "extract", archive, restored)).stdout, /Live data was not changed/);
  await fs.rm(path.join(sandbox, "_admin"), { recursive: true, force: true });
  await fs.cp(restored, path.join(sandbox, "_admin"), { recursive: true });

  await start();
  const board = await api("GET", "/api/mission-control");
  assert.deepEqual([board.goals[0].name, board.tasks[0].title], ["Made-up goal", "Made-up task"]);
  assert.match(JSON.stringify(await api("GET", `/api/mission-control/tasks/${task.id}`)), /Made-up note/);
  assert.equal((await api("GET", "/api/chat/archive")).payload.state.chats[0].title, "Made-up chat");
  assert.match(JSON.stringify(await api("GET", "/api/admin/security")), /made-up-client-key/);
  assert.equal(await (await fetch(shared)).text(), "made-up shared text");
});
