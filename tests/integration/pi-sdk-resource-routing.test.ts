import { resolvePiSessionPackages } from "@/lib/agents/pi-session-packages";
// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { getAgentForRun } from "@/lib/agents/queries";
import { resolveAgentPiPackages } from "@/lib/agents/resolve";
import { submitAgentEntry } from "@/lib/agents/execution/entries";
import { executeLocalTask } from "@/lib/agents/execution/pi-executor";
import { claimTask } from "@/lib/a2a/store";
import { createConversation } from "@/lib/agents/conversation-mutations";
import { updateAgent } from "@/lib/agents/agent-draft-mutations";
import { publishAgentRevision } from "@/lib/agents/revisions";
import { publishFixtureAgentRevision } from "./agent-revision-fixture";
import {
  assertWorkPiPackageSnapshot,
  createWorkSession,
} from "@/lib/work/sessions";
import { marketReleaseChecksum } from "@/lib/pi-packages/artifact";
import type { PiPackageManifestV1 } from "@/lib/pi-packages/manifest";

const stamp = randomUUID();
let workspaceId = "",
  userId = "",
  providerId = "";
let sequence = 0;

function manifest(name: string, version: number): PiPackageManifestV1 {
  const arch = process.arch;
  if (arch !== "x64" && arch !== "arm64")
    throw new Error(`Unsupported native fixture architecture: ${arch}`);
  const bytes = Buffer.from(
    `export default function(pi) { pi.registerCommand("${name}-version", { handler: async () => pi.sendMessage({ customType: "version", content: "${version}", display: true }) }); }`,
  );
  return {
    schemaVersion: 1,
    kind: "pi-package",
    listing: {
      slug: name,
      name,
      summary: null,
      iconUrl: null,
      tags: [],
      author: "Fixture",
    },
    package: {
      source: {
        kind: "npm",
        requested: `npm:${name}@${version}.0.0`,
        name,
        version: `${version}.0.0`,
        integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}`,
      },
      name,
      version: `${version}.0.0`,
      root: "package",
      runtime: {
        kind: "pi-sdk",
        piVersion: "1.5.2",
        nodeMajor: 26,
        platform: "linux",
        arch,
      },
      resources: {
        extensions: ["package/index.ts"],
        skills: [],
        prompts: [],
        themes: [],
      },
      entries: [
        { type: "directory", path: "package" },
        {
          type: "file",
          path: "package/index.ts",
          contentEncoding: "base64",
          content: bytes.toString("base64"),
          executable: false,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      ],
    },
  };
}

async function fixture() {
  const slug = `resource-${++sequence}`;
  const deployment = await db.deployment.create({
    data: { workspaceId, source: "config" },
  });
  const sandbox = await db.sandbox.create({
    data: {
      workspaceId,
      deploymentId: deployment.id,
      name: slug,
      slug,
      kind: "docker",
      network: "isolated",
    },
  });
  const agent = await db.agent.create({
    data: {
      workspaceId,
      name: slug,
      slug,
      runtimeKind: "pi-sdk",
      providerId,
      model: "fixture",
      sandboxes: { create: { sandboxId: sandbox.id, isDefault: true } },
    },
  });
  const packages = [];
  for (const suffix of ["z", "a"]) {
    const name = `${slug}-${suffix}`;
    const listing = await db.marketListing.create({
      data: {
        kind: "pi-package",
        namespace: `sdk-resources-${stamp}`,
        slug: name,
        name,
        publisherWorkspaceId: workspaceId,
        status: "published",
        metadata: {},
      },
    });
    const releases = [];
    for (const version of [1, 2]) {
      const artifact = manifest(name, version);
      releases.push(
        await db.marketRelease.create({
          data: {
            listingId: listing.id,
            version,
            reviewStatus: "approved",
            manifest: artifact as Prisma.InputJsonValue,
            checksum: marketReleaseChecksum(artifact),
            releaseSummary: {},
          },
        }),
      );
    }
    const install = await db.marketInstall.create({
      data: {
        id: `${stamp}-${slug}-${suffix}`,
        listingId: listing.id,
        targetWorkspaceId: workspaceId,
        currentReleaseId: releases[0].id,
        status: "ready",
        idempotencyKey: name,
        resourceMap: { kind: "pi-package" },
      },
    });
    await db.agentPiPackage.create({
      data: {
        agentId: agent.id,
        marketInstallId: install.id,
        releaseId: releases[0].id,
      },
    });
    packages.push({ listing, install, v1: releases[0], v2: releases[1] });
  }
  await publishAgentRevision(workspaceId, agent.id, {
    expectedRevisionId: null,
    environment: {
      kind: "docker",
      image: `fixture@sha256:${"a".repeat(64)}`,
      network: "isolated",
      piVersion: "1.5.2",
      initialSnapshot: null,
      resourceLimits: { memoryBytes: 536870912, cpus: 1, pidsLimit: 128 },
      credentialReferences: [],
    },
  });
  return { agent, sandbox, packages };
}

async function enabled(agentId: string) {
  const agent = await getAgentForRun(agentId, workspaceId);
  if (!agent) throw new Error("Missing fixture Agent");
  return resolveAgentPiPackages(agent);
}

beforeAll(async () => {
  userId = (
    await db.user.create({
      data: { email: `sdk-resources-${stamp}@test.invalid`, passwordHash: "x" },
    })
  ).id;
  workspaceId = (
    await db.workspace.create({
      data: {
        ownerId: userId,
        slug: `sdk-resources-${stamp}`,
        name: "SDK resources",
      },
    })
  ).id;
  providerId = (
    await db.modelProvider.create({
      data: {
        workspaceId,
        name: "Fixture",
        format: "openai",
        baseUrl: "https://model.test.invalid",
        apiKey: "fixture-only",
        models: ["fixture"],
      },
    })
  ).id;
});
afterAll(async () => {
  if (workspaceId) {
    await db.agent.deleteMany({ where: { workspaceId } });
    await db.marketInstall.deleteMany({
      where: { targetWorkspaceId: workspaceId },
    });
    await db.marketListing.deleteMany({
      where: { publisherWorkspaceId: workspaceId },
    });
    await db.workspace.delete({ where: { id: workspaceId } });
  }
  if (userId) await db.user.delete({ where: { id: userId } });
});

describe.sequential("Pi SDK resource consumers", () => {
  it("pins sorted Work identities across workspace upgrades and requires a new Work after applying them", async () => {
    const { agent, sandbox, packages } = await fixture();
    const work = await createWorkSession({
      workspaceId,
      agentId: agent.id,
      sandboxId: sandbox.id,
      task: "Inspect the reviewed package",
    });
    if (!work) throw new Error("Work was not created");
    const original = packages
      .map(({ install, v1 }) => ({
        marketInstallId: install.id,
        releaseId: v1.id,
        checksum: v1.checksum,
      }))
      .sort((a, b) => a.marketInstallId.localeCompare(b.marketInstallId));
    expect(work.runtimeSnapshot).toMatchObject({ piPackages: original });
    expect(JSON.stringify(work.runtimeSnapshot)).not.toContain(
      "contentEncoding",
    );
    const upgraded = packages[0];
    await db.marketInstall.update({
      where: { id: upgraded.install.id },
      data: {
        currentReleaseId: upgraded.v2.id,
      },
    });
    assertWorkPiPackageSnapshot(
      "pi-sdk",
      work.runtimeSnapshot,
      await enabled(agent.id),
    );
    expect(
      (await enabled(agent.id)).map(
        ({ marketInstallId, releaseId, checksum }) => ({
          marketInstallId,
          releaseId,
          checksum,
        }),
      ),
    ).toEqual(original);

    await db.workSession.update({
      where: { id: work.id },
      data: { status: "idle" },
    });
    await updateAgent(workspaceId, agent.id, {
      name: agent.name,
      systemPrompt: null,
      providerId,
      model: "fixture",
      maxSteps: agent.maxSteps,
      piPackages: packages.map(({ install, v1 }) => ({
        marketInstallId: install.id,
        releaseId: install.id === upgraded.install.id ? upgraded.v2.id : v1.id,
      })),
    });
    await publishFixtureAgentRevision(workspaceId, agent.id);
    const current = await enabled(agent.id);
    expect(() =>
      assertWorkPiPackageSnapshot("pi-sdk", work.runtimeSnapshot, current),
    ).toThrow("PI_SDK_PACKAGE_SET_CHANGED");
    const restored = await resolvePiSessionPackages({
      workspaceId,
      agentId: agent.id,
      conversationId: work.conversationId,
    });
    assertWorkPiPackageSnapshot(
      "pi-sdk",
      work.runtimeSnapshot,
      restored.packages,
    );
    expect(
      restored.packages.map(({ marketInstallId, releaseId, checksum }) => ({
        marketInstallId,
        releaseId,
        checksum,
      })),
    ).toEqual(original);
    await db.piSessionPackageSet.update({
      where: { conversationId: work.conversationId },
      data: {
        legacy: true,
        packages: { updateMany: { where: {}, data: { resourceMap: {} } } },
      },
    });
    await expect(
      resolvePiSessionPackages({
        workspaceId,
        agentId: agent.id,
        conversationId: work.conversationId,
      }),
    ).rejects.toThrow("AGENT_REVISION_UNRESOLVED");
    const unresolved = await db.piSessionPackageSet.findUniqueOrThrow({
      where: { conversationId: work.conversationId },
      include: { packages: true },
    });
    expect(unresolved.legacy).toBe(true);
    expect(unresolved.packages.map((entry) => entry.resourceMap)).toEqual(
      packages.map(() => ({})),
    );
    const next = await createWorkSession({
      workspaceId,
      agentId: agent.id,
      task: "Use the explicitly enabled version",
    });
    expect(next?.runtimeSnapshot).toMatchObject({
      piPackages: current.map(({ marketInstallId, releaseId, checksum }) => ({
        marketInstallId,
        releaseId,
        checksum,
      })),
    });
    expect(
      (await db.workSession.findUniqueOrThrow({ where: { id: work.id } }))
        .runtimeSnapshot,
    ).toEqual(work.runtimeSnapshot);
  }, 15_000);

  it.each(["release-revoked", "listing-withdrawn", "bytes-tampered"] as const)(
    "revalidates fresh Work and pinned native session resources after %s",
    async (change) => {
      const { agent, packages } = await fixture();
      const conversation = await createConversation(workspaceId, agent.id);
      if (!conversation)
        throw new Error("Missing pinned native session fixture");
      const revisionId = conversation.agentRevisionId;
      const accepted = await submitAgentEntry(
        {
          kind: "chat",
          sourceId: conversation.id,
          workspaceId,
          agentId: agent.id,
          actorId: userId,
          messageId: randomUUID(),
          text: "Must not execute",
        },
        vi.fn(),
      );
      const task = await claimTask(accepted.row.id);
      if (!task) throw new Error("Expected a claimed native session task");
      const selected = packages[0];
      expect(
        (await enabled(agent.id)).find(
          (item) => item.marketInstallId === selected.install.id,
        )?.releaseId,
      ).toBe(selected.v1.id);
      if (change === "release-revoked")
        await db.marketRelease.update({
          where: { id: selected.v1.id },
          data: { reviewStatus: "revoked" },
        });
      if (change === "listing-withdrawn")
        await db.marketListing.update({
          where: { id: selected.listing.id },
          data: { status: "withdrawn" },
        });
      if (change === "bytes-tampered")
        await db.marketRelease.update({
          where: { id: selected.v1.id },
          data: {
            manifest: manifest(
              selected.listing.slug,
              3,
            ) as Prisma.InputJsonValue,
          },
        });
      await expect(
        createWorkSession({
          workspaceId,
          agentId: agent.id,
          task: "Must not execute",
        }),
      ).rejects.toThrow(
        change !== "bytes-tampered"
          ? "A pinned capability release is unavailable or security-revoked."
          : "PI_PACKAGE_UNAVAILABLE",
      );
      await expect(
        executeLocalTask(task, new AbortController().signal),
      ).rejects.toThrow(
        change !== "bytes-tampered"
          ? "A pinned capability release is unavailable or security-revoked."
          : "PI_PACKAGE_UNAVAILABLE",
      );
      expect(
        await db.conversation.findUniqueOrThrow({
          where: { id: conversation.id },
        }),
      ).toMatchObject({ agentRevisionId: revisionId, sandboxId: null });
      expect(
        await db.sandbox.count({
          where: {
            workspaceId,
            config: { path: ["managedBy"], equals: "agent-conversation" },
          },
        }),
      ).toBe(0);
      expect(await db.workSession.count({ where: { agentId: agent.id } })).toBe(
        0,
      );
    },
  );

  it("restores old Work packages after removing defaults while fresh package-free Work stays empty", async () => {
    const { agent } = await fixture();
    const work = await createWorkSession({
      workspaceId,
      agentId: agent.id,
      task: "Original resources",
    });
    if (!work) throw new Error("Work was not created");
    await db.workSession.update({
      where: { id: work.id },
      data: { status: "idle" },
    });
    await updateAgent(workspaceId, agent.id, {
      name: agent.name,
      systemPrompt: null,
      providerId,
      model: "fixture",
      maxSteps: agent.maxSteps,
      piPackages: [],
    });
    await publishFixtureAgentRevision(workspaceId, agent.id);
    const current = await enabled(agent.id);
    expect(() =>
      assertWorkPiPackageSnapshot("pi-sdk", work.runtimeSnapshot, current),
    ).toThrow("PI_SDK_PACKAGE_SET_CHANGED");
    const restored = await resolvePiSessionPackages({
      workspaceId,
      agentId: agent.id,
      conversationId: work.conversationId,
    });
    assertWorkPiPackageSnapshot(
      "pi-sdk",
      work.runtimeSnapshot,
      restored.packages,
    );
    expect(restored.packages.length).toBeGreaterThan(0);
    expect(() => assertWorkPiPackageSnapshot("pi-sdk", {}, current)).toThrow(
      "PI_SDK_PACKAGE_SET_CHANGED",
    );
    const next = await createWorkSession({
      workspaceId,
      agentId: agent.id,
      task: "No extensions",
    });
    expect(next?.runtimeSnapshot).toMatchObject({ piPackages: [] });
    assertWorkPiPackageSnapshot("pi-sdk", next?.runtimeSnapshot, current);
  });

  it("starts Pi without MCP servers whose grant exposes no tools", async () => {
    const { agent } = await fixture();
    const [granted, empty] = await Promise.all(
      ["granted", "empty"].map(() =>
        db.deployment.create({ data: { workspaceId, source: "config" } }),
      ),
    );
    await db.agentServer.createMany({
      data: [
        {
          agentId: agent.id,
          deploymentId: granted.id,
          allowedToolNames: ["search"],
        },
        { agentId: agent.id, deploymentId: empty.id, allowedToolNames: [] },
      ],
    });
    const base = await db.agentRevision.findUniqueOrThrow({
      where: {
        agentId_version: {
          agentId: agent.id,
          version: (
            await db.agent.findUniqueOrThrow({ where: { id: agent.id } })
          ).currentRevisionVersion,
        },
      },
    });
    const grant = (deploymentId: string, allowedToolNames: string[]) => ({
      deploymentId,
      definitionChecksum: "a".repeat(64),
      runtimeImageDigest: null,
      runtimeFilesChecksum: "b".repeat(64),
      allowedToolNames,
    });
    const revision = await db.agentRevision.create({
      data: {
        agentId: agent.id,
        version: base.version + 1,
        config: {
          ...(base.config as Prisma.JsonObject),
          mcpGrants: [grant(empty.id, []), grant(granted.id, ["search"])],
        },
      },
    });
    await db.agent.update({
      where: { id: agent.id },
      data: { currentRevisionVersion: revision.version },
    });
    const work = await createWorkSession({
      workspaceId,
      agentId: agent.id,
      task: "List MCP tools",
    });
    if (!work) throw new Error("Work was not created");
    // Session MCP rejects discovery for a tool-less grant, which would abort the
    // whole Pi session before the first model call.
    expect(
      (
        await resolvePiSessionPackages({
          workspaceId,
          agentId: agent.id,
          conversationId: work.conversationId,
        })
      ).deploymentIds,
    ).toEqual([granted.id]);
  });
});
