import test from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import {
  applyContextImport,
  buildContextBundle,
  canExportContext,
  parseContextNote,
  planContextImport,
  readContextFiles,
  readZip,
  writeZip
} from "../public/context-bundle.js";

const entry = (label, content, extra = {}) => ({ id: `id-${label}`, label, content, enabled: true, disabledLines: [], ...extra });
const asFile = (name, data) => ({ name, size: data.length, text: async () => String(data), arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.length) });

test("exported context comes back exactly the same", async () => {
  const entries = [
    entry("Build: steps \"quoted\" # not a comment", "\n  npm ci\n---\ntitle: fake\n---\n\nlast line \n"),
    entry("Café ☕", "one\ntwo\nthree", { enabled: false, disabledLines: [0, 2] }),
    entry("Index", "x"), entry("index", "y"), entry("🙂", "z")
  ];
  const zip = buildContextBundle(entries, "all chats", new Date("2027-01-01T12:00:00Z"));
  const { notes, skipped } = await readContextFiles([asFile("context.zip", zip)]);
  assert.deepEqual(skipped, []);
  assert.deepEqual(notes.map(({ label, content, enabled, disabledLines }) => ({ label, content, enabled, disabledLines })),
    entries.map(({ id, ...rest }) => rest));
  assert.ok(planContextImport(entries, notes).every((item) => item.action === "same"));
  const files = (await readZip(zip)).files;
  assert.match(files[0].text, /^---\nokf_version: "0\.3"\n/);
  assert.equal(new Set(files.map((file) => file.path)).size, files.length);
});

test("a backup matches its entries whatever their label or text looks like", async () => {
  const entries = [
    entry("Build  steps", "a"), entry(`${"a".repeat(59)}𠮷`, "rare letter"), entry(`${"b".repeat(199)}🙂`, "emoji"), entry("x".repeat(300), "b"), entry("one\ttwo\u2028three\nfour", "c"),
    entry("Windows", "a\r\nb\r\n"), entry("Shortened", "a\nb", { disabledLines: [7, 1, 0] })
  ];
  const { notes } = await readContextFiles([asFile("context.zip", buildContextBundle(entries, "all chats"))]);
  assert.deepEqual(notes.map((note) => note.label), entries.map((item) => item.label));
  assert.deepEqual(notes.map((note) => note.content), entries.map((item) => item.content));
  assert.ok(planContextImport(entries, notes).every((item) => item.action === "same"));
});

test("a full scope of the largest entries can be imported again", async () => {
  const entries = Array.from({ length: 60 }, (_, index) => entry(`${index} ${"x".repeat(90_000)}`, "a".repeat(109_000)));
  assert.ok(entries.every(canExportContext));
  const { notes, skipped } = await readContextFiles([asFile("context.zip", buildContextBundle(entries, "all chats"))]);
  assert.deepEqual(skipped, []);
  assert.ok(notes.length === 60 && planContextImport(entries, notes).every((item) => item.action === "same"));
});

test("only exports notes that can be imported again", async () => {
  const content = "abcdefgh\n".repeat(20_000);
  assert.equal(canExportContext(entry("Long", content)), true);
  assert.equal(canExportContext(entry("Long", content, { disabledLines: Array.from({ length: 5_000 }, (_, line) => line) })), false);
  assert.equal(canExportContext(entry("Blank", " \n")), false);
});

test("reads notes written by other tools", () => {
  const note = parseContextNote("bundle/tables/orders.md", "---\r\ntype: BigQuery Table\r\ntitle: 'Customer''s orders' # main\r\ntags: [a, b]\r\ngenerated: { by: human:x, at: 2026-01-01T00:00:00Z }\r\nsources:\r\n  - title: Not this title\r\nstatus: deprecated\r\nstale_after: 2026-06-01\r\n---\r\n\r\n# Schema\r\nrow\r\n", Date.parse("2027-01-01"));
  assert.equal(note.label, "Customer's orders");
  assert.equal(note.content, "# Schema\nrow");
  assert.deepEqual(note.warnings, ["past its review date", "marked deprecated"]);
  assert.equal(parseContextNote("my-deploy_notes.md", "Just text").label, "my deploy notes");
  assert.equal(parseContextNote("a.md", "---\ntitle: >-\n  two\n  words\n---\nx").label, "two words");
  assert.deepEqual(parseContextNote("a.md", "---\nstale_after: soon\n---\nx").warnings, ["past its review date"]);
  for (const path of ["index.md", "sub/log.md", ".git/a.md", "__MACOSX/a.md"]) assert.equal(parseContextNote(path, "x"), null);
  assert.equal(parseContextNote("a.md", "---\ntype: Note\n---\n\n"), null);
});

// Rewrites a stored zip entry as a compressed one, the way common zip tools write it.
function compressedZip(path, text) {
  const data = Buffer.from(text);
  const packed = deflateRawSync(data);
  const stored = Buffer.from(writeZip([{ path, text }]));
  const nameLength = Buffer.byteLength(path);
  const local = Buffer.from(stored.subarray(0, 30 + nameLength));
  const directory = Buffer.from(stored.subarray(30 + nameLength + data.length, stored.length - 22));
  const end = Buffer.from(stored.subarray(stored.length - 22));
  local.writeUInt16LE(8, 8); local.writeUInt32LE(packed.length, 18);
  directory.writeUInt16LE(8, 10); directory.writeUInt32LE(packed.length, 20);
  end.writeUInt32LE(local.length + packed.length, 16);
  return new Uint8Array(Buffer.concat([local, packed, directory, end]));
}

test("reads compressed zips, limits their size and rejects damaged ones", async () => {
  assert.deepEqual((await readZip(compressedZip("a.md", "hello ".repeat(100)))).files, [{ path: "a.md", text: "hello ".repeat(100) }]);
  const bomb = await readZip(compressedZip("big.md", "a".repeat(5_000_000)));
  assert.deepEqual(bomb, { files: [], skipped: [{ path: "big.md", reason: "larger than 200 KB" }] });
  const damaged = writeZip([{ path: "a.md", text: "hello" }]);
  damaged[30 + 4] ^= 1;
  assert.equal((await readZip(damaged)).skipped[0].reason, "damaged");
  await assert.rejects(readZip(new Uint8Array(10)), /not a readable zip/);
  await assert.rejects(readZip(writeZip([{ path: "a.md", text: "hello" }]).slice(40)), /not a readable zip/);
});

test("imports add or update only what was chosen and respect the limit", () => {
  const existing = [entry("Deploy", "old"), entry("Style", "tabs")];
  const notes = ["Deploy|new", "Style|tabs", "Extra|1", "More|2"].map((item) => {
    const [label, content] = item.split("|");
    return { label, content, enabled: true, disabledLines: [], warnings: label === "More" ? ["marked draft"] : [] };
  });
  const plan = planContextImport(existing, notes);
  assert.deepEqual(plan.map((item) => [item.action, item.selected]), [["update", false], ["same", false], ["new", true], ["new", false]]);
  let next = 0;
  const options = { maxEntries: 3, createId: () => `n${next += 1}` };
  const result = applyContextImport(existing, plan, options);
  assert.deepEqual([result.added, result.updated, result.leftOut], [1, 1, 1]);
  assert.deepEqual(result.entries.map((item) => [item.id, item.content]), [["id-Deploy", "new"], ["id-Style", "tabs"], ["n1", "1"]]);
  assert.equal(existing[0].content, "old");
  // The entry was edited after the preview: keep the edit and add the note beside it.
  const edited = applyContextImport([{ ...existing[0], content: "newer" }], [plan[0]], options);
  assert.deepEqual(edited.entries.map((item) => item.content), ["newer", "new"]);
  // The entry was removed after the preview: add the note instead of losing it.
  assert.equal(applyContextImport([], [plan[0]], options).added, 1);
});
