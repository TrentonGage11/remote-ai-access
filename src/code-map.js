import path from "node:path";
import { promises as fsp } from "node:fs";
import { parse as parseTypeScript } from "@typescript-eslint/parser";
import { CODE_MAP_CONFIG_NAME, codeMapConfigExtends, linkCodeMapEntries } from "./code-map-links.js";

const DEFAULT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".go", ".rs", ".java", ".rb", ".php"]);
const IGNORED_DIRECTORIES = new Set([".git", "node_modules", ".venv", "__pycache__", "dist", "build", "coverage"]);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_CONFIG_FILES = 1000;
const MAX_OTHER_JSON_FILES = 10_000;
const MAX_CONFIG_BYTES = 64 * 1024;
const BUILTIN_MODULES = new Set([
  "assert", "buffer", "child_process", "crypto", "events", "fs", "http", "https", "net", "os", "path", "process", "stream", "tls", "url", "util", "worker_threads", "zlib"
]);

function normalizeLimit(value, fallback = 2000) {
  const numeric = Number(value);
  return Math.max(1, Math.min(10_000, Number.isFinite(numeric) && numeric > 0 ? numeric : fallback));
}

function relativeFile(root, file) {
  return path.relative(root, file).split(path.sep).join("/");
}

function addSymbol(symbols, kind, name, line, exported = false, symbolKeys = null) {
  const clean = String(name || "").trim();
  if (!clean) return;
  if (symbols.length >= 500) return;
  const nameValue = clean.slice(0, 200);
  const key = `${kind}\0${nameValue}\0${line}`;
  if (symbolKeys ? symbolKeys.has(key) : symbols.some((item) => item.kind === kind && item.name === nameValue && item.line === line)) return;
  symbolKeys?.add(key);
  symbols.push({ kind, name: nameValue, line, exported: Boolean(exported) });
}

function maskCommentsAndStrings(source, extension = "") {
  const text = String(source || "");
  const out = text.split("");
  let quote = "";
  let escaped = false;
  let blockComment = false;
  let tripleQuote = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1] || "";
    if (tripleQuote) {
      if (text.slice(i, i + 3) === tripleQuote) {
        out[i] = " "; out[i + 1] = " "; out[i + 2] = " "; i += 2; tripleQuote = "";
      } else if (ch !== "\n" && ch !== "\r") out[i] = " ";
      continue;
    }
    if (blockComment) {
      if (ch === "*" && next === "/") { out[i] = " "; out[i + 1] = " "; i += 1; blockComment = false; }
      else if (ch !== "\n" && ch !== "\r") out[i] = " ";
      continue;
    }
    if (quote) {
      if ((ch === "\n" || ch === "\r") && quote !== "`") { quote = ""; escaped = false; continue; }
      if (ch === "\\" && !escaped) { out[i] = " "; escaped = true; continue; }
      if (ch === quote && !escaped) { out[i] = " "; quote = ""; }
      else if (ch !== "\n" && ch !== "\r") out[i] = " ";
      escaped = false;
      continue;
    }
    if (ch === "/" && next === "*") { out[i] = " "; out[i + 1] = " "; i += 1; blockComment = true; continue; }
    if (extension === ".py" && (text.slice(i, i + 3) === "'''" || text.slice(i, i + 3) === '\"\"\"')) {
      tripleQuote = text.slice(i, i + 3); out[i] = " "; out[i + 1] = " "; out[i + 2] = " "; i += 2; continue;
    }
    if ((ch === "/" && next === "/") || (ch === "#" && [".py", ".rb", ".php"].includes(extension) && (i === 0 || /\s/.test(text[i - 1])))) {
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") { out[i] = " "; i += 1; }
      i -= 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { out[i] = " "; quote = ch; escaped = false; }
  }
  return out.join("");
}

function stripComments(source) {
  return String(source || "")
    .replace(/\/\*[\s\S]*?\*\//g, (value) => value.replace(/[^\n]/g, " "))
    .replace(/(^|\s)\/\/.*$/gm, (value) => value.replace(/[^\n]/g, " "))
    .replace(/(^|\s)#.*$/gm, (value) => value.replace(/[^\n]/g, " "));
}

// Reads imports from the syntax tree, so import-like text inside strings is never counted.
function collectAstImports(ast) {
  const found = [];
  const add = (sourceNode, node) => {
    const value = sourceNode?.type === "TemplateLiteral" && sourceNode.quasis.length === 1 ? sourceNode.quasis[0].value.cooked : sourceNode?.value;
    if (typeof value === "string" && value && found.length < 500) found.push({ source: value.slice(0, 300), line: Number(node.loc?.start?.line || 1) });
  };
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration", "ImportExpression"].includes(node.type)) add(node.source, node);
    if (node.type === "TSImportType") add(node.source || node.argument?.literal, node);
    if (node.type === "TSExternalModuleReference") add(node.expression, node);
    if (node.type === "CallExpression" && node.callee?.type === "Identifier" && node.callee.name === "require") add(node.arguments?.[0], node);
    for (const [key, value] of Object.entries(node)) {
      if (key === "parent" || key === "tokens" || key === "comments" || key === "loc" || key === "range") continue;
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  };
  visit(ast);
  return found;
}

// Names after "from x import", including parenthesized and backslash-continued lists.
function pythonImportedNames(lines, index) {
  let text = lines[index].replace(/^.*?\bimport\b/, "");
  const closed = () => (/^\s*\(/.test(text) ? text.includes(")") : !/\\\s*$/.test(text));
  for (let next = index + 1; next < lines.length && next <= index + 200 && !closed(); next += 1) text = `${text.replace(/\\\s*$/, " ")} ${lines[next]}`;
  return text.split(/[);]/)[0].replace(/^\s*\(/, "").split(",").map((item) => item.trim().split(/\s+/)[0]).filter((item) => /^(?:\*|[A-Za-z_]\w*)$/.test(item)).slice(0, 200);
}

function parseSource(source, extension) {
  const symbols = [];
  const imports = [];
  const dependencies = [];
  const symbolKeys = new Set();
  let parser = "bounded-regex";
  const rawSource = String(source || "");
  const lines = maskCommentsAndStrings(rawSource, extension).split(/\r?\n/);
  const importSource = stripComments(rawSource);
  const addMatches = (regex, kind, exported = false) => {
    for (let index = 0; index < lines.length && symbols.length < 500; index += 1) {
      const line = lines[index];
      if (line.length > 2048) continue;
      let match;
      while ((match = regex.exec(line))) addSymbol(symbols, kind, match[1], index + 1, exported || /^\s*export\b/.test(line), symbolKeys);
      regex.lastIndex = 0;
    }
  };

  if ([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"].includes(extension)) {
    let astImports = null;
    if (rawSource.length <= 128 * 1024) {
      try {
        const ast = parseTypeScript(String(source || ""), { filePath: `file${extension}`, ecmaVersion: "latest", sourceType: "module", jsx: extension === ".jsx" || extension === ".tsx", errorOnUnknownASTType: false });
        astImports = collectAstImports(ast);
        parser = "typescript-estree";
      } catch {
        parser = "bounded-js-imports";
      }
    } else {
      parser = "bounded-regex-large-file";
    }
    addMatches(/\b(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g, "function");
    addMatches(/\b(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/g, "class");
    addMatches(/\b(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/g, "type");
    addMatches(/\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/g, "function");
    addMatches(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g, "function");
    if (astImports) {
      for (const item of astImports) { imports.push(item); dependencies.push(item.source); }
    } else {
      const addImport = (match, offset) => {
        const sourceName = String(match[1] || "").slice(0, 300);
        if (!sourceName) return;
        const position = offset + Math.max(0, String(match[0] || "").search(/\b(?:import|export)\b/));
        let low = 0; let high = lineOffsets.length - 1;
        while (low <= high) {
          const middle = (low + high) >> 1;
          if (lineOffsets[middle] <= position) low = middle + 1;
          else high = middle - 1;
        }
        const line = high + 1;
        const item = { source: sourceName, line };
        if (imports.length >= 500) return;
        imports.push(item); dependencies.push(sourceName);
      };
      const lineOffsets = [0];
      for (let index = 0; index < importSource.length; index += 1) if (importSource[index] === "\n") lineOffsets.push(index + 1);
      // Blanked comments leave long runs of whitespace, so these anchor to a line start instead of skipping "\s*".
      for (const match of importSource.matchAll(/(?:^|;)[ \t]*import\s+(?:[^;"'`]{0,2000}?\s+from\s+)?["']([^"']+)["']/gm)) { if (imports.length >= 500) break; addImport(match, match.index); }
      for (const match of importSource.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) { if (imports.length >= 500) break; addImport(match, match.index); }
      for (const match of importSource.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) { if (imports.length >= 500) break; addImport(match, match.index); }
      for (const match of importSource.matchAll(/(?:^|;)[ \t]*export\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?\s+from\s+|\{[^;"'`]{0,2000}?\}\s+from\s+)["']([^"']+)["']/gm)) { if (imports.length >= 500) break; addImport(match, match.index); }
    }
  } else if (extension === ".py") {
    addMatches(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm, "function");
    addMatches(/^\s*class\s+([A-Za-z_]\w*)/gm, "class");
    lines.forEach((line, index) => {
      const match = line.match(/^\s*(?:from\s+([^\s]+)\s+import|import\s+(.+))/);
      if (match) {
        const sources = (match[1] || match[2]).split(",").map((item) => item.trim().split(/\s+/)[0]).filter(Boolean);
        const names = match[1] ? { names: pythonImportedNames(lines, index) } : {};
        for (const sourceName of sources) { const item = { source: sourceName, line: index + 1, ...names }; imports.push(item); dependencies.push(sourceName); }
      }
    });
  } else if ([".go", ".rs", ".java", ".rb", ".php"].includes(extension)) {
    addMatches(/\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/g, "function");
    addMatches(/\b(?:class|struct|trait|interface|module)\s+([A-Za-z_]\w*)/g, "class");
    let inGoImports = false;
    const importLines = importSource.split(/\r?\n/);
    lines.forEach((line, index) => {
      if (/^\s*import\s*\(/.test(line)) { inGoImports = true; return; }
      if (inGoImports && /^\s*\)/.test(line)) { inGoImports = false; return; }
      const sourceLine = importLines[index] || line;
      const match = sourceLine.match(/^\s*(?:use|import|require|include)\s*[\("']?([^\)"';\s]+)/);
      const goMatch = inGoImports ? sourceLine.match(/["']([^"']+)["']/) : null;
      const sourceName = goMatch?.[1] || match?.[1];
      if (sourceName && sourceName !== "(") { const item = { source: sourceName, line: index + 1 }; imports.push(item); dependencies.push(sourceName); }
    });
  }
  const uniqueImports = [];
  const importKeys = new Set();
  for (const item of imports) {
    const key = `${item.source}\0${item.line}`;
    if (importKeys.has(key)) continue;
    importKeys.add(key);
    uniqueImports.push(item);
  }
  return { parser, symbols: symbols.slice(0, 500), imports: uniqueImports.slice(0, 500), dependencies: [...new Set(dependencies)].slice(0, 500) };
}

function classifyDependency(source, filePath) {
  const value = String(source || "").trim();
  if (!value) return null;
  if (/^node:/i.test(value)) return { source: value, kind: "builtin", packageName: value.slice(5) };
  if (/^(?:https?:|data:)/i.test(value)) return { source: value, kind: "external" };
  if (value.startsWith(".") && [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"].includes(path.posix.extname(filePath))) {
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(filePath), value));
    if (!resolved.startsWith("..") && !resolved.startsWith("/")) {
      return { source: value, kind: "relative", resolvedPath: resolved.replace(/^\.\//, "") };
    }
    return { source: value, kind: "relative" };
  }
  if (value.startsWith(".") || value.startsWith("/")) return { source: value, kind: "relative" };
  const packageName = value.startsWith("@") ? value.split("/").slice(0, 2).join("/") : value.split("/")[0];
  return { source: value, kind: BUILTIN_MODULES.has(packageName) ? "builtin" : "package", packageName };
}

async function readConfigFiles(root, fsOps, { files, otherJson }) {
  const configs = [];
  const queue = files.map((file) => ({ file, extendedOnly: false }));
  for (const { file, extendedOnly } of queue) {
    try {
      if ((await fsOps.stat(file)).size > MAX_CONFIG_BYTES) continue;
      const config = { path: relativeFile(root, file), text: await fsOps.readFile(file, "utf8"), extendedOnly };
      configs.push(config);
      // A shared config can have any name, such as configs/base.json.
      for (const candidates of codeMapConfigExtends(config)) {
        const target = candidates.find((item) => otherJson.has(item));
        if (!target || queue.length >= MAX_CONFIG_FILES) continue;
        queue.push({ file: otherJson.get(target), extendedOnly: true });
        otherJson.delete(target);
      }
    } catch (error) {
      if (!["EACCES", "ENOENT", "EPERM"].includes(error?.code)) throw error;
    }
  }
  return configs;
}

async function collectFiles(root, fsOps, extensions, configs, files = [], current = root) {
  const entries = await fsOps.readdir(current, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && !IGNORED_DIRECTORIES.has(entry.name)) {
      await collectFiles(root, fsOps, extensions, configs, files, path.join(current, entry.name));
    } else if (entry.isFile() && extensions.has(path.extname(entry.name).toLowerCase())) {
      files.push(path.join(current, entry.name));
    } else if (entry.isFile() && CODE_MAP_CONFIG_NAME.test(entry.name)) {
      if (configs.files.length < MAX_CONFIG_FILES) configs.files.push(path.join(current, entry.name));
    } else if (entry.isFile() && entry.name.endsWith(".json") && configs.otherJson.size < MAX_OTHER_JSON_FILES) {
      const file = path.join(current, entry.name);
      configs.otherJson.set(relativeFile(root, file), file);
    }
    if (files.length >= 10_000) break;
  }
  return files;
}

export async function buildCodeMap(rootPath, options = {}, fsOps = fsp) {
  const root = path.resolve(rootPath);
  const extensions = options.extensions instanceof Set ? options.extensions : DEFAULT_EXTENSIONS;
  const maxFiles = normalizeLimit(options.maxFiles, 10_000);
  const configFiles = { files: [], otherJson: new Map() };
  const files = (await collectFiles(root, fsOps, extensions, configFiles)).slice(0, maxFiles);
  const entries = [];
  // Maps a path to its last parse, so a rebuild only reads the files that changed.
  const previous = options.parseCache instanceof Map ? options.parseCache : new Map();
  const parsedFiles = new Map();
  let skipped = 0;
  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const file = files[fileIndex];
    try {
      const stat = await fsOps.stat(file);
      if (stat.size > MAX_FILE_BYTES) { skipped += 1; continue; }
      const relativePath = relativeFile(root, file);
      const known = previous.get(relativePath);
      const parsed = known && known.bytes === stat.size && known.mtimeMs === stat.mtimeMs
        ? known.parsed
        : parseSource(await fsOps.readFile(file, "utf8"), path.extname(file).toLowerCase());
      parsedFiles.set(relativePath, { bytes: stat.size, mtimeMs: stat.mtimeMs, parsed });
      const dependencyEdges = parsed.dependencies
        .map((dependency) => classifyDependency(dependency, relativePath))
        .filter(Boolean);
      entries.push({ path: relativePath, bytes: stat.size, mtimeMs: stat.mtimeMs, ...parsed, imports: parsed.imports.map((item) => ({ ...item })), dependencyEdges });
    } catch (error) {
      if (["EACCES", "ENOENT", "EPERM"].includes(error?.code)) { skipped += 1; continue; }
      throw error;
    }
    if ((fileIndex + 1) % 25 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  if (options.parseCache instanceof Map) {
    options.parseCache.clear();
    for (const [key, value] of parsedFiles) options.parseCache.set(key, value);
  }
  linkCodeMapEntries(entries, await readConfigFiles(root, fsOps, configFiles));
  return { version: 1, generatedAt: new Date().toISOString(), root: root, files: entries, fileCount: entries.length, skippedCount: skipped };
}

export function codeMapSummary(map) {
  const files = Array.isArray(map?.files) ? map.files : [];
  return {
    version: map?.version || 1,
    generatedAt: map?.generatedAt || null,
    fileCount: files.length,
    symbolCount: files.reduce((total, item) => total + (item.symbols?.length || 0), 0),
    importCount: files.reduce((total, item) => total + (item.imports?.length || 0), 0),
    dependencyCount: files.reduce((total, item) => total + (item.dependencies?.length || 0), 0),
    linkCount: files.reduce((total, item) => total + (item.linksTo?.length || 0), 0),
    skippedCount: Number(map?.skippedCount || 0)
  };
}

export function selectRelevantCodeMapEntries(map, query, limit = 12) {
  const terms = [...new Set(String(query || "").toLowerCase().match(/[a-z0-9_$.-]{3,}/g) || [])].slice(0, 40);
  const files = Array.isArray(map?.files) ? map.files : [];
  const ranked = files.map((file) => {
    const pathValue = String(file?.path || "").toLowerCase();
    const symbols = Array.isArray(file?.symbols) ? file.symbols : [];
    const imports = Array.isArray(file?.imports) ? file.imports : [];
    const symbolText = symbols.map((item) => `${item.kind} ${item.name}`).join(" ").toLowerCase();
    const importText = imports.map((item) => item.source).join(" ").toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (pathValue.includes(term)) score += 5;
      if (symbolText.includes(term)) score += 4;
      if (importText.includes(term)) score += 2;
    }
    return { file, score };
  }).filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score || String(left.file.path).localeCompare(String(right.file.path)))
    .slice(0, Math.max(1, Math.min(30, Number(limit || 12))));
  return ranked.map(({ file }) => ({
    path: file.path,
    symbols: (file.symbols || []).slice(0, 40),
    imports: (file.imports || []).slice(0, 40)
    , dependencies: (file.dependencies || []).slice(0, 40), dependencyEdges: (file.dependencyEdges || []).slice(0, 40).map(({ targets: _targets, ...edge }) => edge), parser: file.parser || "bounded-regex",
    linksTo: (file.linksTo || []).slice(0, 20), usedBy: (file.usedBy || []).slice(0, 20), usedByCount: file.usedByCount || 0
  }));
}

export const CODE_MAP_DEFAULT_EXTENSIONS = DEFAULT_EXTENSIONS;
