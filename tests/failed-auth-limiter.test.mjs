import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFailedAuthLimiter, failedAuthClientKey } from "../src/failed-auth-limiter.js";

test("blocks an address after the allowed failures and frees it when the window ends", () => {
  let time = 0;
  const limiter = createFailedAuthLimiter({ max: 3, windowMs: 60_000, now: () => time });
  for (let i = 0; i < 2; i += 1) limiter.recordFailure("203.0.113.5");
  assert.equal(limiter.retryAfterSeconds("203.0.113.5"), 0);
  time = 10_000;
  limiter.recordFailure("203.0.113.5");
  assert.equal(limiter.retryAfterSeconds("203.0.113.5"), 50);
  assert.equal(limiter.retryAfterSeconds("203.0.113.6"), 0);
  time = 60_000;
  assert.equal(limiter.retryAfterSeconds("203.0.113.5"), 0);
});

test("groups IPv6 by /64 and treats mapped IPv4 as IPv4", () => {
  assert.equal(failedAuthClientKey("2001:db8:1:2:aaaa::1"), failedAuthClientKey("2001:0db8:1:2::9"));
  assert.notEqual(failedAuthClientKey("2001:db8:1:2::1"), failedAuthClientKey("2001:db8:1:3::1"));
  assert.equal(failedAuthClientKey("::ffff:203.0.113.5"), "203.0.113.5");
  assert.equal(failedAuthClientKey("::1"), "0:0:0:0::/64");
  assert.equal(failedAuthClientKey(undefined), "unknown");
});

test("remembers a limited number of addresses", () => {
  const limiter = createFailedAuthLimiter({ max: 1, maxClients: 2 });
  for (const address of ["a", "b", "c"]) limiter.recordFailure(address);
  assert.equal(limiter.size, 2);
  assert.equal(limiter.retryAfterSeconds("a"), 0);
  assert.ok(limiter.retryAfterSeconds("c") > 0);
});

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const basic = (user, pass) => ({ authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}` });

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function withServer(extra, run) {
  const port = await freePort();
  const sandbox = await mkdtemp(path.join(os.tmpdir(), "raa-auth-limit-"));
  // Runs outside the repository, so a local .env file is not read.
  const child = spawn(process.execPath, [path.join(root, "src", "server.js")], {
    cwd: sandbox,
    stdio: "ignore",
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: os.tmpdir(), TMP: os.tmpdir(), HOME: sandbox, USERPROFILE: sandbox,
      PORT: String(port), HOST: "127.0.0.1", OPENAI_API_KEY: "test-only", SANDBOX_ROOT: path.join(sandbox, "sandbox"),
      ENABLE_API_KEY_AUTH: "true", API_KEYS: "right-key", ...extra
    }
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  try {
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 100 && !ready; i += 1) {
      if (child.exitCode !== null) throw new Error("the server stopped during startup");
      ready = await fetch(`${base}/basic-auth`).then(() => true, () => false);
      if (!ready) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!ready) throw new Error("the server did not start");
    await run(base);
  } finally {
    child.kill();
    await exited;
    await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

// The proxy header gives each test client its own address.
const status = async (url, address, headers = {}, options = {}) =>
  (await fetch(url, { redirect: "manual", ...options, headers: { "x-forwarded-for": address, ...headers } })).status;

test("a server with Basic Auth blocks repeated wrong passwords but not signed-in browsers", { timeout: 60_000 }, () => withServer({
  ENABLE_BASIC_AUTH: "true", BASIC_AUTH_USER: "admin", BASIC_AUTH_PASS: "right-pass"
}, async (base) => {
  const login = await fetch(`${base}/basic-auth`, {
    method: "POST", redirect: "manual", headers: { "x-forwarded-for": "203.0.113.1" },
    body: new URLSearchParams({ username: "admin", password: "right-pass" })
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  for (let i = 0; i < 20; i += 1) assert.equal(await status(`${base}/`, "203.0.113.1"), 401);
  assert.equal(await status(`${base}/`, "203.0.113.1", basic("admin", "right-pass")), 200);
  for (let i = 0; i < 10; i += 1) assert.equal(await status(`${base}/`, "203.0.113.1", basic("admin", `wrong-${i}`)), 401);
  assert.equal(await status(`${base}/`, "203.0.113.1", basic("admin", "right-pass")), 429);
  assert.equal(await status(`${base}/`, "203.0.113.1", { cookie }), 200);
  assert.equal(await status(`${base}/`, "203.0.113.2", basic("admin", "right-pass")), 200);
}));

test("a server without Basic Auth blocks repeated wrong API keys on every kind of route", { timeout: 60_000 }, () => withServer({ ENABLE_BASIC_AUTH: "false" }, async (base) => {
  const files = `${base}/api/files/list`;
  const git = `${base}/git/default.git/info/refs?service=git-upload-pack`;
  const chat = { method: "POST" };
  for (let i = 0; i < 4; i += 1) assert.equal(await status(files, "203.0.113.1", { "x-api-key": `wrong-${i}` }), 401);
  for (let i = 0; i < 3; i += 1) assert.equal(await status(git, "203.0.113.1", basic("git", `wrong-${i}`)), 401);
  for (let i = 0; i < 3; i += 1) assert.equal(await status(`${base}/api/chat`, "203.0.113.1", { "x-api-key": `wrong-${i}` }, chat), 403);
  assert.equal(await status(files, "203.0.113.1", { "x-api-key": "right-key" }), 429);
  assert.equal(await status(git, "203.0.113.1", basic("git", "right-key")), 429);
  assert.equal(await status(`${base}/api/chat`, "203.0.113.1", { "x-api-key": "right-key" }, chat), 429);
  assert.equal(await status(files, "203.0.113.1"), 401);
  assert.notEqual(await status(files, "203.0.113.2", { "x-api-key": "right-key" }), 429);
}));
