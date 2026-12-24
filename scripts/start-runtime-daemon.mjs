#!/usr/bin/env node

import { existsSync, readFileSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, "..");

if (!process.env.TOOLPLANE_PROCESS_ROLE) {
  process.env.TOOLPLANE_PROCESS_ROLE = "runtime";
}

process.chdir(appRoot);

const compiledEntry = path.join(
  appRoot,
  "node_modules",
  ".toolplane-runtime",
  "daemon",
  "src",
  "lib",
  "runtime",
  "daemon-entry.js",
);
const sourceEntry = path.join(
  appRoot,
  "src",
  "lib",
  "runtime",
  "daemon-entry.ts",
);

function probeLocalModule(baseAbsPath) {
  for (const ext of ["", ".ts", ".tsx", ".mts", ".mjs", ".js", ".cjs"]) {
    const candidate = baseAbsPath + ext;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  for (const idx of [
    "index.ts",
    "index.tsx",
    "index.mts",
    "index.mjs",
    "index.js",
  ]) {
    const candidate = path.join(baseAbsPath, idx);
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

async function installDevTypeScriptHooks() {
  const tsModule = await import("typescript");
  const ts = tsModule.default ?? tsModule;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") {
        return {
          url: "data:text/javascript,export {};",
          shortCircuit: true,
        };
      }
      if (specifier.startsWith("@/")) {
        const found = probeLocalModule(
          path.join(appRoot, "src", specifier.slice(2)),
        );
        if (found) {
          return {
            url: pathToFileURL(found).href,
            shortCircuit: true,
          };
        }
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        context.parentURL?.startsWith("file:")
      ) {
        const parentPath = fileURLToPath(context.parentURL);
        if (!parentPath.includes(`${path.sep}node_modules${path.sep}`)) {
          const found = probeLocalModule(
            path.resolve(path.dirname(parentPath), specifier),
          );
          if (found) {
            return {
              url: pathToFileURL(found).href,
              shortCircuit: true,
            };
          }
        }
      }
      return nextResolve(specifier, context);
    },

    load(url, context, nextLoad) {
      if (
        url.startsWith("file:") &&
        !url.includes("/node_modules/") &&
        url.endsWith(".json")
      ) {
        const filePath = fileURLToPath(url);
        const raw = readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw);
        const namedExports =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? Object.keys(parsed)
                .filter((key) => key !== "default")
                .map(
                  (key, i) =>
                    `const __jsonExport${i} = data[${JSON.stringify(key)}];\nexport { __jsonExport${i} as ${JSON.stringify(key)} };`,
                )
                .join("\n")
            : "";
        return {
          format: "module",
          source: `const data = ${raw};\nexport default data;\n${namedExports}\n`,
          shortCircuit: true,
        };
      }
      if (
        url.startsWith("file:") &&
        (url.endsWith(".ts") || url.endsWith(".tsx") || url.endsWith(".mts"))
      ) {
        const filePath = fileURLToPath(url);
        const sourceText = readFileSync(filePath, "utf8");
        const { outputText } = ts.transpileModule(sourceText, {
          fileName: filePath,
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            esModuleInterop: true,
            resolveJsonModule: true,
            jsx: ts.JsxEmit.ReactJSX,
            inlineSourceMap: false,
          },
        });
        return {
          format: "module",
          source: outputText,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
}

async function loadDaemonModule() {
  if (existsSync(compiledEntry)) {
    return import(pathToFileURL(compiledEntry).href);
  }
  if (existsSync(sourceEntry)) {
    await installDevTypeScriptHooks();
    return import(pathToFileURL(sourceEntry).href);
  }
  throw new Error(
    "Could not locate ToolPlane runtime daemon entrypoint. Run `pnpm runtime:assemble` for production or run from source workspace in development.",
  );
}

const daemonMod = await loadDaemonModule();
const dryRun =
  process.argv.includes("--dry-run") ||
  process.env.TOOLPLANE_DAEMON_DRY_RUN === "1";

if (dryRun) {
  if (typeof daemonMod.startRuntimeDaemon !== "function") {
    throw new Error(
      "startRuntimeDaemon export missing from daemon entrypoint.",
    );
  }
  console.log(
    JSON.stringify({
      ok: true,
      dryRun: true,
      compiled: existsSync(compiledEntry),
      role: process.env.TOOLPLANE_PROCESS_ROLE,
    }),
  );
  process.exit(0);
}

await daemonMod.startRuntimeDaemon();

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.error(`[runtime-daemon] received ${signal}, draining...`);
  const timer = setTimeout(() => process.exit(1), 50_000);
  timer.unref?.();
  try {
    const clean = await daemonMod.stopRuntimeDaemon();
    clearTimeout(timer);
    process.exit(clean === false ? 1 : 0);
  } catch (error) {
    console.error("[runtime-daemon] shutdown error:", error);
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
