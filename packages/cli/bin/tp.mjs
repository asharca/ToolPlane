#!/usr/bin/env node
import { ToolPlaneCliError } from "../src/client.mjs";
import { runCli } from "../src/cli.mjs";

runCli().catch((error) => {
  const payload =
    error instanceof ToolPlaneCliError
      ? {
          ok: false,
          error: error.code,
          message: error.message,
          ...(error.status ? { status: error.status } : {}),
          ...(error.details !== undefined ? { details: error.details } : {}),
        }
      : {
          ok: false,
          error: "unexpected_error",
          message: error instanceof Error ? error.message : String(error),
        };
  process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exitCode = 1;
});
