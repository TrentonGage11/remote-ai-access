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
