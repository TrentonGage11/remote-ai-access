import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import { fileURLToPath } from "node:url";

// Runs the real server in a temporary folder and moves made-up workspaces
// through bundle and ZIP export and import.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const password = "round-trip-test";
const hasZip = ["zip", "unzip"].every((command) => {
  try { execFileSync(command, ["-v"], { stdio: "ignore" }); return true; } catch { return false; }
});
const skip = process.platform === "win32" ? "needs POSIX file names, modes and links" : !hasZip ? "zip and unzip are not installed" : false;

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

/** A provider that answers every agent request with the tool call in `next`. */
function createToolProvider() {
  const provider = { next: null, result: null };
  provider.server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const last = JSON.parse(body).messages.at(-1);
      const done = last.role === "tool";
      if (done) provider.result = JSON.parse(last.content);
      const message = done
        ? { role: "assistant", content: "done" }
        : { role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: provider.next.name, arguments: JSON.stringify(provider.next.args) } }] };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ id: "x", object: "chat.completion", model: "m", choices: [{ index: 0, message, finish_reason: done ? "stop" : "tool_calls" }] }));
    });
  });
  return provider;
}

test("workspace export and import round trips", { skip, timeout: 90_000 }, async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-round-trip-"));
  const provider = createToolProvider();
  const providerPort = await listen(provider.server);
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: repoRoot,
    stdio: "ignore",
    env: {
      PATH: process.env.PATH,
      HOME: root,
      SANDBOX_ROOT: path.join(root, "sandbox"),
      PORT: String(port),
      ENABLE_BASIC_AUTH: "false",
      ENABLE_API_KEY_AUTH: "true",
      API_KEYS: "test-key",
      GOOGLE_API_KEY: "test",
      GOOGLE_API_BASE_URL: `http://127.0.0.1:${providerPort}`
    }
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
    provider.server.closeAllConnections();
    provider.server.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  const origin = `http://localhost:${port}`;
  async function request(workspace, url, body) {
    const response = await fetch(`${origin}${url}`, {
      method: body ? "POST" : "GET",
      headers: { "x-api-key": "test-key", Origin: origin, "Content-Type": "application/json", "x-workspace-code": workspace },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: response.status, type: response.headers.get("content-type") || "", data: Buffer.from(await response.arrayBuffer()) };
  }
  async function api(workspace, url, body) {
    const { status, data } = await request(workspace, url, body);
    const json = JSON.parse(data.toString("utf8"));
    assert.equal(status, 200, `${url}: ${json.error}`);
    return json;
  }
  async function runTool(workspace, args) {
    provider.next = { name: "export_import_workspace", args };
    provider.result = null;
    await api(workspace, "/api/chat", { provider: "google", model: "test", agentMode: true, messages: [{ role: "user", content: "zip the files" }] });
    return provider.result;
  }
  const dir = (workspace) => path.join(root, "sandbox", "workspaces", workspace);
  const read = (workspace, name) => fsp.readFile(path.join(dir(workspace), name), "utf8");
  const exists = (workspace, name) => fsp.lstat(path.join(dir(workspace), name)).then(() => true, () => false);
  async function createWorkspace(name, files = {}) {
    await api(name, "/api/files/list");
    for (const [file, content] of Object.entries(files)) {
      await fsp.mkdir(path.dirname(path.join(dir(name), file)), { recursive: true });
      await fsp.writeFile(path.join(dir(name), file), content);
    }
  }
  const git = (workspace, ...args) => execFileSync("git", ["-C", dir(workspace), ...args], { encoding: "utf8" }).trim();

  for (let attempt = 0; ; attempt += 1) {
    try { await fetch(origin); break; } catch (error) {
      if (attempt > 100 || child.exitCode !== null) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  await t.test("a bundle restores ignored, executable and oddly named files", async () => {
    const files = {
      ".gitignore": "*.log\nbuild/\n",
      "debug.log": "ignored",
      "build/out": "ignored too",
      "run.sh": "#!/bin/sh\n",
      "pages/[id].tsx": "glob",
      ":!odd.txt": "pathspec",
      "caf\u00e9/\u65e5\u672c \u{1F600}.txt": "unicode",
      "empty.txt": ""
    };
    await createWorkspace("bundle-source", files);
    await fsp.chmod(path.join(dir("bundle-source"), "run.sh"), 0o755);
    await fsp.symlink("run.sh", path.join(dir("bundle-source"), "link.sh"));
    await fsp.writeFile(path.join(dir("bundle-source"), "trailing "), "x");
    await fsp.writeFile(path.join(dir("bundle-source"), "back\\slash"), "x");
    const exported = await api("bundle-source", "/api/files/bundles/export", { password });
    assert.equal(exported.count, Object.keys(files).length);
    assert.deepEqual(exported.skipped.map((item) => item.path).sort(), ["back\\slash", "link.sh", "trailing "]);

    await createWorkspace("bundle-target");
    const restored = await api("bundle-target", "/api/files/bundles/restore", { password, bundle: exported.bundle });
    assert.equal(restored.restored.length, Object.keys(files).length);
    for (const [file, content] of Object.entries(files)) assert.equal(await read("bundle-target", file), content, file);
    assert.ok((await fsp.stat(path.join(dir("bundle-target"), "run.sh"))).mode & 0o100);
    assert.ok(!((await fsp.stat(path.join(dir("bundle-target"), "empty.txt"))).mode & 0o100));
    const tracked = git("bundle-target", "ls-files", "-z").split("\0");
    assert.ok(tracked.includes("pages/[id].tsx") && tracked.includes(":!odd.txt"));
    assert.ok(!tracked.includes("debug.log"));
  });

  await t.test("a repeating board task is not exported as a recipe", async () => {
    await createWorkspace("repeat", { "a.txt": "a" });
    const created = await request("repeat", "/api/mission-control/tasks", { title: "Weekly check", prompt: "Look around" });
    const { task } = JSON.parse(created.data.toString("utf8"));
    const response = await fetch(`${origin}/api/mission-control/tasks/${task.id}/repeat`, {
      method: "PUT",
      headers: { "x-api-key": "test-key", Origin: origin, "Content-Type": "application/json", "x-workspace-code": "repeat" },
      body: JSON.stringify({ kind: "daily", dailyTime: "09:00", timeZone: "UTC", provider: "google", model: "gemini-2.5-flash" })
    });
    const saved = await response.json();
    assert.equal(response.status, 200, saved.error);
    assert.ok(saved.task.repeat);
    const exported = await api("repeat", "/api/files/bundles/export", { password, includeMetadata: true });
    assert.equal(exported.metadata.recipes, 0);
  });

  await t.test("overlapping selections hold each file once", async () => {
    await createWorkspace("overlap", { "src/a.txt": "a" });
    const exported = await api("overlap", "/api/files/bundles/export", { password, paths: ["src", "src/a.txt", "./src"] });
    assert.equal(exported.count, 1);
    await createWorkspace("overlap-target");
    const restored = await api("overlap-target", "/api/files/bundles/restore", { password, bundle: exported.bundle, conflict: "fail" });
    assert.deepEqual(restored.restored, ["src/a.txt"]);
  });

  await t.test("saving an ignored file works", async () => {
    await createWorkspace("ignored-write", { ".gitignore": "*.log\n" });
    await api("ignored-write", "/api/files/write", { path: "a.log", content: "x" });
    assert.equal(await read("ignored-write", "a.log"), "x");
  });

  await t.test("a ZIP with links imports without them and keeps the target's own records", async () => {
    await createWorkspace("zip-source", { "real.js": "1", "link-not.js": "2", "[a]x.js": "3", ".cache/tmp": "4" });
    for (const name of ["link*.js", "-dash", "[a]*", "back\\link"]) await fsp.symlink("real.js", path.join(dir("zip-source"), name));
    assert.equal((await runTool("zip-source", { action: "export", archivePath: "out.zip" })).ok, true);
    await createWorkspace("zip-target");
    await api("zip-target", "/api/files/write", { path: "mine.txt", content: "mine" });
    const before = await read("zip-target", ".audit-log.jsonl");
    await fsp.copyFile(path.join(dir("zip-source"), "out.zip"), path.join(dir("zip-target"), "out.zip"));
    const imported = await runTool("zip-target", { action: "import", archivePath: "out.zip", targetPath: "." });
    assert.equal(imported.ok, true, imported.error);
    assert.deepEqual(imported.skipped.filter((item) => item.reason === "symbolic link").map((item) => item.path).sort(), ["-dash", "[a]*", "back\\link", "link*.js"]);
    for (const [name, content] of [["real.js", "1"], ["link-not.js", "2"], ["[a]x.js", "3"]]) assert.equal(await read("zip-target", name), content);
    assert.equal(await exists("zip-target", ".cache/tmp"), false);
    assert.ok((await read("zip-target", ".audit-log.jsonl")).startsWith(before));
  });

  await t.test("a ZIP keeps empty folders and leaves files that are in their way", async () => {
    await createWorkspace("zip-empty", { "a.txt": "1" });
    for (const name of ["uploads", "data/[raw] new", "taken", "blocked/below"]) await fsp.mkdir(path.join(dir("zip-empty"), name), { recursive: true });
    await runTool("zip-empty", { action: "export", archivePath: "out.zip" });
    await createWorkspace("zip-empty-target", { taken: "a file", blocked: "a file" });
    await fsp.copyFile(path.join(dir("zip-empty"), "out.zip"), path.join(dir("zip-empty-target"), "out.zip"));
    const imported = await runTool("zip-empty-target", { action: "import", archivePath: "out.zip", targetPath: "." });
    assert.equal(imported.ok, true, imported.error);
    for (const name of ["uploads", "data/[raw] new"]) assert.ok((await fsp.stat(path.join(dir("zip-empty-target"), name))).isDirectory(), name);
    assert.equal(await read("zip-empty-target", "taken"), "a file");
    assert.deepEqual(imported.skipped.filter((item) => item.reason === "a file is in the way").map((item) => item.path).sort(), ["blocked/below", "taken"]);
  });

  await t.test("a ZIP whose entries would overwrite each other is refused", async () => {
    await createWorkspace("zip-clash", { "a.txt": "1", "a.txt ": "2" });
    await runTool("zip-clash", { action: "export", archivePath: "out.zip" });
    const imported = await runTool("zip-clash", { action: "import", archivePath: "out.zip", targetPath: "copy" });
    assert.match(imported.error, /both be written to copy\/a\.txt/);
    assert.equal(await exists("zip-clash", "copy"), false);
  });

  await t.test("a folder whose name starts with a dash downloads without Git metadata", async () => {
    await createWorkspace("dash", { "-notes/a.txt": "1", "-notes/.git/config": "no" });
    const { status, data } = await request("dash", "/api/files/download?path=-notes");
    assert.equal(status, 200);
    const archive = path.join(root, "dash.zip");
    await fsp.writeFile(archive, data);
    assert.deepEqual(execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" }).trim().split("\n"), ["-notes/", "-notes/a.txt"]);
  });
});
