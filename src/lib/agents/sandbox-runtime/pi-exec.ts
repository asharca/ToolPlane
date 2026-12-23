import "server-only";
import { serializeSandboxStep } from "../sandbox-execution-gate";
import { createHash, randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { db } from "@/lib/db";
import {
  AgentRevisionConfigSchema,
  type AgentRevisionConfig,
} from "../revision-types";
import { resolveModelContext } from "../model";
import { resolveOptionalRoutingModel } from "../turn-model";
import { runtimeModelProxyBase } from "../runtime-access";
import type { ContextUsageSnapshot } from "@/lib/context-usage";
import { preparePiRuntime } from "../pi-runtime";
import { PI_SDK_VERSION } from "../pi-version";
import {
  AgentMessageQueueError,
  registerAgentMessageQueue,
  type QueueResult,
} from "../execution/message-queue";
import {
  type RunSandboxAgentTurnOptions,
  type SandboxRuntimeActivity,
  type SandboxRuntimeMcpServer,
  resolveSandboxMcpToolOrigin,
  displayValue,
  buildPiModelsConfig,
  piModelInput,
  sandboxRuntimeStateRoot,
  sandboxAgentHomeEnvironment,
  buildSandboxTranscript,
  waitForSandboxRuntimeInstall,
  PI_SDK_RUNTIME,
  SANDBOX_TURN_PREPARER,
} from "../sandbox-runtime";
import { sandboxContainerName } from "@/lib/sandboxes/runtime";
import {
  redact,
  type DockerExecOptions,
  runTrackedDockerExec,
  PACKAGE_INSTALL_TIMEOUT_MS,
  SANDBOX_NODE_FLAG,
} from "./docker-exec";
import {
  type SandboxTurnPreparation,
  prepareSandboxTurn,
} from "./materialization";

const brokerSourcePath = `${process.cwd()}/scripts/native-runtime-session.mjs`;
let cachedBrokerSource:
  | { content: string; digest: string; mtimeMs?: number }
  | undefined;

async function readBrokerSource() {
  const mtimeMs =
    process.env.NODE_ENV === "development"
      ? (await stat(brokerSourcePath)).mtimeMs
      : undefined;
  if (cachedBrokerSource && cachedBrokerSource.mtimeMs === mtimeMs)
    return cachedBrokerSource;
  const content = await readFile(brokerSourcePath, "utf8");
  cachedBrokerSource = {
    content,
    digest: createHash("sha256").update(content).digest("hex"),
    mtimeMs,
  };
  return cachedBrokerSource;
}

const brokerPath = (stateRoot: string) =>
  `${stateRoot}/host/native-runtime-session.mjs`;

export const piSessionStatePath = (
  stateRoot: string,
  runtimeSessionId: string,
) => `${stateRoot}/sessions/${runtimeSessionId}.json`;

/** Standby and turn launches share it, so a preloaded SDK sees the turn's environment. */
export function piSessionEnvironment(
  stateRoot: string,
): Record<string, string> {
  return {
    PI_OFFLINE: "1",
    PI_TELEMETRY: "0",
    NO_COLOR: "1",
    ...sandboxAgentHomeEnvironment(),
    PI_CODING_AGENT_DIR: stateRoot,
  };
}

/**
 * Starts a new session's resident broker with the pinned SDK already imported,
 * so the first turn skips the import. The first turn's own job still decides
 * the host, its configuration and credentials.
 */
export async function prewarmNativeSession(input: {
  agentId: string;
  sandboxId: string;
  workspaceRoot: string;
  workingDirectory: string;
  runtimeSessionId: string;
}) {
  const container = sandboxContainerName(input.sandboxId);
  const stateRoot = sandboxRuntimeStateRoot(
    "pi-sdk",
    input.agentId,
    input.workspaceRoot,
  );
  const broker = await readBrokerSource();
  // Turn materialization rewrites the same broker file under this step.
  await serializeSandboxStep(`runtime:${container}`, async () => {
    await runTrackedDockerExec({
      container,
      workdir: "/workspace",
      executable: "node",
      args: ["-e", SANDBOX_TURN_PREPARER],
      stdin: JSON.stringify({
        directories: [input.workspaceRoot, input.workingDirectory],
        files: [{ path: brokerPath(stateRoot), content: broker.content }],
      }),
      timeoutMs: 30_000,
    });
    await runTrackedDockerExec({
      container,
      workdir: input.workingDirectory,
      executable: "node",
      args: [SANDBOX_NODE_FLAG, brokerPath(stateRoot), "-", "standby"],
      stdin: JSON.stringify({
        kind: "pi-sdk",
        statePath: piSessionStatePath(stateRoot, input.runtimeSessionId),
        cwd: input.workingDirectory,
        broker: broker.digest,
        packageRoot: PI_SDK_RUNTIME.directory,
      }),
      env: piSessionEnvironment(stateRoot),
      timeoutMs: 30_000,
    });
  });
}

export async function reportContextUsage(
  options: RunSandboxAgentTurnOptions,
  usedTokens: number,
  estimated: boolean,
  breakdown?: ContextUsageSnapshot["breakdown"],
) {
  if (
    !Number.isFinite(usedTokens) ||
    usedTokens <= 0 ||
    !options.onContextUsage
  )
    return;
  await options.onContextUsage({
    usedTokens: Math.round(usedTokens),
    maxTokens: options.contextWindow,
    modelName: options.modelId,
    estimated: estimated || options.contextWindowEstimated === true,
    ...(breakdown ? { breakdown } : {}),
  });
}

export async function reportActivities(
  options: RunSandboxAgentTurnOptions,
  activities: readonly SandboxRuntimeActivity[],
  mcpServers: readonly SandboxRuntimeMcpServer[] = [],
  secrets: readonly string[] = [options.runtimeAccessToken],
) {
  if (!options.onActivity) return;
  for (const activity of activities) {
    const origin =
      activity.type === "tool"
        ? resolveSandboxMcpToolOrigin(activity.toolName, mcpServers)
        : null;
    const enriched = {
      ...activity,
      ...(activity.deploymentId || !origin?.deploymentId
        ? {}
        : { deploymentId: origin.deploymentId }),
      ...(activity.originalToolName || !origin?.originalToolName
        ? {}
        : { originalToolName: origin.originalToolName }),
    };
    await options.onActivity({
      ...enriched,
      ...(enriched.delta ? { delta: redact(enriched.delta, secrets) } : {}),
      ...(enriched.toolName
        ? { toolName: redact(enriched.toolName, secrets) }
        : {}),
      ...(enriched.deploymentId
        ? {
            deploymentId: redact(enriched.deploymentId, secrets),
          }
        : {}),
      ...(enriched.originalToolName
        ? {
            originalToolName: redact(enriched.originalToolName, secrets),
          }
        : {}),
      ...(enriched.patch === undefined
        ? {}
        : (() => {
            const patch = redact(enriched.patch, secrets);
            const bytes = Buffer.from(patch);
            return {
              patch:
                bytes.length > 65_536
                  ? new TextDecoder().decode(bytes.subarray(0, 65_536), {
                      stream: true,
                    })
                  : patch,
              truncated: enriched.truncated === true || bytes.length > 65_536,
            };
          })()),
      ...(enriched.input === undefined
        ? {}
        : {
            input: redact(displayValue(enriched.input), secrets),
          }),
      ...(enriched.output === undefined
        ? {}
        : {
            output: redact(displayValue(enriched.output), secrets),
          }),
    });
  }
}

export async function resolveTurnRoutingModels(
  options: Pick<
    RunSandboxAgentTurnOptions,
    "workspaceId" | "agentId" | "conversationId"
  >,
  routing: Pick<AgentRevisionConfig, "fallbackModels" | "roleModels"> | null,
) {
  const descriptor = async (
    target: { providerId: string; model: string },
    role: "fallback" | "compaction",
  ) => {
    const selected = await resolveOptionalRoutingModel(
      options.workspaceId,
      target,
      "pi-sdk",
      {
        role,
        agentId: options.agentId,
        conversationId: options.conversationId,
      },
    );
    if (!selected) return null;
    const input = await piModelInput(selected.provider.id, selected.model);
    const routingContext = resolveModelContext(
      selected.provider,
      selected.model,
    );
    const definition = JSON.parse(
      buildPiModelsConfig({
        provider: selected.provider,
        modelId: selected.model,
        modelProxyBase: runtimeModelProxyBase(selected.provider.id),
        input,
        contextWindow: routingContext.maxTokens,
        maxOutputTokens: routingContext.maxOutputTokens,
      }),
    ).providers.toolplane;
    return {
      ...definition.models[0],
      provider: `toolplane-${selected.provider.id}`,
      api: definition.api,
      baseUrl: definition.baseUrl,
      toolplaneProviderId: selected.provider.id,
    };
  };
  const [rawFallbackModels, compactionModel] = await Promise.all([
    Promise.all(
      (routing?.fallbackModels ?? []).map((target) =>
        descriptor(target, "fallback"),
      ),
    ),
    routing?.roleModels?.compaction
      ? descriptor(routing.roleModels.compaction, "compaction")
      : Promise.resolve(null),
  ]);
  return {
    fallbackModels: rawFallbackModels.filter(
      (model): model is NonNullable<typeof model> => model !== null,
    ),
    compactionModel: compactionModel ?? undefined,
  };
}

export async function runNativeSessionExec(
  options: RunSandboxAgentTurnOptions,
  exec: DockerExecOptions,
  workspaceRoot: string,
  sdk: {
    configPath: string;
    packageSetChecksum: string;
    mcpConfig: unknown;
    hostSourceChecksum: string;
    model: unknown;
    advisor?: unknown;
    revisionConfig?: AgentRevisionConfig;
    pluginEnv?: {
      env: Record<string, string>;
      unsetKeys: string[];
      sandboxRedactTokens: string[];
      signature: string;
    };
  },
  preparation: SandboxTurnPreparation,
) {
  if (!options.runtimeSessionId) throw new Error("PI_SDK_SESSION_MISSING");
  const id = randomUUID();
  const stateRoot = sandboxRuntimeStateRoot(
    "pi-sdk",
    options.agentId,
    workspaceRoot,
  );
  const driverPath = brokerPath(stateRoot);
  let unregisterQueue: (() => void) | undefined;
  try {
    const broker = await readBrokerSource();
    const resolveRouting = async (): Promise<AgentRevisionConfig | null> => {
      if (sdk.revisionConfig) return sdk.revisionConfig;
      if (!options.agentRevisionId) return null;
      const revision = await db.agentRevision.findFirst({
        where: {
          id: options.agentRevisionId,
          agentId: options.agentId,
          agent: { workspaceId: options.workspaceId },
        },
        select: { config: true },
      });
      return revision ? AgentRevisionConfigSchema.parse(revision.config) : null;
    };
    // Live workspace setting, read for every turn; not part of the revision.
    const [retrySetting, routing] = await Promise.all([
      db.workspace.findUnique({
        where: { id: options.workspaceId },
        select: { modelRetryAttempts: true },
      }),
      resolveRouting(),
    ]);
    const { fallbackModels, compactionModel } = await resolveTurnRoutingModels(
      options,
      routing,
    );
    const job = {
      runId: id,
      kind: "pi-sdk",
      binary: exec.executable,
      args: exec.args,
      cwd: exec.workdir,
      statePath: piSessionStatePath(stateRoot, options.runtimeSessionId),
      // A standby broker adopts only a turn from its own broker source.
      broker: broker.digest,
      packageRoot: PI_SDK_RUNTIME.directory,
      signature: createHash("sha256")
        .update(
          JSON.stringify({
            binary: exec.executable,
            args: exec.args,
            sdkVersion: PI_SDK_VERSION,
            // Reload resident hosts when the trusted adapter or path contract changes.
            hostProtocol: "session-workspaces-v1",
            hostSourceChecksum: sdk.hostSourceChecksum,
            brokerSourceChecksum: broker.digest,
            packageSetChecksum: sdk.packageSetChecksum,
            agentRevisionId: options.agentRevisionId,
            optionalBuiltinTools: options.optionalBuiltinTools ?? [],
            nativeSubagentPolicy: options.nativeSubagentPolicy,
            nativeUi: Boolean(options.nativeUiUrl),
            toolDiscoveryMode: options.toolDiscoveryMode ?? "eager",
            workdir: exec.workdir,
            system: options.systemPrompt,
            skills: options.skills,
            streamRules: options.streamRules,
            governanceRules:
              routing?.runtimeKind === "pi-sdk"
                ? routing.governanceRules
                : undefined,
            pluginEnvSignature: sdk.pluginEnv?.signature ?? "",
          }),
        )
        .digest("hex"),
      command: options.command,
      navigateBeforeEntryId: options.navigateBeforeEntryId,
      navigateToEntryId: options.navigateToEntryId,
      message: buildSandboxTranscript(
        options.messages.slice(-1),
        options.conversationId || options.a2aContextId
          ? workspaceRoot
          : undefined,
      ),
      context: {
        runtimeToken: options.runtimeAccessToken,
        pluginEnv: sdk.pluginEnv?.env ?? {},
        unsetPluginEnvKeys: sdk.pluginEnv?.unsetKeys ?? [],
        redactTokens: sdk.pluginEnv?.sandboxRedactTokens ?? [],
        uiUrl: options.nativeUiUrl,
        toolApprovalBridge: Boolean(
          options.nativeUiUrl?.includes("/agent-runtime/tasks/"),
        ),
        mcpConfig: sdk.mcpConfig,
        model: sdk.model,
        advisor: sdk.advisor,
        fallbackModels,
        roleModels: compactionModel
          ? { compaction: compactionModel }
          : undefined,
        reasoningEffort: options.reasoningEffort,
        modelRetries: retrySetting?.modelRetryAttempts ?? 0,
      },
    };
    preparation.files.push({ path: driverPath, content: broker.content });
    // Serialize any installer left running by an interrupted turn.
    const prepared = serializeSandboxStep(
      `runtime:${exec.container}`,
      async () => {
        const ready = await prepareSandboxTurn(
          exec.container,
          workspaceRoot,
          exec.workdir,
          preparation,
          options.signal,
        );
        if (ready) return;
        const artifact = await waitForSandboxRuntimeInstall(
          preparePiRuntime(),
          options.signal,
        );
        if (preparation.runtime.kind !== "pi-sdk")
          throw new Error("PI_SDK_VERSION_MISMATCH");
        await runTrackedDockerExec({
          container: exec.container,
          workdir: "/workspace",
          executable: "node",
          args: [
            preparation.runtime.installerPath,
            JSON.stringify({
              directory: PI_SDK_RUNTIME.directory,
              sha256: artifact.sha256,
            }),
          ],
          stdinFile: artifact.path,
          signal: options.signal,
          timeoutMs: PACKAGE_INSTALL_TIMEOUT_MS,
        });
      },
    );
    await waitForSandboxRuntimeInstall(prepared, options.signal);
    const queueControl = options.messageQueue;
    if (queueControl) {
      let pending = Promise.resolve();
      const accepted = new Map<string, QueueResult>();
      const dispatchSocketControl = (
        controlPayload: Record<string, unknown>,
        receiptKey?: string,
        clearReceipts = false,
      ) => {
        const operation = pending.then(async () => {
          await queueControl.authorize();
          const receipt = receiptKey ? accepted.get(receiptKey) : undefined;
          if (receipt) return receipt;
          const output = await runTrackedDockerExec({
            container: exec.container,
            workdir: exec.workdir,
            executable: "node",
            args: [
              SANDBOX_NODE_FLAG,
              "-e",
              `
              const {createConnection} = require('node:net');
              const {createHash} = require('node:crypto');
              const job = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
              const path = '/tmp/toolplane-runtime-' + createHash('sha256').update(job.statePath).digest('hex').slice(0,32) + '.sock';
              const socket = createConnection(path);
              let connected = false;
              socket.on('connect', () => { connected = true; socket.write(JSON.stringify(job) + '\\n'); });
              socket.on('data', chunk => process.stdout.write(chunk));
              socket.on('error', () => {
                const code = connected ? 'PI_SDK_RUNTIME_FAILED' : 'PI_SDK_QUEUE_NOT_RUNNING';
                process.stdout.write(JSON.stringify({success:false,error:{code}}) + '\\n');
              });
            `,
            ],
            stdin: JSON.stringify({
              kind: job.kind,
              signature: job.signature,
              statePath: job.statePath,
              cwd: job.cwd,
              runId: id,
              control: controlPayload,
            }),
            timeoutMs: 15_000,
            maxStdoutBytes: 4 * 1024 * 1024,
            signal: options.signal,
          }).catch(() => {
            throw new AgentMessageQueueError("AGENT_QUEUE_FAILED", 502);
          });
          const response = JSON.parse(output.trim());
          if (!response.success)
            throw new AgentMessageQueueError(
              response.error?.code === "PI_SDK_QUEUE_INVALID"
                ? "AGENT_QUEUE_INVALID"
                : response.error?.code === "PI_SDK_QUEUE_FULL"
                  ? "AGENT_QUEUE_FULL"
                  : response.error?.code === "PI_SDK_QUEUE_NOT_RUNNING"
                    ? "AGENT_QUEUE_NOT_RUNNING"
                    : "AGENT_QUEUE_FAILED",
              response.error?.code === "PI_SDK_QUEUE_INVALID"
                ? 400
                : response.error?.code === "PI_SDK_QUEUE_FULL"
                  ? 429
                  : response.error?.code === "PI_SDK_QUEUE_NOT_RUNNING"
                    ? 409
                    : 502,
            );
          const result = response.result as QueueResult;
          if (receiptKey) accepted.set(receiptKey, result);
          else if (clearReceipts) accepted.clear();
          return result;
        });
        pending = operation.then(
          () => {},
          () => {},
        );
        return operation;
      };
      unregisterQueue = registerAgentMessageQueue({
        ...queueControl,
        send: (message) =>
          dispatchSocketControl(
            message
              ? {
                  type: message.mode,
                  message: message.text,
                  messageId: message.id,
                  deduplicate: message.deduplicate,
                }
              : { type: "clear_queue" },
            message?.deduplicate ? message.id : undefined,
            !message,
          ),
        mutate: (mutation) =>
          dispatchSocketControl(
            mutation.action === "remove"
              ? { type: "remove_queued", targetId: mutation.targetId }
              : mutation.action === "edit"
                ? {
                    type: "edit_queued",
                    targetId: mutation.targetId,
                    message: mutation.text,
                  }
                : { type: "promote_queued", targetId: mutation.targetId },
          ),
      });
    }
    return await runTrackedDockerExec({
      ...exec,
      executable: "node",
      args: [SANDBOX_NODE_FLAG, driverPath, "-"],
      stdin: JSON.stringify(job),
    });
  } finally {
    unregisterQueue?.();
  }
}
