"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useActionState, useId, useMemo, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  KeyRound,
} from "lucide-react";
import {
  Alert,
  AlertContent,
  AlertDescription,
  AlertIcon,
  AlertTitle,
} from "@/components/motion/alert";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button } from "@/components/motion/button";
import { Checkbox } from "@/components/motion/checkbox";
import { DeleteButton } from "@/components/motion/delete-button";
import { DigitSwap } from "@/components/motion/digit-swap";
import { Input } from "@/components/motion/input";
import { FormSelect } from "@/components/ui/FormSelect";
import { createTokenAction, revokeTokenAction } from "@/lib/auth/actions";
import type { TokenState } from "@/lib/auth/actions";
import { apiRequest } from "@/lib/client/api";
import { CopyButton } from "./CopyButton";
import { DashboardEmptyState, DashboardPanel } from "./DashboardUI";
import { SubmitButton } from "./SubmitButton";
import { notify } from "./Toaster";
import { DialogField } from "./dialog";

export type TokenScopeOption = {
  id: string;
  name: string;
};

export type TokenView = {
  id: string;
  name: string;
  prefix: string;
  scopeKind?: "personal" | "scoped";
  deploymentIds?: string[];
  agentIds?: string[];
  toolMode?: "all" | "readonly" | "allowlist";
  allowedTools?: string[];
  rpmLimit?: number | null;
  expiresAt?: string | null;
  lastUsedAt: string | null;
  createdAt: string;
};

type CreateTokenResponse = {
  token: string;
  record: {
    id: string;
    name: string;
    prefix: string;
    scopeKind: "personal" | "scoped";
    deploymentIds: string[];
    agentIds: string[];
    toolMode: "all" | "readonly" | "allowlist";
    allowedTools: string[];
    rpmLimit: number | null;
    expiresAt: string | null;
    lastUsedAt: string | null;
    createdAt: string;
  };
};

function maskSecretToken(token: string) {
  if (token.length <= 4) return "•".repeat(token.length);
  return `${"•".repeat(Math.min(token.length - 4, 20))}${token.slice(-4)}`;
}

function CreateButton() {
  const t = useTranslations("console.tokens");
  return (
    <SubmitButton
      pendingLabel={t("creating")}
      flash={false}
      variant="primary"
      size="md"
    >
      {t("createToken")}
    </SubmitButton>
  );
}

function NewTokenReveal({ token }: { token: string }) {
  const t = useTranslations("console.tokens");
  const commonT = useTranslations("console.common");
  const [revealed, setRevealed] = useState(true);

  return (
    <Alert variant="success" className="border border-border">
      <AlertIcon />
      <AlertContent>
        <AlertTitle className="text-xs font-medium">
          {t("copyThisTokenNowYouWontBeAbleToSeeItAgain")}
        </AlertTitle>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-card px-2.5 py-1.5 text-foreground">
            <DigitSwap
              value={revealed ? token : maskSecretToken(token)}
              animationKey={revealed ? "revealed" : "masked"}
              direction={revealed ? "up" : "down"}
              suffixLength={4}
              glyphClassName={
                revealed ? "text-foreground" : "text-muted-foreground"
              }
              suffixClassName="text-foreground"
              className="font-mono text-xs sm:text-sm"
            />
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={revealed ? commonT("hideValue") : commonT("showValue")}
            aria-pressed={!revealed}
            onClick={() => setRevealed((current) => !current)}
            className="shrink-0"
          >
            {revealed ? (
              <EyeOff className="size-4" aria-hidden="true" />
            ) : (
              <Eye className="size-4" aria-hidden="true" />
            )}
          </Button>
          <CopyButton text={token} label={t("copy")} className="shrink-0" />
        </div>
      </AlertContent>
    </Alert>
  );
}

export function TokenManager({
  tokens,
  workspaceSlug = "",
  deployments = [],
  agents = [],
  defaultPreset = "personal",
  showHubLink = false,
  title,
  description,
}: {
  tokens: TokenView[];
  workspaceSlug?: string;
  deployments?: TokenScopeOption[];
  agents?: TokenScopeOption[];
  defaultPreset?: "personal" | "scoped";
  showHubLink?: boolean;
  title?: string;
  description?: string;
}) {
  const t = useTranslations("console.tokens");
  const common = useTranslations("common");
  const format = useFormatter();
  const router = useRouter();
  const idPrefix = useId();
  const [state, formAction] = useActionState<TokenState, FormData>(
    createTokenAction,
    {},
  );
  const [localTokens, setLocalTokens] = useState<TokenView[]>(tokens);
  const [propSnapshot, setPropSnapshot] = useState<TokenView[]>(tokens);
  if (tokens !== propSnapshot) {
    setPropSnapshot(tokens);
    setLocalTokens(tokens);
  }

  const [tokenName, setTokenName] = useState("");
  const [preset, setPreset] = useState<"personal" | "scoped">(
    workspaceSlug ? defaultPreset : "personal",
  );
  const [scopeOpen, setScopeOpen] = useState(false);
  const [selectedDeploymentIds, setSelectedDeploymentIds] = useState<string[]>(
    [],
  );
  const [selectedAgentIds, setSelectedAgentIds] = useState<string[]>([]);
  const [toolMode, setToolMode] = useState<"all" | "readonly" | "allowlist">(
    "all",
  );
  const [allowedToolsText, setAllowedToolsText] = useState("");
  const [expiresInDays, setExpiresInDays] = useState("");
  const [rpmLimit, setRpmLimit] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [apiError, setApiError] = useState("");
  const [apiCreatedToken, setApiCreatedToken] = useState<string | null>(null);

  const [createdToken, setCreatedToken] = useState(state.token);
  const [dismissedToken, setDismissedToken] = useState<string | null>(null);
  if (createdToken !== state.token) {
    setCreatedToken(state.token);
    setDismissedToken(null);
    if (state.token) setTokenName("");
  }

  const deploymentNames = useMemo(
    () => new Map(deployments.map((item) => [item.id, item.name])),
    [deployments],
  );
  const agentNames = useMemo(
    () => new Map(agents.map((item) => [item.id, item.name])),
    [agents],
  );

  const formatShortDate = (iso: string) => {
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return iso;
    return format.dateTime(parsed, { dateStyle: "medium" });
  };

  const activeNewToken =
    apiCreatedToken && apiCreatedToken !== dismissedToken
      ? apiCreatedToken
      : state.token && state.token !== dismissedToken
        ? state.token
        : null;
  const activeError = apiError || state.error || "";

  async function handleWorkspaceCreate(event: React.FormEvent) {
    event.preventDefault();
    if (!workspaceSlug || submitting) return;
    setApiError("");
    const trimmedName = tokenName.trim();
    if (!trimmedName) return;

    const parsedTools = allowedToolsText
      .split(/[\n,]/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (
      preset === "scoped" &&
      toolMode === "allowlist" &&
      parsedTools.length === 0
    ) {
      setApiError(t("allowedToolsRequired"));
      setScopeOpen(true);
      return;
    }

    const parsedDays = expiresInDays.trim()
      ? Number.parseInt(expiresInDays.trim(), 10)
      : null;
    const parsedRpm = rpmLimit.trim()
      ? Number.parseInt(rpmLimit.trim(), 10)
      : null;

    setSubmitting(true);
    try {
      const payload =
        preset === "personal"
          ? {
              name: trimmedName,
              scopeKind: "personal" as const,
            }
          : {
              name: trimmedName,
              scopeKind: "scoped" as const,
              deploymentIds: selectedDeploymentIds,
              agentIds: selectedAgentIds,
              toolMode,
              ...(toolMode === "allowlist"
                ? { allowedTools: parsedTools }
                : {}),
              ...(parsedDays && Number.isFinite(parsedDays) && parsedDays > 0
                ? { expiresInDays: parsedDays }
                : {}),
              ...(parsedRpm && Number.isFinite(parsedRpm) && parsedRpm > 0
                ? { rpmLimit: parsedRpm }
                : {}),
            };
      const result = await apiRequest<CreateTokenResponse>(
        `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/tokens`,
        {
          method: "POST",
          json: payload,
        },
      );
      if (!result.ok) {
        const message = result.message || t("createFailed");
        setApiError(message);
        notify(message, { severity: "error" });
        return;
      }
      const { token, record } = result.data;
      setApiCreatedToken(token);
      setDismissedToken(null);
      setTokenName("");
      setSelectedDeploymentIds([]);
      setSelectedAgentIds([]);
      setToolMode("all");
      setAllowedToolsText("");
      setExpiresInDays("");
      setRpmLimit("");
      setLocalTokens((prev) => [
        {
          id: record.id,
          name: record.name,
          prefix: record.prefix,
          scopeKind: record.scopeKind,
          deploymentIds: record.deploymentIds,
          agentIds: record.agentIds,
          toolMode: record.toolMode,
          allowedTools: record.allowedTools,
          rpmLimit: record.rpmLimit,
          expiresAt: record.expiresAt
            ? formatShortDate(record.expiresAt)
            : null,
          lastUsedAt: record.lastUsedAt
            ? formatShortDate(record.lastUsedAt)
            : null,
          createdAt: formatShortDate(record.createdAt),
        },
        ...prev,
      ]);
      router.refresh();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <DashboardPanel
      title={title ?? t("tokens")}
      description={
        description ??
        t(
          "personalBearerTokensForTheMcpGatewayAndJsonApiScopedToYourAccountNotThisWorkspace",
        )
      }
    >
      <div className="space-y-4">
        {showHubLink && workspaceSlug ? (
          <div className="flex justify-end">
            <Link
              href={`/app/${encodeURIComponent(workspaceSlug)}/settings/tokens`}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              {t("manageAllInHub")}
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </Link>
          </div>
        ) : null}
        {activeNewToken ? (
          <NewTokenReveal key={activeNewToken} token={activeNewToken} />
        ) : null}

        <form
          action={workspaceSlug ? undefined : formAction}
          onSubmit={workspaceSlug ? handleWorkspaceCreate : undefined}
          className="space-y-3"
        >
          <input type="hidden" name="workspace" value={workspaceSlug} />

          {workspaceSlug ? (
            <div className="space-y-1.5">
              <span className="block text-sm font-medium text-foreground">
                {t("accessPreset")}
              </span>
              <div className="flex flex-wrap gap-2" role="radiogroup">
                <Button
                  type="button"
                  size="sm"
                  variant={preset === "personal" ? "primary" : "secondary"}
                  aria-pressed={preset === "personal"}
                  onClick={() => {
                    setPreset("personal");
                    setApiError("");
                  }}
                >
                  {t("presetPersonal")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={preset === "scoped" ? "primary" : "secondary"}
                  aria-pressed={preset === "scoped"}
                  onClick={() => {
                    setPreset("scoped");
                    setApiError("");
                  }}
                >
                  {t("presetScoped")}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {preset === "scoped"
                  ? t("presetScopedHint")
                  : t("presetPersonalHint")}
              </p>
            </div>
          ) : null}

          <div className="flex flex-wrap items-end gap-2">
            <DialogField
              label={t("tokenName")}
              htmlFor={`${idPrefix}-token-name`}
              dirty={tokenName !== ""}
              className="min-w-0 flex-1 sm:max-w-sm"
            >
              <Input
                id={`${idPrefix}-token-name`}
                name="name"
                type="text"
                value={tokenName}
                onChange={setTokenName}
                placeholder={t("egMyLaptop")}
                required
              />
            </DialogField>
            {workspaceSlug ? (
              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={submitting || !tokenName.trim()}
              >
                {submitting ? t("creating") : t("createToken")}
              </Button>
            ) : (
              <CreateButton />
            )}
          </div>

          {workspaceSlug && preset === "scoped" ? (
            <div className="rounded-xl border border-border bg-muted/20">
              <button
                type="button"
                aria-expanded={scopeOpen}
                onClick={() => setScopeOpen((open) => !open)}
                className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/40"
              >
                <span>{t("scopeAndQuotas")}</span>
                {scopeOpen ? (
                  <ChevronDown className="size-4 text-muted-foreground" />
                ) : (
                  <ChevronRight className="size-4 text-muted-foreground" />
                )}
              </button>
              {scopeOpen ? (
                <div className="space-y-4 border-t border-border px-3.5 py-3.5">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-2">
                      <span className="block text-xs font-medium text-foreground">
                        {t("deployments")}
                      </span>
                      {deployments.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          {t("deploymentsAll")}
                        </p>
                      ) : (
                        <div className="max-h-36 space-y-1.5 overflow-y-auto rounded-lg border border-border bg-card p-2.5">
                          <p className="text-[11px] text-muted-foreground">
                            {t("deploymentsAll")}
                          </p>
                          {deployments.map((dep) => {
                            const checked = selectedDeploymentIds.includes(
                              dep.id,
                            );
                            return (
                              <Checkbox
                                key={dep.id}
                                checked={checked}
                                label={dep.name}
                                onCheckedChange={(next) =>
                                  setSelectedDeploymentIds((prev) =>
                                    next
                                      ? [...prev, dep.id]
                                      : prev.filter((id) => id !== dep.id),
                                  )
                                }
                              />
                            );
                          })}
                        </div>
                      )}
                    </div>

                    <div className="space-y-2">
                      <span className="block text-xs font-medium text-foreground">
                        {t("agents")}
                      </span>
                      {agents.length === 0 ? (
                        <p className="text-xs text-muted-foreground">
                          {t("agentsAll")}
                        </p>
                      ) : (
                        <div className="max-h-36 space-y-1.5 overflow-y-auto rounded-lg border border-border bg-card p-2.5">
                          <p className="text-[11px] text-muted-foreground">
                            {t("agentsAll")}
                          </p>
                          {agents.map((agent) => {
                            const checked = selectedAgentIds.includes(agent.id);
                            return (
                              <Checkbox
                                key={agent.id}
                                checked={checked}
                                label={agent.name}
                                onCheckedChange={(next) =>
                                  setSelectedAgentIds((prev) =>
                                    next
                                      ? [...prev, agent.id]
                                      : prev.filter((id) => id !== agent.id),
                                  )
                                }
                              />
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="grid gap-4 sm:grid-cols-3">
                    <DialogField
                      label={t("toolMode")}
                      htmlFor={`${idPrefix}-tool-mode`}
                    >
                      <FormSelect
                        id={`${idPrefix}-tool-mode`}
                        label={t("toolMode")}
                        value={toolMode}
                        onValueChange={(value) =>
                          setToolMode(
                            value === "readonly" || value === "allowlist"
                              ? value
                              : "all",
                          )
                        }
                        options={[
                          { value: "all", label: t("toolModeAll") },
                          { value: "readonly", label: t("toolModeReadonly") },
                          { value: "allowlist", label: t("toolModeAllowlist") },
                        ]}
                      />
                    </DialogField>

                    <DialogField
                      label={t("expiresInDays")}
                      htmlFor={`${idPrefix}-expires-days`}
                    >
                      <Input
                        id={`${idPrefix}-expires-days`}
                        type="number"
                        min={1}
                        max={3650}
                        placeholder={t("expiresNever")}
                        value={expiresInDays}
                        onChange={setExpiresInDays}
                      />
                    </DialogField>

                    <DialogField
                      label={t("rpmLimit")}
                      htmlFor={`${idPrefix}-rpm-limit`}
                    >
                      <Input
                        id={`${idPrefix}-rpm-limit`}
                        type="number"
                        min={1}
                        max={100000}
                        placeholder={t("rpmUnlimited")}
                        value={rpmLimit}
                        onChange={setRpmLimit}
                      />
                    </DialogField>
                  </div>

                  {toolMode === "allowlist" ? (
                    <DialogField
                      label={t("allowedTools")}
                      htmlFor={`${idPrefix}-allowed-tools`}
                    >
                      <textarea
                        id={`${idPrefix}-allowed-tools`}
                        rows={2}
                        value={allowedToolsText}
                        onChange={(event) =>
                          setAllowedToolsText(event.target.value)
                        }
                        placeholder={t("allowedToolsPlaceholder")}
                        className="w-full rounded-lg border border-border bg-card px-3 py-2 font-mono text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      />
                    </DialogField>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </form>

        {activeError ? (
          <Alert variant="destructive">
            <AlertIcon />
            <AlertContent>
              <AlertDescription>{activeError}</AlertDescription>
            </AlertContent>
          </Alert>
        ) : null}

        {localTokens.length === 0 ? (
          <DashboardEmptyState
            icon={KeyRound}
            title={t("noTokensYet")}
            description={t("createOneAboveToConnectAnAgentOrCli")}
            className="min-h-28"
          />
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
            {localTokens.map((token) => {
              const isScoped = token.scopeKind === "scoped";
              const resolvedDeployments = (token.deploymentIds ?? []).map(
                (id) => deploymentNames.get(id) ?? t("deployments"),
              );
              const resolvedAgents = (token.agentIds ?? []).map(
                (id) => agentNames.get(id) ?? t("agents"),
              );
              return (
                <li
                  key={token.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                      <KeyRound className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate text-sm font-medium text-foreground">
                          {token.name || t("untitledToken")}
                        </p>
                        <AnimatedBadge
                          status={isScoped ? "info" : "neutral"}
                          size="sm"
                          showIcon={false}
                        >
                          {isScoped
                            ? t("scopeBadgeScoped")
                            : t("scopeBadgePersonal")}
                        </AnimatedBadge>
                        {isScoped &&
                        token.toolMode &&
                        token.toolMode !== "all" ? (
                          <AnimatedBadge
                            status="neutral"
                            size="sm"
                            showIcon={false}
                          >
                            {token.toolMode === "readonly"
                              ? t("toolModeReadonly")
                              : t("toolModeAllowlist")}
                          </AnimatedBadge>
                        ) : null}
                        {isScoped && token.rpmLimit ? (
                          <AnimatedBadge
                            status="neutral"
                            size="sm"
                            showIcon={false}
                          >
                            {t("rpmBadge", { rpm: token.rpmLimit })}
                          </AnimatedBadge>
                        ) : null}
                      </div>
                      {isScoped ? (
                        <p className="truncate text-xs text-muted-foreground">
                          {[
                            resolvedDeployments.length
                              ? `${t("deployments")}: ${resolvedDeployments.join(", ")}`
                              : t("allDeployments"),
                            resolvedAgents.length
                              ? `${t("agents")}: ${resolvedAgents.join(", ")}`
                              : t("allAgents"),
                            ...(token.toolMode === "allowlist" &&
                            token.allowedTools?.length
                              ? [token.allowedTools.join(", ")]
                              : []),
                          ].join(" · ")}
                        </p>
                      ) : null}
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {token.prefix}… · {token.lastUsedAt ?? t("neverUsed")} ·{" "}
                        {t("created")} {token.createdAt}
                        {token.expiresAt
                          ? ` · ${t("expiresAt", { date: token.expiresAt })}`
                          : ""}
                      </p>
                    </div>
                  </div>
                  <DeleteButton
                    labels={{
                      delete: `${t("revoke")}: ${token.name || t("untitledToken")}`,
                      cancel: common("cancel"),
                      confirm: common("confirm"),
                      deleting: common("loading"),
                      deleted: t("revoke"),
                    }}
                    onDelete={async () => {
                      if (workspaceSlug) {
                        const res = await apiRequest(
                          `/api/v1/workspaces/${encodeURIComponent(workspaceSlug)}/tokens/${encodeURIComponent(token.id)}`,
                          { method: "DELETE" },
                        );
                        if (!res.ok) {
                          notify(res.message || t("revokeFailed"), {
                            severity: "error",
                          });
                          throw new Error("revoke-failed");
                        }
                        setLocalTokens((prev) =>
                          prev.filter((item) => item.id !== token.id),
                        );
                        router.refresh();
                      } else {
                        const formData = new FormData();
                        formData.set("id", token.id);
                        formData.set("workspace", workspaceSlug);
                        await revokeTokenAction(formData);
                      }
                      if (activeNewToken?.startsWith(token.prefix)) {
                        setDismissedToken(activeNewToken);
                      }
                      setApiCreatedToken((current) =>
                        current?.startsWith(token.prefix) ? null : current,
                      );
                    }}
                    className="shrink-0"
                  />
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </DashboardPanel>
  );
}
