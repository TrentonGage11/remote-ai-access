import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { APP_STATE_EXTENSION, MIN_PASSPHRASE_CHARS, writeAppStateArchive } from "./app-state-backup.js";

const MIB = 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_LOG_CHARS = 512;
const DAY_MS = 24 * 60 * 60 * 1000;
// Workspace codes cannot start with an underscore, so this folder is never one.
const APP_STATE_DIR = "_app-state";

function integer(value, fallback, min, max = Number.MAX_SAFE_INTEGER) {
  if (!String(value ?? "").trim()) return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export function readNightlyBackupConfig(env, { sandboxRoot, appStatePaths = null }) {
  return {
    enabled: String(env.ENABLE_NIGHTLY_WORKSPACE_BACKUP).trim().toLowerCase() === "true",
    workspacesRoot: path.join(sandboxRoot, "workspaces"),
    backupRoot: path.resolve(env.WORKSPACE_BACKUP_ROOT || path.join(sandboxRoot, "_backups")),
    utcHour: integer(env.WORKSPACE_BACKUP_UTC_HOUR, 3, 0, 23),
    maxBytes: integer(env.WORKSPACE_BACKUP_MAX_BYTES, 64 * MIB, 1),
    nightlyMaxBytes: integer(env.WORKSPACE_BACKUP_NIGHTLY_MAX_BYTES, 256 * MIB, 1),
    timeoutMs: integer(env.WORKSPACE_BACKUP_TIMEOUT_MS, 60_000, 1, DAY_MS),
    nightlyTimeoutMs: integer(env.WORKSPACE_BACKUP_NIGHTLY_TIMEOUT_MS, 600_000, 1, DAY_MS - 1),
    gitMemoryBytes: integer(env.WORKSPACE_BACKUP_GIT_MEMORY_BYTES, 256 * MIB, 32 * MIB, 256 * MIB),
    pruneOld: String(env.WORKSPACE_BACKUP_PRUNE_OLD).trim().toLowerCase() === "true",
    retentionDays: integer(env.WORKSPACE_BACKUP_RETENTION_DAYS, 21, 1, 365),
    appStatePaths,
    appStateKey: String(env.WORKSPACE_BACKUP_ENCRYPTION_KEY || "").trim(),
    appStateMaxBytes: integer(env.WORKSPACE_BACKUP_APP_STATE_MAX_BYTES, 1024 * MIB, 1),
    appStateTimeoutMs: integer(env.WORKSPACE_BACKUP_APP_STATE_TIMEOUT_MS, 600_000, 1, DAY_MS - 1)
  };
}

function logText(value) {
  return String(value ?? "").slice(0, MAX_LOG_CHARS).replace(/[\x00-\x1f\x7f]+/g, " ").trim();
}

async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function lockBackupRoot(file) {
  const lock = await fs.open(file, "a", 0o600);
  try {
    // flock locks the inherited open file description, which Node keeps open.
    const code = await new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/flock", ["-n", "-E", "75", "3"], {
        stdio: ["ignore", "ignore", "ignore", lock.fd]
      });
      child.once("error", reject);
      child.once("close", resolve);
    });
    if (code === 0) return lock;
    if (code !== 75) throw new Error(`Cannot lock nightly backup root (flock exit ${code})`);
  } catch (error) {
    await lock.close();
    throw error;
  }
  await lock.close();
  return null;
}

function createGitBundle(repoRoot, outputFd, { maxBytes, timeoutMs, gitMemoryBytes }) {
  return new Promise((resolve) => {
    // prlimit execs Git. Both bundle and pack-objects inherit the hard limits.
    // Bundle bytes go straight to the file descriptor, never into Node buffers.
    const child = spawn("/usr/bin/prlimit", [
      `--as=${gitMemoryBytes}:${gitMemoryBytes}`,
      `--fsize=${maxBytes}:${maxBytes}`,
      "--core=0:0", "--", "git",
      "-c", "pack.threads=1",
      "-c", "pack.windowMemory=16m",
      "-c", "pack.deltaCacheSize=16m",
      "-c", "core.packedGitLimit=32m",
      "-c", "core.bigFileThreshold=16m",
      "bundle", "create", "-q", "-", "--branches"
    ], {
      cwd: repoRoot,
      detached: true,
      stdio: ["ignore", outputFd, "pipe"],
      env: {
        PATH: process.env.PATH,
        LC_ALL: "C",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_LAZY_FETCH: "1",
        GIT_NO_REPLACE_OBJECTS: "1",
        // Traverse through shallow boundaries so a missing parent fails the bundle.
        GIT_SHALLOW_FILE: "/dev/null",
        // Do not let Git's repository discovery back up a workspace's parent.
        GIT_DIR: ".git"
      }
    });

    const stderr = Buffer.alloc(MAX_STDERR_BYTES);
    let stderrBytes = 0;
    let reason = "";
    let processError = "";
    function killGroup() {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") processError = error.message;
      }
    }
    const timer = setTimeout(() => {
      reason ||= "timeout";
      killGroup();
    }, timeoutMs);
    child.stderr.on("data", (chunk) => {
      const copied = chunk.copy(stderr, stderrBytes);
      stderrBytes += copied;
      if (copied < chunk.length) {
        reason ||= "output-limit";
        killGroup();
      }
    });
    child.once("error", (error) => {
      reason ||= "git-launch-failed";
      processError = error.message;
    });
    child.once("exit", (code) => {
      if (code !== 0) killGroup();
    });
    // Wait for the child and its inherited stderr to close before proceeding.
    child.once("close", (exitCode, signal) => {
      clearTimeout(timer);
      resolve({ exitCode, signal, reason, diagnostic: processError || stderr.toString("utf8", 0, stderrBytes) });
    });
  });
}

async function pruneOldBackups(backupDir, retentionDays, extension) {
  const cutoff = Date.now() - retentionDays * DAY_MS;
  const entries = await fs.readdir(backupDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(extension)) continue;
    const file = path.join(backupDir, entry.name);
    const stat = await fs.stat(file).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) await fs.unlink(file).catch(() => {});
  }
}

async function backupRepository(config, { code, root }, { date, deadline, remainingBytes, logger }) {
  const started = performance.now();
  let bytesWritten = 0;
  let exitCode = null;
  let signal = null;
  let reason = "";
  let diagnostic = "";
  let stagingFile;
  let output;
  const bundlePath = path.join(config.backupRoot, code, `${date}.bundle`);
  try {
    if (performance.now() >= deadline) reason = "nightly-time-budget";
    else if (remainingBytes <= 0) reason = "nightly-size-budget";
    else if (!(await exists(path.join(root, ".git")))) reason = "no-git";
    else if (await exists(bundlePath)) reason = "already-backed-up";
    else {
      const backupDir = path.dirname(bundlePath);
      await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
      stagingFile = path.join(backupDir, `.nightly-${randomUUID()}.partial`);
      output = await fs.open(stagingFile, "wx", 0o600);
      const maxBytes = Math.min(config.maxBytes, remainingBytes);
      const timeoutMs = Math.min(config.timeoutMs, Math.floor(deadline - performance.now()));
      if (timeoutMs <= 0) {
        reason = "nightly-time-budget";
      } else {
        ({ exitCode, signal, reason, diagnostic } = await createGitBundle(root, output.fd, {
          maxBytes, timeoutMs, gitMemoryBytes: config.gitMemoryBytes
        }));
        ({ size: bytesWritten } = await output.stat());
        if (!reason && (exitCode !== 0 || signal || bytesWritten === 0 || bytesWritten > maxBytes)) {
          if (bytesWritten >= maxBytes || signal === "SIGXFSZ" || /file too large/i.test(diagnostic)) {
            reason = maxBytes < config.maxBytes ? "nightly-size-budget" : "bundle-too-large";
          } else if (/out of memory|cannot allocate memory|mmap failed/i.test(diagnostic)) {
            reason = "git-memory-limit";
          } else if (/refusing to create empty bundle/i.test(diagnostic)) {
            reason = "no-local-heads";
          } else if (/failed to traverse parents|lazy fetching disabled|transport .* not allowed/i.test(diagnostic)) {
            reason = "incomplete-history";
          } else {
            reason = "bundle-failed";
          }
        }
        if (!reason) {
          await output.sync();
          // Publish only a completed file, without replacing a same-day bundle.
          await fs.link(stagingFile, bundlePath);
          if (config.pruneOld) {
            await pruneOldBackups(backupDir, config.retentionDays, ".bundle").catch((error) => {
              logger.error("Nightly workspace backup retention failed", JSON.stringify({ workspace: code, error: logText(error.message) }));
            });
          }
        }
      }
    }
  } catch (error) {
    reason = error.code === "EEXIST" && output ? "already-backed-up" : "filesystem-error";
    diagnostic = error.message;
  } finally {
    if (output) {
      try {
        await output.close();
        await fs.unlink(stagingFile);
      } catch (error) {
        logger.error("Nightly workspace backup temporary file cleanup failed", JSON.stringify({ workspace: code, error: logText(error.message) }));
      }
    }
  }
  return {
    workspace: code,
    status: reason ? "skipped" : "ok",
    reason: reason || null,
    durationMs: Math.round(performance.now() - started),
    exitCode,
    signal,
    bytesWritten,
    error: logText(diagnostic)
  };
}

export function appStateBackupStatus(config) {
  if (!config.enabled) return "disabled";
  if (!config.appStatePaths) return "not-configured";
  if (!config.appStateKey) return "encryption-key-not-set";
  return config.appStateKey.length < MIN_PASSPHRASE_CHARS ? "encryption-key-too-short" : "ready";
}

async function backupAppState(config, { date, logger }) {
  const started = performance.now();
  const backupDir = path.join(config.backupRoot, APP_STATE_DIR);
  const archivePath = path.join(backupDir, `${date}${APP_STATE_EXTENSION}`);
  const readiness = appStateBackupStatus(config);
  let reason = readiness === "ready" ? "" : readiness;
  let diagnostic = "";
  let summary = null;
  let bytesWritten = 0;
  let stagingFile;
  let output;
  try {
    if (!reason && await exists(archivePath)) reason = "already-backed-up";
    if (!reason) {
      await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
      stagingFile = path.join(backupDir, `.nightly-${randomUUID()}.partial`);
      output = await fs.open(stagingFile, "wx", 0o600);
      summary = await writeAppStateArchive(output, {
        paths: config.appStatePaths,
        passphrase: config.appStateKey,
        maxBytes: config.appStateMaxBytes,
        signal: AbortSignal.timeout(config.appStateTimeoutMs)
      });
      await output.sync();
      ({ size: bytesWritten } = await output.stat());
      await fs.link(stagingFile, archivePath);
      // An incomplete copy must not push out an older complete one.
      if (config.pruneOld && !summary.omitted.length && !summary.damaged.length) {
        await pruneOldBackups(backupDir, config.retentionDays, APP_STATE_EXTENSION).catch((error) => {
          logger.error("Nightly app data backup retention failed", logText(error.message));
        });
      }
    }
  } catch (error) {
    reason = error.name === "AbortError" || error.name === "TimeoutError" ? "timeout" : error.code === "EEXIST" ? "already-backed-up" : "backup-failed";
    diagnostic = error.message;
  } finally {
    if (output) {
      try {
        await output.close();
        await fs.unlink(stagingFile);
      } catch (error) {
        logger.error("Nightly app data backup temporary file cleanup failed", logText(error.message));
      }
    }
  }
  const incomplete = !reason && (summary.omitted.length > 0 || summary.damaged.length > 0);
  return {
    status: reason ? "skipped" : incomplete ? "partial" : "ok",
    reason: reason || null,
    durationMs: Math.round(performance.now() - started),
    files: reason ? 0 : summary.files,
    bytesWritten,
    omitted: reason ? [] : summary.omitted.map((item) => item.name).slice(0, 20),
    damaged: reason ? [] : summary.damaged.slice(0, 20),
    error: logText(diagnostic)
  };
}

export function createNightlyWorkspaceBackup(config, { logger = console, setTimer = setTimeout } = {}) {
  let running = false;
  let scheduled = false;

  async function run(now = new Date()) {
    if (!config.enabled) return { status: "disabled", results: [] };
    if (process.platform !== "linux") return { status: "linux-resource-limits-required", results: [] };
    if (running) return { status: "already-running", results: [] };
    running = true;
    try {
      const deadline = performance.now() + config.nightlyTimeoutMs;
      await fs.mkdir(config.backupRoot, { recursive: true, mode: 0o700 });
      const lock = await lockBackupRoot(path.join(config.backupRoot, ".nightly.lock"));
      if (!lock) return { status: "already-running", results: [] };
      try {
        const date = now.toISOString().slice(0, 10);
        const entries = await fs.readdir(config.workspacesRoot, { withFileTypes: true });
        const codes = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
        const results = [];
        let remainingBytes = config.nightlyMaxBytes;
        for (const code of codes) {
          const root = path.join(config.workspacesRoot, code);
          const result = await backupRepository(config, { code, root }, { date, deadline, remainingBytes, logger });
          remainingBytes -= result.bytesWritten;
          results.push(result);
          logger.log("Nightly workspace backup", JSON.stringify(result));
        }
        // Runs last with its own limits, so it cannot hold back workspace backups.
        const appState = await backupAppState(config, { date, logger });
        logger.log("Nightly app data backup", JSON.stringify(appState));
        return { status: "completed", results, bytesWritten: config.nightlyMaxBytes - remainingBytes, appState };
      } finally {
        await lock.close();
      }
    } finally {
      running = false;
    }
  }

  function scheduleNext() {
    const now = new Date();
    const next = new Date(now);
    next.setUTCHours(config.utcHour, 0, 0, 0);
    if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
    setTimer(runScheduledBackup, next.getTime() - now.getTime());
  }

  async function runScheduledBackup() {
    try {
      const { status, results, bytesWritten, appState } = await run();
      const ok = results.filter((item) => item.status === "ok").length;
      logger.log("Nightly workspace backup run", JSON.stringify({ status, ok, skipped: results.length - ok, bytesWritten, appData: appState?.status || null }));
    } catch (error) {
      logger.error("Nightly workspace backup run failed", logText(error.message));
    } finally {
      scheduleNext();
    }
  }

  function schedule() {
    if (!config.enabled || scheduled) return;
    if (process.platform !== "linux") {
      logger.error("Nightly workspace backup requires Linux resource limits");
      return;
    }
    scheduled = true;
    scheduleNext();
    logger.log(`Nightly workspace backup scheduled for UTC hour ${config.utcHour}. App data: ${appStateBackupStatus(config)}.`);
  }

  return { run, schedule };
}
