import "dotenv/config";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { hashPassword } from "@/lib/auth/password";
import { PI_SDK_VERSION } from "@/lib/agents/pi-version";
import { AgentRevisionConfigSchema } from "@/lib/agents/revision-types";
import { parseEvolutionPayload } from "@/lib/agents/evolution/schemas";
import { ChatAssistantRevisionConfigSchema } from "@/lib/chat/revision-types";
import { db } from "@/lib/db";
import { DEFAULT_SANDBOX_IMAGE } from "@/lib/sandboxes/images";

const execFileAsync = promisify(execFile);

const DEMO_EMAIL = "demo@example.com";
const DEMO_PASSWORD = "password123";
const DEMO_WORKSPACE_SLUG = "demo";

async function safeSandboxImageDigest() {
  const image =
    process.env.TOOLPLANE_SANDBOX_IMAGE?.trim() || DEFAULT_SANDBOX_IMAGE;
  if (/@sha256:[a-f0-9]{64}$/i.test(image)) {
    return image;
  }
  try {
    const { stdout } = await execFileAsync("docker", [
      "inspect",
      "--format",
      "{{index .RepoDigests 0}}",
      image,
    ]);
    const digestRef = stdout.trim();
    if (/@sha256:[a-f0-9]{64}$/i.test(digestRef)) {
      return digestRef;
    }
  } catch {
    // Restricted dev / offline environments may not have Docker or the image pulled locally.
  }
  return `${image.split("@")[0]}@sha256:${"0".repeat(64)}`;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

export function assertSafeDemoSeedEnvironment(env = process.env) {
  if (env.NODE_ENV === "production") {
    throw new Error(
      "Refusing to run demo seed when NODE_ENV=production. Demo seed creates a weak-password admin account.",
    );
  }
  const rawUrl = env.DATABASE_URL?.trim();
  if (!rawUrl) {
    throw new Error("DATABASE_URL is required before running demo seed.");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("DATABASE_URL is not a valid URL.");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      "DATABASE_URL must use the postgres:// or postgresql:// protocol.",
    );
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !LOOPBACK_HOSTS.has(host) &&
    env.TOOLPLANE_ALLOW_NONLOCAL_DEMO_SEED !== "1"
  ) {
    throw new Error(
      `Refusing to seed a weak-password admin account into non-local database host "${host}". Set TOOLPLANE_ALLOW_NONLOCAL_DEMO_SEED=1 only for an isolated disposable database.`,
    );
  }
}

async function main() {
  assertSafeDemoSeedEnvironment(process.env);
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const sandboxImageDigest = await safeSandboxImageDigest();

  const summary = await db.$transaction(async (tx) => {
    const user = await tx.user.upsert({
      where: { email: DEMO_EMAIL },
      update: {},
      create: {
        email: DEMO_EMAIL,
        name: "Demo User",
        passwordHash,
        role: "admin",
      },
    });

    const workspace = await tx.workspace.upsert({
      where: { slug: DEMO_WORKSPACE_SLUG },
      update: {},
      create: {
        slug: DEMO_WORKSPACE_SLUG,
        name: "Demo Workspace",
        ownerId: user.id,
        members: { create: { userId: user.id, role: "owner" } },
      },
    });

    const [lockedWorkspace] = await tx.$queryRaw`
      SELECT "ownerId" FROM "Workspace" WHERE "id" = ${workspace.id} FOR UPDATE`;
    if (lockedWorkspace?.ownerId !== user.id) {
      throw new Error(
        `Workspace "${DEMO_WORKSPACE_SLUG}" belongs to another account.`,
      );
    }

    const provider = await tx.modelProvider.upsert({
      where: {
        workspaceId_name: {
          workspaceId: workspace.id,
          name: "Demo OpenAI-Compatible",
        },
      },
      update: {},
      create: {
        workspaceId: workspace.id,
        name: "Demo OpenAI-Compatible",
        format: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "demo-replace-with-real-api-key",
        models: ["gpt-4o-mini"],
      },
    });

    await tx.providerModel.upsert({
      where: {
        providerId_modelId: {
          providerId: provider.id,
          modelId: "gpt-4o-mini",
        },
      },
      update: {},
      create: {
        providerId: provider.id,
        modelId: "gpt-4o-mini",
        name: "gpt-4o-mini",
        primaryType: "text",
        capabilities: [],
        inputModalities: ["text"],
        contextWindow: 128_000,
        maxOutputTokens: 16_384,
        cost: { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
        source: "seed",
      },
    });

    let assistant = await tx.chatAssistant.findFirst({
      where: { workspaceId: workspace.id, name: "Demo Assistant" },
    });
    if (!assistant) {
      assistant = await tx.chatAssistant.create({
        data: {
          workspaceId: workspace.id,
          name: "Demo Assistant",
          description:
            "Quickstart ChatAssistant for immediate Web/API testing.",
          systemPrompt:
            "You are Demo Assistant on ToolPlane. Help users explore workspace tools concisely.",
          modelProviderId: provider.id,
          model: "gpt-4o-mini",
          maxSteps: 10,
        },
      });
      await tx.chatAssistantRevision.create({
        data: {
          assistantId: assistant.id,
          version: 1,
          config: ChatAssistantRevisionConfigSchema.parse({
            schemaVersion: 1,
            systemPrompt: assistant.systemPrompt,
            modelProviderId: provider.id,
            model: "gpt-4o-mini",
            modelParameters: null,
            maxSteps: 10,
            webSearchEnabled: false,
            mcpGrants: [],
          }),
        },
      });
      assistant = await tx.chatAssistant.update({
        where: { id: assistant.id },
        data: { currentRevisionVersion: 1 },
      });
    }

    let echoMcp = await tx.deployment.findFirst({
      where: { workspaceId: workspace.id, name: "Demo Echo MCP" },
    });
    if (!echoMcp) {
      echoMcp = await tx.deployment.create({
        data: {
          workspaceId: workspace.id,
          name: "Demo Echo MCP",
          source: null,
          sourceRef: null,
          status: "stopped",
          installCfg: {},
        },
      });
    } else if (echoMcp.source === "custom") {
      echoMcp = await tx.deployment.update({
        where: { id: echoMcp.id },
        data: {
          source: null,
          sourceRef: null,
          installCfg: {},
        },
      });
    }

    let agent = await tx.agent.findUnique({
      where: {
        workspaceId_slug: { workspaceId: workspace.id, slug: "demo-pi-agent" },
      },
    });
    if (!agent) {
      agent = await tx.agent.create({
        data: {
          workspaceId: workspace.id,
          name: "Demo Pi Agent",
          slug: "demo-pi-agent",
          description: "Published Pi Agent sample for 5-minute onboarding.",
          runtimeKind: "pi-sdk",
          systemPrompt:
            "You are Demo Pi Agent. Use available tools carefully and provide clear answers.",
          providerId: provider.id,
          model: "gpt-4o-mini",
          maxSteps: 12,
          contextFiles: true,
          secretObfuscation: true,
        },
      });

      const sandboxDeployment = await tx.deployment.create({
        data: {
          workspaceId: workspace.id,
          name: "Sandbox: Demo Pi Agent Workspace",
          source: "sandbox",
          sourceRef: DEFAULT_SANDBOX_IMAGE,
          status: "stopped",
        },
      });
      const sandbox = await tx.sandbox.create({
        data: {
          workspaceId: workspace.id,
          deploymentId: sandboxDeployment.id,
          name: "Demo Pi Agent Workspace",
          slug: "demo-pi-agent-workspace",
          kind: "docker",
          image: DEFAULT_SANDBOX_IMAGE,
          network: "isolated",
          agentLinks: { create: { agentId: agent.id, isDefault: true } },
        },
      });
      await tx.deployment.update({
        where: { id: sandboxDeployment.id },
        data: {
          installCfg: {
            sandboxId: sandbox.id,
            kind: "docker",
            image: DEFAULT_SANDBOX_IMAGE,
            network: "isolated",
            volumeName: `toolplane_sandbox_${sandbox.id.replace(/[^a-zA-Z0-9_.-]/g, "_")}`,
            env: {},
            allowSudo: false,
          },
        },
      });

      const revisionConfig = AgentRevisionConfigSchema.parse({
        schemaVersion: 1,
        runtimeKind: "pi-sdk",
        systemPrompt: agent.systemPrompt,
        contextFiles: true,
        providerId: provider.id,
        model: "gpt-4o-mini",
        modelProviderIds: [provider.id],
        maxSteps: 12,
        disabledBuiltinTools: [],
        optionalBuiltinTools: [],
        sandboxTemplateId: sandbox.id,
        environment: {
          kind: "docker",
          image: sandboxImageDigest,
          network: "isolated",
          piVersion: PI_SDK_VERSION,
          initialSnapshot: null,
          credentialReferences: [],
        },
        externalSandboxes: [],
        skills: [],
        knowledgeBaseIds: [],
        packages: [],
        mcpGrants: [],
        a2a: {
          inboundEnabled: false,
          outboundEnabled: false,
          policy: { schemaVersion: 1, targets: [] },
        },
      });

      await tx.agentRevision.create({
        data: {
          agentId: agent.id,
          version: 1,
          config: revisionConfig,
        },
      });
      agent = await tx.agent.update({
        where: { id: agent.id },
        data: { currentRevisionVersion: 1 },
      });
    }

    await tx.agentEvolutionSettings.upsert({
      where: { agentId: agent.id },
      update: {},
      create: {
        agentId: agent.id,
        actorId: user.id,
        enabled: true,
        monthlyBudgetMicros: BigInt(1_000_000),
      },
    });

    const evalCase = await tx.agentEvolutionRecord.upsert({
      where: {
        agentId_kind_key: {
          agentId: agent.id,
          kind: "case",
          key: "demo:greeting-check",
        },
      },
      update: {},
      create: {
        agentId: agent.id,
        workspaceId: workspace.id,
        actorId: user.id,
        kind: "case",
        key: "demo:greeting-check",
        status: "active",
        payload: parseEvolutionPayload("case", {
          name: "Demo Greeting Regression Case",
          input: "Say hello and confirm your workspace role in one sentence.",
          expected: "hello",
          criterion: "contains",
          recordedTools: [],
          requiredTools: [],
        }),
      },
    });

    return {
      email: user.email,
      workspaceSlug: workspace.slug,
      assistantId: assistant.id,
      agentId: agent.id,
      echoMcpId: echoMcp.id,
      evalCaseId: evalCase.id,
    };
  });

  console.log("Demo workspace seeded successfully!");
  console.log(`- Workspace:   ${summary.workspaceSlug}`);
  console.log(`- Login:       ${summary.email} / ${DEMO_PASSWORD}`);
  console.log(`- Assistant:   Demo Assistant (${summary.assistantId})`);
  console.log(`- Pi Agent:    Demo Pi Agent (${summary.agentId})`);
  console.log(`- Echo MCP:    Demo Echo MCP (${summary.echoMcpId})`);
  console.log(
    `- Eval Case:   Demo Greeting Regression Case (${summary.evalCaseId})`,
  );
  console.log("\nNext steps:");
  console.log("1. Run `pnpm preflight` to verify environment readiness.");
  console.log("2. Start ToolPlane with `pnpm dev` and sign in at /app/login.");
  console.log(
    "3. Update the demo ModelProvider API key in Workspace -> Model Providers before sending real LLM turns.",
  );
  console.log(
    "4. Optional CLI check: `pnpm tp doctor --url http://127.0.0.1:3000 --workspace demo --token <your-token>`.",
  );
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main()
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    })
    .finally(() => db.$disconnect());
}
