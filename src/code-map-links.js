import path from "node:path";

const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"]);
const TS_RESOLVE_ORDER = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];
// Node never picks a TypeScript file over a JavaScript one for an import without an extension.
const JS_RESOLVE_ORDER = [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx"];
// TypeScript sources import their siblings by the name of the emitted file.
const TS_SOURCE_EXTENSIONS = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"] };
const MAX_TARGETS_PER_EDGE = 50;
const MAX_LINKS_PER_FILE = 500;

export const CODE_MAP_CONFIG_NAME = /^(?:go\.mod|package\.json|(?:ts|js)config(?:\.[\w-]+)?\.json)$/;

// Joins POSIX paths inside the scanned root; null means the result would leave it.
function joinInRoot(...parts) {
  const joined = path.posix.normalize(path.posix.join(...parts)).replace(/\/+$/, "");
  if (joined === ".." || joined.startsWith("../") || joined.startsWith("/")) return null;
  return joined === "." ? "" : joined;
}

function directoryOf(filePath) {
  const directory = path.posix.dirname(filePath);
  return directory === "." ? "" : directory;
}

function ancestorsOf(directory) {
  const result = [directory];
  let current = directory;
  while (current) {
    current = directoryOf(current);
    result.push(current);
  }
  return result;
}

function parseJsonWithComments(text) {
  const source = String(text || "").replace(/^\uFEFF/, "");
  const withoutComments = source.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (token) => (token[0] === '"' ? token : " "));
  return JSON.parse(withoutComments.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (token) => (token[0] === '"' ? token : "")));
}

// Matches "*" (or any other star item) against any run of items, retrying only from the last star.
function matchesItems(pattern, items, star, same) {
  let at = 0, index = 0, starAt = -1, resume = 0;
  while (index < items.length) {
    if (at < pattern.length && pattern[at] === star) { starAt = at++; resume = index; }
    else if (at < pattern.length && same(pattern[at], items[index])) { at++; index++; }
    else if (starAt >= 0) { at = starAt + 1; index = ++resume; }
    else return false;
  }
  while (pattern[at] === star) at++;
  return at === pattern.length;
}

const sameCharacter = (expected, actual) => expected === "?" || expected === actual;
const sameSegment = (expected, actual) => matchesItems(expected, actual, "*", sameCharacter);
const matchesAny = (globs, segments) => globs.some((glob) => matchesItems(glob, segments, "**", sameSegment));

// Turns tsconfig "include" and "exclude" items into path segments; a plain folder means everything below it.
function readGlobs(directory, list) {
  return (Array.isArray(list) ? list : []).filter((item) => typeof item === "string").flatMap((item) => {
    const joined = joinInRoot(directory, item.replace(/^\$\{configDir\}/, "."));
    if (joined === null) return [];
    const segments = joined.split("/").filter(Boolean);
    return [/[.*?]/.test(segments.at(-1) || "") ? segments : [...segments, "**"]];
  });
}

// The configs of one folder that apply to a file: those that name it first, then those that name no files.
function configsFor(project, filePath) {
  if (project.length === 1) return project;
  const segments = filePath.split("/");
  const open = [], named = [];
  for (const config of project) {
    // "exclude" narrows "include" but never a file listed in "files".
    if (config.files.has(filePath)) named.push(config);
    else if (matchesAny(config.exclude, segments)) continue;
    else if (!config.include) open.push(config);
    else if (matchesAny(config.include, segments)) named.push(config);
  }
  if (named.length || open.length) return [...named, ...open];
  // Tests and scripts are often left out of every config; only an unambiguous alias is used for them.
  const withAliases = project.filter((config) => config.scope);
  return withAliases.length === 1 ? withAliases : [];
}

function readConfigs(configs) {
  const goModules = [];
  const aliases = new Map();
  const packageMains = new Map();
  for (const config of configs) {
    const directory = directoryOf(config.path);
    if (path.posix.basename(config.path) === "go.mod") {
      const name = String(config.text || "").match(/^\s*module\s+"?([^\s"]+)"?/m)?.[1];
      if (name) goModules.push({ name, directory });
      continue;
    }
    let settings;
    try { settings = parseJsonWithComments(config.text); } catch { continue; }
    if (!settings || typeof settings !== "object") continue;
    if (path.posix.basename(config.path) === "package.json") {
      const main = typeof settings.main === "string" && settings.main ? joinInRoot(directory, settings.main) : null;
      if (main) packageMains.set(directory, main);
      continue;
    }
    const files = (Array.isArray(settings.files) ? settings.files : []).filter((item) => typeof item === "string");
    const project = {
      // A config ends its project, so parent aliases do not apply unless it extends a file above it.
      inherits: [settings.extends].flat().some((item) => typeof item === "string" && item.startsWith("../")),
      files: new Set(files.map((item) => joinInRoot(directory, item))),
      include: files.length || Array.isArray(settings.include) ? readGlobs(directory, settings.include) : null,
      exclude: readGlobs(directory, settings.exclude),
      scope: null
    };
    if (!aliases.has(directory)) aliases.set(directory, []);
    aliases.get(directory).push(project);
    const compiler = settings.compilerOptions;
    if (!compiler || typeof compiler !== "object") continue;
    const hasBaseUrl = typeof compiler.baseUrl === "string";
    const base = joinInRoot(directory, hasBaseUrl ? compiler.baseUrl : ".");
    if (base === null) continue;
    const patterns = [];
    for (const [pattern, targets] of Object.entries(compiler.paths && typeof compiler.paths === "object" ? compiler.paths : {})) {
      if (!Array.isArray(targets)) continue;
      const [prefix, suffix] = pattern.split("*");
      patterns.push({ prefix, suffix: suffix || "", wildcard: pattern.includes("*"), targets: targets.filter((item) => typeof item === "string") });
    }
    patterns.sort((left, right) => Number(left.wildcard) - Number(right.wildcard) || right.prefix.length - left.prefix.length);
    if (!patterns.length && !hasBaseUrl) continue;
    project.scope = { base, patterns, hasBaseUrl };
  }
  goModules.sort((left, right) => right.name.length - left.name.length);
  return { goModules, aliases, packageMains };
}

function resolveJsFile(candidate, paths, order) {
  if (candidate === null) return null;
  const extension = path.posix.extname(candidate);
  const sources = (TS_SOURCE_EXTENSIONS[extension] || []).map((replacement) => candidate.slice(0, -extension.length) + replacement);
  // TypeScript reads "./a.js" as its source a.ts even when the emitted file exists; Node reads the file itself.
  for (const exact of order === TS_RESOLVE_ORDER ? [...sources, candidate] : [candidate, ...sources]) if (paths.has(exact)) return exact;
  if (candidate) for (const suffix of order) if (paths.has(candidate + suffix)) return candidate + suffix;
  return null;
}

function resolveJsPath(candidate, context, order) {
  if (candidate === null) return null;
  const { paths, packageMains } = context;
  const file = resolveJsFile(candidate, paths, order);
  if (file) return file;
  // A folder loads the "main" of its package.json, then its index file.
  const main = packageMains.get(candidate);
  for (const entry of main ? [main, path.posix.join(main, "index"), path.posix.join(candidate, "index")] : [path.posix.join(candidate, "index")]) {
    const found = resolveJsFile(entry, paths, order);
    if (found) return found;
  }
  return null;
}

function resolveJs(source, filePath, context) {
  // Browser modules often carry a cache-busting query, such as ./app.js?v=3.
  // A leading "#" is kept, because it starts an alias such as #lib/util.
  const specifier = source.replace(/(?<=.)[?#].*$/, "");
  const order = /\.tsx?$/i.test(filePath) ? TS_RESOLVE_ORDER : JS_RESOLVE_ORDER;
  const directory = directoryOf(filePath);
  if (/^\.\.?(?:\/|$)/.test(specifier)) {
    const found = resolveJsPath(joinInRoot(directory, specifier), context, order);
    return found ? [found] : [];
  }
  if (!specifier || specifier.startsWith("/") || /^[a-z][a-z\d+.-]*:/i.test(specifier)) return [];
  for (const ancestor of ancestorsOf(directory)) {
    const project = configsFor(context.aliases.get(ancestor) || [], filePath);
    if (!project.length) continue;
    for (const { scope } of project) {
      if (!scope) continue;
      const { base, patterns, hasBaseUrl } = scope;
      for (const pattern of patterns) {
        const matches = pattern.wildcard
          ? specifier.length >= pattern.prefix.length + pattern.suffix.length && specifier.startsWith(pattern.prefix) && specifier.endsWith(pattern.suffix)
          : specifier === pattern.prefix;
        if (!matches) continue;
        const captured = pattern.wildcard ? specifier.slice(pattern.prefix.length, specifier.length - pattern.suffix.length) : "";
        for (const target of pattern.targets) {
          const found = resolveJsPath(joinInRoot(base, target.replace("*", () => captured)), context, order);
          if (found) return [found];
        }
      }
      if (hasBaseUrl) {
        const found = resolveJsPath(joinInRoot(base, specifier), context, order);
        if (found) return [found];
      }
    }
    if (!project.some((config) => config.inherits)) break;
  }
  return [];
}

function pythonModule(base, paths) {
  if (base === null) return null;
  // Python loads a package before a module file of the same name.
  const packageFile = path.posix.join(base, "__init__.py");
  if (paths.has(packageFile)) return packageFile;
  return base && paths.has(`${base}.py`) ? `${base}.py` : null;
}

function resolvePython(source, filePath, imports, context) {
  const { paths } = context;
  const [, dots, moduleName] = source.match(/^(\.*)(.*)$/);
  const modulePath = moduleName.split(".").filter(Boolean).join("/");
  const directory = directoryOf(filePath);
  let bases;
  if (dots) {
    bases = [joinInRoot(directory, "../".repeat(dots.length - 1), modulePath)];
  } else {
    if (!modulePath) return [];
    // An absolute import never starts inside a package, so skip package folders.
    const roots = ancestorsOf(directory).filter((item) => !paths.has(path.posix.join(item, "__init__.py")));
    bases = [...new Set([...roots, ...roots.map((item) => path.posix.join(item, "src"))])].map((item) => joinInRoot(item, modulePath));
  }
  for (const base of bases) {
    if (base === null) continue;
    const own = pythonModule(base, paths);
    const targets = new Set();
    for (const item of imports) {
      if (!item.names) { if (own) targets.add(own); continue; }
      for (const name of item.names) {
        // "from package import name" may load a submodule or a name defined in the package.
        const target = (name !== "*" && pythonModule(joinInRoot(base, name), paths)) || own;
        if (target) targets.add(target);
      }
    }
    if (targets.size) return [...targets];
  }
  return [];
}

function resolveGo(source, context) {
  const module = context.goModules.find(({ name }) => source === name || source.startsWith(`${name}/`));
  if (!module) return [];
  const directory = joinInRoot(module.directory, source.slice(module.name.length).replace(/^\//, ""));
  return directory === null ? [] : context.goPackages.get(directory) || [];
}

// Adds the files behind each dependency edge, plus linksTo and usedBy on every entry.
export function linkCodeMapEntries(entries, configs = []) {
  const paths = new Set(entries.map((entry) => entry.path));
  const goPackages = new Map();
  for (const filePath of paths) {
    if (!filePath.endsWith(".go") || filePath.endsWith("_test.go")) continue;
    const directory = directoryOf(filePath);
    if (!goPackages.has(directory)) goPackages.set(directory, []);
    goPackages.get(directory).push(filePath);
  }
  const context = { paths, goPackages, ...readConfigs(configs) };
  const usedBy = new Map(entries.map((entry) => [entry.path, []]));
  for (const entry of entries) {
    const extension = path.posix.extname(entry.path).toLowerCase();
    const links = new Set();
    const importsBySource = new Map();
    if (extension === ".py") for (const item of entry.imports) {
      if (!importsBySource.has(item.source)) importsBySource.set(item.source, []);
      importsBySource.get(item.source).push(item);
    }
    for (const edge of entry.dependencyEdges) {
      let targets = [];
      if (JS_EXTENSIONS.has(extension)) targets = resolveJs(edge.source, entry.path, context);
      else if (extension === ".py") targets = resolvePython(edge.source, entry.path, importsBySource.get(edge.source) || [], context);
      else if (extension === ".go") targets = resolveGo(edge.source, context);
      targets = targets.filter((target) => target !== entry.path).slice(0, MAX_TARGETS_PER_EDGE);
      if (!targets.length) continue;
      edge.targets = targets;
      if (edge.kind !== "relative") { edge.kind = "workspace"; delete edge.packageName; }
      for (const target of targets) if (links.size < MAX_LINKS_PER_FILE) links.add(target);
    }
    for (const item of entry.imports) delete item.names;
    entry.linksTo = [...links].sort();
    for (const target of entry.linksTo) usedBy.get(target).push(entry.path);
  }
  for (const entry of entries) {
    const users = usedBy.get(entry.path).sort();
    entry.usedByCount = users.length;
    entry.usedBy = users.slice(0, MAX_LINKS_PER_FILE);
  }
  return entries;
}
