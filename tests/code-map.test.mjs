import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { promises as fsp } from "node:fs";
import { buildCodeMap, codeMapSummary, selectRelevantCodeMapEntries } from "../src/code-map.js";
import { queryCodeMap } from "../src/code-map-query.js";

test("buildCodeMap indexes symbols and imports while ignoring dependency folders", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-code-map-"));
  await fsp.mkdir(path.join(root, "src"), { recursive: true });
  await fsp.mkdir(path.join(root, "node_modules", "ignored"), { recursive: true });
  await fsp.writeFile(path.join(root, "src", "app.js"), "import x from 'pkg';\nexport function greet() {}\nclass Widget {}\n");
  await fsp.writeFile(path.join(root, "node_modules", "ignored", "bad.js"), "function shouldNotAppear() {}\n");
  const map = await buildCodeMap(root);
  assert.equal(map.fileCount, 1);
  assert.deepEqual(map.files[0].imports[0].source, "pkg");
  assert.deepEqual(map.files[0].dependencyEdges[0], { source: "pkg", kind: "package", packageName: "pkg" });
  assert.deepEqual(map.files[0].symbols.map((item) => item.name), ["greet", "Widget"]);
  assert.deepEqual(codeMapSummary(map), { version: 1, generatedAt: map.generatedAt, fileCount: 1, symbolCount: 2, importCount: 1, dependencyCount: 1, linkCount: 0, skippedCount: 0 });
});

test("buildCodeMap uses a bounded extension-aware scan", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-code-map-"));
  await fsp.writeFile(path.join(root, "notes.txt"), "function invisible() {}\n");
  await fsp.writeFile(path.join(root, "main.py"), "from os import path\ndef run():\n    return path\n");
  const map = await buildCodeMap(root, { maxFiles: 1 });
  assert.equal(map.fileCount, 1);
  assert.equal(map.files[0].path, "main.py");
  assert.equal(map.files[0].symbols[0].name, "run");
});

test("selectRelevantCodeMapEntries ranks task-matching symbols and paths", () => {
  const map = {
    files: [
      { path: "src/auth.js", symbols: [{ kind: "function", name: "login", line: 1 }], imports: [{ source: "./session.js", line: 2 }] },
      { path: "src/queue.js", symbols: [{ kind: "function", name: "enqueue", line: 1 }], imports: [] }
    ]
  };
  const result = selectRelevantCodeMapEntries(map, "fix auth login", 1);
  assert.equal(result.length, 1);
  assert.equal(result[0].path, "src/auth.js");
});

test("code map preserves multiline JS imports and masks Python docstrings", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-code-map-"));
  await fsp.writeFile(path.join(root, "main.js"), 'import {\n  thing\n} from "./thing.js";\nexport { thing } from "./thing.js";\n');
  await fsp.writeFile(path.join(root, "doc.py"), '"""def fake(): pass\nclass Fake: pass\n"""\ndef real():\n    return 1\n');
  const map = await buildCodeMap(root);
  const js = map.files.find((item) => item.path === "main.js");
  const py = map.files.find((item) => item.path === "doc.py");
  assert.deepEqual(js.imports.map((item) => item.source), ["./thing.js", "./thing.js"]);
  assert.deepEqual(py.symbols.map((item) => item.name), ["real"]);
});

test("code map parses Go import blocks without treating the parenthesis as a dependency", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-code-map-"));
  await fsp.writeFile(path.join(root, "main.go"), 'package main\nimport (\n  "fmt"\n  alias "example.com/pkg"\n)\nfunc main() {}\n');
  const map = await buildCodeMap(root);
  assert.deepEqual(map.files[0].imports.map((item) => item.source), ["fmt", "example.com/pkg"]);
});

test("code map reports import lines accurately and includes export-star dependencies", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-code-map-"));
  await fsp.writeFile(path.join(root, "main.js"), 'const before = true;\n\nexport * from "./all.js";\nexport * as ns from "./ns.js";\n');
  const map = await buildCodeMap(root);
  assert.deepEqual(map.files[0].imports, [
    { source: "./all.js", line: 3 },
    { source: "./ns.js", line: 4 }
  ]);
});

test("code map bounds dependency edge resolution to the scanned root", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-code-map-"));
  await fsp.mkdir(path.join(root, "src", "deep"), { recursive: true });
  await fsp.writeFile(path.join(root, "src", "deep", "main.js"), 'import bad from "../../../../etc/passwd";\nimport safe from "./safe.js";\n');
  await fsp.writeFile(path.join(root, "src", "deep", "main.py"), "from . import thing\n");
  const map = await buildCodeMap(root);
  const js = map.files.find((item) => item.path.endsWith("main.js"));
  const py = map.files.find((item) => item.path.endsWith("main.py"));
  assert.equal(js.dependencyEdges.find((item) => item.source.includes("etc"))?.resolvedPath, undefined);
  assert.equal(js.dependencyEdges.find((item) => item.source === "./safe.js")?.resolvedPath, "src/deep/safe.js");
  assert.equal(py.dependencyEdges[0].resolvedPath, undefined);
});

async function mapOf(files) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-code-map-"));
  for (const [name, text] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fsp.writeFile(path.join(root, name), text);
  }
  const map = await buildCodeMap(root);
  await fsp.rm(root, { recursive: true, force: true });
  return { map, file: (name) => map.files.find((item) => item.path === name) };
}

test("code map links JS and TS imports to real files in both directions", async () => {
  const { map, file } = await mapOf({
    "src/app.ts": 'import a from "./a.js";\nimport lib from "./lib";\nimport gone from "./gone";\nconst b = await import(`./b.mjs?v=2`);\nimport fs from "node:fs";\n',
    "src/a.ts": "export default 1;\n",
    "src/b.mjs": 'export * from "./a";\n',
    "src/lib/index.jsx": "export default 1;\n"
  });
  assert.deepEqual(file("src/app.ts").linksTo, ["src/a.ts", "src/b.mjs", "src/lib/index.jsx"]);
  assert.deepEqual(file("src/a.ts").usedBy, ["src/app.ts", "src/b.mjs"]);
  assert.equal(file("src/a.ts").usedByCount, 2);
  assert.equal(file("src/app.ts").dependencyEdges.find((edge) => edge.source === "./gone").targets, undefined);
  assert.equal(codeMapSummary(map).linkCount, 4);
});

test("code map follows tsconfig aliases with comments and keeps real packages external", async () => {
  const { file } = await mapOf({
    "web/tsconfig.json": '{\n  // aliases\n  "compilerOptions": { "paths": { "@/*": ["./src/*"], "@outside/*": ["../../*"], }, },\n}\n',
    "web/src/main.ts": 'import x from "@/util/x";\nimport react from "react";\nimport o from "@outside/etc/passwd";\n',
    "web/src/util/x.ts": "export default 1;\n"
  });
  assert.deepEqual(file("web/src/main.ts").linksTo, ["web/src/util/x.ts"]);
  assert.deepEqual(file("web/src/main.ts").dependencyEdges.map((edge) => edge.kind), ["workspace", "package", "package"]);
});

test("code map ignores import-like text inside JS strings", async () => {
  const { file } = await mapOf({
    "main.js": 'const sample = "\\n";\nconst text = `\nimport fake from "./other.js";\n`;\n',
    "other.js": "export default 1;\n"
  });
  assert.deepEqual(file("main.js").imports, []);
  assert.equal(file("other.js").usedByCount, 0);
});

test("code map resolves Python packages, submodules and relative imports", async () => {
  const { file } = await mapOf({
    "svc/manage.py": "import app.models as m, os\n",
    "svc/app/__init__.py": "VERSION = 1\n",
    "svc/app/types.py": "",
    "svc/app/models.py": "import types\nfrom . import (\n    views,  # the pages\n    VERSION,\n)\n",
    "svc/app/views.py": "from ..app.models import \\\n    Thing\nfrom .... import escape\n"
  });
  assert.deepEqual(file("svc/manage.py").linksTo, ["svc/app/__init__.py", "svc/app/models.py"]);
  // "import types" inside a package is the standard library, not the sibling file.
  assert.deepEqual(file("svc/app/models.py").linksTo, ["svc/app/__init__.py", "svc/app/views.py"]);
  assert.deepEqual(file("svc/app/views.py").linksTo, ["svc/app/__init__.py", "svc/app/models.py"]);
  assert.deepEqual(file("svc/app/models.py").usedBy, ["svc/app/views.py", "svc/manage.py"]);
});

test("code map links Go imports to the files of the package", async () => {
  const { file } = await mapOf({
    "go.mod": "module example.com/shop\n\ngo 1.22\n",
    "main.go": 'package main\nimport (\n  "fmt"\n  "example.com/shop/cart"\n  "example.com/shopping/x"\n)\n',
    "cart/cart.go": "package cart\n",
    "cart/total.go": "package cart\n",
    "cart/cart_test.go": "package cart\n"
  });
  assert.deepEqual(file("main.go").linksTo, ["cart/cart.go", "cart/total.go"]);
});

test("relevant code map entries tell agents which files depend on them", async () => {
  const { map } = await mapOf({ "auth.js": "export function login() {}\n", "page.js": 'import { login } from "./auth.js";\n' });
  const [entry] = selectRelevantCodeMapEntries(map, "fix login", 1);
  assert.equal(entry.path, "auth.js");
  assert.deepEqual(entry.usedBy, ["page.js"]);
});

test("code map reads imports of large JS files without slowing down on long comments", async () => {
  const started = performance.now();
  const { file } = await mapOf({
    "big.js": `import a from "./a.js";\n/*\n${" \n".repeat(200_000)}*/\nexport { b } from "./b.js";\n`,
    "a.js": "", "b.js": ""
  });
  assert.equal(file("big.js").parser, "bounded-regex-large-file");
  assert.deepEqual(file("big.js").linksTo, ["a.js", "b.js"]);
  assert.ok(performance.now() - started < 5000);
});

test("queryCodeMap reports impact through other files, cycles included", async () => {
  const { map } = await mapOf({
    "db.js": 'import "./page.js";\nexport function connect() {}\n',
    "store.js": 'import { connect } from "./db.js";\nimport lodash from "lodash";\nexport function disconnectAll() {}\n',
    "page.js": 'import "./store.js";\n',
    "lib.rs": "fn main() {}\n"
  });
  assert.deepEqual(queryCodeMap(map, { action: "impact", path: "./db.js" }), {
    action: "impact", path: "db.js", affectedCount: 2, directCount: 1,
    affected: [{ path: "store.js", depth: 1 }, { path: "page.js", depth: 2 }]
  });
  const store = queryCodeMap(map, { action: "file", path: "store.js" });
  assert.deepEqual([store.uses, store.usedBy, store.packages], [["db.js"], ["page.js"], ["lodash"]]);
  assert.deepEqual(queryCodeMap(map, { action: "find_symbol", query: "connect" }).matches.map((item) => item.name), ["connect", "disconnectAll"]);
  assert.equal(queryCodeMap(map, { action: "overview", limit: 1 }).mostUsed.length, 1);
  assert.match(queryCodeMap(map, { action: "impact", path: "lib.rs" }).note, /not linked/);
  assert.throws(() => queryCodeMap(map, { action: "file", path: "src/db.js" }), /not in the code map.*db\.js/);
  assert.throws(() => queryCodeMap(map, { action: "file" }), /path is required/);
  assert.throws(() => queryCodeMap(map, {}), /action must be/);
});

test("rebuilding with a parse cache only reads changed files and drops deleted ones", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raa-code-map-"));
  await fsp.writeFile(path.join(root, "a.py"), "from b import x\n");
  await fsp.writeFile(path.join(root, "b.py"), "x = 1\n");
  const parseCache = new Map();
  const reads = [];
  const ops = { readdir: fsp.readdir, stat: fsp.stat, readFile: (file, encoding) => { reads.push(path.basename(file)); return fsp.readFile(file, encoding); } };
  const first = await buildCodeMap(root, { parseCache }, ops);
  reads.length = 0;
  const second = await buildCodeMap(root, { parseCache }, ops);
  assert.deepEqual(reads, []);
  assert.deepEqual(second.files, first.files);
  await fsp.writeFile(path.join(root, "b.py"), "def changed(): pass\n");
  await fsp.writeFile(path.join(root, "c.py"), "import a\n");
  const third = await buildCodeMap(root, { parseCache }, ops);
  assert.deepEqual(reads, ["b.py", "c.py"]);
  assert.deepEqual(third.files.find((item) => item.path === "a.py").usedBy, ["c.py"]);
  await fsp.rm(path.join(root, "a.py"));
  await buildCodeMap(root, { parseCache }, ops);
  assert.deepEqual([...parseCache.keys()], ["b.py", "c.py"]);
});

test("code map prefers files of the importing language and keeps # aliases", async () => {
  const { file } = await mapOf({
    "tsconfig.json": '{ "compilerOptions": { "paths": { "#lib/*": ["./src/*"] } } }',
    "main.cjs": 'const util = require("./src/util");\n',
    "main.ts": 'import util from "#lib/util";\n',
    "src/util.js": "", "src/util.ts": ""
  });
  assert.deepEqual(file("main.cjs").linksTo, ["src/util.js"]);
  assert.deepEqual(file("main.ts").linksTo, ["src/util.ts"]);
});

test("code map uses package entry points and keeps aliases inside their project", async () => {
  const alias = 'import util from "@/util";\n';
  const { file } = await mapOf({
    "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./shared/*"] } } }',
    "shared/util.ts": "",
    "alone/tsconfig.json": "{}", "alone/main.ts": alias,
    "child/tsconfig.json": '{ "extends": "../tsconfig.json" }', "child/main.ts": alias,
    "run.cjs": 'require("./lib");\nrequire("./built");\n',
    "lib/package.json": '{ "main": "actual" }', "lib/actual.js": "", "lib/index.js": "",
    "built/package.json": '{ "main": "dist/out.js" }', "built/index.js": ""
  });
  assert.deepEqual(file("alone/main.ts").linksTo, []);
  assert.deepEqual(file("child/main.ts").linksTo, ["shared/util.ts"]);
  assert.deepEqual(file("run.cjs").linksTo, ["built/index.js", "lib/actual.js"]);
});

test("code map follows TypeScript and Python when two files match one import", async () => {
  const { file } = await mapOf({
    "main.ts": 'import util from "./util.js";\ntype Foo = import("./types").Foo;\n',
    "main.js": 'import util from "./util.js";\n',
    "util.js": "", "util.ts": "", "types.ts": "export type Foo = 1;\n",
    "run.py": "import foo\n", "foo.py": "", "foo/__init__.py": ""
  });
  assert.deepEqual(file("main.ts").linksTo, ["types.ts", "util.ts"]);
  assert.deepEqual(file("main.js").linksTo, ["util.js"]);
  assert.deepEqual(file("run.py").linksTo, ["foo/__init__.py"]);
});

test("code map keeps sibling TypeScript configs apart", async () => {
  const alias = 'import util from "@/util";\n';
  const config = (folder, rest = {}) => JSON.stringify({ compilerOptions: { paths: { "@/*": [`./${folder}/*`] } }, include: [folder], ...rest });
  const { file } = await mapOf({
    "tsconfig.client.json": config("client"), "client/main.ts": alias, "client/util.ts": "",
    "tsconfig.server.json": config("server", { include: ["server/**/*.ts"], exclude: ["server/old"] }), "server/main.ts": alias, "server/deep/main.ts": alias, "server/util.ts": "",
    "tsconfig.tools.json": '{ "files": ["tools/run.ts"] }', "tools/run.ts": alias,
    "server/old/main.ts": alias, "other/main.ts": alias,
    "app/tsconfig.json": '{ "files": [], "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
    "app/tsconfig.app.json": '{ "include": ["src"] }', "app/src/main.ts": alias, "app/src/util.ts": "",
    "one/tsconfig.json": config("src"), "one/src/util.ts": "", "one/tests/main.ts": alias
  });
  assert.deepEqual(file("client/main.ts").linksTo, ["client/util.ts"]);
  assert.deepEqual(file("server/main.ts").linksTo, ["server/util.ts"]);
  assert.deepEqual(file("server/deep/main.ts").linksTo, ["server/util.ts"]);
  for (const outside of ["tools/run.ts", "server/old/main.ts", "other/main.ts"]) assert.deepEqual(file(outside).linksTo, []);
  assert.deepEqual(file("app/src/main.ts").linksTo, ["app/src/util.ts"]);
  assert.deepEqual(file("one/tests/main.ts").linksTo, ["one/src/util.ts"]);
});

test("code map links Python imports to the package initializers they run", async () => {
  const { file } = await mapOf({
    "one.py": "import pkg.deep.sub\n", "two.py": "from pkg import top\n",
    "pkg/__init__.py": "", "pkg/top.py": "from .deep import sub\n", "pkg/deep/__init__.py": "", "pkg/deep/sub.py": "from ..top import x\n"
  });
  assert.deepEqual(file("one.py").linksTo, ["pkg/__init__.py", "pkg/deep/__init__.py", "pkg/deep/sub.py"]);
  assert.deepEqual(file("two.py").linksTo, ["pkg/__init__.py", "pkg/top.py"]);
  assert.deepEqual(file("pkg/top.py").linksTo, ["pkg/deep/__init__.py", "pkg/deep/sub.py"]);
  assert.deepEqual(file("pkg/deep/sub.py").linksTo, ["pkg/top.py"]);
});

test("code map follows the configs that a TypeScript config extends", async () => {
  const alias = 'import util from "@/util";\n';
  const paths = (target) => ({ paths: { "@/*": [target] } });
  const json = JSON.stringify;
  const { file } = await mapOf({
    "configs/tsconfig.base.json": json({ compilerOptions: { baseUrl: "..", ...paths("shared/*") } }),
    "configs/own-folder.json": json({ compilerOptions: paths("${configDir}/src/*") }),
    "shared/util.ts": "",
    "app/tsconfig.json": json({ extends: "../configs/tsconfig.base.json" }), "app/main.ts": `${alias}import again from "shared/util";\n`,
    "lib/tsconfig.json": json({ extends: ["../configs/tsconfig.base", "../configs/own-folder"] }), "lib/main.ts": alias, "lib/src/util.ts": "",
    "over/tsconfig.json": json({ extends: "../configs/tsconfig.base.json", compilerOptions: { baseUrl: ".", ...paths("mine/*") } }), "over/main.ts": alias, "over/mine/util.ts": "",
    "loop/tsconfig.json": json({ extends: "./tsconfig.b.json", compilerOptions: paths("./*") }), "loop/tsconfig.b.json": json({ extends: "./tsconfig.json" }), "loop/main.ts": alias, "loop/util.ts": ""
  });
  assert.deepEqual(file("app/main.ts").linksTo, ["shared/util.ts"]);
  assert.deepEqual(file("lib/main.ts").linksTo, ["lib/src/util.ts"]);
  assert.deepEqual(file("over/main.ts").linksTo, ["over/mine/util.ts"]);
  assert.deepEqual(file("loop/main.ts").linksTo, ["loop/util.ts"]);
});
