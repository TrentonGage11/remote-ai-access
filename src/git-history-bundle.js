import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";

export const GIT_HISTORY_MAX_BYTES = 20 * 1024 * 1024;
export const GIT_HISTORY_MAX_REFS = 1000;
export const GIT_IMPORT_REF_ROOT = "refs/raa-import";

function firstLine(result, fallback) {
  return String(result?.stderr || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean).pop()?.slice(0, 240) || fallback;
}

/** Reads the plain-text header of a Git bundle without running Git on it. */
export function parseGitBundleHeader(buffer) {
  const end = buffer.indexOf("\n\n");
  const lines = (end < 0 ? "" : buffer.subarray(0, end).toString("utf8")).split("\n");
  const version = /^# v([23]) git bundle$/.exec(lines[0] || "")?.[1];
  if (!version) throw new Error("Git history is damaged or is not a Git bundle");
  const refs = [];
  let prerequisites = 0;
  for (const line of lines.slice(1)) {
    if (line.startsWith("@")) {
      if (line.startsWith("@filter=")) throw new Error("Git history is a partial clone and cannot be imported");
    } else if (line.startsWith("-")) prerequisites += 1;
    else {
      const match = /^([0-9a-f]{40}|[0-9a-f]{64}) (\S.*)$/.exec(line);
      if (!match) throw new Error("Git history has an invalid bundle header");
      refs.push(match[2]);
    }
  }
  return {
    prerequisites,
    refs,
    branches: refs.filter((ref) => ref.startsWith("refs/heads/")).map((ref) => ref.slice(11)),
    tags: refs.filter((ref) => ref.startsWith("refs/tags/")).map((ref) => ref.slice(10))
  };
}

export function decodeGitHistory(gitBundle) {
  if (typeof gitBundle?.content !== "string" || !gitBundle.content) throw new Error("This bundle has no Git history");
  if (Buffer.byteLength(gitBundle.content, "base64") > GIT_HISTORY_MAX_BYTES) throw new Error("Git history exceeds the 20 MiB import limit");
  const buffer = Buffer.from(gitBundle.content, "base64");
  if (Number.isFinite(gitBundle.bytes) && gitBundle.bytes !== buffer.length) throw new Error("Git history is truncated");
  const header = parseGitBundleHeader(buffer);
  if (!header.branches.length) throw new Error("Git history has no branches to import");
  if (header.refs.length > GIT_HISTORY_MAX_REFS) throw new Error(`Git history has more than ${GIT_HISTORY_MAX_REFS} branches and tags`);
  if (header.prerequisites) throw new Error("Git history is incomplete: it depends on commits that are not in the bundle");
  return { buffer, header };
}

export function describeGitHistory(gitBundle) {
  if (!gitBundle?.content) return null;
  try {
    const { buffer, header } = decodeGitHistory(gitBundle);
    return { ok: true, bytes: buffer.length, branches: header.branches.length, tags: header.tags.length };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/** Exports branches and tags only: earlier imports and stashes stay out. */
export async function exportGitHistory(runGit, { maxBytes = GIT_HISTORY_MAX_BYTES, tempRoot = os.tmpdir() } = {}) {
  const limit = Math.min(GIT_HISTORY_MAX_BYTES, Math.max(0, maxBytes));
  const directory = await fsp.mkdtemp(path.join(tempRoot, "raa-git-bundle-"));
  try {
    const bundlePath = path.join(directory, "workspace.bundle");
    const heads = await runGit(["for-each-ref", "--count=1", "--format=%(refname)", "refs/heads"]);
    if (heads.code) return { skipped: true, reason: firstLine(heads, "Git could not read this workspace") };
    if (!String(heads.stdout || "").trim()) return { skipped: true, reason: "this workspace has no commits yet" };
    const result = await runGit(["bundle", "create", bundlePath, "--branches", "--tags"]);
    if (result.code) return { skipped: true, reason: firstLine(result, "Git could not create the history bundle") };
    const { size } = await fsp.stat(bundlePath);
    if (size > limit) {
      const mib = (value) => (value / 1024 / 1024).toFixed(1);
      return { skipped: true, bytes: size, reason: `the history is ${mib(size)} MiB and only ${mib(limit)} MiB is left in this bundle` };
    }
    const content = await fsp.readFile(bundlePath);
    const header = parseGitBundleHeader(content);
    return { content: content.toString("base64"), bytes: size, branches: header.branches.length, tags: header.tags.length };
  } finally {
    await fsp.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

async function listRefs(runGit, namespace) {
  const result = await runGit(["for-each-ref", "--format=%(refname)", namespace]);
  if (result.code) throw new Error(firstLine(result, "Git could not list the imported history"));
  return String(result.stdout || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export async function removeImportedGitHistory(runGit, namespace) {
  if (!String(namespace || "").startsWith(`${GIT_IMPORT_REF_ROOT}/`)) throw new Error("not an imported history namespace");
  for (const ref of await listRefs(runGit, namespace)) await runGit(["update-ref", "-d", ref]);
}

/**
 * Imports a bundle under its own ref namespace. Workspace files, branches and
 * the index are never touched. The namespace comes from the content, so
 * importing the same bundle twice does not make a second copy.
 */
export async function importGitHistory(runGit, gitBundle, { tempRoot = os.tmpdir() } = {}) {
  const { buffer, header } = decodeGitHistory(gitBundle);
  const namespace = `${GIT_IMPORT_REF_ROOT}/${createHash("sha256").update(buffer).digest("hex").slice(0, 16)}`;
  const expected = header.branches.length + header.tags.length;
  const summary = { namespace, branches: header.branches.length, tags: header.tags.length };
  const existing = await listRefs(runGit, namespace);
  if (existing.length === expected) return { ...summary, alreadyImported: true };
  const directory = await fsp.mkdtemp(path.join(tempRoot, "raa-git-restore-"));
  try {
    const bundlePath = path.join(directory, "workspace.bundle");
    await fsp.writeFile(bundlePath, buffer, { mode: 0o600 });
    const verified = await runGit(["bundle", "verify", bundlePath]);
    if (verified.code) throw new Error(`Git history failed verification: ${firstLine(verified, "invalid bundle")}`);
    const fetched = await runGit([
      "-c", "transfer.fsckObjects=true",
      // Keep the objects packed: unpacking a small hostile pack could fill the disk.
      "-c", "fetch.unpackLimit=1",
      "-c", "gc.auto=0",
      "fetch", "--no-tags", "--no-recurse-submodules", bundlePath,
      `+refs/heads/*:${namespace}/heads/*`,
      `+refs/tags/*:${namespace}/tags/*`
    ]);
    if (fetched.code) throw new Error(`Git history import failed: ${firstLine(fetched, "git fetch returned an error")}`);
    const imported = await listRefs(runGit, namespace);
    if (imported.length !== expected) throw new Error(`Git history import was incomplete: ${imported.length} of ${expected} refs arrived`);
    return { ...summary, alreadyImported: false };
  } catch (error) {
    await removeImportedGitHistory(runGit, namespace).catch(() => {});
    throw error;
  } finally {
    await fsp.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
