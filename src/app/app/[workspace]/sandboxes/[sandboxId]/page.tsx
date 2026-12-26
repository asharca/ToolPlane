import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import { getTransportSettings } from "@/lib/admin/transport-settings";
import { AnimatedBadge } from "@/components/motion/animated-badge";

import { ButtonLink } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { getLocale, getTranslations } from "next-intl/server";
import { notFound, redirect } from "next/navigation";

import {
  Cpu,
  FolderOpen,
  Globe2,
  Laptop,
  Monitor,
  Terminal,
} from "lucide-react";
import { getCurrentUser } from "@/lib/auth/current-user";

import { sandboxMcpResource } from "@/lib/sandboxes/oauth-policy";
import { sandboxMcpExportable } from "@/lib/sandboxes/mcp-policy";
import { SandboxMcpExport } from "@/components/dashboard/sandboxes/SandboxMcpExport";
import { getSandbox } from "@/lib/sandboxes/queries";
import { getAgentSandboxAutoStopSettings } from "@/lib/admin/settings";
import { isExternalSandboxAccess } from "@/lib/sandboxes/external";
import {
  parseSandboxDirectoryText,
  type SandboxFileEntry,
} from "@/lib/sandboxes/file-list";
import {
  connectorAcpClientCommand,
  connectorAndroidClientCommand,
  connectorClientCommand,
  connectorFromConfig,
  DEFAULT_CONNECTOR_REMOTE_ROOT,
  hashConnectorToken,
  isConnectorToken,
} from "@/lib/sandboxes/connector";
import { connectorStatus } from "@/lib/sandboxes/connector-broker";
import { dockerSandboxDisplays } from "@/lib/sandboxes/desktop";
import { readConnectorSetupTokenCookie } from "@/lib/sandboxes/connector-setup-token";
import {
  generateConnectorCommandAction,
  renameSandboxAction,
  updateSandboxEnvAction,
} from "@/lib/sandboxes/actions";
import { readSandboxEnv, sandboxEnvToText } from "@/lib/sandboxes/env";
import { effectiveStatus } from "@/lib/process/supervisor";
import { mcpRpc } from "@/lib/process/mcp-client";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { SandboxLifecycleForm } from "@/components/dashboard/sandboxes/SandboxLifecycleForm";
import { SandboxDeleteForm } from "@/components/dashboard/sandboxes/SandboxDeleteForm";
import {
  DashboardPage,
  DashboardPanel,
} from "@/components/dashboard/DashboardUI";
import { SandboxWorkspace } from "@/components/dashboard/sandboxes/SandboxWorkspace";
import { SandboxConnectorStatus } from "@/components/dashboard/sandboxes/SandboxConnectorStatus";
import {
  VM_FAILURE_MESSAGES,
  sandboxDisplayStatus,
  vmFromConfig,
  vmMemoryGiB,
} from "@/components/dashboard/sandboxes/vm";
import {
  SandboxNameField,
  SandboxSettingsDialog,
  SandboxSettingsForm,
} from "@/components/dashboard/sandboxes/SandboxSettingsDialog";
import { DialogField } from "@/components/dashboard/dialog";
import { SandboxDataManagement } from "@/components/dashboard/sandboxes/SandboxDataManagement";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { SandboxStatusRefresher } from "@/components/dashboard/sandboxes/SandboxStatusRefresher";
import { CopyButton } from "@/components/dashboard/CopyButton";
import { formatInTimeZone, resolveUserTimeZone } from "@/lib/timezone";
import { publicVmConfig } from "@/lib/sandboxes/vm/config";
import { getComputerSetupView } from "@/lib/sandboxes/vm/setup";
import { getComputerEgressView } from "@/lib/sandboxes/vm/egress";
import { ComputerRebuildButton } from "@/components/dashboard/sandboxes/ComputerRebuildButton";
import { ComputerSetupStatus } from "@/components/dashboard/sandboxes/ComputerSetupStatus";

export const dynamic = "force-dynamic";

function CommandBlock({
  label,
  command,
  copyLabel,
}: {
  label: string;
  command: string;
  copyLabel: string;
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {label}
        </div>
        <CopyButton text={command} label={copyLabel} />
      </div>
      <pre className="whitespace-pre-wrap break-all rounded-xl border border-border bg-background px-3 py-2 text-xs leading-5 text-foreground">
        <code>{command}</code>
      </pre>
    </div>
  );
}

function parseToolText(result: Record<string, unknown> | null): string | null {
  const content = result?.content;
  if (!Array.isArray(content)) return null;
  const first = content[0] as { text?: unknown } | undefined;
  return typeof first?.text === "string" ? first.text : null;
}

function parseInitialDirectory(result: Record<string, unknown> | null): {
  path: string;
  entries: SandboxFileEntry[];
} {
  const text = parseToolText(result);
  if (!text) return { path: ".", entries: [] };
  return parseSandboxDirectoryText(text) ?? { path: ".", entries: [] };
}

export default async function SandboxDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string; sandboxId: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const t = await getTranslations("console.sandboxes");
  const common = await getTranslations("common");
  const locale = await getLocale();
  const { workspace: slug, sandboxId } = await params;
  const { tab } = await searchParams;
  const user = await getCurrentUser();
  if (!user) redirect("/app/login");
  const timeZone = resolveUserTimeZone(user);
  const ws = await resolveWorkspaceScope({ slug }, user.id);
  if (!ws) redirect("/app");

  const [sandbox, autoStop] = await Promise.all([
    getSandbox(ws.id, sandboxId),
    getAgentSandboxAutoStopSettings(),
  ]);
  if (!sandbox) notFound();
  const ownerAgent = sandbox.ownerAgent;
  const managed = sandbox.role === "runtime" || sandbox.role === "history";
  const template = sandbox.role === "template";
  const roleLabels = {
    runtime: "runtimeRole",
    template: "templateRole",
    history: "historyRole",
    external: "externalSandboxRole",
  } as const;
  const returnScope = sandbox.role === "external" ? "?scope=external" : "";
  const readOnly = Boolean(
    sandbox.config &&
      typeof sandbox.config === "object" &&
      !Array.isArray(sandbox.config) &&
      sandbox.config.readOnly === true,
  );

  const status = sandboxDisplayStatus(
    sandbox.kind,
    sandbox.deployment.status,
    (dbStatus) => effectiveStatus(sandbox.deploymentId, dbStatus),
  );
  const running = status === "running" || status === "provisioning";
  const lifecycleBlocked =
    readOnly ||
    managed ||
    [
      "copying",
      "copy_failed",
      "restoring",
      "restore_failed",
      "restore_cleanup_required",
      "upgrading",
      "deleting",
    ].includes(status);
  const connector = connectorFromConfig(sandbox.config);
  const vm = sandbox.kind === "vm" ? vmFromConfig(sandbox.config) : null;
  const vmLayout =
    sandbox.kind === "vm" ? publicVmConfig(sandbox.config).vm : undefined;
  // Setup, egress, rebuild and the desktop follow the VM management boundary (owner/admin).
  const computerScope =
    sandbox.kind === "vm"
      ? await resolveWorkspaceScope({ slug }, user.id, "resources")
      : null;
  const canManageComputer = Boolean(
    computerScope && computerScope.role !== "member",
  );
  const [computerSetup, computerEgress] = canManageComputer
    ? await Promise.all([
        getComputerSetupView(sandbox.id),
        getComputerEgressView(sandbox.id),
      ])
    : [null, null];
  const vmFailure =
    status === "error" && vm?.failureCode
      ? t(VM_FAILURE_MESSAGES[vm.failureCode])
      : null;
  const vmProvisioning = sandbox.kind === "vm" && status === "provisioning";
  const sshServer = sandbox.sshServer;
  const sshHost =
    sshServer?.host.includes(":") && !sshServer.host.startsWith("[")
      ? `[${sshServer.host}]`
      : sshServer?.host;
  let mcpEndpoint: string | null = null;
  try {
    mcpEndpoint = sandboxMcpResource(sandbox.id, await getTransportSettings());
  } catch {
    /* Display configuration hint instead of a broken URL. */
  }
  const mode =
    sandbox.kind === "connector"
      ? t("userConnector")
      : sandbox.kind === "ssh"
        ? sshServer
          ? t("sshMode")
          : t("legacySshDisabled")
        : sandbox.kind === "host"
          ? t("disabledHostMode")
          : sandbox.kind === "vm"
            ? t("vmMode")
            : t("dockerLinux");
  const backingStore =
    sandbox.kind === "connector"
      ? connector
        ? t("connectorBackingStore", { root: connector.remoteRoot })
        : t("connectorConfigMissing")
      : sandbox.kind === "host"
        ? t("legacyHostDisabled")
        : sandbox.kind === "ssh"
          ? sshServer
            ? `${sshServer.username}@${sshHost}${sshServer.port === 22 ? "" : `:${sshServer.port}`} · ${sshServer.root}`
            : t("legacySshDisabled")
          : sandbox.kind === "vm"
            ? vm
              ? t(
                  vmLayout?.rebuildable ? "vmResourcesDataDisk" : "vmResources",
                  {
                    cpus: vm.cpus,
                    memory: vmMemoryGiB(vm.memoryMiB),
                    disk: vm.diskGiB,
                  },
                )
              : "—"
            : (sandbox.image ?? "");
  const network =
    sandbox.kind === "ssh"
      ? t("sshHostNetwork")
      : sandbox.kind === "vm"
        ? t("vmNetwork")
        : sandbox.kind === "connector"
          ? connector
            ? t("websocketAgent")
            : t("missingConnector")
          : sandbox.network === "none"
            ? t("networkNone")
            : t("networkIsolated");
  const tokenParam = connector
    ? ((await readConnectorSetupTokenCookie(sandbox.id))?.trim() ?? "")
    : "";
  const token =
    connector &&
    isConnectorToken(tokenParam) &&
    hashConnectorToken(tokenParam) === connector.tokenHash
      ? tokenParam
      : undefined;
  const connectorLive =
    sandbox.kind === "connector" ? connectorStatus(sandbox.id) : null;
  const displays =
    connectorLive?.displays ??
    (sandbox.kind === "docker" && status === "running"
      ? await dockerSandboxDisplays(sandbox.id)
      : canManageComputer && status === "running"
        ? [
            {
              id: "vm",
              label: t("computerDesktop"),
              transport: "rfb" as const,
              control: true,
            },
          ]
        : []);
  const connectorWaiting = Boolean(
    connector && running && !connectorLive?.connected,
  );
  const connectorRoot = connectorLive?.root ?? connector?.remoteRoot;
  const envText = sandboxEnvToText(readSandboxEnv(sandbox.config));
  const disabledLegacy =
    readOnly ||
    sandbox.kind === "host" ||
    (sandbox.kind === "ssh" && !sshServer) ||
    (sandbox.kind === "connector" && !connector);
  const canUseConsole =
    status === "running" &&
    !connectorLive?.capabilities.includes("acp_v1") &&
    !disabledLegacy &&
    (sandbox.kind !== "connector" || Boolean(connectorLive?.connected));
  const showConnectorSetup = Boolean(connector && !connectorLive?.connected);
  const initialDirectory = canUseConsole
    ? parseInitialDirectory(
        await mcpRpc(
          sandbox.deploymentId,
          "tools/call",
          { name: "list_dir", arguments: { path: "." } },
          5000,
          { internal: true },
        ),
      )
    : { path: ".", entries: [] };
  const connectorSettings = connector ? (
    <div className="space-y-4">
      <form action={generateConnectorCommandAction} className="space-y-3">
        <input type="hidden" name="workspace" value={slug} />
        <input type="hidden" name="sandboxId" value={sandbox.id} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border pb-3 text-xs text-muted-foreground">
          <Globe2 className="size-4 shrink-0" />
          <span>{t("platformUrl")}</span>
          <span className="break-all font-mono text-foreground">
            {connector.serverUrl}
          </span>
          <AnimatedBadge status="neutral" size="sm">
            {t("automatic")}
          </AnimatedBadge>
        </div>
        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-start">
          <label
            htmlFor="connector-remote-root"
            className="block space-y-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground"
          >
            {t("localRoot")}
            <span className="block">
              <Input
                id="connector-remote-root"
                name="connectorRemoteRoot"
                required
                leftIcon={<FolderOpen className="size-4" />}
                defaultValue={
                  connector.remoteRoot || DEFAULT_CONNECTOR_REMOTE_ROOT
                }
                className="w-full"
                aria-describedby="connector-root-hint"
              />
            </span>
            <span
              id="connector-root-hint"
              className="block text-[11px] font-normal normal-case leading-4 tracking-normal text-muted-foreground"
            >
              {t("directoryOnTheUsersMachineExposedToTheAgent")}
            </span>
          </label>
          <SubmitButton
            pendingLabel={t("generating")}
            variant="primary"
            size="sm"
            className="mt-5 w-full lg:w-auto"
          >
            {token ? t("updateAndRegenerateCommand") : t("generateCommand")}
          </SubmitButton>
        </div>
      </form>

      <div className="grid gap-4 lg:grid-cols-3">
        {token &&
        ws.role !== "member" &&
        ws.permissions.includes("resources") ? (
          <div className="min-w-0 space-y-3 lg:col-span-3">
            <CommandBlock
              label={t("localAcp")}
              command={connectorAcpClientCommand(connector, token)}
              copyLabel={t("copyCommand")}
            />
            <p className="text-xs leading-5 text-muted-foreground">
              {t("localAcpHint")}
            </p>
          </div>
        ) : null}
        {token ? (
          <div className="min-w-0 space-y-3">
            <CommandBlock
              label={t("linuxMacosWindows")}
              command={connectorClientCommand(connector, token)}
              copyLabel={t("copyCommand")}
            />
            <p className="text-xs leading-5 text-muted-foreground">
              {t("connectorRequirements")}
            </p>
          </div>
        ) : (
          <div className="rounded-xl border border-border bg-background px-3 py-3 lg:col-span-2">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("runOnTheUserMachine")}
            </div>
            <p className="mt-2 text-sm text-muted-foreground">
              {t("generateAFreshConnectionCommandToMintATokenForThisSandbox")}
            </p>
          </div>
        )}
        {token ? (
          <div className="min-w-0 space-y-3">
            <CommandBlock
              label={t("androidViaAdb")}
              command={connectorAndroidClientCommand(connector, token)}
              copyLabel={t("copyCommand")}
            />
            <p className="text-xs leading-5 text-muted-foreground">
              {t("androidConnectorRequirements")}
            </p>
          </div>
        ) : null}
        <div className="min-w-0 rounded-xl border border-border bg-muted/35 px-3 py-3 text-xs text-muted-foreground">
          <div className="font-medium text-foreground">
            {t("connectionModel")}
          </div>
          <p className="mt-1">
            {t(
              "thePlatformDoesNotDialTheUserMachineTheConnectorCliOpensAWebsocketSessionTo",
            )}{" "}
            <span className="font-mono text-foreground">
              {connector.serverUrl}
            </span>
            {t("thenExposes")}{" "}
            <span className="font-mono text-foreground">{connectorRoot}</span>{" "}
            {t("asThisSandboxRoot")}
          </p>
          {token ? (
            <p className="mt-2 text-foreground">
              {t(
                "thisGeneratedTokenIsShownOnlyInThisUrlKeepTheCommandSomewhereSafeBeforeLeavingThePage",
              )}
            </p>
          ) : (
            <p className="mt-2">
              {t("tokensAreGeneratedServersideAndStoredOnlyAsHashes")}
            </p>
          )}
        </div>
      </div>
    </div>
  ) : null;

  return (
    <>
      <SandboxStatusRefresher
        transitioning={
          status === "provisioning" ||
          status === "copying" ||
          status === "restoring" ||
          status === "restore_cleanup_required" ||
          status === "upgrading" ||
          connectorWaiting
        }
      />
      <DashboardPage>
        <section className="space-y-4">
          <ButtonLink
            href={`/app/${slug}/sandboxes${returnScope}`}
            variant="ghost"
            size="sm"
            className="w-fit"
          >
            {t("backToSandboxes")}
          </ButtonLink>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                {sandbox.kind === "connector" ? (
                  <Laptop className="size-5" />
                ) : sandbox.kind === "vm" ? (
                  <Monitor className="size-5" />
                ) : (
                  <Terminal className="size-5" />
                )}
              </span>
              <div className="min-w-0">
                <h1 className="truncate text-xl font-semibold text-foreground">
                  {sandbox.name}
                </h1>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span className="font-mono">{sandbox.slug}</span>
                  <span className="inline-flex items-center gap-1">
                    {sandbox.kind === "connector" ? (
                      <Laptop className="size-3.5" />
                    ) : sandbox.kind === "vm" ? (
                      <Monitor className="size-3.5" />
                    ) : (
                      <Cpu className="size-3.5" />
                    )}
                    {mode}
                  </span>
                  <span className="max-w-[22rem] truncate font-mono">
                    {backingStore}
                  </span>
                  <span className="font-mono">{network}</span>
                  <AnimatedBadge status="neutral" size="sm">
                    {t(roleLabels[sandbox.role])}
                  </AnimatedBadge>
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {template ? null : sandbox.role === "runtime" &&
                status === "stopped" ? (
                <AnimatedBadge status="neutral" size="sm">
                  {t("runtimeStandby")}
                </AnimatedBadge>
              ) : (
                <StatusBadge status={status} />
              )}
              {computerSetup ? (
                <ComputerSetupStatus
                  workspace={slug}
                  sandboxId={sandbox.id}
                  setup={computerSetup}
                />
              ) : null}
              {vmFailure ? (
                <span role="status" className="text-xs text-destructive">
                  {vmFailure}
                </span>
              ) : null}
              {sandbox.kind === "connector" && connector ? (
                <SandboxConnectorStatus
                  workspace={slug}
                  sandboxId={sandbox.id}
                  initialStatus={{
                    connected: Boolean(connectorLive?.connected),
                    capabilities: connectorLive?.capabilities,
                    connectedAt: connectorLive?.connectedAt ?? null,
                    lastSeen: connectorLive?.lastSeen ?? null,
                    root: connectorLive?.root ?? null,
                    platform: connectorLive?.platform ?? null,
                    arch: connectorLive?.arch ?? null,
                    shell: connectorLive?.shell ?? null,
                  }}
                />
              ) : null}
              {!managed ? (
                <SandboxSettingsDialog
                  title={t("sandboxSettings")}
                  subtitle={sandbox.name}
                  triggerLabel={t("settings")}
                  closeLabel={t("close")}
                >
                  <div className="divide-y divide-border">
                    <SandboxMcpExport
                      sandboxId={sandbox.id}
                      endpoint={mcpEndpoint}
                      exportable={sandboxMcpExportable(sandbox)}
                    />
                    <section className="pb-5">
                      <h3 className="text-sm font-semibold text-foreground">
                        {t("generalSettings")}
                      </h3>
                      <SandboxSettingsForm
                        action={renameSandboxAction}
                        className="mt-3"
                      >
                        <input type="hidden" name="workspace" value={slug} />
                        <input
                          type="hidden"
                          name="sandboxId"
                          value={sandbox.id}
                        />
                        <fieldset
                          disabled={lifecycleBlocked}
                          className="flex items-end gap-2 disabled:opacity-60"
                        >
                          <SandboxNameField
                            label={t("sandboxName")}
                            defaultValue={sandbox.name}
                          />
                          <SubmitButton
                            pendingLabel={t("renaming")}
                            variant="secondary"
                            size="md"
                            className="mb-0.5"
                          >
                            {t("rename")}
                          </SubmitButton>
                        </fieldset>
                      </SandboxSettingsForm>
                    </section>

                    {connector && !showConnectorSetup ? (
                      <section className="py-5">
                        <h3 className="text-sm font-semibold text-foreground">
                          {t("connectorSetup")}
                        </h3>
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {t(
                            "runThisCommandOnTheUserMachineTheClientConnectsBackToThePlatformOverWebsocketAndExecutesSandboxOperationsLocally",
                          )}
                        </p>
                        <div className="mt-4">{connectorSettings}</div>
                      </section>
                    ) : null}

                    <section className="py-5">
                      <SandboxSettingsForm
                        action={updateSandboxEnvAction}
                        releaseDeploymentId={sandbox.deploymentId}
                      >
                        <input type="hidden" name="workspace" value={slug} />
                        <input
                          type="hidden"
                          name="sandboxId"
                          value={sandbox.id}
                        />
                        <fieldset
                          disabled={lifecycleBlocked}
                          className="space-y-3 disabled:opacity-60"
                        >
                          <DialogField
                            label={t("environmentVariables")}
                            htmlFor={`sandbox-env-${sandbox.id}`}
                            description={t(
                              "changesRestartTheSandboxContainerButKeepFiles",
                            )}
                          >
                            <textarea
                              id={`sandbox-env-${sandbox.id}`}
                              name="env"
                              defaultValue={envText}
                              rows={5}
                              spellCheck={false}
                              placeholder={t("envPlaceholder")}
                              className="block rounded-lg border border-border bg-background px-3 py-2 text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring min-h-28 w-full resize-y font-mono text-xs leading-5"
                            />
                          </DialogField>
                          <div className="flex flex-wrap items-center justify-between gap-3">
                            <p className="text-xs text-muted-foreground">
                              {t("environmentVariablesHint")}
                            </p>
                            <SubmitButton
                              pendingLabel={t("saving")}
                              variant="secondary"
                              size="md"
                            >
                              {t("saveEnvironment")}
                            </SubmitButton>
                          </div>
                        </fieldset>
                      </SandboxSettingsForm>
                    </section>

                    {sandbox.kind === "docker" &&
                    status !== "copy_failed" &&
                    status !== "deleting" ? (
                      <SandboxDataManagement
                        workspace={slug}
                        sandboxId={sandbox.id}
                        sandboxName={sandbox.name}
                        disabled={
                          readOnly ||
                          status === "provisioning" ||
                          status === "copying" ||
                          status === "restoring" ||
                          status === "restore_cleanup_required" ||
                          status === "upgrading"
                        }
                        disabledLabel={
                          status === "restore_cleanup_required"
                            ? t("statusCleanupPending")
                            : undefined
                        }
                        creationDisabled={status === "restore_failed"}
                        snapshots={sandbox.snapshots.map((snapshot) => ({
                          id: snapshot.id,
                          name: snapshot.name,
                          status: snapshot.status,
                          error: snapshot.error ? "error" : null,
                          createdAt: formatInTimeZone(
                            snapshot.createdAt,
                            timeZone,
                            {
                              month: "short",
                              day: "numeric",
                              year: "numeric",
                              hour: "numeric",
                              minute: "2-digit",
                            },
                            locale,
                          ),
                        }))}
                      />
                    ) : null}

                    {ownerAgent ? (
                      <section className="pt-5">
                        <h3 className="text-sm font-semibold text-foreground">
                          {t("managedByAgent")}
                        </h3>
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                          <p className="max-w-xl text-xs leading-5 text-muted-foreground">
                            {t("deleteAgentSandboxFromAgent")}
                          </p>
                          <ButtonLink
                            href={`/app/${slug}/agents/${ownerAgent.id}`}
                            variant="secondary"
                            size="sm"
                          >
                            {t("openAgent")}
                          </ButtonLink>
                        </div>
                      </section>
                    ) : (
                      <section className="pt-5">
                        <h3 className="text-sm font-semibold text-destructive dark:text-destructive">
                          {t("dangerZone")}
                        </h3>
                        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                          <p className="max-w-xl text-xs leading-5 text-muted-foreground">
                            {t(
                              sandbox.kind === "docker"
                                ? "deleteSandboxDescription"
                                : sandbox.kind === "vm"
                                  ? "vmDeleteDescription"
                                  : "deleteExternalSandboxDescription",
                            )}
                          </p>
                          <SandboxDeleteForm
                            workspace={slug}
                            sandboxId={sandbox.id}
                            deploymentId={sandbox.deploymentId}
                            triggerLabel={t("delete")}
                            confirmLabel={common("confirm")}
                            cancelLabel={common("cancel")}
                            prompt={t(
                              sandbox.kind === "docker"
                                ? "deleteSandboxPrompt"
                                : sandbox.kind === "vm"
                                  ? "vmDeletePrompt"
                                  : "deleteExternalSandboxPrompt",
                              { name: sandbox.name },
                            )}
                            pendingLabel={t("deletingSandbox")}
                            promptClassName="max-w-sm text-xs text-muted-foreground"
                          />
                        </div>
                      </section>
                    )}
                  </div>
                </SandboxSettingsDialog>
              ) : null}
              {ownerAgent || !lifecycleBlocked ? (
                <ButtonLink
                  href={
                    ownerAgent
                      ? `/app/${slug}/agents/${ownerAgent.id}`
                      : `/app/${slug}/agents`
                  }
                  variant="ghost"
                  size="sm"
                >
                  {ownerAgent ? t("openAgent") : t("attachToAgent")}
                </ButtonLink>
              ) : null}
              {disabledLegacy ||
              lifecycleBlocked ||
              vmProvisioning ? null : running ? (
                <>
                  <SandboxLifecycleForm
                    workspace={slug}
                    sandboxId={sandbox.id}
                    deploymentId={sandbox.deploymentId}
                    operation="stop"
                    variant="secondary"
                  />
                  <SandboxLifecycleForm
                    workspace={slug}
                    sandboxId={sandbox.id}
                    deploymentId={sandbox.deploymentId}
                    operation="restart"
                    variant="secondary"
                  />
                </>
              ) : (
                <SandboxLifecycleForm
                  workspace={slug}
                  sandboxId={sandbox.id}
                  deploymentId={sandbox.deploymentId}
                  operation="start"
                  variant="primary"
                />
              )}
              {canManageComputer ? (
                <ComputerRebuildButton
                  workspace={slug}
                  sandboxId={sandbox.id}
                  deploymentId={sandbox.deploymentId}
                  sandboxName={sandbox.name}
                  rebuildable={Boolean(vmLayout?.rebuildable)}
                  disabled={
                    lifecycleBlocked ||
                    !["running", "stopped", "error"].includes(status)
                  }
                />
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {sandbox.role !== "external" ? (
              <>
                <span>{t("ownerAgent")}</span>
                {ownerAgent ? (
                  <ButtonLink
                    href={`/app/${slug}/agents/${ownerAgent.id}?settings=sandboxes`}
                    variant="ghost"
                    size="sm"
                  >
                    {ownerAgent.name}
                  </ButtonLink>
                ) : (
                  <span>{t("ownerAgentUnavailable")}</span>
                )}
                {template ? <span>{t("templateFixed")}</span> : null}
              </>
            ) : (
              <>
                <span>{t("attachedAgents")}</span>
                {sandbox.externalAgentLinks.length ? (
                  sandbox.externalAgentLinks.map((link) => (
                    <ButtonLink
                      key={link.agent.id}
                      href={`/app/${slug}/agents/${link.agent.id}?settings=sandboxes`}
                      variant="ghost"
                      size="sm"
                    >
                      {link.agent.name}
                      <span className="text-muted-foreground">
                        {isExternalSandboxAccess(link.access)
                          ? t(`access.${link.access}`)
                          : link.access}
                      </span>
                    </ButtonLink>
                  ))
                ) : (
                  <span>{t("noAttachedAgents")}</span>
                )}
              </>
            )}
          </div>
          {sandbox.role !== "external" ? (
            <p className="text-sm leading-6 text-muted-foreground">
              {sandbox.role === "runtime"
                ? t("runtimeLifecycleDescription", {
                    policy: t(
                      autoStop.enabled
                        ? "runtimeAutoStopEnabled"
                        : "runtimeAutoStopDisabled",
                    ),
                  })
                : t(template ? "templateDescription" : "historyDescription")}
            </p>
          ) : null}

          {showConnectorSetup && connector ? (
            <DashboardPanel
              title={t("connectorSetup")}
              description={t(
                "runThisCommandOnTheUserMachineTheClientConnectsBackToThePlatformOverWebsocketAndExecutesSandboxOperationsLocally",
              )}
            >
              {connectorSettings}
            </DashboardPanel>
          ) : (
            <SandboxWorkspace
              key={`${sandbox.id}:${canUseConsole ? (connectorLive?.connectedAt ?? "ready") : "offline"}`}
              workspace={slug}
              sandboxId={sandbox.id}
              displays={displays}
              computer={
                computerSetup
                  ? {
                      setup: computerSetup,
                      egress: computerEgress,
                      timeZone,
                    }
                  : null
              }
              initialView={typeof tab === "string" ? tab : undefined}
              deploymentId={sandbox.deploymentId}
              running={canUseConsole}
              offlineHint={
                vmProvisioning
                  ? t("batchMessage.provisioning")
                  : sandbox.role === "runtime"
                    ? t("runtimeOfflineHint")
                    : template
                      ? t("templateOfflineHint")
                      : sandbox.role === "history"
                        ? t("historyOfflineHint")
                        : undefined
              }
              initialPath={initialDirectory.path}
              initialEntries={initialDirectory.entries}
              terminalSubtitle={sandbox.name}
              workspaceRoot={
                sandbox.kind === "connector" ? connectorRoot : undefined
              }
              waitingForConnector={connectorWaiting}
            />
          )}
        </section>
      </DashboardPage>
    </>
  );
}
