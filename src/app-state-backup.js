import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGunzip, createGzip } from "node:zlib";
import { calculateNextRunAt } from "./agent-recipe-schedule.js";
import { resetGitTrigger } from "./git-recipe-trigger.js";

// One encrypted file per night that holds what the app stores outside the
// workspaces. Layout: header (magic, salt, iv), AES-256-GCM ciphertext, tag.
// The plaintext is a gzip stream of records: length, JSON entry, file bytes.

export const APP_STATE_EXTENSION = ".raastate";
export const MIN_PASSPHRASE_CHARS = 16;

const MAGIC = Buffer.from("RAASTAT1");
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = MAGIC.length + SALT_BYTES + IV_BYTES;
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;
const JSON_READ_ATTEMPTS = 4;

// Small records come first, so a large share snapshot cannot use up their room.
// The share list is read before its snapshots are listed: a share created in
// between only adds an unused snapshot.
const SOURCES = [
  { key: "settings", name: "settings-db.json", json: true },
  { key: "missionControl", name: "mission-control.json", json: true },
  { key: "recipeSchedules", name: "agent-recipe-schedules.json", json: true },
  { key: "sessionRevocations", name: "oidc-revocations.json", json: true },
  { key: "fileShares", name: "file-shares.json", json: true },
  { key: "chatJobs", name: "chat-jobs.json", json: true },
  { key: "chatArchives", name: "chat-archives", files: /^[0-9a-f]{32}\.json$/, json: true },
  { key: "usageLedger", name: "usage.jsonl" },
  { key: "fileShareData", name: "file-share-data", files: /^[0-9a-f]{24}\.enc$/ }
];

const deriveKey = promisify(scrypt);

function isKnownEntry(name) {
  const [first, second, ...rest] = String(name).split("/");
  const source = SOURCES.find((item) => item.name === first);
  if (!source || rest.length) return false;
  return source.files ? source.files.test(second || "") : second === undefined;
}

// Lists each folder only when the files before it have been read.
async function* listSourceFiles(paths) {
  for (const source of SOURCES) {
    const location = paths[source.key];
    if (!location) continue;
    if (!source.files) {
      yield { name: source.name, file: location, json: source.json };
      continue;
    }
    const entries = await fs.readdir(location, { withFileTypes: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.isFile() && source.files.test(entry.name)) {
        yield { name: `${source.name}/${entry.name}`, file: path.join(location, entry.name), json: source.json };
      }
    }
  }
}

// Snapshots that live encrypted shares need.
function expectedSnapshots(content) {
  const { shares } = JSON.parse(content.toString("utf8")) || {};
  return (Array.isArray(shares) ? shares : [])
    .filter((share) => share?.encryptedFile && !share.revokedAt && !(Date.parse(share.expiresAt) <= Date.now()))
    .map((share) => `file-share-data/${share.encryptedFile}`);
}

async function openSource(file) {
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (stat.isFile()) return { handle, size: stat.size };
    await handle.close();
    throw new Error(`${path.basename(file)} is not a regular file`);
  } catch (error) {
    // Never written, or removed since it was listed (a revoked share).
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Settings are saved in place, so a read can land in the middle of a write.
async function readJsonSource(file, maxBytes) {
  for (let attempt = 1; ; attempt += 1) {
    const opened = await openSource(file);
    if (!opened) return null;
    try {
      if (opened.size > maxBytes) return { size: opened.size };
      const content = await opened.handle.readFile();
      if (content.length > maxBytes) return { size: content.length };
      try {
        JSON.parse(content.toString("utf8"));
        return { size: content.length, content };
      } catch {
        // Keep damaged data as it is rather than lose it, and report it.
        if (attempt >= JSON_READ_ATTEMPTS) return { size: content.length, content, damaged: true };
      }
    } finally {
      await opened.handle.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
  }
}

function encodeEntry(entry) {
  const json = Buffer.from(JSON.stringify(entry));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length);
  return Buffer.concat([length, json]);
}

async function* readRecords(sources, maxBytes, summary) {
  const missing = new Set();
  for await (const { name, file, json } of sources) {
    const remaining = maxBytes - summary.bytes;
    if (json) {
      const source = await readJsonSource(file, remaining);
      if (!source) continue;
      if (!source.content) {
        summary.omitted.push({ name, size: source.size });
        continue;
      }
      if (source.damaged) summary.damaged.push(name);
      else if (name === "file-shares.json") for (const snapshot of expectedSnapshots(source.content)) missing.add(snapshot);
      yield encodeEntry({ name, size: source.size });
      yield source.content;
      summary.bytes += source.size;
    } else {
      const source = await openSource(file);
      if (!source) continue;
      missing.delete(name);
      try {
        if (source.size > remaining) {
          summary.omitted.push({ name, size: source.size });
          continue;
        }
        yield encodeEntry({ name, size: source.size });
        // The usage ledger can grow while it is read. Stop at the recorded size.
        for (let position = 0; position < source.size;) {
          const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, source.size - position));
          const { bytesRead } = await source.handle.read(buffer, 0, buffer.length, position);
          if (!bytesRead) throw new Error(`${name} became shorter while it was read`);
          yield buffer.subarray(0, bytesRead);
          position += bytesRead;
        }
      } finally {
        await source.handle.close();
      }
      summary.bytes += source.size;
    }
    summary.files += 1;
  }
  summary.damaged.push(...missing);
  yield encodeEntry({ end: true, createdAt: summary.createdAt, files: summary.files, omitted: summary.omitted, damaged: summary.damaged });
}

export async function writeAppStateArchive(output, { paths, passphrase, maxBytes, signal, createdAt = new Date().toISOString() }) {
  const summary = { createdAt, files: 0, bytes: 0, omitted: [], damaged: [] };
  const sources = listSourceFiles(paths);
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const header = Buffer.concat([MAGIC, salt, iv]);
  const cipher = createCipheriv("aes-256-gcm", await deriveKey(passphrase, salt, 32), iv);
  cipher.setAAD(header);
  await output.writeFile(header);
  await pipeline(
    Readable.from(readRecords(sources, maxBytes, summary), { objectMode: false }),
    createGzip({ level: 1 }),
    cipher,
    async (chunks) => {
      for await (const chunk of chunks) await output.writeFile(chunk);
    },
    { signal }
  );
  await output.writeFile(cipher.getAuthTag());
  return summary;
}

async function* decrypt(handle, { key, header, tag, end }) {
  const decipher = createDecipheriv("aes-256-gcm", key, header.subarray(-IV_BYTES));
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  for (let position = HEADER_BYTES; position < end;) {
    const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, end - position));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) throw new Error("The backup became shorter while it was read");
    yield decipher.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  yield decipher.final();
}

async function unlockArchive(handle, passphrase) {
  const { size } = await handle.stat();
  const header = Buffer.alloc(HEADER_BYTES);
  const tag = Buffer.alloc(TAG_BYTES);
  const end = size - TAG_BYTES;
  if (end <= HEADER_BYTES) throw new Error("This is not an app data backup, or it is incomplete");
  await handle.read(header, 0, header.length, 0);
  await handle.read(tag, 0, tag.length, end);
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("This is not an app data backup");
  const key = await deriveKey(passphrase, header.subarray(MAGIC.length, MAGIC.length + SALT_BYTES), 32);
  const archive = { key, header, tag, end };
  try {
    // Check the whole file first, so nothing unverified is parsed or written.
    for await (const _chunk of decrypt(handle, archive));
  } catch {
    throw new Error("The backup could not be unlocked: wrong encryption key, or the file is damaged");
  }
  return archive;
}

// Calls onFile(entry, chunks) for each file. onFile must read all its chunks.
async function readArchive(file, passphrase, onFile) {
  const handle = await fs.open(file, "r");
  const streams = [];
  try {
    const archive = await unlockArchive(handle, passphrase);
    const source = Readable.from(decrypt(handle, archive), { objectMode: false });
    const gunzip = createGunzip();
    streams.push(source, gunzip);
    source.on("error", (error) => gunzip.destroy(error));
    gunzip.on("error", () => {});
    const input = source.pipe(gunzip)[Symbol.asyncIterator]();
    let pending = Buffer.alloc(0);

    async function* take(size) {
      for (let left = size; left > 0;) {
        if (!pending.length) {
          const { value, done } = await input.next();
          if (done) throw new Error("The backup ended too early");
          pending = value;
        }
        const part = pending.subarray(0, left);
        pending = pending.subarray(part.length);
        left -= part.length;
        yield part;
      }
    }
    async function takeAll(size) {
      const parts = [];
      for await (const part of take(size)) parts.push(part);
      return Buffer.concat(parts);
    }

    const files = [];
    for (;;) {
      const length = (await takeAll(4)).readUInt32BE();
      if (length > MAX_ENTRY_BYTES) throw new Error("The backup has an invalid entry");
      const entry = JSON.parse((await takeAll(length)).toString("utf8"));
      if (entry.end) {
        if (entry.files !== files.length) throw new Error("The backup is missing files");
        return { createdAt: entry.createdAt, files, omitted: entry.omitted, damaged: entry.damaged };
      }
      if (!isKnownEntry(entry.name) || !Number.isSafeInteger(entry.size) || entry.size < 0) {
        throw new Error("The backup has an unknown entry");
      }
      await onFile(entry, take(entry.size));
      files.push({ name: entry.name, size: entry.size });
    }
  } finally {
    for (const stream of streams) stream.destroy();
    await handle.close();
  }
}

export function inspectAppStateArchive(file, { passphrase }) {
  return readArchive(file, passphrase, async (_entry, chunks) => {
    for await (const _chunk of chunks);
  });
}

// Old work must not start by itself when the app opens restored data.
function settleChatJobs(data, now, notes) {
  let cancelled = 0;
  for (const job of Array.isArray(data?.jobs) ? data.jobs : []) {
    if (job?.status !== "queued") continue;
    Object.assign(job, {
      status: "cancelled",
      cancelledAt: now.toISOString(),
      updatedAt: now.toISOString(),
      error: { message: "This run was waiting when the backup was made. It was cancelled during the restore.", status: 409, traceId: job.traceId || "" }
    });
    cancelled += 1;
  }
  if (cancelled) notes.push(`Cancelled ${cancelled} queued run(s), so they do not start by themselves.`);
}

function settleRecipeSchedules(data, now, notes) {
  let moved = 0;
  let disabled = 0;
  for (const schedule of Array.isArray(data?.schedules) ? data.schedules : []) {
    if (!schedule || typeof schedule !== "object") continue;
    // Git triggers compare with the workspace as it was. Watch from now on.
    resetGitTrigger(schedule);
    if (!schedule.enabled || schedule.gitChange?.enabled || Date.parse(schedule.nextRunAt) > now.getTime()) continue;
    if (schedule.kind === "interval" || schedule.kind === "daily") {
      schedule.nextRunAt = calculateNextRunAt(schedule, now.getTime());
      moved += 1;
    } else {
      schedule.enabled = false;
      schedule.nextRunAt = null;
      disabled += 1;
    }
  }
  if (moved) notes.push(`Moved ${moved} overdue repeating schedule(s) to their next time.`);
  if (disabled) notes.push(`Turned off ${disabled} one-time schedule(s) whose time has passed.`);
}

const SETTLE = { "chat-jobs.json": settleChatJobs, "agent-recipe-schedules.json": settleRecipeSchedules };

// Extracts to a new folder and never touches live data.
export async function extractAppStateArchive(file, target, { passphrase, now = new Date() }) {
  const destination = path.resolve(target);
  const existing = await fs.readdir(destination).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (existing.length) throw new Error("The restore folder must be new or empty");
  await fs.mkdir(path.dirname(destination), { recursive: true });
  const staging = `${destination}.${randomUUID()}.partial`;
  await fs.mkdir(staging, { mode: 0o700 });
  const notes = [];
  try {
    const summary = await readArchive(file, passphrase, async (entry, chunks) => {
      const output = path.join(staging, ...entry.name.split("/"));
      await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
      await fs.writeFile(output, chunks, { flag: "wx", mode: 0o600 });
    });
    for (const [name, settle] of Object.entries(SETTLE)) {
      if (!summary.files.some((item) => item.name === name) || summary.damaged.includes(name)) continue;
      const output = path.join(staging, name);
      const data = JSON.parse(await fs.readFile(output, "utf8"));
      settle(data, now, notes);
      await fs.writeFile(output, `${JSON.stringify(data, null, 2)}\n`);
    }
    await fs.rename(staging, destination);
    return { ...summary, notes };
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
}
