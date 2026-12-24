"use client";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { BouncyAccordion } from "@/components/motion/bouncy-accordion";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import { Input } from "@/components/motion/input";
import { Switch } from "@/components/motion/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/motion/tabs";
import {
  DialogCancel,
  DialogFooter,
  DialogHeader,
} from "@/components/dashboard/dialog";
import { CopyButton } from "./CopyButton";

import { FormSelect } from "@/components/ui/FormSelect";

import { ButtonLink, Button } from "@/components/motion/button";

import { useEffect, useId, useMemo, useState } from "react";
import { useTranslations } from "next-intl";

import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Box,
  Braces,
  Clock3,
  KeyRound,
  Loader2,
  Play,
  PlugZap,
  Power,
  RotateCcw,
  Search,
} from "lucide-react";
import {
  connectMcpInspectorAction,
  runMcpInspectorToolAction,
} from "@/lib/workspace/inspector-actions";
import { runMcpConsoleToolAction } from "@/lib/workspace/actions";
import { startSandboxAction } from "@/lib/sandboxes/actions";
import { useLifecycleResultMessage } from "@/components/dashboard/sandboxes/SandboxLifecycleForm";

type SchemaProperty = {
  type?: string | string[];
  description?: string;
  default?: unknown;
  enum?: unknown[];
};

type Tool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown> & {
    properties?: Record<string, SchemaProperty>;
    required?: string[];
  };
  outputSchema?: Record<string, unknown>;
  annotations?: { destructiveHint?: boolean; readOnlyHint?: boolean };
};

type InspectorLog = {
  request: Record<string, unknown>;
  response: unknown;
  durationMs: number;
};

export type InspectorSandbox = {
  id: string;
  name: string;
  kind: string;
  running: boolean;
  networkEnabled: boolean;
};

const UNSET_SENTINEL = "__toolplane_unset__";

function primaryPropertyType(prop: SchemaProperty | undefined): string {
  if (!prop) return "string";
  if (typeof prop.type === "string") return prop.type;
  if (Array.isArray(prop.type)) {
    const nonNull = prop.type.find((item) => item !== "null");
    if (typeof nonNull === "string") return nonNull;
    if (typeof prop.type[0] === "string") return prop.type[0];
  }
  return "string";
}

function defaultForProperty(prop: SchemaProperty): unknown {
  if (prop.default !== undefined) return prop.default;
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return prop.enum[0];
  switch (primaryPropertyType(prop)) {
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return false;
    case "array":
      return [];
    case "object":
      return {};
    default:
      return "";
  }
}

function skeletonArgs(tool: Tool | undefined): string {
  const props = tool?.inputSchema?.properties ?? {};
  const required = new Set(
    Array.isArray(tool?.inputSchema?.required) ? tool.inputSchema.required : [],
  );
  const obj: Record<string, unknown> = {};
  for (const [key, def] of Object.entries(props)) {
    if (required.has(key) || def.default !== undefined) {
      obj[key] = defaultForProperty(def);
    }
  }
  return JSON.stringify(obj, null, 2);
}

function parseArgsObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function formatResultText(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function ToolPlayground({
  deploymentId,
  workspace,
  tools,
  sandboxes = [],
  connectedSandboxId,
  credentialsRequired = false,
  defaultRuntime = false,
  selectedToolName,
  onSelectTool,
  hideToolList = false,
  hideHeader = false,
  hideSchemas = false,
}: {
  deploymentId: string;
  workspace: string;
  tools: Tool[];
  sandboxes?: InspectorSandbox[];
  connectedSandboxId?: string;
  credentialsRequired?: boolean;
  defaultRuntime?: boolean;
  selectedToolName?: string;
  onSelectTool?: (name: string) => void;
  hideToolList?: boolean;
  hideHeader?: boolean;
  hideSchemas?: boolean;
}) {
  const t = useTranslations("console.mcp");
  const common = useTranslations("common");
  const router = useRouter();
  const lifecycleResultMessage = useLifecycleResultMessage();
  const argumentsId = useId();
  const sandboxSelectId = useId();
  const [toolFilter, setToolFilter] = useState("");
  const [confirmDestructiveOpen, setConfirmDestructiveOpen] = useState(false);
  const initialSandboxId =
    sandboxes.find((sandbox) => sandbox.id === connectedSandboxId)?.id ??
    sandboxes.find((sandbox) => sandbox.networkEnabled)?.id ??
    sandboxes[0]?.id ??
    "";
  const initiallyConnected =
    defaultRuntime || connectedSandboxId === initialSandboxId;
  const [sandboxId, setSandboxId] = useState(initialSandboxId);
  const [activeSandboxId, setActiveSandboxId] = useState(
    initiallyConnected ? initialSandboxId : "",
  );
  const [availableTools, setAvailableTools] = useState<Tool[]>(
    initiallyConnected ? tools : [],
  );
  const [internalSelected, setInternalSelected] = useState(
    initiallyConnected ? (selectedToolName ?? tools[0]?.name ?? "") : "",
  );
  const selected =
    selectedToolName !== undefined ? selectedToolName : internalSelected;
  const current = availableTools.find((tool) => tool.name === selected);
  const [args, setArgs] = useState(() =>
    skeletonArgs(
      initiallyConnected
        ? (availableTools.find((tool) => tool.name === selected) ?? tools[0])
        : undefined,
    ),
  );
  const propertyEntries = useMemo(
    () =>
      Object.entries(
        (current?.inputSchema?.properties ?? {}) as Record<
          string,
          SchemaProperty
        >,
      ),
    [current],
  );
  const requiredSet = useMemo(
    () =>
      new Set(
        Array.isArray(current?.inputSchema?.required)
          ? current.inputSchema.required
          : [],
      ),
    [current],
  );
  const hasFormProperties = propertyEntries.length > 0;
  const [inputMode, setInputMode] = useState<"form" | "json">(
    hasFormProperties ? "form" : "json",
  );
  const [complexDrafts, setComplexDrafts] = useState<Record<string, string>>(
    {},
  );
  const [missingFields, setMissingFields] = useState<string[]>([]);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [startingSandboxId, setStartingSandboxId] = useState("");
  const [log, setLog] = useState<InspectorLog | null>(null);

  useEffect(() => {
    setAvailableTools(initiallyConnected ? tools : []);
  }, [initiallyConnected, tools]);

  useEffect(() => {
    if (selectedToolName === undefined) return;
    const nextTool = availableTools.find(
      (tool) => tool.name === selectedToolName,
    );
    const hasProps =
      Object.keys(nextTool?.inputSchema?.properties ?? {}).length > 0;
    setArgs(skeletonArgs(nextTool));
    setComplexDrafts({});
    setMissingFields([]);
    setInputMode(hasProps ? "form" : "json");
    setResult(null);
    setError(null);
    setLog(null);
  }, [availableTools, selectedToolName]);

  function onSelect(name: string) {
    if (selectedToolName === undefined) setInternalSelected(name);
    onSelectTool?.(name);
    const nextTool = availableTools.find((tool) => tool.name === name);
    const hasProps =
      Object.keys(nextTool?.inputSchema?.properties ?? {}).length > 0;
    setArgs(skeletonArgs(nextTool));
    setComplexDrafts({});
    setMissingFields([]);
    setInputMode(hasProps ? "form" : "json");
    setResult(null);
    setError(null);
    setLog(null);
  }

  function inspectorError(error: string): string {
    if (error === "notAuthorized" || error === "deploymentNotFound")
      return t("toolAccessDenied");
    if (error === "invalidToolCall") return t("invalidToolCall");
    if (error === "toolDiscoveryFailed") return t("toolDiscoveryFailed");
    if (error === "sandboxRequired") return t("connectInspectorFirst");
    if (error === "sandboxNotRunning") return t("startSandboxFirst");
    if (error === "sandboxNetworkDisabled") return t("sandboxNetworkDisabled");
    if (error === "unsupportedTransport")
      return t("unsupportedInspectorTransport");
    if (error === "deploymentNotRunning")
      return t("requestFailedDeploymentRunning");
    if (error === "credentialsRequired")
      return t("connectorCredentialsRequired");
    if (error === "authenticationFailed")
      return t("connectorAuthenticationFailed");
    return t(defaultRuntime ? "toolCallFailed" : "sandboxConnectionFailed");
  }

  function onSandboxChange(nextSandboxId: string) {
    setSandboxId(nextSandboxId);
    setError(null);
    setResult(null);
    setLog(null);
    if (nextSandboxId !== activeSandboxId) {
      setAvailableTools([]);
      if (selectedToolName === undefined) setInternalSelected("");
      setArgs("{}");
    }
  }

  async function connectInspector() {
    if (!sandboxId) return;
    setConnecting(true);
    setError(null);
    try {
      const response = await connectMcpInspectorAction({
        workspace,
        deploymentId,
        sandboxId,
      });
      if (response.error) {
        setError(inspectorError(response.error));
        return;
      }
      const discovered = response.tools ?? [];
      setAvailableTools(discovered);
      setActiveSandboxId(sandboxId);
      if (selectedToolName === undefined) {
        setInternalSelected(discovered[0]?.name ?? "");
      }
      setArgs(skeletonArgs(discovered[0]));
      setComplexDrafts({});
      router.refresh();
    } catch {
      setError(t("sandboxConnectionFailed"));
    } finally {
      setConnecting(false);
    }
  }

  async function startSelectedSandbox() {
    if (!selectedSandbox) return;
    setStartingSandboxId(selectedSandbox.id);
    setError(null);
    const form = new FormData();
    form.set("workspace", workspace);
    form.set("sandboxId", selectedSandbox.id);
    try {
      const result = await startSandboxAction(form);
      if (result.outcome !== "success") {
        setStartingSandboxId("");
        setError(lifecycleResultMessage(result.message));
        return;
      }
      router.refresh();
    } catch {
      setStartingSandboxId("");
      setError(t("sandboxStartFailed"));
    }
  }

  function switchInputMode(next: "form" | "json") {
    if (next === inputMode) return;
    if (next === "form") {
      const parsed = parseArgsObject(args);
      if (!parsed) {
        setError(t("argumentsMustBeJsonObject"));
        return;
      }
      setError(null);
      setComplexDrafts({});
      setInputMode("form");
      return;
    }
    setError(null);
    setMissingFields([]);
    setInputMode("json");
  }

  function updateFormField(key: string, value: unknown, remove = false) {
    const base = parseArgsObject(args) ?? {};
    if (remove) {
      delete base[key];
    } else {
      base[key] = value;
    }
    setArgs(JSON.stringify(base, null, 2));
    setMissingFields((fields) => fields.filter((field) => field !== key));
    setError(null);
  }

  function formatArgumentsJson() {
    const parsed = parseArgsObject(args);
    if (!parsed) {
      setError(t("argumentsMustBeJsonObject"));
      return;
    }
    setError(null);
    setArgs(JSON.stringify(parsed, null, 2));
  }

  function resetArguments() {
    setArgs(skeletonArgs(current));
    setComplexDrafts({});
    setMissingFields([]);
    setError(null);
  }

  async function run(confirmedDestructive = false) {
    setLoading(true);
    setResult(null);
    setError(null);
    let parsedArgs: unknown = {};
    try {
      parsedArgs = args.trim() ? JSON.parse(args) : {};
    } catch {
      setError(t("argumentsMustBeValidJson"));
      setLoading(false);
      return;
    }
    try {
      if (
        !parsedArgs ||
        typeof parsedArgs !== "object" ||
        Array.isArray(parsedArgs)
      ) {
        setError(t("argumentsMustBeJsonObject"));
        return;
      }
      if (inputMode === "form") {
        for (const [key, rawDraft] of Object.entries(complexDrafts)) {
          const trimmed = rawDraft.trim();
          if (!trimmed) continue;
          try {
            (parsedArgs as Record<string, unknown>)[key] = JSON.parse(trimmed);
          } catch {
            setError(t("argumentsMustBeValidJson"));
            return;
          }
        }
        // JSON mode stays unchecked so an intentional empty value can be sent.
        const missing = [...requiredSet].filter((key) => {
          const value = (parsedArgs as Record<string, unknown>)[key];
          return value === undefined || value === "";
        });
        setMissingFields(missing);
        if (missing.length) {
          setError(
            t("requiredArgumentsMissing", { names: missing.join(", ") }),
          );
          return;
        }
      }
      if (current?.annotations?.destructiveHint && !confirmedDestructive) {
        setConfirmDestructiveOpen(true);
        return;
      }
      const request = {
        method: "tools/call",
        params: { name: selected, arguments: parsedArgs },
      };
      const startedAt = performance.now();
      const response = defaultRuntime
        ? await runMcpConsoleToolAction({
            workspace,
            deploymentId,
            toolName: selected,
            arguments: parsedArgs as Record<string, unknown>,
          })
        : await runMcpInspectorToolAction({
            workspace,
            deploymentId,
            sandboxId,
            toolName: selected,
            arguments: parsedArgs as Record<string, unknown>,
          });
      if (response.error) {
        setLog({
          request,
          response: null,
          durationMs: Math.round(performance.now() - startedAt),
        });
        setError(
          response.error === "toolCallFailed"
            ? t("toolCallFailed")
            : inspectorError(response.error),
        );
      } else {
        setLog({
          request,
          response: response.result ?? null,
          durationMs: Math.round(performance.now() - startedAt),
        });
        const content = (
          response.result?.content as { text?: string }[] | undefined
        )?.[0]?.text;
        setResult(
          content !== undefined
            ? formatResultText(content)
            : JSON.stringify(response.result, null, 2),
        );
      }
    } catch {
      setError(t("requestFailedDeploymentRunning"));
    } finally {
      setLoading(false);
    }
  }

  const filteredTools = useMemo(() => {
    const q = toolFilter.trim().toLowerCase();
    if (!q) return availableTools;
    return availableTools.filter((tool) =>
      `${tool.name} ${tool.title ?? ""} ${tool.description ?? ""}`
        .toLowerCase()
        .includes(q),
    );
  }, [availableTools, toolFilter]);

  const selectedSandbox = sandboxes.find((sandbox) => sandbox.id === sandboxId);
  const parsedArgsObject = useMemo(() => parseArgsObject(args) ?? {}, [args]);
  const hasOutputSchema = Boolean(
    current?.outputSchema && Object.keys(current.outputSchema).length > 0,
  );
  const toolReportedError =
    (log?.response as { isError?: boolean } | null | undefined)?.isError ===
    true;
  const showToolNav = !hideToolList && availableTools.length > 1;

  useEffect(() => {
    if (!startingSandboxId) return;
    if (selectedSandbox?.running) {
      const frame = window.requestAnimationFrame(() =>
        setStartingSandboxId(""),
      );
      return () => window.cancelAnimationFrame(frame);
    }
    const interval = window.setInterval(() => router.refresh(), 1_250);
    const timeout = window.setTimeout(() => setStartingSandboxId(""), 30_000);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(timeout);
    };
  }, [router, selectedSandbox?.running, startingSandboxId]);

  if (credentialsRequired) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/45 px-4 py-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">
            {t("connectorCredentialsRequired")}
          </p>
        </div>
        <ButtonLink
          href={`/app/${encodeURIComponent(workspace)}/mcp/${encodeURIComponent(deploymentId)}?tab=configuration#variables`}
          variant="secondary"
          size="sm"
        >
          {t("configureVariables")}
        </ButtonLink>
      </div>
    );
  }

  if (!defaultRuntime && sandboxes.length === 0) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted/45 px-4 py-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <Box className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">
            {t("inspectorRequiresSandbox")}
          </p>
        </div>
        <ButtonLink
          href={`/app/${encodeURIComponent(workspace)}/sandboxes`}
          variant="secondary"
          size="sm"
        >
          {t("createSandbox")}
        </ButtonLink>
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-5">
      {!defaultRuntime ? (
        <div className="flex flex-wrap items-end gap-2">
          <label
            htmlFor={sandboxSelectId}
            className="min-w-[15rem] flex-1 text-xs font-medium text-muted-foreground"
          >
            {t("inspectorSandbox")}
            <FormSelect
              id={sandboxSelectId}
              value={sandboxId}
              onValueChange={(value) => onSandboxChange(value)}
              label={t("inspectorSandbox")}
              options={sandboxes.map((sandbox) => ({
                value: sandbox.id,
                label: `${sandbox.name} · ${sandbox.kind}${sandbox.running ? "" : ` · ${t("sandboxStopped")}`}`,
                disabled: !sandbox.networkEnabled,
              }))}
            />
          </label>
          {selectedSandbox && !selectedSandbox.running ? (
            <Button
              type="button"
              onClick={startSelectedSandbox}
              disabled={startingSandboxId === selectedSandbox.id}
              variant="primary"
              size="sm"
            >
              {startingSandboxId === selectedSandbox.id ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Power className="size-4" />
              )}
              {startingSandboxId === selectedSandbox.id
                ? t("startingSandbox")
                : t("startSandbox")}
            </Button>
          ) : (
            <Button
              type="button"
              onClick={connectInspector}
              disabled={!selectedSandbox?.networkEnabled || connecting}
              variant="primary"
              size="sm"
            >
              {connecting ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <PlugZap className="size-4" />
              )}
              {connecting ? t("connectingInspector") : t("connectInspector")}
            </Button>
          )}
        </div>
      ) : null}

      {error && !availableTools.length ? (
        <pre
          role="alert"
          className="overflow-x-auto rounded-xl bg-destructive/10 p-3 text-xs text-destructive"
        >
          {error}
        </pre>
      ) : null}

      {!defaultRuntime && activeSandboxId !== sandboxId ? (
        <p className="text-sm text-muted-foreground">
          {t("connectInspectorHint")}
        </p>
      ) : availableTools.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("noToolsAvailable")}</p>
      ) : (
        <div
          className={`grid min-w-0 gap-5 ${
            showToolNav ? "lg:grid-cols-[15rem_minmax(0,1fr)]" : ""
          }`}
        >
          {showToolNav ? (
            <nav
              aria-label={t("inspectorTools")}
              className="max-h-[min(24rem,50dvh)] min-w-0 space-y-1.5 overflow-y-auto overscroll-contain scrollbar-hide lg:sticky lg:top-4 lg:self-start"
            >
              <p className="mb-2 text-xs font-medium text-muted-foreground">
                {t("inspectorTools")}
              </p>
              {availableTools.length > 5 ? (
                <div className="pb-1">
                  <Input
                    value={toolFilter}
                    onChange={setToolFilter}
                    placeholder={common("search")}
                    aria-label={common("search")}
                    leftIcon={<Search className="size-3.5" />}
                    className="w-full"
                  />
                </div>
              ) : null}
              {filteredTools.map((tool) => (
                <Button
                  key={tool.name}
                  type="button"
                  onClick={() => onSelect(tool.name)}
                  aria-pressed={selected === tool.name}
                  title={
                    tool.title ? `${tool.title} (${tool.name})` : tool.name
                  }
                  variant={selected === tool.name ? "secondary" : "ghost"}
                  size="sm"
                  className="w-full justify-start"
                >
                  <span className="truncate">{tool.title ?? tool.name}</span>
                </Button>
              ))}
            </nav>
          ) : null}

          <div className="min-w-0 space-y-4">
            {!hideHeader ? (
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  {availableTools.length > 1 ? (
                    <h3 className="break-all font-mono text-sm font-semibold text-foreground">
                      {current?.name}
                    </h3>
                  ) : null}
                  {current?.annotations?.readOnlyHint ? (
                    <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                      {t("readOnlyTool")}
                    </AnimatedBadge>
                  ) : null}
                  {current?.annotations?.destructiveHint ? (
                    <AnimatedBadge status="danger" size="sm" showIcon={false}>
                      <AlertTriangle className="size-3" />
                      {t("destructiveTool")}
                    </AnimatedBadge>
                  ) : null}
                </div>
                {current?.description ? (
                  <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere] text-sm leading-6 text-muted-foreground">
                    {current.description}
                  </p>
                ) : null}
              </div>
            ) : null}

            {!hideSchemas ? (
              <div
                className={`grid min-w-0 gap-4 ${
                  hasOutputSchema ? "xl:grid-cols-2" : ""
                }`}
              >
                <div className="min-w-0">
                  <p className="mb-1.5 inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <Braces className="size-3.5" />
                    {t("inputSchema")}
                  </p>
                  <pre className="max-h-64 overflow-auto rounded-xl bg-muted/55 p-3 font-mono text-xs leading-5 text-foreground">
                    {JSON.stringify(
                      current?.inputSchema ?? { type: "object" },
                      null,
                      2,
                    )}
                  </pre>
                </div>
                {hasOutputSchema ? (
                  <div className="min-w-0">
                    <p className="mb-1.5 inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                      <Braces className="size-3.5" />
                      {t("outputSchema")}
                    </p>
                    <pre className="max-h-64 overflow-auto rounded-xl bg-muted/55 p-3 font-mono text-xs leading-5 text-foreground">
                      {JSON.stringify(current?.outputSchema, null, 2)}
                    </pre>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <label
                    htmlFor={inputMode === "json" ? argumentsId : undefined}
                    className="text-xs font-medium text-muted-foreground"
                  >
                    {t("argumentsJson")}
                  </label>
                  {hasFormProperties ? (
                    <Tabs
                      variant="segment"
                      value={inputMode}
                      onValueChange={(next) =>
                        switchInputMode(next as "form" | "json")
                      }
                    >
                      <TabsList className="bg-muted/60">
                        <TabsTrigger
                          value="form"
                          className="px-2.5 py-0.5 text-xs"
                        >
                          {t("formMode")}
                        </TabsTrigger>
                        <TabsTrigger
                          value="json"
                          className="px-2.5 py-0.5 text-xs"
                        >
                          {t("jsonMode")}
                        </TabsTrigger>
                      </TabsList>
                    </Tabs>
                  ) : null}
                </div>
                <div className="flex items-center gap-1.5">
                  {inputMode === "json" ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={formatArgumentsJson}
                    >
                      <Braces className="size-3.5" aria-hidden="true" />
                      {t("formatJson")}
                    </Button>
                  ) : null}
                  {hasFormProperties ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={resetArguments}
                    >
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      {t("resetArguments")}
                    </Button>
                  ) : null}
                </div>
              </div>

              {inputMode === "form" && hasFormProperties ? (
                <div className="grid gap-3.5 rounded-xl border border-border bg-muted/20 p-3.5 sm:grid-cols-2">
                  {propertyEntries.map(([key, prop]) => {
                    const isRequired = requiredSet.has(key);
                    const propType = primaryPropertyType(prop);
                    const hasEnum =
                      Array.isArray(prop.enum) && prop.enum.length > 0;
                    const currentVal = parsedArgsObject[key];
                    const controlId = `${argumentsId}-${key}`;
                    const isComplex =
                      propType === "object" || propType === "array";

                    return (
                      <div
                        key={key}
                        className={`min-w-0 space-y-1.5 ${
                          isComplex ? "sm:col-span-2" : ""
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <label
                            htmlFor={controlId}
                            className="flex min-w-0 items-center gap-1.5 font-mono text-xs font-medium text-foreground"
                          >
                            <span className="truncate">{key}</span>
                            {isRequired ? (
                              <span
                                className="text-destructive"
                                title={t("required")}
                              >
                                *
                              </span>
                            ) : null}
                          </label>
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {hasEnum ? "enum" : propType}
                          </span>
                        </div>

                        {hasEnum ? (
                          <FormSelect
                            id={controlId}
                            label={key}
                            value={
                              currentVal === undefined
                                ? UNSET_SENTINEL
                                : JSON.stringify(currentVal)
                            }
                            onValueChange={(raw) => {
                              if (raw === UNSET_SENTINEL) {
                                updateFormField(key, undefined, true);
                                return;
                              }
                              const matched = prop.enum?.find(
                                (item) => JSON.stringify(item) === raw,
                              );
                              updateFormField(key, matched ?? raw);
                            }}
                            options={[
                              ...(!isRequired
                                ? [{ value: UNSET_SENTINEL, label: t("unset") }]
                                : []),
                              ...(prop.enum ?? []).map((item) => ({
                                value: JSON.stringify(item),
                                label:
                                  typeof item === "string"
                                    ? item
                                    : JSON.stringify(item),
                              })),
                            ]}
                          />
                        ) : propType === "boolean" ? (
                          isRequired ? (
                            <div className="flex h-9 items-center">
                              <Switch
                                checked={Boolean(currentVal)}
                                onCheckedChange={(checked) =>
                                  updateFormField(key, checked)
                                }
                                ariaLabel={key}
                              />
                            </div>
                          ) : (
                            <FormSelect
                              id={controlId}
                              label={key}
                              value={
                                typeof currentVal === "boolean"
                                  ? String(currentVal)
                                  : UNSET_SENTINEL
                              }
                              onValueChange={(raw) => {
                                if (raw === UNSET_SENTINEL) {
                                  updateFormField(key, undefined, true);
                                } else {
                                  updateFormField(key, raw === "true");
                                }
                              }}
                              options={[
                                { value: UNSET_SENTINEL, label: t("unset") },
                                { value: "true", label: t("booleanTrue") },
                                { value: "false", label: t("booleanFalse") },
                              ]}
                            />
                          )
                        ) : propType === "number" || propType === "integer" ? (
                          <Input
                            id={controlId}
                            type="number"
                            step={propType === "integer" ? "1" : "any"}
                            error={missingFields.includes(key)}
                            value={
                              typeof currentVal === "number"
                                ? String(currentVal)
                                : ""
                            }
                            placeholder={
                              prop.default !== undefined
                                ? String(prop.default)
                                : undefined
                            }
                            onChange={(raw) => {
                              if (!raw.trim()) {
                                updateFormField(key, undefined, !isRequired);
                                return;
                              }
                              const num = Number(raw);
                              if (Number.isFinite(num)) {
                                updateFormField(key, num);
                              }
                            }}
                            className="font-mono text-xs"
                          />
                        ) : isComplex ? (
                          <textarea
                            id={controlId}
                            aria-invalid={
                              missingFields.includes(key) || undefined
                            }
                            value={
                              complexDrafts[key] ??
                              (currentVal !== undefined
                                ? JSON.stringify(currentVal, null, 2)
                                : "")
                            }
                            placeholder={propType === "array" ? "[]" : "{}"}
                            spellCheck={false}
                            rows={3}
                            onChange={(event) => {
                              const raw = event.target.value;
                              setComplexDrafts((prev) => ({
                                ...prev,
                                [key]: raw,
                              }));
                              if (!raw.trim()) {
                                updateFormField(key, undefined, !isRequired);
                                return;
                              }
                              try {
                                const parsed = JSON.parse(raw);
                                updateFormField(key, parsed);
                              } catch {
                                /* Keep typing draft until JSON is valid. */
                              }
                            }}
                            className="w-full resize-y rounded-lg border border-border bg-background p-2.5 font-mono text-xs leading-5 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          />
                        ) : (
                          <Input
                            id={controlId}
                            type="text"
                            error={missingFields.includes(key)}
                            value={
                              typeof currentVal === "string"
                                ? currentVal
                                : currentVal !== undefined
                                  ? JSON.stringify(currentVal)
                                  : ""
                            }
                            placeholder={
                              prop.default !== undefined
                                ? String(prop.default)
                                : undefined
                            }
                            onChange={(raw) => {
                              if (!raw && !isRequired && prop.default !== "") {
                                updateFormField(key, undefined, true);
                              } else {
                                updateFormField(key, raw);
                              }
                            }}
                            className="font-mono text-xs"
                          />
                        )}

                        {prop.description ? (
                          <p className="text-[11px] leading-4 text-muted-foreground">
                            {prop.description}
                          </p>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <textarea
                  id={argumentsId}
                  value={args}
                  onChange={(e) => setArgs(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      if (!loading && selected) void run();
                    }
                  }}
                  spellCheck={false}
                  rows={Math.min(12, Math.max(5, args.split("\n").length))}
                  className="max-h-[50dvh] min-h-32 w-full resize-y rounded-lg border border-border bg-muted/35 p-3 font-mono text-xs leading-6 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                onClick={() => void run()}
                disabled={loading || !selected}
                variant="primary"
                size="sm"
              >
                {loading ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Play className="size-3.5" />
                )}
                {loading ? t("runningTool") : t("runTool")}
                {!loading && inputMode === "json" ? (
                  <kbd className="ml-1 hidden rounded border border-primary-foreground/30 px-1 font-mono text-[10px] opacity-80 sm:inline">
                    ⌘↵
                  </kbd>
                ) : null}
              </Button>
            </div>

            {error ? (
              <pre
                role="alert"
                className="overflow-x-auto rounded-xl bg-destructive/10 p-3 text-xs text-destructive"
              >
                {error}
              </pre>
            ) : null}
            {result !== null ? (
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <p
                      className={`text-xs font-medium ${
                        toolReportedError
                          ? "text-destructive"
                          : "text-muted-foreground"
                      }`}
                    >
                      {t(
                        toolReportedError ? "toolReturnedError" : "toolResult",
                      )}
                    </p>
                    {log ? (
                      <AnimatedBadge
                        status="neutral"
                        size="sm"
                        showIcon={false}
                      >
                        {log.durationMs} ms
                      </AnimatedBadge>
                    ) : null}
                  </div>
                  <CopyButton text={result} />
                </div>
                <pre
                  role={toolReportedError ? "alert" : "status"}
                  className={`max-h-96 overflow-auto rounded-xl p-3 font-mono text-xs leading-5 ${
                    toolReportedError
                      ? "bg-destructive/10 text-destructive"
                      : "border border-border bg-muted/45 text-foreground"
                  }`}
                >
                  {result}
                </pre>
              </div>
            ) : null}
            {log ? (
              <BouncyAccordion
                items={[
                  {
                    id: "details",
                    title: (
                      <>
                        <Clock3 className="size-3.5" />
                        {t("requestLog")} · {log.durationMs} ms
                      </>
                    ),
                    description: (
                      <div className="mt-3 grid min-w-0 gap-4 xl:grid-cols-2">
                        <div className="min-w-0">
                          <p className="mb-1.5 text-xs font-medium text-muted-foreground">
                            {t("request")}
                          </p>
                          <pre className="max-h-72 overflow-auto rounded-xl bg-muted/55 p-3 font-mono text-xs leading-5 text-foreground">
                            {JSON.stringify(log.request, null, 2)}
                          </pre>
                        </div>
                        <div className="min-w-0">
                          <p className="mb-1.5 text-xs font-medium text-muted-foreground">
                            {t("response")}
                          </p>
                          <pre className="max-h-72 overflow-auto rounded-xl bg-muted/55 p-3 font-mono text-xs leading-5 text-foreground">
                            {JSON.stringify(log.response, null, 2)}
                          </pre>
                        </div>
                      </div>
                    ),
                  },
                ]}
              />
            ) : null}
          </div>
        </div>
      )}
      <CenterMorphModal
        open={confirmDestructiveOpen}
        onOpenChange={setConfirmDestructiveOpen}
      >
        <CenterMorphModalContent
          ariaLabel={t("destructiveTool")}
          closeButtonLabel={common("close")}
          className="max-w-md"
        >
          <DialogHeader
            title={t("destructiveTool")}
            description={t("confirmDestructiveTool")}
          />
          <DialogFooter cancel={<DialogCancel />}>
            <Button
              type="button"
              variant="primary"
              size="md"
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => {
                setConfirmDestructiveOpen(false);
                void run(true);
              }}
            >
              {t("runTool")}
            </Button>
          </DialogFooter>
        </CenterMorphModalContent>
      </CenterMorphModal>
    </div>
  );
}
