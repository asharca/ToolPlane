"use client";

import { useActionState, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import {
  AlertTriangle,
  ArrowUpRight,
  Save,
  Search,
  Wrench,
  X,
} from "lucide-react";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button, ButtonLink } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { Switch } from "@/components/motion/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/motion/tabs";
import { FormCheckbox } from "@/components/ui/FormCheckbox";
import type { McpToolDefinition } from "@/lib/process/mcp-tool-catalog";
import { deploymentStatusLabelKey } from "@/lib/workspace/deployment-status";
import {
  updateMcpToolExposureAction,
  type McpToolExposureActionState,
} from "@/lib/workspace/actions";
import { cn } from "@/lib/utils";
import { CopyButton } from "./CopyButton";
import { DashboardEmptyState } from "./DashboardUI";
import {
  McpConnectedChips,
  type McpConnectedObject,
} from "./McpConnectedChips";
import { McpToolParametersView } from "./McpToolCatalog";
import { ToolPlayground } from "./ToolPlayground";
import { notify } from "./Toaster";

type Mode = "all" | "allowlist";
type InspectorTab = "test" | "schema";

function signature(
  mode: Mode,
  selected: Iterable<string>,
  publicInvocable: boolean,
) {
  return JSON.stringify([
    mode,
    mode === "allowlist" ? [...selected].sort() : [],
    publicInvocable,
  ]);
}

/**
 * Unified Tools workbench combining deployment-level tool exposure controls
 * with interactive schema inspection and live tool testing.
 */
export function McpToolsWorkbench({
  workspace,
  deploymentId,
  tools,
  initialMode,
  initialAllowedTools,
  initialPublicInvocable = false,
  editable,
  status,
  connected,
  toolBasePath,
  runtimeLogsHref,
}: {
  workspace: string;
  deploymentId: string;
  tools: McpToolDefinition[];
  initialMode: Mode;
  initialAllowedTools: string[];
  initialPublicInvocable?: boolean;
  editable: boolean;
  status: string;
  connected: McpConnectedObject[];
  toolBasePath: string;
  runtimeLogsHref: string;
}) {
  const t = useTranslations("console.mcp");
  const common = useTranslations("common");
  const sandboxTranslations = useTranslations("console.sandboxes");
  const statusLabel = sandboxTranslations(deploymentStatusLabelKey(status));
  const [toolFilter, setToolFilter] = useState("");
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>(
    editable ? "test" : "schema",
  );
  const [saved, setSaved] = useState(() =>
    signature(initialMode, initialAllowedTools, initialPublicInvocable),
  );
  const [state, formAction, isPending] = useActionState<
    McpToolExposureActionState,
    FormData
  >(async (previous, formData) => {
    const result = await updateMcpToolExposureAction(previous, formData);
    if (result.savedAt) {
      setSaved(
        signature(
          formData.get("mode") === "allowlist" ? "allowlist" : "all",
          formData.getAll("toolName").map(String),
          formData.get("publicInvocable") === "on",
        ),
      );
      notify(t("toolExposureSaved"));
    }
    return result;
  }, {});
  const [mode, setMode] = useState<Mode>(initialMode);
  const [selected, setSelected] = useState(
    () =>
      new Set(
        initialMode === "all"
          ? tools.map((tool) => tool.name)
          : initialAllowedTools,
      ),
  );
  const [publicInvocable, setPublicInvocable] = useState(
    initialPublicInvocable,
  );

  const entries = useMemo(() => {
    const byName = new Map<string, McpToolDefinition & { available: boolean }>(
      tools.map((tool) => [tool.name, { ...tool, available: true }]),
    );
    if (mode === "allowlist") {
      for (const name of selected) {
        if (!byName.has(name)) byName.set(name, { name, available: false });
      }
    }
    return [...byName.values()];
  }, [mode, selected, tools]);

  const [activeToolName, setActiveToolName] = useState<string>(
    () => entries[0]?.name ?? "",
  );

  const filteredEntries = useMemo(() => {
    const q = toolFilter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((tool) =>
      `${tool.name} ${tool.title ?? ""} ${tool.description ?? ""}`
        .toLowerCase()
        .includes(q),
    );
  }, [entries, toolFilter]);

  const activeTool =
    entries.find((entry) => entry.name === activeToolName) ??
    filteredEntries[0] ??
    entries[0] ??
    null;

  const enabledCount =
    mode === "all"
      ? tools.length
      : tools.filter((tool) => selected.has(tool.name)).length;
  const publicAllowed = mode === "allowlist" && selected.size > 0;
  const effectivePublic = publicInvocable && publicAllowed;
  const current = signature(mode, selected, effectivePublic);
  const dirty = current !== saved;
  const locked = !editable || isPending;

  const selectMode = (next: Mode) => {
    if (next === mode) return;
    if (next === "allowlist") {
      setSelected(new Set(tools.map((tool) => tool.name)));
    }
    setMode(next);
  };

  const toggleTool = (name: string) => {
    if (mode === "all") {
      setSelected(
        new Set(
          tools
            .map((tool) => tool.name)
            .filter((toolName) => toolName !== name),
        ),
      );
      setMode("allowlist");
      return;
    }
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const schemaLabels = {
    description: t("toolCatalogDescription"),
    descriptionColumn: t("descriptionColumn"),
    inputSchema: t("inputSchema"),
    outputSchema: t("outputSchema"),
    schemaJson: t("schemaJson"),
    parameter: t("parameter"),
    type: t("type"),
    required: t("required"),
    defaultValue: t("defaultValue"),
    noArguments: t("noArguments"),
  };

  return (
    <form
      action={formAction}
      onKeyDown={(event) => {
        if (
          event.key === "Enter" &&
          event.target instanceof HTMLInputElement &&
          event.target.type !== "submit"
        ) {
          event.preventDefault();
        }
      }}
      className="min-w-0 space-y-4"
    >
      <input type="hidden" name="workspace" value={workspace} />
      <input type="hidden" name="deploymentId" value={deploymentId} />
      <input type="hidden" name="mode" value={mode} />
      {mode === "allowlist"
        ? [...selected].map((name) => (
            <input key={name} type="hidden" name="toolName" value={name} />
          ))
        : null}
      {effectivePublic ? (
        <input type="hidden" name="publicInvocable" value="on" />
      ) : null}

      <section className="overflow-hidden rounded-xl border border-border bg-card">
        <header className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <Wrench className="size-4 shrink-0 text-muted-foreground" />
            <h2 className="text-sm font-semibold text-foreground">
              {t("toolAccess")}
            </h2>
            <span
              title={t("toolsExposedSummary", {
                count: enabledCount,
                total: tools.length,
              })}
              className="rounded-full bg-muted px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground"
            >
              {enabledCount}/{tools.length}
            </span>
            {editable ? (
              <Tabs
                variant="segment"
                value={mode}
                onValueChange={(value) => selectMode(value as Mode)}
              >
                <TabsList aria-label={t("toolAccess")} className="bg-muted/60">
                  <TabsTrigger
                    value="all"
                    disabled={isPending}
                    className="px-2.5 py-1 text-xs"
                  >
                    {t("allTools")}
                  </TabsTrigger>
                  <TabsTrigger
                    value="allowlist"
                    disabled={isPending}
                    className="px-2.5 py-1 text-xs"
                  >
                    {t("selectedTools")}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            ) : (
              <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                {mode === "all" ? t("allTools") : t("selectedTools")}
              </AnimatedBadge>
            )}
            {editable && mode === "allowlist" && entries.length ? (
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isPending}
                  onClick={() =>
                    setSelected(new Set(tools.map((tool) => tool.name)))
                  }
                >
                  {t("selectAllTools")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isPending || selected.size === 0}
                  onClick={() => setSelected(new Set())}
                >
                  {t("clearToolSelection")}
                </Button>
              </div>
            ) : null}
          </div>

          {editable ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {dirty ? (
                <AnimatedBadge status="warning" size="sm" showIcon={false}>
                  {common("unsavedChanges")}
                </AnimatedBadge>
              ) : null}
              <Button
                type="submit"
                disabled={!dirty || isPending}
                variant="primary"
                size="sm"
              >
                <Save className="size-3.5" aria-hidden="true" />
                {isPending ? t("savingToolExposure") : t("saveToolExposure")}
              </Button>
            </div>
          ) : null}
        </header>

        {state.error ? (
          <div className="border-t border-border px-4 py-2.5 sm:px-5">
            <p role="alert" className="text-sm text-destructive">
              {t(state.error)}
            </p>
          </div>
        ) : null}

        {connected.length > 0 || editable ? (
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2.5 border-t border-border bg-muted/20 px-4 py-2.5 sm:px-5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
              {mode === "all" ? (
                <span className="text-xs text-muted-foreground">
                  {t("allCurrentAndFutureTools")}
                </span>
              ) : null}
              {connected.length ? (
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="text-xs text-muted-foreground">
                    {t("connectedTo")}
                  </span>
                  <McpConnectedChips objects={connected} />
                </div>
              ) : null}
            </div>

            {editable ? (
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <FormCheckbox
                  checked={effectivePublic}
                  onCheckedChange={setPublicInvocable}
                  disabled={isPending || !publicAllowed}
                  label={t("publicAgentInvocable")}
                />
                <span className="text-xs text-muted-foreground">
                  {t("publicAgentInvocableHelp")}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {entries.length === 0 ? (
        <DashboardEmptyState
          icon={Wrench}
          title={editable ? t("mcpReportedNoTools") : t("toolsUnavailable")}
          description={
            editable ? undefined : t("deploymentNotRunningTools", { status })
          }
          actions={
            editable ? undefined : (
              <ButtonLink href={runtimeLogsHref} variant="secondary" size="sm">
                {t("viewRuntimeLogs")}
              </ButtonLink>
            )
          }
          className="min-h-48 rounded-xl border border-dashed border-border bg-card/50"
        />
      ) : (
        <section className="grid min-w-0 overflow-hidden rounded-xl border border-border bg-card lg:grid-cols-[minmax(17rem,21rem)_minmax(0,1fr)]">
          <aside className="flex min-w-0 flex-col border-b border-border lg:border-r lg:border-b-0">
            {entries.length > 3 ? (
              <div className="border-b border-border p-3">
                <Input
                  value={toolFilter}
                  onChange={setToolFilter}
                  placeholder={common("search")}
                  aria-label={common("search")}
                  leftIcon={<Search className="size-3.5" />}
                  rightIcon={
                    toolFilter ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        onClick={() => setToolFilter("")}
                        aria-label={t("clearSearch")}
                      >
                        <X className="size-3.5" />
                      </Button>
                    ) : undefined
                  }
                />
              </div>
            ) : null}

            <div className="max-h-[min(36rem,calc(100dvh-20rem))] min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-hide">
              {filteredEntries.length === 0 ? (
                <p className="px-4 py-8 text-center text-xs text-muted-foreground">
                  {common("noResults")}
                </p>
              ) : (
                <ul className="divide-y divide-border/60">
                  {filteredEntries.map((tool) => {
                    const enabled = mode === "all" || selected.has(tool.name);
                    const isActive = activeTool?.name === tool.name;
                    const description = tool.description?.trim();
                    return (
                      <li
                        key={tool.name}
                        className={cn(
                          "flex min-w-0 items-center gap-3 px-3.5 py-2.5 transition-colors",
                          isActive ? "bg-muted/70" : "hover:bg-muted/35",
                        )}
                      >
                        <Switch
                          checked={enabled}
                          onCheckedChange={() => toggleTool(tool.name)}
                          disabled={locked}
                          ariaLabel={tool.name}
                        />
                        <button
                          type="button"
                          onClick={() => setActiveToolName(tool.name)}
                          aria-pressed={isActive}
                          className="min-w-0 flex-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-md px-1 py-0.5"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <code
                              className={cn(
                                "truncate font-mono text-xs font-medium",
                                enabled
                                  ? "text-foreground"
                                  : "text-muted-foreground",
                              )}
                            >
                              {tool.name}
                            </code>
                            {!tool.available ? (
                              <AnimatedBadge
                                status="neutral"
                                size="sm"
                                showIcon={false}
                              >
                                {t("currentlyUnavailable")}
                              </AnimatedBadge>
                            ) : tool.annotations?.destructiveHint ? (
                              <AlertTriangle
                                className="size-3 shrink-0 text-destructive"
                                aria-label={t("destructiveTool")}
                              />
                            ) : null}
                          </div>
                          {description ? (
                            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                              {description}
                            </p>
                          ) : tool.title && tool.title !== tool.name ? (
                            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
                              {tool.title}
                            </p>
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </aside>

          <div className="min-w-0 p-4 sm:p-5">
            {!activeTool ? (
              <DashboardEmptyState
                icon={Wrench}
                description={t("selectToolHint")}
                className="min-h-60"
              />
            ) : (
              <div className="min-w-0 space-y-4">
                <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3.5">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <h3 className="break-all text-base font-semibold text-foreground">
                        {activeTool.title ??
                          activeTool.annotations?.title ??
                          activeTool.name}
                      </h3>
                      {activeTool.annotations?.readOnlyHint ? (
                        <AnimatedBadge
                          status="neutral"
                          size="sm"
                          showIcon={false}
                        >
                          {t("readOnlyTool")}
                        </AnimatedBadge>
                      ) : null}
                      {activeTool.annotations?.destructiveHint ? (
                        <AnimatedBadge
                          status="danger"
                          size="sm"
                          showIcon={false}
                        >
                          <AlertTriangle className="size-3" />
                          {t("destructiveTool")}
                        </AnimatedBadge>
                      ) : null}
                      {!activeTool.available ? (
                        <AnimatedBadge
                          status="neutral"
                          size="sm"
                          showIcon={false}
                        >
                          {t("currentlyUnavailable")}
                        </AnimatedBadge>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="break-all font-mono text-xs text-muted-foreground">
                        {activeTool.name}
                      </code>
                      <CopyButton text={activeTool.name} />
                    </div>
                    <p className="whitespace-pre-wrap [overflow-wrap:anywhere] pt-1 text-sm leading-6 text-muted-foreground">
                      {activeTool.description?.trim() || t("noDescription")}
                    </p>
                  </div>

                  {activeTool.available ? (
                    <ButtonLink
                      href={`${toolBasePath}/${encodeURIComponent(activeTool.name)}`}
                      variant="ghost"
                      size="sm"
                      className="shrink-0"
                    >
                      {t("openToolPage")}
                      <ArrowUpRight className="size-3.5" aria-hidden="true" />
                    </ButtonLink>
                  ) : null}
                </header>

                <Tabs
                  variant="underline"
                  value={inspectorTab}
                  onValueChange={(value) =>
                    setInspectorTab(value as InspectorTab)
                  }
                >
                  <TabsList>
                    <TabsTrigger value="test">{t("testTab")}</TabsTrigger>
                    <TabsTrigger value="schema">{t("schemaTab")}</TabsTrigger>
                  </TabsList>
                </Tabs>

                {inspectorTab === "test" ? (
                  editable && activeTool.available ? (
                    <ToolPlayground
                      key={activeTool.name}
                      workspace={workspace}
                      deploymentId={deploymentId}
                      tools={[activeTool]}
                      selectedToolName={activeTool.name}
                      defaultRuntime
                      hideToolList
                      hideHeader
                      hideSchemas
                    />
                  ) : (
                    <DashboardEmptyState
                      icon={Wrench}
                      title={t("toolTestingUnavailable")}
                      description={
                        activeTool.available
                          ? t("deploymentNotRunningTesting", {
                              status: statusLabel,
                            })
                          : t("currentlyUnavailable")
                      }
                      actions={
                        activeTool.available ? (
                          <ButtonLink
                            href={runtimeLogsHref}
                            variant="secondary"
                            size="sm"
                          >
                            {t("viewRuntimeLogs")}
                          </ButtonLink>
                        ) : undefined
                      }
                      className="min-h-40 rounded-xl border border-dashed border-border"
                    />
                  )
                ) : (
                  <McpToolParametersView
                    tool={activeTool}
                    labels={schemaLabels}
                  />
                )}
              </div>
            )}
          </div>
        </section>
      )}
    </form>
  );
}
