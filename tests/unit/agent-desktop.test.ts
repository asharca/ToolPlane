// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as SandboxRuntime from "@/lib/sandboxes/runtime";

const m = vi.hoisted(() => ({
  resolveDigest: vi.fn(),
  sandboxFindUnique: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: Object.assign(vi.fn(), {
    [Symbol.for("nodejs.util.promisify.custom")]: m.execFile,
  }),
}));
vi.mock("@/lib/sandboxes/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof SandboxRuntime>()),
  resolveDockerImageDigest: m.resolveDigest,
}));
vi.mock("@/lib/db", () => ({
  db: { sandbox: { findUnique: m.sandboxFindUnique } },
}));
vi.mock("@/lib/observability/system", () => ({ logSystemEvent: vi.fn() }));
vi.mock("@/lib/workspace/scope", () => ({
  resolveWorkspaceScope: vi.fn(),
  workspaceScopeWhere: vi.fn(),
}));
vi.mock("@/lib/agents/action-access", () => ({ isManageableAgent: vi.fn() }));
vi.mock("@/lib/agents/conversation-sandbox", () => ({
  ensureAgentConversationSandbox: vi.fn(),
}));
vi.mock("@/lib/agents/conversation-revisions", () => ({
  AgentConversationRevisionError: class extends Error {},
  upgradeAgentConversationRevision: vi.fn(),
}));
vi.mock("@/lib/agents/revisions", () => ({
  AgentRevisionError: class extends Error {},
  publishAgentRevision: vi.fn(),
  requireAgentRevision: vi.fn(),
}));

import {
  AgentDesktopError,
  environmentWithDesktop,
  sandboxImageVariant,
} from "@/lib/agents/desktop";
import {
  desktopSandboxImage,
  dockerDesktopInfo,
  isDesktopSandboxImage,
} from "@/lib/sandboxes/desktop";
import { getDefaultSandboxImage } from "@/lib/sandboxes/runtime";

const DESKTOP_DIGEST = `ghcr.io/asharca/toolplane-desktop@sha256:${"a".repeat(64)}`;
const DEFAULT_DIGEST = `ghcr.io/asharca/toolplane-sandbox@sha256:${"b".repeat(64)}`;
const LEGACY_DIGEST = `mcr.microsoft.com/devcontainers/javascript-node@sha256:${"c".repeat(64)}`;

beforeEach(() => {
  vi.resetAllMocks();
  m.resolveDigest.mockImplementation(async (image: string) =>
    image === desktopSandboxImage() ? DESKTOP_DIGEST : DEFAULT_DIGEST,
  );
});

describe("sandboxImageVariant", () => {
  it("distinguishes desktop, default, legacy-default, and custom images", () => {
    expect(
      sandboxImageVariant("ghcr.io/asharca/toolplane-desktop:latest"),
    ).toBe("desktop");
    expect(sandboxImageVariant(DESKTOP_DIGEST)).toBe("desktop");
    expect(
      sandboxImageVariant("ghcr.io/asharca/toolplane-sandbox:latest"),
    ).toBe("default");
    expect(sandboxImageVariant(DEFAULT_DIGEST)).toBe("default");
    expect(
      sandboxImageVariant(
        "mcr.microsoft.com/devcontainers/javascript-node:26-bookworm",
      ),
    ).toBe("default");
    expect(sandboxImageVariant(LEGACY_DIGEST)).toBe("default");
    expect(
      sandboxImageVariant(
        "mcr.microsoft.com/devcontainers/python:3.12-bookworm",
      ),
    ).toBe("custom");
    expect(isDesktopSandboxImage(DESKTOP_DIGEST)).toBe(true);
    expect(
      isDesktopSandboxImage("ghcr.io/asharca/toolplane-sandbox:latest"),
    ).toBe(false);
  });
});

describe("environmentWithDesktop", () => {
  const baseEnv = {
    kind: "docker" as const,
    image: LEGACY_DIGEST,
    network: "isolated" as const,
    piVersion: "1.5.2",
    initialSnapshot: null,
    credentialReferences: [],
  };

  it("upgrades legacy default images to the desktop image digest", async () => {
    const next = await environmentWithDesktop(baseEnv, true);
    expect(next.image).toBe(DESKTOP_DIGEST);
    expect(m.resolveDigest).toHaveBeenCalledWith(desktopSandboxImage());
  });

  it("switches desktop images back to the standard default sandbox digest", async () => {
    const next = await environmentWithDesktop(
      { ...baseEnv, image: DESKTOP_DIGEST },
      false,
    );
    expect(next.image).toBe(DEFAULT_DIGEST);
    expect(m.resolveDigest).toHaveBeenCalledWith(getDefaultSandboxImage());
  });

  it("rejects custom images with AGENT_DESKTOP_UNSUPPORTED", async () => {
    await expect(
      environmentWithDesktop(
        {
          ...baseEnv,
          image: `mcr.microsoft.com/devcontainers/python@sha256:${"d".repeat(64)}`,
        },
        true,
      ),
    ).rejects.toMatchObject({
      name: expect.any(String),
      code: "AGENT_DESKTOP_UNSUPPORTED",
    });
    await expect(
      environmentWithDesktop(
        {
          ...baseEnv,
          image: `mcr.microsoft.com/devcontainers/python@sha256:${"d".repeat(64)}`,
        },
        true,
      ),
    ).rejects.toBeInstanceOf(AgentDesktopError);
  });
});

describe("dockerDesktopInfo", () => {
  it("returns null when container label toolplane.desktop-disabled is 1", async () => {
    m.sandboxFindUnique.mockResolvedValue({ config: {} });
    m.execFile.mockResolvedValue({
      stdout: `${JSON.stringify({
        "io.toolplane.desktop.rfb-port": "5900",
        "toolplane.desktop-disabled": "1",
      })}|true\n`,
    });
    await expect(dockerDesktopInfo("sb-1")).resolves.toBeNull();
  });
});
