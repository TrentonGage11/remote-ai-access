import path from "node:path";
import { promises as fsp } from "node:fs";

const GIT_REMOTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const GIT_BRANCH_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const PROJECT_TEST_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.test\.(?:mjs|cjs|js)$/;

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

/** A configured remote's name. Never a URL, a path or a command-line option. */
export function assertGitRemoteName(value) {
  const name = String(value ?? "").trim();
  if (!GIT_REMOTE_NAME_PATTERN.test(name) || name.includes("..")) {
    throw badRequest("remoteName must be the name of a configured Git remote");
  }
  return name;
}

/** A plain branch name. Never a command-line option or a revision expression. */
export function assertGitBranchName(value) {
  const name = String(value ?? "").trim();
  if (
    !GIT_BRANCH_NAME_PATTERN.test(name)
    || name.includes("..")
    || name.includes("//")
    || name.includes("@{")
    || name.endsWith("/")
    || name.endsWith(".")
    || name.endsWith(".lock")
  ) {
    throw badRequest("branch must be a plain Git branch name");
  }
  return name;
}

/** Cookie values are percent-encoded by convention only; a bad one is kept as sent. */
export function decodeCookieValue(value) {
  const raw = String(value ?? "");
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The application's own test files, as explicit paths relative to the project
 * root. Passing these to the test runner keeps it from searching the project
 * folder for anything else that looks like a test.
 */
export async function listProjectTestFiles(projectRoot, { directory = "tests" } = {}) {
  const testsRoot = path.join(projectRoot, directory);
  const entries = await fsp.readdir(testsRoot, { withFileTypes: true }).catch((error) => {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return [];
    throw error;
  });
  return entries
    .filter((entry) => entry.isFile() && PROJECT_TEST_FILE_PATTERN.test(entry.name))
    .map((entry) => `${directory}/${entry.name}`)
    .sort();
}

const GIT_REVISION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/~^@{}-]{0,199}$/;

/**
 * A single commit reference such as a hash, a branch, HEAD~1 or HEAD@{1}.
 * Never a command-line option, a range or a path.
 */
export function assertGitRevision(value, label = "ref") {
  const revision = String(value ?? "").trim();
  if (!GIT_REVISION_PATTERN.test(revision) || revision.includes("..")) {
    throw badRequest(`${label} must be a single Git revision`);
  }
  return revision;
}

// Import lists, unpacks and copies every entry, so the count stays bounded.
export const ARCHIVE_ENTRY_LIMIT = 100000;

/** Text for whoever made an archive that import would refuse, or "". */
export function archiveEntryLimitWarning(count, { limit = ARCHIVE_ENTRY_LIMIT } = {}) {
  if (!(count > limit)) return "";
  return `This ZIP has ${count} files and folders. RAiA can import at most ${limit}, so it cannot restore this ZIP. Export smaller folders one at a time instead.`;
}

/**
 * Checks the entry names of an archive before it is unpacked and returns them
 * with forward slashes. Entries must stay below the target folder and may not
 * address Git metadata.
 */
export function assertSafeArchiveEntryNames(names, { limit = ARCHIVE_ENTRY_LIMIT } = {}) {
  const list = Array.isArray(names) ? names : [];
  if (list.length > limit) throw badRequest(`archive has more than ${limit} entries`);
  return list.map((raw) => {
    const name = String(raw ?? "").replaceAll("\\", "/");
    // eslint-disable-next-line no-control-regex
    if (!name || /[\u0000-\u001f]/.test(name)) throw badRequest("archive contains an entry with an unsupported name");
    if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) throw badRequest(`archive entry must be a relative path: ${name}`);
    const parts = name.split("/").filter(Boolean);
    if (parts.includes("..")) throw badRequest(`archive entry leaves the target folder: ${name}`);
    if (parts.some((part) => part.toLowerCase() === ".git")) throw badRequest(`archive entry addresses Git metadata: ${name}`);
    return parts.join("/") + (name.endsWith("/") ? "/" : "");
  });
}

/** The entry name at the end of a line of `unzip -Z -s` output, or "". */
export function zipinfoLineEntryName(line) {
  return /^\S{10}\s+\S+\s+\S+\s+\d+\s+\S+\s+\S+\s+\S+\s\S+ (.+)$/.exec(String(line ?? ""))?.[1] || "";
}

/** Turns an entry name into an `unzip -x` pattern that matches only that name. */
export function unzipLiteralPattern(name) {
  return String(name).replace(/[\\?*[]/g, (char) => (char === "\\" ? "\\\\" : `[${char}]`)).replace(/^-/, "[-]");
}

/** True when a line of `unzip -Z -s` output describes a symbolic link entry. */
export function zipinfoLineIsSymbolicLink(line) {
  return /^l[rwxsStT-]{9}\s/.test(String(line ?? ""));
}

/**
 * Lists the regular files below an unpacked staging folder as forward-slash
 * relative paths. Anything other than a regular file or a folder is refused.
 * Folders with nothing in them are added to emptyFolders.
 */
export async function listUnpackedFiles(root, { limit = ARCHIVE_ENTRY_LIMIT, emptyFolders = [] } = {}) {
  const files = [];
  const stack = [""];
  while (stack.length > 0) {
    const relDir = stack.pop();
    const entries = await fsp.readdir(path.join(root, relDir), { withFileTypes: true });
    if (relDir && entries.length === 0) emptyFolders.push(relDir);
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const stat = await fsp.lstat(path.join(root, rel)).catch((error) => {
        if (error.code === "ENOENT" && rel.includes("\uFFFD")) throw badRequest(`archive has a file name that is not valid UTF-8: ${rel}`);
        throw error;
      });
      if (stat.isSymbolicLink()) throw badRequest(`archive contains a symbolic link: ${rel}`);
      if (stat.isDirectory()) stack.push(rel);
      else if (stat.isFile()) files.push(rel);
      else throw badRequest(`archive contains an unsupported entry: ${rel}`);
      if (files.length + emptyFolders.length > limit) throw badRequest(`archive has more than ${limit} entries`);
    }
  }
  return files.sort();
}

const PASSIVE_CONTENT_TYPE_PATTERN = /^(?:image\/(?!svg)|video\/|audio\/|application\/pdf\b)/i;
const SCRIPT_OR_STYLE_TYPE_PATTERN = /^text\/(?:javascript|css)\b/i;
const USER_CONTENT_POLICY = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:";

/**
 * Response headers for a file that belongs to a workspace rather than to the
 * application. Pictures, audio, video and PDF are sent as they are. Other
 * documents are displayed without scripting or access to the application.
 */
export function userContentHeaders(mimeType) {
  const type = String(mimeType || "application/octet-stream");
  const headers = { "X-Content-Type-Options": "nosniff" };
  if (PASSIVE_CONTENT_TYPE_PATTERN.test(type)) return { ...headers, "Content-Type": type };
  return {
    ...headers,
    "Content-Type": SCRIPT_OR_STYLE_TYPE_PATTERN.test(type) ? "text/plain; charset=utf-8" : type,
    "Content-Security-Policy": USER_CONTENT_POLICY
  };
}
