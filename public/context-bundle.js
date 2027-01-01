// Chat context as an Open Knowledge Format bundle: a zip of Markdown notes with YAML frontmatter.
// Spec: https://github.com/open-knowledge-format/open-knowledge-format (v0.3)

export const CONTEXT_FILE_MAX_BYTES = 200_000;
// Leaves room for a full scope: 60 entries of the largest size are about 12 MB.
export const CONTEXT_ARCHIVE_MAX_BYTES = 25 * 1024 * 1024;
const MAX_ARCHIVE_FILES = 2_000;
const MAX_NOTES = 500;
const encoder = new TextEncoder();

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  return value;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function joinBytes(parts) {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}

// Stores files without compression, which every zip tool can open.
export function writeZip(files, date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const day = (Math.max(0, date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.path);
    const data = encoder.encode(file.text);
    // Fields shared by the local header and the directory entry, from "version needed" to "extra length".
    const common = new DataView(new ArrayBuffer(26));
    common.setUint16(0, 20, true);
    common.setUint16(2, 0x0800, true); // names are UTF-8
    common.setUint16(6, time, true);
    common.setUint16(8, day, true);
    common.setUint32(10, crc32(data), true);
    common.setUint32(14, data.length, true);
    common.setUint32(18, data.length, true);
    common.setUint16(22, name.length, true);
    const shared = new Uint8Array(common.buffer);
    const tail = new DataView(new ArrayBuffer(14));
    tail.setUint32(10, offset, true);
    parts.push(Uint8Array.of(0x50, 0x4b, 3, 4), shared, name, data);
    directory.push(Uint8Array.of(0x50, 0x4b, 1, 2, 20, 0), shared, new Uint8Array(tail.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const directoryBytes = joinBytes(directory);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, directoryBytes.length, true);
  end.setUint32(16, offset, true);
  return joinBytes([...parts, directoryBytes, new Uint8Array(end.buffer)]);
}

// Stops as soon as the output passes the limit, so a small file cannot expand without bound.
async function inflate(bytes, limit) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return joinBytes(chunks);
    size += value.length;
    if (size > limit) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
}

// Reads the Markdown files of a zip. Returns the text files and the ones it had to leave out.
export async function readZip(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const invalid = () => new Error("This is not a readable zip file.");
  let end = bytes.length - 22;
  while (end >= 0 && end >= bytes.length - 65_557 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0 || end < bytes.length - 65_557) throw invalid();
  const count = view.getUint16(end + 10, true);
  if (count > MAX_ARCHIVE_FILES) throw new Error(`The zip holds more than ${MAX_ARCHIVE_FILES} files.`);
  const files = [];
  const skipped = [];
  let position = view.getUint32(end + 16, true);
  try {
    for (let index = 0; index < count; index += 1) {
      if (view.getUint32(position, true) !== 0x02014b50) throw invalid();
      const flags = view.getUint16(position + 8, true);
      const method = view.getUint16(position + 10, true);
      const expectedCrc = view.getUint32(position + 16, true);
      const packedSize = view.getUint32(position + 20, true);
      const nameLength = view.getUint16(position + 28, true);
      const local = view.getUint32(position + 42, true);
      const path = new TextDecoder().decode(bytes.subarray(position + 46, position + 46 + nameLength)).replace(/\\/g, "/");
      position += 46 + nameLength + view.getUint16(position + 30, true) + view.getUint16(position + 32, true);
      if (!/\.md$/i.test(path)) continue;
      if (files.length >= MAX_NOTES) { skipped.push({ path, reason: `only the first ${MAX_NOTES} notes are read` }); continue; }
      if (flags & 1) { skipped.push({ path, reason: "password protected" }); continue; }
      if (method !== 0 && method !== 8) { skipped.push({ path, reason: "unsupported compression" }); continue; }
      if (view.getUint32(local, true) !== 0x04034b50) throw invalid();
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      if (start + packedSize > bytes.length) throw invalid();
      const packed = bytes.subarray(start, start + packedSize);
      const data = method === 8 ? await inflate(packed, CONTEXT_FILE_MAX_BYTES) : packed;
      if (!data || data.length > CONTEXT_FILE_MAX_BYTES) { skipped.push({ path, reason: "larger than 200 KB" }); continue; }
      if (crc32(data) !== expectedCrc) { skipped.push({ path, reason: "damaged" }); continue; }
      files.push({ path, text: new TextDecoder().decode(data) });
    }
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) throw invalid();
    throw error;
  }
  return { files, skipped };
}

function parseScalar(raw) {
  const text = raw.trim();
  if (text.startsWith('"')) {
    const quoted = text.match(/^"(?:\\.|[^"\\])*"/)?.[0];
    if (!quoted) return "";
    try { return JSON.parse(quoted); } catch { return quoted.slice(1, -1); }
  }
  if (text.startsWith("'")) return (text.match(/^'((?:''|[^'])*)'/)?.[1] || "").replace(/''/g, "'");
  const plain = text.replace(/(?:^|\s)#.*$/, "").trim();
  return plain === "null" || plain === "~" ? "" : plain;
}

// Reads top-level keys only. Nested values stay out, because context entries have no place for them.
function parseFrontmatter(lines) {
  const values = new Map();
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^([A-Za-z_][\w-]*):(?:\s+([^\n]*)|\s*)$/);
    if (!match) continue;
    const raw = match[2] || "";
    const block = raw.match(/^([|>])[+-]?\d?\s*$/);
    const indented = [];
    while (index + 1 < lines.length && /^(?:\s+|$)/.test(lines[index + 1])) { index += 1; indented.push(lines[index].trim()); }
    if (block) values.set(match[1], indented.join(block[1] === "|" ? "\n" : " ").trim());
    else if (/^(?:["'])/.test(raw)) values.set(match[1], parseScalar([raw, ...indented].join(" ")));
    else values.set(match[1], parseScalar(raw));
  }
  return values;
}

function isStale(value, now) {
  if (!value) return false;
  const valid = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2}))?$/.test(value);
  const time = valid ? Date.parse(value.replace(" ", "T")) : NaN;
  // A date that cannot be read is never treated as fresh.
  return !Number.isFinite(time) || now >= time;
}

// Turns one Markdown file into a context entry, or null when it is an index, a log or empty.
export function parseContextNote(path, text, now = Date.now()) {
  const segments = path.split("/").filter(Boolean);
  const fileName = segments.at(-1) || "";
  if (/^(?:index|log)\.md$/.test(fileName) || segments.some((part) => part.startsWith(".") || part === "__MACOSX")) return null;
  const source = text.replace(/^\uFEFF/, "");
  const front = source.match(/^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/);
  const values = front ? parseFrontmatter((front[1] || "").split(/\r?\n/)) : new Map();
  let content = (front ? source.slice(front[0].length).replace(/^\r?\n/, "") : source);
  // Exported notes keep their text as it was; files with Windows line endings throughout are converted.
  if (!front || front[0].includes("\r")) content = content.replace(/\r\n/g, "\n");
  if (content.endsWith("\n")) content = content.slice(0, -1);
  if (!content.trim()) return null;
  const status = values.get("status") || "";
  const warnings = [];
  if (isStale(values.get("stale_after"), now)) warnings.push("past its review date");
  if (status && status !== "stable") warnings.push(`marked ${status.slice(0, 40)}`);
  const lineCount = content.split("\n").length;
  // A given title is kept as it is, so an exported entry still matches its saved one.
  const fileLabel = fileName.replace(/\.md$/i, "").replace(/[-_\s]+/g, " ");
  return {
    path,
    label: (values.get("title") || "").trim() || fileLabel.trim() || "Untitled context",
    content,
    enabled: values.get("x-raia-enabled") !== "false",
    disabledLines: [...new Set((values.get("x-raia-disabled-lines") || "").match(/\d+/g) || [])].map(Number).filter((line) => line < lineCount),
    warnings
  };
}

function noteText(entry) {
  const front = ["type: Context Note", `title: ${JSON.stringify(entry.label)}`];
  if (!entry.enabled) front.push("x-raia-enabled: false");
  if (entry.disabledLines?.length) front.push(`x-raia-disabled-lines: [${entry.disabledLines.join(", ")}]`);
  return `---\n${front.join("\n")}\n---\n\n${entry.content}\n`;
}

// True when the note can be imported again: it has text and fits the size limit as a whole file.
export function canExportContext(entry) {
  return Boolean(entry.content.trim()) && encoder.encode(noteText(entry)).length <= CONTEXT_FILE_MAX_BYTES;
}

// Counts whole characters, because half of an emoji or rare letter cannot be encoded in a link.
const shorten = (text, length) => [...text].slice(0, length).join("");

export function buildContextBundle(entries, scopeLabel, date = new Date()) {
  const used = new Set(["index", "log"]);
  const notes = entries.map((entry) => {
    const base = shorten(entry.label.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, ""), 60) || "note";
    let name = base;
    for (let suffix = 2; used.has(name); suffix += 1) name = `${base}-${suffix}`;
    used.add(name);
    return { path: `${name}.md`, label: entry.label, text: noteText(entry) };
  });
  const list = notes.map((note) => `* [${shorten(note.label.replace(/\s+/g, " "), 200).replace(/[\\[\]]/g, "\\$&")}](${encodeURI(note.path)})`);
  const index = [
    "---", 'okf_version: "0.3"', 'title: "RAiA chat context"',
    `description: ${JSON.stringify(`Context notes from RAiA (${scopeLabel}), exported ${date.toISOString().slice(0, 10)}.`)}`,
    "---", "", "# Context notes", "", ...list, ""
  ].join("\n");
  return writeZip([{ path: "index.md", text: index }, ...notes.map(({ path, text }) => ({ path, text }))], date);
}

export async function readContextFiles(files) {
  const notes = [];
  const skipped = [];
  for (const file of files) {
    if (/\.md$/i.test(file.name)) {
      if (file.size > CONTEXT_FILE_MAX_BYTES) { skipped.push({ path: file.name, reason: "larger than 200 KB" }); continue; }
      const note = parseContextNote(file.name, await file.text());
      if (note) notes.push(note); else skipped.push({ path: file.name, reason: "no note content" });
    } else if (/\.zip$/i.test(file.name)) {
      if (file.size > CONTEXT_ARCHIVE_MAX_BYTES) { skipped.push({ path: file.name, reason: "larger than 25 MB" }); continue; }
      const archive = await readZip(await file.arrayBuffer());
      skipped.push(...archive.skipped);
      for (const item of archive.files) {
        const note = parseContextNote(item.path, item.text);
        if (note) notes.push(note);
      }
    } else skipped.push({ path: file.name, reason: "not a .zip or .md file" });
  }
  return { notes, skipped };
}

function entryKey(entry) {
  // Saved entries can still list lines that were deleted later; those have no effect.
  const lineCount = entry.content.split("\n").length;
  const disabledLines = (entry.disabledLines || []).filter((line) => line < lineCount).sort((left, right) => left - right);
  return JSON.stringify([entry.label, entry.content, entry.enabled !== false, disabledLines]);
}

// Compares notes with the saved entries: new, update (same label, other content) or same.
export function planContextImport(existing, notes) {
  const claimed = new Set();
  return notes.map((note) => {
    const matches = existing.filter((entry) => entry.label === note.label && !claimed.has(entry.id));
    const match = matches.find((entry) => entryKey(entry) === entryKey(note)) || matches[0];
    if (!match) return { note, action: "new", selected: note.warnings.length === 0 };
    claimed.add(match.id);
    const action = entryKey(match) === entryKey(note) ? "same" : "update";
    return { note, action, targetId: match.id, targetKey: entryKey(match), selected: false };
  });
}

// Applies the chosen items. Entries that changed or disappeared since the preview are added, not overwritten.
export function applyContextImport(existing, items, { maxEntries, createId }) {
  const entries = [...existing];
  let added = 0;
  let updated = 0;
  let leftOut = 0;
  for (const { note, action, targetId, targetKey } of items) {
    if (action === "same") continue;
    const values = { label: note.label, content: note.content, enabled: note.enabled, disabledLines: note.disabledLines };
    const index = action === "update" ? entries.findIndex((entry) => entry.id === targetId && entryKey(entry) === targetKey) : -1;
    if (index >= 0) { entries[index] = { ...entries[index], ...values }; updated += 1; }
    else if (entries.length < maxEntries) { entries.push({ id: createId(), ...values }); added += 1; }
    else leftOut += 1;
  }
  return { entries, added, updated, leftOut };
}
