// @vitest-environment node
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/observability/system", () => ({ logSystemEvent: vi.fn() }));
import { ensureRuntimeImage } from "@/lib/agents/runtime-images";

// A docker stand-in on PATH: its directory holds the daemon state.
const FAKE_DOCKER = `#!/bin/sh
state=$(dirname "$0")
if [ "$1" = image ] && [ "$2" = inspect ]; then
  if [ -f "$state/present" ]; then cat "$state/present"; exit 0; fi
  echo "Error response from daemon: No such image: $5" >&2
  exit 1
fi
if [ "$1" = pull ]; then
  echo "$3" >> "$state/pulls"
  sleep 0.3
  if [ -f "$state/unreachable" ]; then echo "registry unreachable" >&2; exit 1; fi
  cp "$state/image" "$state/present"
  exit 0
fi
exit 2
`;
const id = `sha256:${"c".repeat(64)}`;
const inspected = `${id} linux ${process.arch === "x64" ? "amd64" : process.arch}\n`;
const path = process.env.PATH;
let daemon = "";
const ref = () => `registry.invalid/toolplane:runtime-${randomUUID()}`;
const pulls = () =>
  readFile(join(daemon, "pulls"), "utf8").then(
    (text) => text.trim().split("\n").length,
    () => 0,
  );

beforeEach(async () => {
  daemon = await mkdtemp(join(tmpdir(), "toolplane-fake-docker-"));
  await writeFile(join(daemon, "docker"), FAKE_DOCKER);
  await chmod(join(daemon, "docker"), 0o755);
  process.env.PATH = `${daemon}:${path}`;
});
afterEach(async () => {
  process.env.PATH = path;
  await rm(daemon, { recursive: true, force: true });
});

describe("ensureRuntimeImage", () => {
  it("returns the local image ID without pulling", async () => {
    await writeFile(join(daemon, "present"), inspected);
    await expect(ensureRuntimeImage(ref())).resolves.toBe(id);
    expect(await pulls()).toBe(0);
  });

  it("restores a pruned image with one pull shared by concurrent callers", async () => {
    await writeFile(join(daemon, "image"), inspected);
    const image = ref();
    await expect(
      Promise.all([
        ensureRuntimeImage(image),
        ensureRuntimeImage(image),
        ensureRuntimeImage(image),
      ]),
    ).resolves.toEqual([id, id, id]);
    expect(await pulls()).toBe(1);
  });

  it("fails with the fixed code when the pull fails, then retries on next use", async () => {
    await writeFile(join(daemon, "image"), inspected);
    await writeFile(join(daemon, "unreachable"), "");
    const image = ref();
    await expect(ensureRuntimeImage(image)).rejects.toThrow(
      /^PI_RUNTIME_IMAGE_UNAVAILABLE$/,
    );
    await rm(join(daemon, "unreachable"));
    await expect(ensureRuntimeImage(image)).resolves.toBe(id);
    expect(await pulls()).toBe(2);
  });
});
