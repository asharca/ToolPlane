"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { ArrowUpRight, ChevronDown, KeyRound, Trash2 } from "lucide-react";
import { ConfirmSubmitButton } from "@/components/dashboard/ConfirmSubmitButton";
import { CopyButton } from "@/components/dashboard/CopyButton";
import { DashboardHeader } from "@/components/dashboard/DashboardHeader";
import { DashboardPanel } from "@/components/dashboard/DashboardUI";
import { DialogField } from "@/components/dashboard/dialog";
import { notify } from "@/components/dashboard/Toaster";
import {
  Alert,
  AlertContent,
  AlertDescription,
  AlertIcon,
  AlertTitle,
} from "@/components/motion/alert";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button, ButtonLink } from "@/components/motion/button";
import { Checkbox } from "@/components/motion/checkbox";
import { Input } from "@/components/motion/input";
import { Switch } from "@/components/motion/switch";
import { apiRequest } from "@/lib/client/api";
import {
  createExternalAppKeyAction,
  deleteExternalAppAction,
  revokeExternalAppKeyAction,
  setExternalAppActiveAction,
  updateExternalAppAction,
} from "@/lib/external-apps/actions";
import type { ExternalAppDetail } from "@/lib/external-apps/service";
import type {
  ExternalAppUsageRange,
  ExternalAppUsageReport,
} from "@/lib/external-apps/usage-report";
import { ExternalAppMcpPolicyFields } from "./ExternalAppMcpPolicyFields";
import { ExternalAppWidgetSection } from "./ExternalAppWidgetSection";
import { useExternalAppAction } from "./useExternalAppAction";

type AppView = Omit<ExternalAppDetail, "keys"> & {
  keys: Array<{
    id: string;
    name: string;
    prefix: string;
    lastUsed: string | null;
  }>;
};
type SectionProps = { slug: string; app: AppView };

export function ExternalAppDetailView({
  slug,
  app,
  endpoint,
  appOrigin,
}: SectionProps & { endpoint: string; appOrigin: string }) {
  const t = useTranslations("console.externalApps");
  const widgetT = useTranslations("console.externalApps.widget");
  const router = useRouter();
  const { pending, run } = useExternalAppAction();
  return (
    <div className="space-y-6">
      <DashboardHeader title={app.name} visible />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 truncate text-sm text-muted-foreground">
          {t(app.target.kind)} · {app.target.name}
        </p>
        <Switch
          checked={app.active}
          disabled={pending}
          label={t(app.active ? "active" : "disabled")}
          ariaLabel={t(app.active ? "disable" : "enable")}
          onCheckedChange={(active) =>
            run(() => setExternalAppActiveAction(slug, app.id, active))
          }
        />
      </div>
      {app.authorized ? null : (
        <Alert variant="warning">
          <AlertIcon />
          <AlertContent>
            <AlertDescription>{t("unauthorized")}</AlertDescription>
          </AlertContent>
        </Alert>
      )}
      <DashboardPanel title={t("connection")}>
        <div className="space-y-5">
          <DialogField label={t("endpoint")} htmlFor="external-app-endpoint">
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="external-app-endpoint"
                value={endpoint}
                readOnly
                className="min-w-0 flex-1"
              />
              <CopyButton text={endpoint} label={t("copy")} />
              <ButtonLink href="/docs-api" variant="ghost" size="sm">
                {t("apiReference")}
              </ButtonLink>
            </div>
          </DialogField>
          <Keys slug={slug} app={app} />
        </div>
      </DashboardPanel>

      <details className="group overflow-hidden rounded-xl border border-border bg-card">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5 text-sm font-semibold text-foreground select-none hover:bg-muted/40">
          <span>{t("rateLimitsAndPolicy")}</span>
          <ChevronDown
            className="size-4 text-muted-foreground transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>
        <div className="border-t border-border p-4">
          <Settings slug={slug} app={app} />
        </div>
      </details>

      <details className="group overflow-hidden rounded-xl border border-border bg-card">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5 text-sm font-semibold text-foreground select-none hover:bg-muted/40">
          <span className="flex items-center gap-2">
            <span>{t("approvalWebhookTitle")}</span>
            {app.approvalWebhook?.url ? (
              <AnimatedBadge status="success" size="sm" showIcon={false}>
                {t("approvalWebhookSecretSet")}
              </AnimatedBadge>
            ) : null}
          </span>
          <ChevronDown
            className="size-4 text-muted-foreground transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>
        <div className="border-t border-border p-4">
          <ApprovalWebhookSettings slug={slug} app={app} />
        </div>
      </details>

      <details className="group overflow-hidden rounded-xl border border-border bg-card">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5 text-sm font-semibold text-foreground select-none hover:bg-muted/40">
          <span>{widgetT("title")}</span>
          <ChevronDown
            className="size-4 text-muted-foreground transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>
        <div className="border-t border-border p-4">
          <ExternalAppWidgetSection
            slug={slug}
            app={app}
            appOrigin={appOrigin}
          />
        </div>
      </details>

      <UsageReportSection slug={slug} appId={app.id} />

      <form
        action={() =>
          run(
            () => deleteExternalAppAction(slug, app.id),
            () => {
              notify(t("deleted"));
              router.replace(`/app/${encodeURIComponent(slug)}/external-apps`);
            },
          )
        }
      >
        <ConfirmSubmitButton
          tone="danger"
          disabled={pending}
          triggerLabel={
            <>
              <Trash2 className="size-3.5" aria-hidden /> {t("delete")}
            </>
          }
          confirmLabel={t("delete")}
          cancelLabel={<CancelLabel />}
          prompt={t("deletePrompt")}
        />
      </form>
    </div>
  );
}

function CancelLabel() {
  return useTranslations("common")("cancel");
}

function Keys({ slug, app }: SectionProps) {
  const t = useTranslations("console.externalApps");
  const id = useId();
  const { pending, run } = useExternalAppAction();
  const [name, setName] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium text-foreground">{t("keys")}</span>
        <Link
          href={`/app/${encodeURIComponent(slug)}/settings/tokens?tab=externalApps`}
          className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
        >
          {t("manageAllKeys")}
          <ArrowUpRight className="size-3.5" aria-hidden="true" />
        </Link>
      </div>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          run(
            () => createExternalAppKeyAction(slug, app.id, name),
            (token) => {
              setCreated(token);
              setName("");
            },
          );
        }}
      >
        <DialogField
          label={t("keyName")}
          htmlFor={id}
          className="min-w-0 flex-1 sm:max-w-sm"
        >
          <Input
            id={id}
            value={name}
            onChange={setName}
            required
            maxLength={80}
            autoComplete="off"
          />
        </DialogField>
        <Button
          type="submit"
          variant="primary"
          size="md"
          disabled={pending || !name.trim()}
        >
          {t("createKey")}
        </Button>
      </form>
      {created ? (
        <Alert variant="success" className="border border-border">
          <AlertIcon />
          <AlertContent>
            <AlertTitle className="text-xs font-medium">
              {t("copyKeyNow")}
            </AlertTitle>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 overflow-x-auto rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs text-foreground">
                {created}
              </code>
              <CopyButton text={created} label={t("copy")} />
            </div>
          </AlertContent>
        </Alert>
      ) : null}
      {app.keys.length ? (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {app.keys.map((key) => (
            <li
              key={key.id}
              className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3"
            >
              <div className="flex min-w-0 items-center gap-3">
                <KeyRound
                  className="size-4 shrink-0 text-muted-foreground"
                  aria-hidden
                />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{key.name}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    <span className="font-mono">{key.prefix}…</span> ·{" "}
                    {key.lastUsed
                      ? t("lastUsed", { date: key.lastUsed })
                      : t("neverUsed")}
                  </p>
                </div>
              </div>
              <form
                action={() =>
                  run(
                    () => revokeExternalAppKeyAction(slug, app.id, key.id),
                    () =>
                      setCreated((token) =>
                        token?.startsWith(key.prefix) ? null : token,
                      ),
                  )
                }
              >
                <ConfirmSubmitButton
                  tone="danger"
                  disabled={pending}
                  triggerLabel={t("revoke")}
                  triggerSize="sm"
                  confirmLabel={t("revoke")}
                  cancelLabel={<CancelLabel />}
                  prompt={t("revokePrompt")}
                />
              </form>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{t("noKeys")}</p>
      )}
    </div>
  );
}

const LIMITS = ["rpmLimit", "dailyTurnLimit", "maxConcurrent"] as const;

function Settings({ slug, app }: SectionProps) {
  const t = useTranslations("console.externalApps");
  const id = useId();
  const { pending, run } = useExternalAppAction();
  const [name, setName] = useState(app.name);
  const [limits, setLimits] = useState({
    rpmLimit: String(app.rpmLimit),
    dailyTurnLimit: String(app.dailyTurnLimit),
    maxConcurrent: String(app.maxConcurrent),
  });
  const [shared, setShared] = useState(
    () => new Set(app.mcp.flatMap((mcp) => (mcp.shared ? [mcp.id] : []))),
  );
  const [requireUserMcpTokens, setRequireUserMcpTokens] = useState(
    app.requireUserMcpTokens,
  );
  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        run(
          () =>
            updateExternalAppAction(slug, app.id, {
              name,
              sharedMcpIds: [...shared],
              requireUserMcpTokens,
              rpmLimit: Number(limits.rpmLimit),
              dailyTurnLimit: Number(limits.dailyTurnLimit),
              maxConcurrent: Number(limits.maxConcurrent),
            }),
          () => notify(t("saved")),
        );
      }}
    >
      <DialogField
        label={t("name")}
        htmlFor={id}
        dirty={name !== app.name}
        className="sm:max-w-sm"
      >
        <Input
          id={id}
          value={name}
          onChange={setName}
          required
          maxLength={80}
        />
      </DialogField>
      <div className="grid gap-4 sm:grid-cols-3">
        {LIMITS.map((limit) => (
          <DialogField
            key={limit}
            label={t(limit)}
            htmlFor={`${id}-${limit}`}
            dirty={limits[limit] !== String(app[limit])}
          >
            <Input
              id={`${id}-${limit}`}
              type="number"
              min={1}
              required
              value={limits[limit]}
              onChange={(value) =>
                setLimits((current) => ({ ...current, [limit]: value }))
              }
            />
          </DialogField>
        ))}
      </div>
      {app.mcp.length ? (
        <ExternalAppMcpPolicyFields
          mcp={app.mcp}
          shared={shared}
          onToggleShared={(mcpId, checked) =>
            setShared((current) => {
              const next = new Set(current);
              if (checked) next.add(mcpId);
              else next.delete(mcpId);
              return next;
            })
          }
          requireUserMcpTokens={requireUserMcpTokens}
          onRequireUserMcpTokensChange={setRequireUserMcpTokens}
          disabled={pending}
          showConnectionRef
        />
      ) : null}
      <Button
        type="submit"
        variant="primary"
        size="md"
        disabled={pending || !name.trim()}
      >
        {t("save")}
      </Button>
    </form>
  );
}

function ApprovalWebhookSettings({ slug, app }: SectionProps) {
  const t = useTranslations("console.externalApps");
  const id = useId();
  const { pending, run } = useExternalAppAction();
  const initialUrl = app.approvalWebhook?.url ?? "";
  const hasSecret = app.approvalWebhook?.hasSecret ?? false;
  const [webhookUrl, setWebhookUrl] = useState(initialUrl);
  const [webhookSecret, setWebhookSecret] = useState("");
  const [clearSecret, setClearSecret] = useState(false);

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        run(
          () =>
            updateExternalAppAction(slug, app.id, {
              name: app.name,
              sharedMcpIds: app.mcp
                .filter((mcp) => mcp.shared)
                .map((mcp) => mcp.id),
              requireUserMcpTokens: app.requireUserMcpTokens,
              rpmLimit: app.rpmLimit,
              dailyTurnLimit: app.dailyTurnLimit,
              maxConcurrent: app.maxConcurrent,
              approvalWebhookUrl: webhookUrl.trim() || null,
              ...(webhookSecret.trim()
                ? { approvalWebhookSecret: webhookSecret.trim() }
                : {}),
              ...(clearSecret ? { clearApprovalWebhookSecret: true } : {}),
            }),
          () => {
            setWebhookSecret("");
            setClearSecret(false);
            notify(t("saved"));
          },
        );
      }}
    >
      <p className="text-xs text-muted-foreground">
        {t("approvalWebhookDescription")}
      </p>
      <DialogField
        label={t("approvalWebhookUrl")}
        htmlFor={`${id}-webhook-url`}
        dirty={webhookUrl !== initialUrl}
      >
        <Input
          id={`${id}-webhook-url`}
          type="url"
          value={webhookUrl}
          onChange={setWebhookUrl}
          placeholder="https://example.com/webhooks/toolplane-approval"
          maxLength={2048}
        />
      </DialogField>
      <DialogField
        label={
          <span className="inline-flex items-center gap-2">
            <span>{t("approvalWebhookSecret")}</span>
            {hasSecret ? (
              <AnimatedBadge status="success" size="sm" showIcon={false}>
                {t("approvalWebhookSecretSet")}
              </AnimatedBadge>
            ) : null}
          </span>
        }
        htmlFor={`${id}-webhook-secret`}
        dirty={webhookSecret !== "" || clearSecret}
      >
        <Input
          id={`${id}-webhook-secret`}
          type="password"
          value={webhookSecret}
          onChange={(value) => {
            setWebhookSecret(value);
            if (value) setClearSecret(false);
          }}
          placeholder={hasSecret ? t("approvalWebhookSecretPlaceholder") : ""}
          maxLength={512}
          autoComplete="new-password"
        />
      </DialogField>
      {hasSecret ? (
        <Checkbox
          checked={clearSecret}
          onCheckedChange={(checked) => {
            setClearSecret(checked);
            if (checked) setWebhookSecret("");
          }}
          label={t("clearApprovalWebhookSecret")}
        />
      ) : null}
      <Button type="submit" variant="primary" size="md" disabled={pending}>
        {t("saveWebhook")}
      </Button>
    </form>
  );
}

function UsageReportSection({ slug, appId }: { slug: string; appId: string }) {
  const t = useTranslations("console.externalApps");
  const locale = useLocale();
  const [range, setRange] = useState<ExternalAppUsageRange>("30d");
  const [report, setReport] = useState<ExternalAppUsageReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function loadUsage(targetRange: ExternalAppUsageRange) {
    setLoading(true);
    setError("");
    try {
      const res = await apiRequest<ExternalAppUsageReport>(
        `/api/v1/workspaces/${encodeURIComponent(slug)}/external-apps/${encodeURIComponent(appId)}/usage?range=${targetRange}`,
        { cache: "no-store" },
      );
      if (!res.ok) {
        setError(res.message || t("usageLoadFailed"));
        return;
      }
      setReport(res.data);
    } finally {
      setLoading(false);
    }
  }

  const formatCost = (usd: number | null) => {
    if (usd === null) return "—";
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 6,
    }).format(usd);
  };

  return (
    <details
      className="group overflow-hidden rounded-xl border border-border bg-card"
      onToggle={(event) => {
        if (event.currentTarget.open && !report && !loading) {
          void loadUsage(range);
        }
      }}
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-5 py-3.5 text-sm font-semibold text-foreground select-none hover:bg-muted/40">
        <span>{t("usageReportTitle")}</span>
        <ChevronDown
          className="size-4 text-muted-foreground transition-transform group-open:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <div className="space-y-4 border-t border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex gap-2">
            {(["7d", "30d"] as const).map((option) => (
              <Button
                key={option}
                type="button"
                size="sm"
                variant={range === option ? "primary" : "secondary"}
                disabled={loading}
                onClick={() => {
                  setRange(option);
                  void loadUsage(option);
                }}
              >
                {option === "7d" ? t("usageRange7d") : t("usageRange30d")}
              </Button>
            ))}
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={loading}
            onClick={() => void loadUsage(range)}
          >
            {t("usageLoad")}
          </Button>
        </div>

        {loading && !report ? (
          <p role="status" className="text-sm text-muted-foreground">
            {t("usageLoading")}
          </p>
        ) : null}

        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}

        {report ? (
          report.turns.total === 0 ? (
            <p className="text-sm text-muted-foreground">{t("usageNoData")}</p>
          ) : (
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-5">
                <div className="rounded-lg border border-border p-3">
                  <p className="text-xs text-muted-foreground">
                    {t("usageTotalTurns")}
                  </p>
                  <p className="mt-1 text-base font-semibold tabular-nums">
                    {report.turns.total}
                  </p>
                </div>
                <div className="rounded-lg border border-border p-3">
                  <p className="text-xs text-muted-foreground">
                    {t("usageCompleted")}
                  </p>
                  <p className="mt-1 text-base font-semibold tabular-nums">
                    {report.turns.completed}
                  </p>
                </div>
                <div className="rounded-lg border border-border p-3">
                  <p className="text-xs text-muted-foreground">
                    {t("usageFailed")}
                  </p>
                  <p className="mt-1 text-base font-semibold tabular-nums">
                    {report.turns.failed}
                  </p>
                </div>
                <div className="rounded-lg border border-border p-3">
                  <p className="text-xs text-muted-foreground">
                    {t("usageAvgLatency")}
                  </p>
                  <p className="mt-1 text-base font-semibold tabular-nums">
                    {report.turns.avgLatencyMs !== null
                      ? `${Math.round(report.turns.avgLatencyMs)} ms`
                      : "—"}
                  </p>
                </div>
                <div className="rounded-lg border border-border p-3">
                  <p className="text-xs text-muted-foreground">
                    {t("usageCost")}
                  </p>
                  <p className="mt-1 text-base font-semibold tabular-nums">
                    {formatCost(report.usage.costUsd)}
                  </p>
                </div>
              </div>
              {report.usage.inputTokens !== null &&
              report.usage.outputTokens !== null ? (
                <p className="text-xs text-muted-foreground">
                  {t("usageTokens")}:{" "}
                  <span className="font-mono tabular-nums text-foreground">
                    {report.usage.inputTokens.toLocaleString(locale)} /{" "}
                    {report.usage.outputTokens.toLocaleString(locale)}
                  </span>
                </p>
              ) : null}
              {report.byEndUser.length > 0 ? (
                <div className="space-y-2">
                  <p className="text-xs font-medium text-foreground">
                    {t("usageByEndUser")}
                  </p>
                  <ul className="divide-y divide-border rounded-lg border border-border text-xs">
                    {report.byEndUser.slice(0, 10).map((entry) => (
                      <li
                        key={entry.endUser}
                        className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                      >
                        <span className="font-mono text-foreground">
                          {entry.endUser}
                        </span>
                        <span className="text-muted-foreground tabular-nums">
                          {entry.turns} · {formatCost(entry.costUsd)}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          )
        ) : null}
      </div>
    </details>
  );
}
