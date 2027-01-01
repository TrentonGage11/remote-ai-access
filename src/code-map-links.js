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

// Turns resolved "include" and "exclude" paths into segments; a plain folder means everything below it.
function readGlobs(items) {
  return items.filter((item) => item !== null).map((item) => {
    const segments = item.split("/").filter(Boolean);
    return /[.*?]/.test(segments.at(-1) || "") ? segments : [...segments, "**"];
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

// The paths an "extends" value may stand for. Presets from npm packages are not in the map.
function extendsCandidates(directory, value) {
  return [value].flat().filter((item) => typeof item === "string" && /^\.\.?(?:\/|$)/.test(item)).map((item) => {
    const base = joinInRoot(directory, item);
    return base === null ? [] : [base, `${base}.json`, path.posix.join(base, "tsconfig.json")];
  });
}

export function codeMapConfigExtends(config) {
  if (!/\.json$/.test(config.path) || path.posix.basename(config.path) === "package.json") return [];
  try { return extendsCandidates(directoryOf(config.path), parseJsonWithComments(config.text)?.extends); } catch { return []; }
}

// Collects the settings of a config and everything it extends, each with the folder it was written in.
function effectiveSettings(configPath, typescript, memo = new Map()) {
  if (memo.has(configPath)) return memo.get(configPath);
  memo.set(configPath, {});
  const { settings, directory } = typescript.get(configPath);
  const result = {};
  for (const candidates of extendsCandidates(directory, settings.extends)) {
    const target = candidates.find((item) => typescript.has(item));
    if (target) Object.assign(result, effectiveSettings(target, typescript, memo));
  }
  const compiler = settings.compilerOptions && typeof settings.compilerOptions === "object" ? settings.compilerOptions : {};
  if (typeof compiler.baseUrl === "string") result.baseUrl = { value: compiler.baseUrl, directory };
  if (compiler.paths && typeof compiler.paths === "object") result.paths = { value: compiler.paths, directory };
  for (const key of ["files", "include", "exclude"]) if (Array.isArray(settings[key])) {
    result[key] = { value: settings[key].filter((item) => typeof item === "string"), directory };
  }
  memo.set(configPath, result);
  return result;
}

const CONFIG_DIRECTORY = /^\$\{configDir\}/;

function readProject(directory, { baseUrl, paths, files, include, exclude }) {
  // "${configDir}" is the folder of the project, also when an extended config uses it.
  const resolveFrom = (folder, item) => (CONFIG_DIRECTORY.test(item) ? joinInRoot(directory, item.replace(CONFIG_DIRECTORY, ".")) : joinInRoot(folder, item));
  const globs = (setting) => readGlobs((setting?.value || []).map((item) => resolveFrom(setting.directory, item)));
  const project = {
    files: new Set((files?.value || []).map((item) => resolveFrom(files.directory, item))),
    include: files?.value.length || include ? globs(include) : null,
    exclude: globs(exclude),
    scope: null
  };
  const base = baseUrl ? resolveFrom(baseUrl.directory, baseUrl.value) : null;
  const patterns = [];
  for (const [pattern, targets] of Object.entries(paths?.value || {})) {
    if (!Array.isArray(targets)) continue;
    const [prefix, suffix] = pattern.split("*");
    patterns.push({
      prefix, suffix: suffix || "", wildcard: pattern.includes("*"),
      targets: targets.filter((item) => typeof item === "string")
        .map((item) => (baseUrl && base === null && !CONFIG_DIRECTORY.test(item) ? null : resolveFrom(base ?? paths.directory, item)))
        .filter((item) => item !== null)
    });
  }
  patterns.sort((left, right) => Number(left.wildcard) - Number(right.wildcard) || right.prefix.length - left.prefix.length);
  if (patterns.length || base !== null) project.scope = { base, patterns };
  return project;
}

function readConfigs(configs) {
  const goModules = [];
  const aliases = new Map();
  const packageMains = new Map();
  const typescript = new Map();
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
    typescript.set(config.path, { settings, directory, extendedOnly: config.extendedOnly === true });
  }
  for (const [configPath, { directory, extendedOnly }] of typescript) {
    // A file reached only through "extends" describes no project of its own.
    if (extendedOnly) continue;
    if (!aliases.has(directory)) aliases.set(directory, []);
    aliases.get(directory).push(readProject(directory, effectiveSettings(configPath, typescript)));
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
      const { base, patterns } = scope;
      for (const pattern of patterns) {
        const matches = pattern.wildcard
          ? specifier.length >= pattern.prefix.length + pattern.suffix.length && specifier.startsWith(pattern.prefix) && specifier.endsWith(pattern.suffix)
          : specifier === pattern.prefix;
        if (!matches) continue;
        const captured = pattern.wildcard ? specifier.slice(pattern.prefix.length, specifier.length - pattern.suffix.length) : "";
        for (const target of pattern.targets) {
          const found = resolveJsPath(joinInRoot(target.replace("*", () => captured)), context, order);
          if (found) return [found];
        }
      }
      if (base !== null) {
        const found = resolveJsPath(joinInRoot(base, specifier), context, order);
        if (found) return [found];
      }
    }
    // The nearest project decides; what it takes from others is already in its own settings.
    break;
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
  let roots;
  if (dots) {
    roots = [joinInRoot(directory, "../".repeat(dots.length - 1))];
  } else {
    if (!modulePath) return [];
    // An absolute import never starts inside a package, so skip package folders.
    const folders = ancestorsOf(directory).filter((item) => !paths.has(path.posix.join(item, "__init__.py")));
    roots = [...new Set([...folders, ...folders.map((item) => path.posix.join(item, "src"))])];
  }
  for (const root of roots) {
    if (root === null) continue;
    const base = joinInRoot(root, modulePath);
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
    if (!targets.size) continue;
    // Importing a module also runs the __init__.py of every package on the way to it.
    for (let folder = base; folder !== root && folder; folder = directoryOf(folder)) {
      const initializer = path.posix.join(folder, "__init__.py");
      if (paths.has(initializer)) targets.add(initializer);
    }
    return [...targets];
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
