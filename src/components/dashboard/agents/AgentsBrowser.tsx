"use client";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button, ButtonLink } from "@/components/motion/button/base";
import { Input } from "@/components/motion/input";
import { FormSelect } from "@/components/ui/FormSelect";
import {
  ACP_ENGINES,
  type AcpEngine,
  acpEngineLabel,
  acpSupportsProvider,
  isAcpEngine,
} from "@/lib/agents/acp-engine";
import { CenterMorphModalClose } from "@/components/motion/center-morph-modal";
import {
  DialogHeader,
  DialogBody,
  DialogFooter,
  DialogField,
  DialogNav,
} from "@/components/dashboard/dialog";

import { useTranslations } from "next-intl";
import {
  Fragment,
  startTransition,
  useActionState,
  useId,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import {
  Bot,
  CheckCircle2,
  CircleAlert,
  Cpu,
  ChevronLeft,
  ChevronRight,
  MessageSquare,
  PackageCheck,
  Plus,
  Server,
  Settings2,
  Wrench,
  Users,
  X,
} from "lucide-react";
import { createAgentAction } from "@/lib/agents/config-actions";
import {
  AGENT_QUOTA_EXCEEDED,
  type QuotaView,
} from "@/lib/workspace/quota-contract";
import {
  DashboardEmptyState,
  DashboardPage,
} from "@/components/dashboard/DashboardUI";
import { AgentResourceSelect } from "@/components/dashboard/agents/AgentResourceSelect";
import type { AgentResourceOption } from "@/components/dashboard/agents/AgentResourceSelect";
import {
  ModelPicker,
  ModelPickerTrigger,
} from "@/components/dashboard/models/ModelPicker";
import type { ModelProviderOption } from "@/components/dashboard/models/ModelPicker";
import { StatefulButton } from "@/components/motion/button/stateful";
import { DeleteAgentButton } from "@/components/dashboard/agents/DeleteAgentButton";
import { ConnectDialog } from "@/components/dashboard/ConnectDialog";
import { AGENT_STEP_BOUNDS } from "@/lib/agents/constants";
import {
  agentRuntimeDisplayName,
  agentRuntimeSupportsProviderFormat,
  isExecutableAgentRuntimeKind,
} from "@/lib/agents/runtime-kind";
import {
  AgentBuiltinFeatureInputs,
  AgentBuiltinFeatures,
} from "@/components/dashboard/agents/AgentBuiltinFeatures";
import { SystemPromptEditor } from "@/components/dashboard/SystemPromptEditor";
import { ModelProviderNotice } from "@/components/dashboard/ModelProviderNotice";
import { useRuntimeErrorText } from "@/components/dashboard/useRuntimeErrorText";

export type AgentRow = {
  id: string;
  name: string;
  providerName: string | null;
  model: string | null;
  toolCount: number;
  subAgentCount: number;
  runtimeKind: string;
  runtimeStatus: string | null;
  sandboxReady: boolean;
};

type CreateOptions = {
  canManageAgents: boolean;
  providers: Array<ModelProviderOption & { format: string }>;
  defaultModel?: { providerId: string; model: string } | null;
  deployments: AgentResourceOption[];
  skills: AgentResourceOption[];
};

type CreateStep = "basic" | "instructions" | "builtInTools" | "mcp" | "skills";

const engineOptions = [
  { value: "", label: agentRuntimeDisplayName("pi-sdk") },
  ...ACP_ENGINES.map((value) => ({ value, label: acpEngineLabel(value) })),
];

function cx(...classes: Array<string | false | null | undefined>) {
  return classes.filter(Boolean).join(" ");
}

function isAgentReady(
  agent: Pick<
    AgentRow,
    "providerName" | "model" | "runtimeKind" | "sandboxReady"
  >,
) {
  if (isExecutableAgentRuntimeKind(agent.runtimeKind)) {
    return Boolean(agent.providerName && agent.model && agent.sandboxReady);
  }
  return false;
}

function CountPill({
  icon: Icon,
  label,
  value,
}: {
  icon: typeof Bot;
  label: string;
  value: number;
}) {
  return (
    <span className="inline-flex h-6 items-center gap-1.5 text-[11px] text-muted-foreground">
      <Icon className="size-3.5 shrink-0" />
      <span>{label}</span>
      <span className="font-medium tabular-nums text-foreground">{value}</span>
    </span>
  );
}

export function AgentsBrowser({
  slug,
  workspaceId = "",
  agentControlEndpoint,
  agentQuota,
  agents,
  createOptions,
}: {
  slug: string;
  workspaceId?: string;
  agentControlEndpoint?: string;
  agentQuota: QuotaView;
  agents: AgentRow[];
  createOptions: CreateOptions;
}) {
  const t = useTranslations("console.agents");
  const pathname = usePathname() ?? `/app/${encodeURIComponent(slug)}/agents`;
  const searchParams = useSearchParams();
  const query = searchParams.toString();
  const returnTo = `${pathname}${query ? `?${query}` : ""}`;
  const requestedReturnTo = searchParams.get("returnTo") ?? "";
  const createOnly = searchParams.get("create") === "1";
  const CancelContainer = createOnly ? CenterMorphModalClose : Fragment;
  const [createState, createAction, createPending] = useActionState(
    createAgentAction,
    {},
  );
  const runtime = "pi-sdk";
  const [acpEngine, setAcpEngine] = useState<AcpEngine>();
  const configuredDefaultNativeModel =
    createOptions.defaultModel &&
    createOptions.providers.some(
      (provider) =>
        provider.id === createOptions.defaultModel?.providerId &&
        provider.models.includes(createOptions.defaultModel.model) &&
        agentRuntimeSupportsProviderFormat(runtime, provider.format),
    )
      ? createOptions.defaultModel
      : null;
  const defaultNativeModel =
    configuredDefaultNativeModel ??
    (() => {
      const provider = createOptions.providers.find(
        (option) =>
          agentRuntimeSupportsProviderFormat(runtime, option.format) &&
          option.models.length > 0,
      );
      const model = provider?.models[0];
      return provider && model ? { providerId: provider.id, model } : null;
    })();
  const [creating, setCreating] = useState(createOnly);
  const [createStep, setCreateStep] = useState<CreateStep>("basic");
  const [agentName, setAgentName] = useState("");
  const [agentDescription, setAgentDescription] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [maxSteps, setMaxSteps] = useState(String(AGENT_STEP_BOUNDS.default));
  const [providerId, setProviderId] = useState(
    defaultNativeModel?.providerId ?? "",
  );
  const [modelId, setModelId] = useState(defaultNativeModel?.model ?? "");
  const [desktop, setDesktop] = useState(true);
  const [selectedDeploymentIds, setSelectedDeploymentIds] = useState<
    Set<string>
  >(() => new Set());
  const [selectedSkillIds, setSelectedSkillIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [disabledBuiltinTools, setDisabledBuiltinTools] = useState<Set<string>>(
    () => new Set(),
  );
  const [enabledOptionalTools, setEnabledOptionalTools] = useState<Set<string>>(
    () => new Set(),
  );
  const builtinFeatures = useTranslations("console.agents.builtinFeatures");
  const runtimeErrorText = useRuntimeErrorText();
  const agentLimit = agentQuota.limit;
  const agentQuotaFull = agentLimit !== null && agentQuota.used >= agentLimit;
  const agentQuotaReasonId = useId();
  const agentQuotaUsage =
    agentLimit === null ? null : (
      <span className="text-sm tabular-nums text-muted-foreground">
        {t("agentQuotaUsage", { used: agentQuota.used, limit: agentLimit })}
      </span>
    );
  const agentQuotaReason =
    agentLimit !== null && agentQuotaFull ? (
      <p id={agentQuotaReasonId} className="text-sm text-muted-foreground">
        {t("agentQuotaReached", { limit: agentLimit })}
      </p>
    ) : null;
  const setupCount = agents.filter(
    (agent) =>
      isExecutableAgentRuntimeKind(agent.runtimeKind) && !isAgentReady(agent),
  ).length;
  const compatibleProviders = createOptions.providers.filter(
    (provider) =>
      agentRuntimeSupportsProviderFormat(runtime, provider.format) &&
      acpSupportsProvider(acpEngine, provider.format),
  );
  const hasProviders = compatibleProviders.some(
    (provider) => provider.models.length > 0,
  );
  const selectedProvider =
    compatibleProviders.find((provider) => provider.id === providerId) ?? null;
  const createReady =
    Boolean(agentName.trim()) &&
    Boolean(
      selectedProvider && modelId && selectedProvider.models.includes(modelId),
    );
  const createSteps: Array<{
    id: CreateStep;
    label: string;
  }> = [
    {
      id: "basic",
      label: t("basic"),
    },
    {
      id: "instructions",
      label: t("instructions"),
    },
    {
      id: "builtInTools",
      label: builtinFeatures("title"),
    },
    { id: "mcp", label: t("mcp") },
    {
      id: "skills",
      label: t("skills"),
    },
  ];
  const createStepIndex = Math.max(
    0,
    createSteps.findIndex((step) => step.id === createStep),
  );
  const activeCreateStep = createSteps[createStepIndex]?.id ?? "basic";
  const lastCreateStep = createStepIndex === createSteps.length - 1;

  function closeCreateForm() {
    setCreating(false);
    setAcpEngine(undefined);
    setCreateStep("basic");
    setAgentName("");
    setAgentDescription("");
    setSystemPrompt("");
    setMaxSteps(String(AGENT_STEP_BOUNDS.default));
    setProviderId(defaultNativeModel?.providerId ?? "");
    setModelId(defaultNativeModel?.model ?? "");
    setDesktop(true);
    setSelectedDeploymentIds(new Set());
    setSelectedSkillIds(new Set());
    setDisabledBuiltinTools(new Set());
    setEnabledOptionalTools(new Set());
  }

  // In the create modal the form fills the dialog edge to edge; the page
  // gutters belong to the standalone list only.
  const Shell = createOnly ? ModalFill : DashboardPage;
  return (
    <Shell className={createOnly ? "h-full" : "space-y-5"}>
      {!createOnly ? (
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-2xl font-semibold text-foreground">
              {t("agent")}
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {t("agentDescription")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!createOnly && agentControlEndpoint ? (
              <ConnectDialog
                endpoint={agentControlEndpoint}
                name={`${slug}-agent-control`}
                label={t("connectAi")}
                variant="outline"
              />
            ) : null}
            {!creating ? agentQuotaUsage : null}
            <Button
              type="button"
              onClick={() => {
                if (creating) closeCreateForm();
                else {
                  setCreating(true);
                }
              }}
              aria-controls="agent-create-form"
              aria-expanded={creating}
              disabled={agentQuotaFull && !creating}
              aria-describedby={
                agentQuotaFull && !creating ? agentQuotaReasonId : undefined
              }
              variant={"primary"}
            >
              {creating ? (
                <X className="size-[18px] shrink-0" />
              ) : (
                <Plus className="size-[18px] shrink-0" />
              )}
              {creating ? t("cancel") : t("newAgent")}
            </Button>
          </div>
          {!creating && agentQuotaReason ? (
            <div className="w-full sm:text-right">{agentQuotaReason}</div>
          ) : null}
        </div>
      ) : null}

      {!hasProviders && !creating ? (
        <ModelProviderNotice
          slug={slug}
          description={t("modelProviderRequiredDescription")}
        />
      ) : null}

      {creating ? (
        <form
          id="agent-create-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (createPending || !createReady || agentQuotaFull) return;
            const formData = new FormData(event.currentTarget);
            startTransition(() => createAction(formData));
          }}
          className={cx(
            "flex min-h-0 flex-col overflow-hidden text-foreground",
            createOnly
              ? "h-full"
              : "min-h-[38rem] max-h-[calc(100dvh-10rem)] rounded-3xl border border-border bg-card shadow-sm",
          )}
        >
          {!createOnly ? <DialogHeader title={t("createAgent")} /> : null}
          <input type="hidden" name="workspace" value={slug} />
          <input type="hidden" name="returnTo" value={requestedReturnTo} />
          <input type="hidden" name="desktop" value={desktop ? "on" : "off"} />
          <div className="flex min-h-0 flex-1 flex-col md:flex-row">
            <DialogNav
              label={t("configurationNavigation")}
              active={activeCreateStep}
              onSelect={(id) => {
                const index = createSteps.findIndex((step) => step.id === id);
                if (index <= createStepIndex) setCreateStep(id as CreateStep);
              }}
              items={createSteps.map((step, index) => {
                const dirty =
                  step.id === "basic"
                    ? agentName !== "" ||
                      Boolean(acpEngine) ||
                      agentDescription !== "" ||
                      maxSteps !== String(AGENT_STEP_BOUNDS.default) ||
                      providerId !== (defaultNativeModel?.providerId ?? "") ||
                      modelId !== (defaultNativeModel?.model ?? "")
                    : step.id === "instructions"
                      ? systemPrompt !== ""
                      : step.id === "builtInTools"
                        ? !desktop ||
                          disabledBuiltinTools.size > 0 ||
                          enabledOptionalTools.size > 0
                        : step.id === "mcp"
                          ? selectedDeploymentIds.size > 0
                          : selectedSkillIds.size > 0;
                return {
                  id: step.id,
                  label: `${index + 1}. ${step.label}`,
                  dirty,
                  disabled: index > createStepIndex,
                };
              })}
            />

            <DialogBody className="flex min-w-0 flex-col overscroll-contain !p-0 !space-y-0 [scrollbar-width:thin]">
              <section
                hidden={activeCreateStep !== "basic"}
                aria-label={t("basic")}
                className="space-y-6 px-6 py-5"
              >
                {!hasProviders ? (
                  <ModelProviderNotice
                    slug={slug}
                    description={t("modelProviderRequiredDescription")}
                  />
                ) : null}

                <DialogField
                  label={t("name")}
                  htmlFor="agent-create-name"
                  dirty={agentName !== ""}
                >
                  <Input
                    id="agent-create-name"
                    name="name"
                    autoFocus
                    required
                    maxLength={60}
                    placeholder={t("egResearchAssistant")}
                    value={String(agentName)}
                    onChange={(value) => setAgentName(value)}
                    className="w-full"
                    classNames={{
                      label: "px-0 text-xs font-semibold",
                      field: "rounded-xl bg-muted/20",
                      input: "text-sm",
                    }}
                  />
                </DialogField>
                <input type="hidden" name="runtime" value={runtime} />
                {createOptions.canManageAgents ? (
                  <DialogField
                    label={t("executionEngine")}
                    htmlFor="agent-create-engine"
                    description={acpEngine ? t("acpEngineHint") : undefined}
                    dirty={Boolean(acpEngine)}
                  >
                    <FormSelect
                      id="agent-create-engine"
                      name="acpEngine"
                      label={t("executionEngine")}
                      options={engineOptions}
                      disabled={createPending}
                      value={acpEngine ?? ""}
                      onValueChange={(value) => {
                        const next = isAcpEngine(value) ? value : undefined;
                        setAcpEngine(next);
                        if (
                          selectedProvider &&
                          acpSupportsProvider(next, selectedProvider.format)
                        )
                          return;
                        const match = createOptions.providers.find(
                          (provider) =>
                            provider.models.length > 0 &&
                            agentRuntimeSupportsProviderFormat(
                              runtime,
                              provider.format,
                            ) &&
                            acpSupportsProvider(next, provider.format),
                        );
                        setProviderId(match?.id ?? "");
                        setModelId(match?.models[0] ?? "");
                      }}
                    />
                  </DialogField>
                ) : null}
                <DialogField
                  label={t("description")}
                  htmlFor="agent-create-description"
                  dirty={agentDescription !== ""}
                >
                  <textarea
                    id="agent-create-description"
                    name="description"
                    value={agentDescription}
                    onChange={(event) =>
                      setAgentDescription(event.target.value)
                    }
                    maxLength={500}
                    rows={3}
                    placeholder={t("agentDescriptionPlaceholder")}
                    className="min-h-24 w-full resize-y rounded-xl border border-border/60 bg-muted/20 px-3.5 py-3 text-sm leading-6 outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20"
                  />
                </DialogField>

                <DialogField
                  label={t("model")}
                  description={
                    acpEngine ? t(`acpProviderHint.${acpEngine}`) : undefined
                  }
                  dirty={
                    providerId !== (defaultNativeModel?.providerId ?? "") ||
                    modelId !== (defaultNativeModel?.model ?? "")
                  }
                  layout="row"
                >
                  <input type="hidden" name="providerId" value={providerId} />
                  <input type="hidden" name="model" value={modelId} />

                  <ModelPicker
                    className="flex w-72 max-w-full"
                    providers={compatibleProviders}
                    value={
                      providerId && modelId
                        ? { providerId, model: modelId }
                        : null
                    }
                    onSelect={(selection) => {
                      setProviderId(selection.providerId);
                      setModelId(selection.model);
                    }}
                    onConfigure={() => {
                      window.location.assign(
                        `/app/${encodeURIComponent(slug)}/providers`,
                      );
                    }}
                    trigger={
                      <ModelPickerTrigger
                        aria-label={`${t("model")}: ${modelId || t("selectModel")}`}
                        label={modelId || t("selectModel")}
                        placeholder={!modelId}
                        provider={selectedProvider?.name}
                      />
                    }
                  />
                </DialogField>
                <DialogField
                  label={t("maxToolSteps")}
                  htmlFor="agent-create-max-steps"
                  dirty={maxSteps !== String(AGENT_STEP_BOUNDS.default)}
                  layout="row"
                >
                  <Input
                    id="agent-create-max-steps"
                    name="maxSteps"
                    type="number"
                    min={AGENT_STEP_BOUNDS.min}
                    max={AGENT_STEP_BOUNDS.max}
                    value={maxSteps}
                    onChange={setMaxSteps}
                    className="w-24"
                    classNames={{
                      label: "px-0 text-xs font-semibold",
                      field: "rounded-xl bg-muted/20",
                      input: "text-sm",
                    }}
                  />
                </DialogField>
              </section>

              <section
                hidden={activeCreateStep !== "instructions"}
                aria-label={t("instructions")}
                className="flex flex-1 flex-col gap-6 px-6 py-5"
              >
                <p className="text-sm text-muted-foreground">
                  {t("instructionsSettingsDescription")}
                </p>
                <SystemPromptEditor
                  workspaceId={workspaceId}
                  name={agentName}
                  description={agentDescription}
                  providerId={providerId}
                  model={modelId}
                  value={systemPrompt}
                  onChange={setSystemPrompt}
                  maxLength={100_000}
                  placeholder={t("youAreAHelpfulAssistant")}
                  dirty={systemPrompt !== ""}
                />
              </section>

              <section
                hidden={activeCreateStep !== "builtInTools"}
                aria-label={builtinFeatures("title")}
                className="space-y-6 px-6 py-5"
              >
                {!acpEngine ? (
                  <AgentBuiltinFeatureInputs
                    runtimeKind={runtime}
                    disabledTools={disabledBuiltinTools}
                    enabledOptionalTools={enabledOptionalTools}
                  />
                ) : null}
                <AgentBuiltinFeatures
                  desktopOnly={Boolean(acpEngine)}
                  runtimeKind={runtime}
                  disabledTools={disabledBuiltinTools}
                  enabledOptionalTools={enabledOptionalTools}
                  onChange={(next) => {
                    setDisabledBuiltinTools(next.disabledTools);
                    setEnabledOptionalTools(next.enabledOptionalTools);
                  }}
                  disabled={createPending}
                  desktop={{ checked: desktop, onChange: setDesktop }}
                />
              </section>

              <section
                hidden={activeCreateStep !== "mcp"}
                aria-label={t("mcp")}
                className="space-y-6 px-6 py-5"
              >
                <p className="text-sm text-muted-foreground">
                  {t("mcpSettingsDescription")}
                </p>
                <DialogField
                  label={t("mcp")}
                  dirty={selectedDeploymentIds.size > 0}
                >
                  <AgentResourceSelect
                    icon={Server}
                    label={t("mcp")}
                    name="deploymentId"
                    options={createOptions.deployments}
                    selectedIds={selectedDeploymentIds}
                    onSelectionChange={setSelectedDeploymentIds}
                  />
                </DialogField>
              </section>

              <section
                hidden={activeCreateStep !== "skills"}
                aria-label={t("skills")}
                className="space-y-6 px-6 py-5"
              >
                <p className="text-sm text-muted-foreground">
                  {t("skillsSettingsDescription")}
                </p>
                <DialogField
                  label={t("skills")}
                  dirty={selectedSkillIds.size > 0}
                >
                  <AgentResourceSelect
                    icon={PackageCheck}
                    label={t("skills")}
                    name="installedSkillId"
                    options={createOptions.skills}
                    selectedIds={selectedSkillIds}
                    onSelectionChange={setSelectedSkillIds}
                  />
                </DialogField>
              </section>
            </DialogBody>
          </div>
          {createState.error ? (
            <p
              role="alert"
              className="mx-4 mb-3 rounded-xl border border-destructive/20 bg-destructive/5 px-4 py-3 text-sm leading-relaxed text-destructive sm:mx-6"
            >
              {createState.error === AGENT_QUOTA_EXCEEDED
                ? t(AGENT_QUOTA_EXCEEDED)
                : t("createFailed", {
                    reason: t.has(`modelRouting.errors.${createState.error}`)
                      ? t(`modelRouting.errors.${createState.error}`)
                      : t.has(`piPackageErrors.${createState.error}`)
                        ? t(`piPackageErrors.${createState.error}`)
                        : t.has(createState.error)
                          ? t(createState.error)
                          : (runtimeErrorText(createState.error)?.text ??
                            createState.error),
                  })}
            </p>
          ) : null}
          {agentQuotaReason ? (
            <div className="mx-4 mb-3 sm:mx-6">{agentQuotaReason}</div>
          ) : null}

          <DialogFooter
            start={
              createStepIndex > 0 || agentQuotaUsage ? (
                <>
                  {createStepIndex > 0 ? (
                    <Button
                      type="button"
                      size="md"
                      onClick={() => {
                        const previous = createSteps[createStepIndex - 1];
                        if (previous) setCreateStep(previous.id);
                      }}
                      variant="secondary"
                    >
                      <ChevronLeft className="size-4 shrink-0" />
                      {t("back")}
                    </Button>
                  ) : null}
                  {agentQuotaUsage}
                </>
              ) : null
            }
            cancel={
              <CancelContainer>
                <Button
                  type="button"
                  size="md"
                  onClick={createOnly ? undefined : closeCreateForm}
                  variant="ghost"
                >
                  {t("cancel")}
                </Button>
              </CancelContainer>
            }
          >
            {lastCreateStep ? (
              <StatefulButton
                type="submit"
                size="md"
                state={createPending ? "loading" : "idle"}
                loadingText={t("creatingAgent")}
                aria-busy={createPending || undefined}
                disabled={!createReady || createPending || agentQuotaFull}
                aria-describedby={
                  agentQuotaFull ? agentQuotaReasonId : undefined
                }
                variant="primary"
                className="px-3 sm:px-5"
              >
                <Plus className="size-[18px] shrink-0" />
                {t("createAndEnable")}
              </StatefulButton>
            ) : (
              <Button
                type="button"
                size="md"
                disabled={
                  agentQuotaFull ||
                  (activeCreateStep === "basic" && !createReady)
                }
                aria-describedby={
                  agentQuotaFull ? agentQuotaReasonId : undefined
                }
                onClick={() => {
                  const form = document.getElementById(
                    "agent-create-form",
                  ) as HTMLFormElement | null;
                  if (
                    activeCreateStep === "basic" &&
                    form &&
                    !form.reportValidity()
                  )
                    return;
                  const next = createSteps[createStepIndex + 1];
                  if (next) setCreateStep(next.id);
                }}
                variant={"primary"}
                className="px-3 sm:px-5"
              >
                {t("next")}
                <ChevronRight className="size-4 shrink-0" />
              </Button>
            )}
          </DialogFooter>
        </form>
      ) : null}

      {!creating &&
        (agents.length === 0 ? (
          <DashboardEmptyState
            icon={Bot}
            title={t("noAgentsYet")}
            description={
              hasProviders
                ? t(
                    "createAnAgentThenConnectItToToolsAndExternalMessagingAdapters",
                  )
                : t(
                    "addAModelProviderCreateAnAgentThenConnectItToToolsAndExternalMessagingAdapters",
                  )
            }
            actions={
              !hasProviders ? (
                <ButtonLink
                  href={`/app/${encodeURIComponent(slug)}/providers`}
                  variant="secondary"
                >
                  <Cpu className="size-4" />
                  {t("addModelProvider")}
                </ButtonLink>
              ) : undefined
            }
          />
        ) : (
          <section className="overflow-hidden border-y border-border bg-background lg:border">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
              <div>
                <h2 className="text-sm font-semibold text-foreground">
                  {t("agents")}
                </h2>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {setupCount > 0
                    ? t("agentsNeedConfiguration", { count: setupCount })
                    : t("allAgentsConfigured")}
                </p>
              </div>
            </div>

            <ul className="divide-y divide-border">
              {agents.map((agent) => {
                const ready = isAgentReady(agent);
                const retired = !isExecutableAgentRuntimeKind(
                  agent.runtimeKind,
                );
                const agentsHref = `/app/${encodeURIComponent(slug)}/agents`;
                const detailsHref = `${agentsHref}/${encodeURIComponent(agent.id)}?returnTo=${encodeURIComponent(returnTo)}`;
                const model = agent.providerName
                  ? `${agent.providerName} / ${agent.model ?? t("noModelSelected")}`
                  : t("noProviderSelected");

                return (
                  <li
                    key={agent.id}
                    className="transition-colors hover:bg-muted/40"
                  >
                    <div className="grid gap-4 px-4 py-3.5 sm:px-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
                      <div className="flex min-w-0 items-start gap-3">
                        <div
                          className={cx(
                            "flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted",
                            ready
                              ? "text-muted-foreground"
                              : "text-amber-600 dark:text-amber-400",
                          )}
                        >
                          {ready ? (
                            <Bot className="size-[18px]" />
                          ) : (
                            <CircleAlert className="size-[18px]" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2.5">
                            <Link
                              href={detailsHref}
                              className="truncate text-base font-semibold text-foreground hover:underline"
                            >
                              {agent.name}
                            </Link>
                            <AnimatedBadge
                              status={
                                retired
                                  ? "neutral"
                                  : ready
                                    ? "success"
                                    : "warning"
                              }
                            >
                              {ready ? (
                                <CheckCircle2 className="size-3.5" />
                              ) : (
                                <CircleAlert className="size-3.5" />
                              )}
                              {retired
                                ? t("retiredRuntime")
                                : ready
                                  ? t("ready")
                                  : !agent.sandboxReady
                                    ? t("needsSandbox")
                                    : !agent.providerName
                                      ? t("needsProvider")
                                      : t("needsModel")}
                            </AnimatedBadge>
                            <AnimatedBadge status="neutral">
                              <Bot className="size-3.5" />
                              {agentRuntimeDisplayName(agent.runtimeKind)}
                              {agent.runtimeStatus
                                ? ` · ${agent.runtimeStatus}`
                                : ""}
                            </AnimatedBadge>
                          </div>
                          <p className="mt-1 truncate text-sm text-muted-foreground">
                            {t("model")}: {model}
                          </p>
                          <div className="mt-2 flex flex-wrap gap-3">
                            <CountPill
                              icon={Wrench}
                              label={t("tools")}
                              value={agent.toolCount}
                            />
                            <CountPill
                              icon={Users}
                              label={t("subagents")}
                              value={agent.subAgentCount}
                            />
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-2.5 lg:justify-end">
                        {ready || retired ? (
                          <ButtonLink
                            href={`/app/${encodeURIComponent(slug)}/work?agent=${encodeURIComponent(agent.id)}`}
                            aria-label={retired ? t("viewHistory") : t("chat")}
                            title={retired ? t("viewHistory") : t("chat")}
                            variant={retired ? "secondary" : "primary"}
                            size="icon"
                            className="shrink-0"
                          >
                            <MessageSquare className="size-[18px] shrink-0" />
                          </ButtonLink>
                        ) : null}
                        <ButtonLink
                          href={detailsHref}
                          aria-label={t("settings")}
                          title={t("settings")}
                          variant="secondary"
                          size="icon"
                          className="shrink-0"
                        >
                          <Settings2 className="size-[18px] shrink-0" />
                        </ButtonLink>
                        <DeleteAgentButton slug={slug} agentId={agent.id} />
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
    </Shell>
  );
}

function ModalFill({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return <div className={className}>{children}</div>;
}
