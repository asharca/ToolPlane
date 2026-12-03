// @vitest-environment node
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  copyDockerVolume,
  createDockerVolume,
  digestDockerVolume,
  dockerSandboxRuntimeUser,
  initializeDockerSessionWorkspace,
  capturePiSessionState,
  restorePiSessionState,
  removeDockerSandboxRuntimeStrict,
  removeDockerVolumeStrict,
  sandboxContainerName,
} from "@/lib/sandboxes/runtime";
import { agentSandboxWorkspaceArgs } from "@/lib/process/sandbox";

import { agentSessionWorkspaceRoot } from "@/lib/agents/session-paths";
const RUN = process.env.SANDBOX_DOCKER_SMOKE === "1";
const execFileAsync = promisify(execFile);
const suffix = `${process.pid}-${Date.now()}`;
const sourceVolume = `toolplane_test_source_${suffix}`;
const snapshotVolume = `toolplane_test_snapshot_${suffix}`;
const cloneVolume = `toolplane_test_clone_${suffix}`;
const sharedVolume = `toolplane_test_shared_${suffix}`;
const volumes = [sourceVolume, snapshotVolume, cloneVolume, sharedVolume];

async function docker(args: string[]): Promise<string> {
  const result = await execFileAsync("docker", args, { timeout: 120_000 });
  return result.stdout.trim();
}

async function alpine(volume: string, script: string): Promise<string> {
  return docker([
    "run",
    "--rm",
    "--network",
    "none",
    "--mount",
    `type=volume,src=${volume},dst=/data`,
    "alpine:3.20",
    "sh",
    "-c",
    script,
  ]);
}

(RUN ? describe : describe.skip)(
  "Docker sandbox volume lifecycle (live)",
  () => {
    beforeAll(async () => {
      await docker(["volume", "create", sourceVolume]);
      await alpine(
        sourceVolume,
        [
          "set -eu",
          "printf 'original' > '/data/file with spaces.txt'",
          "printf 'hidden' > /data/.hidden",
          "printf 'AAEC/w==' | base64 -d > /data/binary.bin",
          "printf 'locked' > /data/locked",
          "chmod 000 /data/locked",
          "ln -s 'file with spaces.txt' /data/link",
          "ln -s '/workspace/.hidden' /data/absolute-link",
          "mkdir -p /data/.toolplane/runtimes/pi-sdk/agents/retained",
          'printf \'%s\' \'{"type":"session","cwd":"/workspace"}\' > /data/.toolplane/runtimes/pi-sdk/agents/retained/session.jsonl',
        ].join("; "),
      );
    }, 120_000);

    afterAll(async () => {
      await Promise.all(
        volumes.map((volume) =>
          removeDockerVolumeStrict(volume).catch(() => undefined),
        ),
      );
    });

    it("creates, restores, and independently clones workspace data", async () => {
      await copyDockerVolume(sourceVolume, snapshotVolume);
      await alpine(
        sourceVolume,
        [
          "printf 'changed' > '/data/file with spaces.txt'",
          "rm -f /data/.hidden /data/link",
          "printf 'stale' > /data/stale",
        ].join("; "),
      );

      await copyDockerVolume(snapshotVolume, sourceVolume, { replace: true });
      expect(
        await alpine(
          sourceVolume,
          [
            "cat '/data/file with spaces.txt'",
            "printf '|'",
            "cat /data/.hidden",
            "printf '|'",
            "base64 /data/binary.bin | tr -d '\\n'",
            "printf '|'",
            "stat -c '%a' /data/locked | tr -d '\\n'",
            "printf '|'",
            "readlink /data/link | tr -d '\\n'",
            "test ! -e /data/stale",
          ].join("; "),
        ),
      ).toBe("original|hidden|AAEC/w==|0|file with spaces.txt");

      await copyDockerVolume(sourceVolume, cloneVolume);
      await alpine(
        cloneVolume,
        "printf 'clone' > '/data/file with spaces.txt'",
      );
      expect(
        await alpine(sourceVolume, "cat '/data/file with spaces.txt'"),
      ).toBe("original");
      expect(
        await alpine(cloneVolume, "cat '/data/file with spaces.txt'"),
      ).toBe("clone");
    }, 120_000);

    it("migrates complete legacy workspaces idempotently without replacing edits or source history", async () => {
      await createDockerVolume(sharedVolume);
      const first = agentSessionWorkspaceRoot(
        { conversationId: "first" },
        false,
      ).slice("/workspace/".length);
      const second = agentSessionWorkspaceRoot(
        { conversationId: "second" },
        false,
      ).slice("/workspace/".length);
      const checksum = await digestDockerVolume(sourceVolume);
      const source = {
        volumeName: sourceVolume,
        checksum,
        sourceSandboxId: "legacy",
      };
      await initializeDockerSessionWorkspace(sharedVolume, first, source);
      expect(
        await alpine(
          sharedVolume,
          `cat '/data/${first}/file with spaces.txt'; printf '|'; cat '/data/${first}/.hidden'; printf '|'; cat '/data/${first}/.toolplane/runtimes/pi-sdk/agents/retained/session.jsonl'`,
        ),
      ).toBe('original|hidden|{"type":"session","cwd":"/workspace"}');
      expect(
        await alpine(sharedVolume, `readlink '/data/${first}/absolute-link'`),
      ).toBe(`/workspace/${first}/.hidden`);
      await alpine(
        sharedVolume,
        `printf 'retained-edit' > '/data/${first}/file with spaces.txt'`,
      );
      await initializeDockerSessionWorkspace(sharedVolume, first, source);
      expect(
        await alpine(sharedVolume, `cat '/data/${first}/file with spaces.txt'`),
      ).toBe("retained-edit");
      expect(await digestDockerVolume(sourceVolume)).toBe(checksum);
      await initializeDockerSessionWorkspace(sharedVolume, second, source);
      expect(
        await alpine(
          sharedVolume,
          `cat '/data/${second}/file with spaces.txt'`,
        ),
      ).toBe("original");
      await expect(
        initializeDockerSessionWorkspace(sharedVolume, first, {
          ...source,
          checksum: "0".repeat(64),
        }),
      ).rejects.toThrow();
      expect(
        await alpine(sharedVolume, `cat '/data/${first}/file with spaces.txt'`),
      ).toBe("retained-edit");
      const failed = agentSessionWorkspaceRoot(
        { a2aContextId: "failed" },
        false,
      ).slice("/workspace/".length);
      await expect(
        initializeDockerSessionWorkspace(sharedVolume, failed, {
          ...source,
          checksum: "0".repeat(64),
        }),
      ).rejects.toThrow();
      expect(
        await alpine(
          sharedVolume,
          `test ! -e '/data/${failed}' && printf 'unpublished'`,
        ),
      ).toBe("unpublished");
      await alpine(
        sharedVolume,
        `mkdir -p /data/.toolplane/agent-home /data/shared; echo private > /data/shared/private; ln -s /workspace/shared '/data/${first}/shared'`,
      );
      const destination = `toolplane_test_session_${suffix}`;
      volumes.push(destination);
      await createDockerVolume(destination);
      await initializeDockerSessionWorkspace(destination, first, {
        volumeName: sharedVolume,
        directory: first,
      });
      expect(
        await alpine(
          destination,
          `test ! -e /data/shared && test ! -L '/data/${first}/shared' && test ! -e '/data/${second}' && test ! -e /data/.toolplane/agent-home && cat '/data/${first}/file with spaces.txt'`,
        ),
      ).toBe("retained-edit");
      const stateRoot = `/workspace/${first}/.toolplane/runtimes/pi-sdk/agents/retained`;
      const state = `${stateRoot.slice("/workspace/".length)}/sessions`;
      await alpine(
        destination,
        `mkdir -p '/data/${state}'; echo continued > '/data/${state}/saved.jsonl'`,
      );
      const checkpoint = await capturePiSessionState(destination, stateRoot);
      await removeDockerVolumeStrict(destination);
      await createDockerVolume(destination);
      await initializeDockerSessionWorkspace(destination, first);
      await restorePiSessionState(destination, stateRoot, checkpoint);
      expect(
        await alpine(
          destination,
          `test ! -e '/data/${first}/file with spaces.txt' && cat '/data/${state}/saved.jsonl'`,
        ),
      ).toBe("continued");
    }, 120_000);

    it("shares /workspace between a runsc sandbox and an isolated MCP container while masking .toolplane", async () => {
      const sandboxId = `live-mcp-share-${suffix}`;
      const sandboxContainer = sandboxContainerName(sandboxId);
      const companionContainer = `toolplane-test-companion-${suffix}`;
      const liveVolume = `toolplane_test_live_share_${suffix}`;
      volumes.push(liveVolume);
      await createDockerVolume(liveVolume);
      try {
        await docker([
          "run",
          "-d",
          "--runtime",
          "runsc",
          "--name",
          sandboxContainer,
          "--network",
          "none",
          "--workdir",
          "/workspace",
          "--security-opt",
          "no-new-privileges",
          "--cap-drop",
          "ALL",
          ...[
            "CHOWN",
            "DAC_OVERRIDE",
            "FOWNER",
            "SETGID",
            "SETUID",
            "KILL",
          ].flatMap((cap) => ["--cap-add", cap]),
          "--mount",
          `type=volume,src=${liveVolume},dst=/workspace`,
          "alpine:3.20",
          "sleep",
          "infinity",
        ]);
        await docker([
          "exec",
          sandboxContainer,
          "sh",
          "-c",
          [
            "set -eu",
            "mkdir -p /workspace/.toolplane",
            "printf 'secret-state' > /workspace/.toolplane/internal.txt",
            "printf 'hello-from-sandbox' > /workspace/from-sandbox.txt",
            "ln -s /workspace/.toolplane/internal.txt /workspace/escape",
          ].join("; "),
        ]);

        const user = await dockerSandboxRuntimeUser(sandboxId);
        const baseArgs = [
          "run",
          "--name",
          companionContainer,
          "--read-only",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--tmpfs",
          "/tmp:rw,exec,size=64m",
          "--network",
          "none",
          "alpine:3.20",
          "sh",
          "-c",
          [
            "set -eu",
            'test "$(cat /workspace/from-sandbox.txt)" = "hello-from-sandbox"',
            "printf 'hello-from-mcp' > /workspace/from-mcp.txt",
            'test -z "$(ls -A /workspace/.toolplane)"',
            "! sh -c 'echo blocked > /workspace/.toolplane/x' 2>/dev/null",
            "! cat /workspace/escape 2>/dev/null",
            'for p in /proc/[0-9]*/comm; do test "$(cat "$p" 2>/dev/null || true)" != "sleep"; done',
          ].join("; "),
        ];
        const imageIndex = baseArgs.indexOf("alpine:3.20");
        const companionArgs = agentSandboxWorkspaceArgs(
          baseArgs,
          imageIndex,
          {
            sandboxId,
            volume: liveVolume,
            user,
            workspaceRoot: "/workspace",
          },
          false,
        );

        expect(companionArgs.join(" ")).not.toContain("--network container:");
        expect(companionArgs.join(" ")).not.toContain("--pid container:");
        await docker(companionArgs);

        expect(
          await docker([
            "exec",
            sandboxContainer,
            "sh",
            "-c",
            "cat /workspace/from-mcp.txt; printf '|'; cat /workspace/.toolplane/internal.txt",
          ]),
        ).toBe("hello-from-mcp|secret-state");
      } finally {
        await docker(["rm", "-f", companionContainer]).catch(() => undefined);
        await docker(["rm", "-f", sandboxContainer]).catch(() => undefined);
      }
      await removeDockerVolumeStrict(liveVolume);
    }, 120_000);

    it("removes running labeled and legacy-named session-mcp containers before deleting the sandbox volume", async () => {
      const sandboxId = `live-mcp-cleanup-${suffix}`;
      const sandboxContainer = sandboxContainerName(sandboxId);
      const legacyContainer = `toolplane-mcp-session-mcp-${"d".repeat(64)}`;
      const labeledContainer = `toolplane-mcp-labeled-${suffix}`;
      const liveVolume = `toolplane_test_live_cleanup_${suffix}`;
      volumes.push(liveVolume);
      await createDockerVolume(liveVolume);
      try {
        await docker([
          "run",
          "-d",
          "--runtime",
          "runsc",
          "--name",
          sandboxContainer,
          "--network",
          "none",
          "--mount",
          `type=volume,src=${liveVolume},dst=/workspace`,
          "alpine:3.20",
          "sleep",
          "infinity",
        ]);
        const user = await dockerSandboxRuntimeUser(sandboxId);
        const labeledArgs = agentSandboxWorkspaceArgs(
          [
            "run",
            "-d",
            "--name",
            labeledContainer,
            "--network",
            "none",
            "alpine:3.20",
            "sleep",
            "infinity",
          ],
          4,
          {
            sandboxId,
            volume: liveVolume,
            user,
            workspaceRoot: "/workspace",
          },
          false,
        );
        await docker(labeledArgs);
        await docker([
          "run",
          "-d",
          "--name",
          legacyContainer,
          "--network",
          "none",
          "--mount",
          `type=volume,src=${liveVolume},dst=/workspace`,
          "alpine:3.20",
          "sleep",
          "infinity",
        ]);

        await removeDockerSandboxRuntimeStrict(sandboxId, liveVolume);

        const remaining = await docker([
          "ps",
          "-aq",
          "--filter",
          `volume=${liveVolume}`,
        ]);
        expect(remaining).toBe("");
      } finally {
        await docker(["rm", "-f", labeledContainer]).catch(() => undefined);
        await docker(["rm", "-f", legacyContainer]).catch(() => undefined);
        await docker(["rm", "-f", sandboxContainer]).catch(() => undefined);
      }
    }, 120_000);
  },
);
