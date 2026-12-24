#!/usr/bin/env node

import { existsSync, readFileSync, statSync } from "node:fs";
import {
  access,
  chmod,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { pruneMigrationMetadata } from "./runtime-metadata.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputRoot = path.resolve(
  root,
  process.env.TOOLPLANE_RUNTIME_OUTPUT || "dist/release/app",
);
const standaloneRoot = path.join(root, ".next", "standalone");
const migratorSource = path.join(root, "runtime", "migrator");
const maxRuntimeMiB = Number(process.env.TOOLPLANE_RUNTIME_MAX_MIB || 400);

async function assertPath(target, description) {
  try {
    await access(target);
  } catch {
    throw new Error(
      `${description} is missing: ${path.relative(root, target)}`,
    );
  }
}

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function copyEntry(entry) {
  const source = path.join(root, entry);
  await assertPath(source, `Runtime source ${entry}`);
  await cp(source, path.join(outputRoot, entry), {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
  });
}

function enclosingNodeModules(packageRoot) {
  let current = path.dirname(packageRoot);
  while (current !== path.dirname(current)) {
    if (path.basename(current) === "node_modules") return current;
    current = path.dirname(current);
  }
  throw new Error(`Cannot resolve node_modules for ${packageRoot}`);
}

async function copyRuntimePackage(
  name,
  sourceNodeModules = path.join(root, "node_modules"),
  targetNodeModules = path.join(outputRoot, "node_modules"),
  ancestors = new Set(),
  directDependencies,
) {
  const source = await realpath(path.join(sourceNodeModules, name));
  if (ancestors.has(source)) return;
  const target = path.join(targetNodeModules, name);
  await mkdir(path.dirname(target), { recursive: true });
  await rm(target, { recursive: true, force: true });
  await cp(source, target, { recursive: true, dereference: false });

  const manifest = JSON.parse(
    await readFile(path.join(source, "package.json"), "utf8"),
  );
  const dependencies =
    directDependencies ?? Object.keys(manifest.dependencies ?? {});
  if (dependencies.length === 0) return;
  const nextAncestors = new Set(ancestors).add(source);
  const dependencySource = enclosingNodeModules(source);
  const dependencyTarget = path.join(target, "node_modules");
  for (const dependency of dependencies) {
    await copyRuntimePackage(
      dependency,
      dependencySource,
      dependencyTarget,
      nextAncestors,
    );
  }
}

function run(command, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      env: { ...process.env, ...extraEnv },
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `${command} ${args.join(" ")} failed with exit code ${code}`,
          ),
        );
    });
  });
}

async function directorySize(target) {
  const entries = await readdir(target, { withFileTypes: true });
  let bytes = 0;
  for (const entry of entries) {
    const entryPath = path.join(target, entry.name);
    if (entry.isDirectory()) bytes += await directorySize(entryPath);
    else if (entry.isFile()) bytes += (await lstat(entryPath)).size;
  }
  return bytes;
}

async function pruneNodePtyPackage(packageRoot, targetPrebuild) {
  if (!(await pathExists(packageRoot))) return;

  const prebuildsRoot = path.join(packageRoot, "prebuilds");
  if (await pathExists(prebuildsRoot)) {
    for (const entry of await readdir(prebuildsRoot, { withFileTypes: true })) {
      if (entry.name !== targetPrebuild) {
        await rm(path.join(prebuildsRoot, entry.name), {
          recursive: true,
          force: true,
        });
      }
    }
  }

  for (const entry of [
    "binding.gyp",
    "README.md",
    "scripts",
    "src",
    "third_party",
    "typings",
  ]) {
    await rm(path.join(packageRoot, entry), { recursive: true, force: true });
  }
}

async function pruneNodePty(output) {
  const platform =
    process.env.TOOLPLANE_RUNTIME_PLATFORM ||
    `${process.platform}-${process.arch}`;
  const supported = new Set([
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
  ]);
  if (!supported.has(platform)) return;

  const nodeModules = path.join(output, "node_modules");
  const packageRoots = [path.join(nodeModules, "node-pty")];
  const virtualStore = path.join(nodeModules, ".pnpm");
  if (await pathExists(virtualStore)) {
    for (const entry of await readdir(virtualStore, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith("node-pty@")) {
        packageRoots.push(
          path.join(virtualStore, entry.name, "node_modules", "node-pty"),
        );
      }
    }
  }

  await Promise.all(
    packageRoots.map((packageRoot) =>
      pruneNodePtyPackage(packageRoot, platform),
    ),
  );
}

async function pruneMigratorDevAssets(migratorNodeModules) {
  const rootStat = await lstat(migratorNodeModules);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error(
      `Migrator node_modules root must be a real directory: ${migratorNodeModules}`,
    );
  }
  const pnpmDir = path.join(migratorNodeModules, ".pnpm");
  if (!(await pathExists(pnpmDir))) return { files: 0, bytes: 0 };
  const pnpmStat = await lstat(pnpmDir);
  if (!pnpmStat.isDirectory() || pnpmStat.isSymbolicLink()) {
    throw new Error(
      `Migrator .pnpm store must be a real directory: ${pnpmDir}`,
    );
  }

  const rules = [
    [
      "@prisma+studio-core@",
      [
        "node_modules/@prisma/studio-core/dist/ui",
        "node_modules/@prisma/studio-core/dist/metafile-cjs.json",
        "node_modules/@prisma/studio-core/dist/metafile-esm.json",
      ],
    ],
    [
      "@prisma+dev@",
      [
        "node_modules/@prisma/dev/dist/runtime-assets/pglite.wasm",
        "node_modules/@prisma/dev/dist/runtime-assets/pglite.data",
      ],
    ],
    [
      "@electric-sql+pglite@",
      [
        "node_modules/@electric-sql/pglite/dist/pglite.wasm",
        "node_modules/@electric-sql/pglite/dist/pglite.data",
      ],
    ],
    [
      "prisma@",
      [
        "node_modules/prisma/build/query_compiler_fast_bg.sqlserver.wasm",
        "node_modules/prisma/build/query_compiler_fast_bg.cockroachdb.wasm",
        "node_modules/prisma/build/query_compiler_fast_bg.mysql.wasm",
        "node_modules/prisma/build/query_compiler_fast_bg.sqlite.wasm",
      ],
    ],
  ];

  const removed = { files: 0, bytes: 0 };
  for (const entry of await readdir(pnpmDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const matched = rules.find(([prefix]) => entry.name.startsWith(prefix));
    if (!matched) continue;
    const storeEntryDir = path.join(pnpmDir, entry.name);
    for (const rel of matched[1]) {
      const target = path.join(storeEntryDir, rel);
      if (!(await pathExists(target))) continue;
      const targetStat = await lstat(target);
      if (targetStat.isSymbolicLink()) continue;
      removed.bytes += targetStat.isDirectory()
        ? await directorySize(target)
        : targetStat.size;
      removed.files += 1;
      await rm(target, { recursive: true, force: true });
    }
  }
  return removed;
}

async function pruneShikiRuntime(packageRoot) {
  for (const entry of await readdir(packageRoot, { withFileTypes: true })) {
    const entryPath = path.join(packageRoot, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === "@types" ||
        (entry.name === "cjs" && path.basename(packageRoot) === "dist")
      ) {
        await rm(entryPath, { recursive: true, force: true });
      } else {
        await pruneShikiRuntime(entryPath);
      }
    } else if (
      /\.d\.(?:mts|ts)$|\.map$|\.min\.js$|^README(?:\.|$)/i.test(entry.name) ||
      entry.name === "onig.wasm" ||
      entry.name === "wasm-inlined.mjs"
    ) {
      await rm(entryPath, { force: true });
    }
  }
}

async function writeLegacyEntrypointShims(output) {
  const binRoot = path.join(output, "node_modules", ".bin");
  const embeddedRuntimeRoot = path.join(
    output,
    "node_modules",
    ".toolplane-runtime",
  );
  const shims = {
    prisma: `#!/bin/sh
set -e
APP_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
exec "$APP_ROOT/node_modules/.toolplane-runtime/migrator/node_modules/.bin/prisma" "$@" --config "$APP_ROOT/node_modules/.toolplane-runtime/migrator/prisma.config.mjs"
`,
    next: `#!/bin/sh
set -e
if [ "\${1:-}" = "start" ]; then
  shift
fi
APP_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
rm -rf "$APP_ROOT/packages"
ln -s "node_modules/.toolplane-runtime/packages" "$APP_ROOT/packages"
rm -rf "$APP_ROOT/messages"
ln -s "node_modules/.toolplane-runtime/messages" "$APP_ROOT/messages"
rm -rf "$APP_ROOT/.toolplane-update"/backup-*
exec env HOSTNAME="0.0.0.0" node "$APP_ROOT/node_modules/.toolplane-runtime/server.cjs" "$@"
`,
  };

  await mkdir(embeddedRuntimeRoot, { recursive: true });
  await cp(
    path.join(root, "scripts", "start-server.cjs"),
    path.join(embeddedRuntimeRoot, "server.cjs"),
  );
  await cp(
    path.join(root, "scripts", "abort-signal.cjs"),
    path.join(embeddedRuntimeRoot, "abort-signal.cjs"),
  );
  await mkdir(binRoot, { recursive: true });
  for (const [name, contents] of Object.entries(shims)) {
    const target = path.join(binRoot, name);
    await rm(target, { force: true });
    await writeFile(target, contents, "utf8");
    await chmod(target, 0o755);
  }
}

async function compileDaemonBundle(output) {
  const daemonRoot = path.join(
    output,
    "node_modules",
    ".toolplane-runtime",
    "daemon",
  );
  const daemonSrcRoot = path.join(daemonRoot, "src");
  const entryFile = path.join(root, "src", "lib", "runtime", "daemon-entry.ts");
  await assertPath(entryFile, "runtime daemon TypeScript entrypoint");

  await rm(daemonRoot, { recursive: true, force: true });
  await mkdir(daemonRoot, { recursive: true });

  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    esModuleInterop: true,
    resolveJsonModule: true,
    allowJs: true,
    skipLibCheck: true,
    strict: false,
    rootDir: root,
    outDir: daemonRoot,
    baseUrl: root,
    paths: { "@/*": ["./src/*"] },
    declaration: false,
    sourceMap: false,
    noEmitOnError: false,
  };

  const host = ts.createCompilerHost(options);
  const program = ts.createProgram([entryFile], options, host);

  const resolveEsmRelative = (baseSourceDir, specifier) => {
    const candidate = path.resolve(baseSourceDir, specifier);
    for (const [ext, outExt] of [
      ["", ""],
      [".ts", ".js"],
      [".tsx", ".js"],
      [".mts", ".mjs"],
      [".mjs", ".mjs"],
      [".js", ".js"],
      [".cjs", ".cjs"],
    ]) {
      const full = candidate + ext;
      if (ext === "") {
        if (existsSync(full) && statSync(full).isFile()) {
          return specifier;
        }
        continue;
      }
      if (existsSync(full) && statSync(full).isFile()) {
        return specifier + outExt;
      }
    }
    for (const idx of [
      ["index.ts", "index.js"],
      ["index.tsx", "index.js"],
      ["index.mts", "index.mjs"],
      ["index.mjs", "index.mjs"],
      ["index.js", "index.js"],
    ]) {
      const full = path.join(candidate, idx[0]);
      if (existsSync(full) && statSync(full).isFile()) {
        const clean = specifier.replace(/\/+$/, "");
        return `${clean}/${idx[1]}`;
      }
    }
    return specifier;
  };

  const rewriteEsmImports = (outFileName, text) => {
    const relFromDaemonSrc = path.relative(daemonSrcRoot, outFileName);
    const sourceFileDir = path.dirname(
      path.join(root, "src", relFromDaemonSrc),
    );
    const outFileDir = path.dirname(outFileName);

    const resolveSpecifier = (specifier) => {
      if (specifier.startsWith("@/")) {
        const relToSrc = specifier.slice(2);
        const targetAbsInSrc = path.join(root, "src", relToSrc);
        const resolvedInSrc = resolveEsmRelative(
          path.dirname(targetAbsInSrc),
          `./${path.basename(targetAbsInSrc)}`,
        );
        const finalAbsInOut = path.join(
          daemonSrcRoot,
          path.dirname(relToSrc),
          resolvedInSrc,
        );
        let rel = path
          .relative(outFileDir, finalAbsInOut)
          .replaceAll("\\", "/");
        if (!rel.startsWith(".")) rel = `./${rel}`;
        return rel;
      }
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        return resolveEsmRelative(sourceFileDir, specifier);
      }
      return specifier;
    };

    const sf = ts.createSourceFile(
      outFileName,
      text,
      ts.ScriptTarget.ESNext,
      true,
      ts.ScriptKind.JS,
    );
    const replacements = [];
    let jsonIdx = 0;

    const visit = (node) => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const rawSpec = node.moduleSpecifier.text;
        const resolvedSpec = resolveSpecifier(rawSpec);
        if (resolvedSpec.endsWith(".json")) {
          const clause = node.importClause;
          if (
            clause?.namedBindings &&
            ts.isNamedImports(clause.namedBindings)
          ) {
            const tempId = `__tpJson${jsonIdx++}`;
            const names = clause.namedBindings.elements
              .map((el) =>
                el.propertyName
                  ? `${el.propertyName.text}: ${el.name.text}`
                  : el.name.text,
              )
              .join(", ");
            const defaultPart = clause.name
              ? `const ${clause.name.text} = ${tempId};\n`
              : "";
            replacements.push({
              start: node.getStart(sf),
              end: node.getEnd(),
              text: `import ${tempId} from ${JSON.stringify(resolvedSpec)} with { type: "json" };\n${defaultPart}const { ${names} } = ${tempId};`,
            });
            return;
          }
          if (clause?.name && !node.attributes) {
            replacements.push({
              start: node.getStart(sf),
              end: node.getEnd(),
              text: `import ${clause.name.text} from ${JSON.stringify(resolvedSpec)} with { type: "json" };`,
            });
            return;
          }
        }
        if (resolvedSpec !== rawSpec) {
          replacements.push({
            start: node.moduleSpecifier.getStart(sf),
            end: node.moduleSpecifier.getEnd(),
            text: JSON.stringify(resolvedSpec),
          });
        }
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const rawSpec = node.moduleSpecifier.text;
        const resolvedSpec = resolveSpecifier(rawSpec);
        if (resolvedSpec !== rawSpec) {
          replacements.push({
            start: node.moduleSpecifier.getStart(sf),
            end: node.moduleSpecifier.getEnd(),
            text: JSON.stringify(resolvedSpec),
          });
        }
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const arg = node.arguments[0];
        const rawSpec = arg.text;
        const resolvedSpec = resolveSpecifier(rawSpec);
        if (resolvedSpec !== rawSpec) {
          replacements.push({
            start: arg.getStart(sf),
            end: arg.getEnd(),
            text: JSON.stringify(resolvedSpec),
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    if (replacements.length === 0) return text;
    replacements.sort((a, b) => b.start - a.start);
    let out = text;
    for (const r of replacements) {
      out = out.slice(0, r.start) + r.text + out.slice(r.end);
    }
    return out;
  };

  const pendingWrites = [];
  const emitResult = program.emit(undefined, (fileName, text) => {
    const resolved = path.resolve(fileName);
    if (!resolved.startsWith(`${daemonSrcRoot}${path.sep}`)) return;
    if (!resolved.endsWith(".js")) return;
    const rewritten = rewriteEsmImports(resolved, text);
    pendingWrites.push(
      mkdir(path.dirname(resolved), { recursive: true }).then(() =>
        writeFile(resolved, rewritten, "utf8"),
      ),
    );
  });

  await Promise.all(pendingWrites);

  const serverOnlyDir = path.join(daemonRoot, "node_modules", "server-only");
  await mkdir(serverOnlyDir, { recursive: true });
  await writeFile(
    path.join(serverOnlyDir, "package.json"),
    JSON.stringify({
      name: "server-only",
      version: "0.0.1",
      type: "module",
      main: "index.js",
      exports: { ".": "./index.js" },
    }),
    "utf8",
  );
  await writeFile(path.join(serverOnlyDir, "index.js"), "export {};\n", "utf8");

  const rootPkg = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8"),
  );
  await writeFile(
    path.join(daemonRoot, "package.json"),
    JSON.stringify({
      name: rootPkg.name,
      version: rootPkg.version,
      private: true,
      type: "module",
    }),
    "utf8",
  );
  await symlink(
    path.join("..", "..", "..", "scripts"),
    path.join(daemonRoot, "scripts"),
    "dir",
  );
  await symlink(
    path.join("..", "..", "..", "packages"),
    path.join(daemonRoot, "packages"),
    "dir",
  );

  const fatalDiagnostics = emitResult.diagnostics.filter(
    (d) =>
      d.category === ts.DiagnosticCategory.Error &&
      d.file &&
      path.resolve(d.file.fileName).startsWith(path.join(root, "src")),
  );
  if (fatalDiagnostics.length > 0) {
    const preview = ts.formatDiagnostics(fatalDiagnostics.slice(0, 5), {
      getCurrentDirectory: () => root,
      getCanonicalFileName: (f) => f,
      getNewLine: () => "\n",
    });
    console.warn(`[assemble-runtime] daemon tsc diagnostics:\n${preview}`);
  }
}

await assertPath(
  standaloneRoot,
  "Next standalone output; run `pnpm build` first",
);
if (
  !(await pathExists(
    path.join(migratorSource, "node_modules", ".bin", "prisma"),
  ))
) {
  await run("pnpm", [
    "--config.auto-install-peers=false",
    "--dir",
    "runtime/migrator",
    "install",
    "--prod",
    "--frozen-lockfile",
  ]);
}
await rm(outputRoot, { recursive: true, force: true });
await mkdir(path.dirname(outputRoot), { recursive: true });
await cp(standaloneRoot, outputRoot, {
  recursive: true,
  dereference: false,
  verbatimSymlinks: true,
});

await mkdir(path.join(outputRoot, ".next"), { recursive: true });
await cp(
  path.join(root, ".next", "static"),
  path.join(outputRoot, ".next", "static"),
  {
    recursive: true,
  },
);

if (await pathExists(path.join(root, "public"))) await copyEntry("public");
await mkdir(path.join(outputRoot, "public"), { recursive: true });

for (const entry of [
  "package.json",
  "next.config.ts",
  "scripts",
  "prisma",
  "prisma.config.ts",
]) {
  await copyEntry(entry);
}

const embeddedRuntimeRoot = path.join(
  outputRoot,
  "node_modules",
  ".toolplane-runtime",
);
await mkdir(embeddedRuntimeRoot, { recursive: true });
await cp(migratorSource, path.join(embeddedRuntimeRoot, "migrator"), {
  recursive: true,
  dereference: false,
  verbatimSymlinks: true,
});
await cp(
  path.join(root, "packages"),
  path.join(embeddedRuntimeRoot, "packages"),
  {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
  },
);
await cp(
  path.join(root, "messages"),
  path.join(embeddedRuntimeRoot, "messages"),
  {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
  },
);
for (const entry of ["packages", "messages"]) {
  await rm(path.join(outputRoot, entry), { recursive: true, force: true });
  await symlink(
    path.join("node_modules", ".toolplane-runtime", entry),
    path.join(outputRoot, entry),
    "dir",
  );
}
await writeLegacyEntrypointShims(outputRoot);
await compileDaemonBundle(outputRoot);
// The client entry imports this subset. Copying every SDK dependency would also
// ship its unused Express/Hono server stack and consume the release size budget.
await copyRuntimePackage(
  "@modelcontextprotocol/sdk",
  path.join(root, "node_modules"),
  path.join(outputRoot, "node_modules"),
  new Set(),
  [
    "ajv",
    "ajv-formats",
    "content-type",
    "eventsource",
    "eventsource-parser",
    "pkce-challenge",
    "zod",
    "zod-to-json-schema",
  ],
);
await copyRuntimePackage("undici");
// A2A is also imported by runtime scripts, outside Next's traced server bundle.
// Copy the complete locked package and its production dependencies, not just
// the files Next happened to trace for a particular route.
await copyRuntimePackage("@a2a-js/sdk");
// scripts/document-text.mjs reads attached documents with these.
await copyRuntimePackage("unpdf");
await copyRuntimePackage("word-extractor");
const streamdownNodeModules = enclosingNodeModules(
  await realpath(path.join(root, "node_modules", "@streamdown", "code")),
);
const shikiSource = await realpath(path.join(streamdownNodeModules, "shiki"));
const shikiNodeModules = enclosingNodeModules(shikiSource);
const shikiRuntimeRoot = path.join(
  outputRoot,
  path.relative(root, shikiSource),
);
await copyRuntimePackage(
  "shiki",
  shikiNodeModules,
  path.join(outputRoot, path.relative(root, shikiNodeModules)),
);
// Streamdown supplies Shiki's JavaScript regex engine; type/docs/source-map and
// Oniguruma-only assets are not runtime inputs and would exceed the release budget.
await pruneShikiRuntime(shikiRuntimeRoot);
const shikiRuntimeAlias = (
  await readdir(path.join(outputRoot, ".next", "node_modules"))
).find((entry) => entry.startsWith("shiki-"));
if (!shikiRuntimeAlias)
  throw new Error("Next standalone Shiki runtime alias is missing");
const requireFromRuntime = createRequire(
  path.join(outputRoot, ".next", "server", "runtime-check.cjs"),
);
const shikiRuntime = await import(
  pathToFileURL(requireFromRuntime.resolve(shikiRuntimeAlias)).href
);
await Promise.all([
  shikiRuntime.bundledLanguages.typescript(),
  shikiRuntime.bundledThemes["github-light"](),
  shikiRuntime.bundledThemes["github-dark"](),
]);
const remoteMcpSdkRoot = path.join(
  outputRoot,
  "node_modules/@modelcontextprotocol/sdk/dist/esm",
);
await Promise.all(
  [
    "client/index.js",
    "client/sse.js",
    "client/streamableHttp.js",
    "types.js",
  ].map(
    (entry) => import(pathToFileURL(path.join(remoteMcpSdkRoot, entry)).href),
  ),
);
const a2aSdkRoot = path.join(outputRoot, "node_modules/@a2a-js/sdk/dist");
await Promise.all(
  ["index.js", "client/index.js", "server/index.js", "errors/index.js"].map(
    (entry) => import(pathToFileURL(path.join(a2aSdkRoot, entry)).href),
  ),
);
await pruneNodePty(outputRoot);

await writeFile(
  path.join(outputRoot, ".toolplane-version"),
  `${process.env.TOOLPLANE_VERSION || "dev"}\n`,
);

await copyEntry("scripts/ssh-sandbox-adapter.mjs");
await copyEntry("scripts/sandbox-tool-catalog.mjs");
await copyEntry("scripts/ssh-sandbox-worker.py");

for (const [entry, description] of [
  ["server.js", "standalone server"],
  [".next/server", "standalone server bundle"],
  [".next/static", "client static assets"],
  ["messages", "internationalization messages"],
  ["public", "public assets directory"],
  ["node_modules/node-pty", "sandbox PTY runtime"],
  [
    "node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js",
    "remote MCP client runtime",
  ],
  ["node_modules/@a2a-js/sdk/dist/index.js", "A2A protocol runtime"],
  ["node_modules/@a2a-js/sdk/dist/client/index.js", "A2A client runtime"],
  ["node_modules/@a2a-js/sdk/dist/server/index.js", "A2A server runtime"],
  ["node_modules/@a2a-js/sdk/dist/errors/index.js", "A2A error runtime"],
  ["node_modules/undici/index.js", "remote MCP HTTP runtime"],
  ["node_modules/ws", "connector WebSocket runtime"],
  ["node_modules/.bin/prisma", "legacy entrypoint Prisma shim"],
  ["node_modules/.bin/next", "legacy entrypoint Next shim"],
  [
    "node_modules/.toolplane-runtime/server.cjs",
    "embedded standalone launcher",
  ],
  [
    "node_modules/.toolplane-runtime/daemon/src/lib/runtime/daemon-entry.js",
    "compiled runtime daemon entrypoint",
  ],
  ["scripts/start-runtime-daemon.mjs", "runtime daemon startup script"],
  [
    "node_modules/.toolplane-runtime/migrator/node_modules/.bin/prisma",
    "Prisma migration CLI",
  ],
  [
    "node_modules/.toolplane-runtime/migrator/prisma.config.mjs",
    "runtime Prisma configuration",
  ],
  [
    "node_modules/.toolplane-runtime/packages/connector/bin/runtime.mjs",
    "embedded connector runtime",
  ],
  [
    "node_modules/.toolplane-runtime/messages/en.json",
    "embedded English messages",
  ],
  [
    "node_modules/.toolplane-runtime/messages/zh.json",
    "embedded Chinese messages",
  ],
  ["scripts/mcp-server.mjs", "built-in MCP runtime"],
  ["scripts/mcp-common-watchdog.mjs", "MCP dual-clock watchdog"],
  ["scripts/mcp-stdio-bridge.mjs", "stdio MCP runtime"],
  ["scripts/mcp-session-http.mjs", "MCP session HTTP transport"],
  ["scripts/mcp-http-bridge.mjs", "remote MCP runtime"],
  ["scripts/document-text.mjs", "attached document reader"],
  ["scripts/sandbox-mcp-server.mjs", "sandbox MCP runtime"],
  ["scripts/sandbox-environment.sh", "sandbox package list replay"],
  ["scripts/ssh-sandbox-adapter.mjs", "SSH sandbox OpenSSH adapter"],
  ["scripts/ssh-sandbox-worker.py", "SSH sandbox remote worker"],
  ["scripts/pi-sdk-ui.mjs", "native Pi extension UI transport"],
  ["packages/connector/bin/runtime.mjs", "connector package runtime"],
  ["prisma/schema.prisma", "Prisma schema"],
]) {
  await assertPath(path.join(outputRoot, entry), description);
}

// Prisma lazily downloads its native schema engine on first CLI use. Materialize
// it now so the Docker image and release archive contain the same complete,
// validated migrator and the size budget includes that required binary.
const migratorMetadata = await pruneMigrationMetadata(
  path.join(embeddedRuntimeRoot, "migrator", "node_modules"),
);
console.log(
  `Removed ${migratorMetadata.files} migration metadata files (${(migratorMetadata.bytes / 1024 / 1024).toFixed(1)} MiB)`,
);
const migratorDevAssets = await pruneMigratorDevAssets(
  path.join(embeddedRuntimeRoot, "migrator", "node_modules"),
);
console.log(
  `Removed ${migratorDevAssets.files} unused migrator dev asset entries (${(migratorDevAssets.bytes / 1024 / 1024).toFixed(1)} MiB)`,
);
await run(
  path.join(outputRoot, "node_modules", ".bin", "prisma"),
  ["validate"],
  {
    CHECKPOINT_DISABLE: "1",
  },
);
await run(
  path.join(outputRoot, "node_modules", ".bin", "prisma"),
  ["migrate", "deploy", "--help"],
  {
    CHECKPOINT_DISABLE: "1",
  },
);

const runtimeBytes = await directorySize(outputRoot);
const runtimeMiB = runtimeBytes / 1024 / 1024;
if (!Number.isFinite(maxRuntimeMiB) || maxRuntimeMiB <= 0) {
  throw new Error(
    `Invalid TOOLPLANE_RUNTIME_MAX_MIB: ${process.env.TOOLPLANE_RUNTIME_MAX_MIB}`,
  );
}
if (runtimeMiB > maxRuntimeMiB) {
  throw new Error(
    `Runtime is ${runtimeMiB.toFixed(1)} MiB, above the ${maxRuntimeMiB.toFixed(1)} MiB budget`,
  );
}

console.log(
  `Assembled runtime at ${path.relative(root, outputRoot)} (${runtimeMiB.toFixed(1)} MiB)`,
);
