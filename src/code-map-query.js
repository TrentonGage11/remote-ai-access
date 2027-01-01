import path from "node:path";

const LINKED_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".go"]);
const LIST_LIMIT = 100;

function normalizeFilePath(value) {
  const cleaned = path.posix.normalize(String(value || "").trim().replace(/\\/g, "/")).replace(/^\/+/, "");
  return cleaned === "." ? "" : cleaned;
}

function clampLimit(value, fallback) {
  const numeric = Math.floor(Number(value));
  return Math.max(1, Math.min(LIST_LIMIT, Number.isFinite(numeric) && numeric > 0 ? numeric : fallback));
}

function findFile(files, value) {
  const wanted = normalizeFilePath(value);
  if (!wanted) throw new Error("path is required for this action");
  const file = files.find((item) => item.path === wanted);
  if (file) return file;
  const name = path.posix.basename(wanted).toLowerCase();
  const similar = files.filter((item) => path.posix.basename(item.path).toLowerCase() === name).slice(0, 5).map((item) => item.path);
  throw new Error(`${wanted.slice(0, 300)} is not in the code map.${similar.length ? ` Files with that name: ${similar.join(", ")}` : ""}`);
}

// Empty results are easy to misread as "nothing depends on this", so say what they leave out.
function emptyNote(file) {
  return LINKED_EXTENSIONS.has(path.posix.extname(file.path).toLowerCase())
    ? "No importing files were found. Uses outside imports, such as HTML script tags, configuration, or computed paths, are not tracked."
    : "Imports in this language are not linked to files, so its users are unknown. Use search_workspace instead.";
}

function describeFile(file, limit) {
  const packages = [...new Set((file.dependencyEdges || []).filter((edge) => !edge.targets && edge.packageName).map((edge) => edge.packageName))];
  return {
    path: file.path,
    symbols: file.symbols.slice(0, limit).map(({ kind, name, line }) => ({ kind, name, line })),
    symbolCount: file.symbols.length,
    uses: file.linksTo.slice(0, limit),
    usesCount: file.linksTo.length,
    usedBy: file.usedBy.slice(0, limit),
    usedByCount: file.usedByCount,
    packages: packages.slice(0, limit),
    ...(file.usedByCount ? {} : { note: emptyNote(file) })
  };
}

function findImpact(files, file, limit) {
  const importers = new Map();
  for (const item of files) for (const target of item.linksTo) {
    if (!importers.has(target)) importers.set(target, []);
    importers.get(target).push(item.path);
  }
  const depths = new Map([[file.path, 0]]);
  const queue = [file.path];
  for (let index = 0; index < queue.length; index += 1) {
    for (const importer of importers.get(queue[index]) || []) {
      if (depths.has(importer)) continue;
      depths.set(importer, depths.get(queue[index]) + 1);
      queue.push(importer);
    }
  }
  const affected = queue.slice(1).map((item) => ({ path: item, depth: depths.get(item) }))
    .sort((left, right) => left.depth - right.depth || left.path.localeCompare(right.path));
  return {
    path: file.path,
    affected: affected.slice(0, limit),
    affectedCount: affected.length,
    directCount: affected.filter((item) => item.depth === 1).length,
    ...(affected.length ? {} : { note: emptyNote(file) })
  };
}

function findSymbols(files, query, limit) {
  const wanted = String(query || "").trim().toLowerCase();
  if (!wanted) throw new Error("query is required for find_symbol");
  const matches = [];
  for (const file of files) for (const symbol of file.symbols) {
    const name = symbol.name.toLowerCase();
    if (!name.includes(wanted)) continue;
    matches.push({ rank: name === wanted ? 0 : name.startsWith(wanted) ? 1 : 2, name: symbol.name, kind: symbol.kind, path: file.path, line: symbol.line });
  }
  matches.sort((left, right) => left.rank - right.rank || left.name.localeCompare(right.name) || left.path.localeCompare(right.path) || left.line - right.line);
  return { query: String(query).trim().slice(0, 200), matches: matches.slice(0, limit).map(({ rank: _rank, ...match }) => match), matchCount: matches.length };
}

export function queryCodeMap(map, args = {}) {
  const files = Array.isArray(map?.files) ? map.files : [];
  const action = String(args?.action || "").trim().toLowerCase();
  if (action === "overview") {
    const ranked = files.filter((item) => item.usedByCount > 0)
      .sort((left, right) => right.usedByCount - left.usedByCount || left.path.localeCompare(right.path));
    return {
      action, fileCount: files.length, skippedCount: Number(map?.skippedCount || 0),
      mostUsed: ranked.slice(0, clampLimit(args.limit, 20)).map((item) => ({ path: item.path, usedByCount: item.usedByCount }))
    };
  }
  if (action === "file") return { action, ...describeFile(findFile(files, args.path), clampLimit(args.limit, 50)) };
  if (action === "impact") return { action, ...findImpact(files, findFile(files, args.path), clampLimit(args.limit, 50)) };
  if (action === "find_symbol") return { action, ...findSymbols(files, args.query, clampLimit(args.limit, 20)) };
  throw new Error("action must be overview, file, impact, or find_symbol");
}
