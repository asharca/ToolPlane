"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useTranslations } from "next-intl";
import { ArrowUpRight, Blocks, Boxes, KeyRound } from "lucide-react";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button } from "@/components/motion/button";
import { DeleteButton } from "@/components/motion/delete-button";
import { apiRequest } from "@/lib/client/api";
import { revokeExternalAppKeyAction } from "@/lib/external-apps/actions";
import { DashboardEmptyState, DashboardPanel } from "./DashboardUI";
import {
  TokenManager,
  type TokenScopeOption,
  type TokenView,
} from "./TokenManager";
import { notify } from "./Toaster";

export type ExternalAppKeyItem = {
  id: string;
  appId: string;
  appName: string;
  targetKind: "agent" | "assistant";
  targetName: string;
  keyName: string;
  prefix: string;
  lastUsedAt: string | null;
  createdAt: string;
};

export type SandboxGrantItem = {
  id: string;
  sandboxId: string;
  sandboxName: string;
  name: string;
  prefix: string;
  allowedTools: string[];
  expiresAt: string;
  createdAt: string;
};

export type AccessKeysHubTab = "tokens" | "externalApps" | "sandboxes";

export function AccessKeysHub({
  workspaceSlug,
  initialTab = "tokens",
  tokens,
  deployments,
  agents,
  canManageExternalApps,
  externalAppKeys,
  sandboxGrants,
}: {
  workspaceSlug: string;
  initialTab?: AccessKeysHubTab;
  tokens: TokenView[];
  deployments: TokenScopeOption[];
  agents: TokenScopeOption[];
  canManageExternalApps: boolean;
  externalAppKeys: ExternalAppKeyItem[];
  sandboxGrants: SandboxGrantItem[];
}) {
  const t = useTranslations("console.tokens");
  const common = useTranslations("common");
  const extT = useTranslations("console.externalApps");
  const sbxT = useTranslations("console.sandboxes");
  const router = useRouter();
  const [tab, setTab] = useState<AccessKeysHubTab>(initialTab);
  const [appKeys, setAppKeys] = useState<ExternalAppKeyItem[]>(externalAppKeys);
  const [grants, setGrants] = useState<SandboxGrantItem[]>(sandboxGrants);

  const tabs: Array<{
    id: AccessKeysHubTab;
    label: string;
    count: number;
  }> = [
    { id: "tokens", label: t("tabApiTokens"), count: tokens.length },
    {
      id: "externalApps",
      label: t("tabExternalAppKeys"),
      count: appKeys.length,
    },
    {
      id: "sandboxes",
      label: t("tabSandboxGrants"),
      count: grants.length,
    },
  ];

  return (
    <div className="space-y-5">
      <div
        role="tablist"
        aria-label={t("hubTitle")}
        className="flex flex-wrap gap-2"
      >
        {tabs.map((item) => {
          const active = tab === item.id;
          return (
            <Button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              variant={active ? "primary" : "secondary"}
              size="sm"
              onClick={() => setTab(item.id)}
              className="gap-2"
            >
              <span>{item.label}</span>
              <span className="rounded-full bg-background/60 px-1.5 py-0.5 text-[11px] tabular-nums">
                {item.count}
              </span>
            </Button>
          );
        })}
      </div>

      {tab === "tokens" ? (
        <TokenManager
          tokens={tokens}
          workspaceSlug={workspaceSlug}
          deployments={deployments}
          agents={agents}
          defaultPreset="scoped"
          title={t("tabApiTokens")}
          description={t("hubDescription")}
        />
      ) : null}

      {tab === "externalApps" ? (
        <DashboardPanel title={t("tabExternalAppKeys")}>
          {!canManageExternalApps ? (
            <p className="text-sm text-muted-foreground">
              {t("externalAppNoAccess")}
            </p>
          ) : appKeys.length === 0 ? (
            <DashboardEmptyState
              icon={Blocks}
              title={t("noExternalAppKeys")}
              description={t("noExternalAppKeysDesc")}
              className="min-h-28"
            />
          ) : (
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
              {appKeys.map((item) => (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                      <KeyRound className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate text-sm font-medium text-foreground">
                          {item.keyName}
                        </p>
                        <AnimatedBadge
                          status="neutral"
                          size="sm"
                          showIcon={false}
                        >
                          {item.appName}
                        </AnimatedBadge>
                        <span className="text-xs text-muted-foreground">
                          {extT(item.targetKind)} · {item.targetName}
                        </span>
                      </div>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {item.prefix}… ·{" "}
                        {item.lastUsedAt
                          ? extT("lastUsed", { date: item.lastUsedAt })
                          : extT("neverUsed")}{" "}
                        · {t("created")} {item.createdAt}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Link
                      href={`/app/${encodeURIComponent(workspaceSlug)}/external-apps/${encodeURIComponent(item.appId)}`}
                      className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                    >
                      {t("openApp")}
                      <ArrowUpRight className="size-3.5" aria-hidden="true" />
                    </Link>
                    <DeleteButton
                      labels={{
                        delete: `${t("revoke")}: ${item.keyName}`,
                        cancel: common("cancel"),
                        confirm: common("confirm"),
                        deleting: common("loading"),
                        deleted: t("revoke"),
                      }}
                      onDelete={async () => {
                        const res = await revokeExternalAppKeyAction(
                          workspaceSlug,
                          item.appId,
                          item.id,
                        );
                        if (!res.ok) {
                          notify(t("revokeFailed"), { severity: "error" });
                          throw new Error("revoke-failed");
                        }
                        setAppKeys((prev) =>
                          prev.filter((row) => row.id !== item.id),
                        );
                        router.refresh();
                      }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </DashboardPanel>
      ) : null}

      {tab === "sandboxes" ? (
        <DashboardPanel title={t("tabSandboxGrants")}>
          {grants.length === 0 ? (
            <DashboardEmptyState
              icon={Boxes}
              title={t("noSandboxGrants")}
              description={t("noSandboxGrantsDesc")}
              className="min-h-28"
            />
          ) : (
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border">
              {grants.map((grant) => (
                <li
                  key={grant.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                      <Boxes className="h-4 w-4" />
                    </span>
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate text-sm font-medium text-foreground">
                          {grant.name}
                        </p>
                        <AnimatedBadge
                          status="neutral"
                          size="sm"
                          showIcon={false}
                        >
                          {grant.sandboxName}
                        </AnimatedBadge>
                      </div>
                      <p className="truncate text-xs text-muted-foreground">
                        {grant.allowedTools.join(", ")}
                      </p>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {grant.prefix}… ·{" "}
                        {sbxT("mcpGrantExpiry", { date: grant.expiresAt })}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Link
                      href={`/app/${encodeURIComponent(workspaceSlug)}/sandboxes/${encodeURIComponent(grant.sandboxId)}`}
                      className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                    >
                      {t("openSandbox")}
                      <ArrowUpRight className="size-3.5" aria-hidden="true" />
                    </Link>
                    <DeleteButton
                      labels={{
                        delete: `${t("revoke")}: ${grant.name}`,
                        cancel: common("cancel"),
                        confirm: common("confirm"),
                        deleting: common("loading"),
                        deleted: t("revoke"),
                      }}
                      onDelete={async () => {
                        const res = await apiRequest(
                          `/api/v1/sandboxes/${encodeURIComponent(grant.sandboxId)}/mcp-tokens/${encodeURIComponent(grant.id)}`,
                          { method: "DELETE" },
                        );
                        if (!res.ok) {
                          notify(res.message || t("revokeFailed"), {
                            severity: "error",
                          });
                          throw new Error("revoke-failed");
                        }
                        setGrants((prev) =>
                          prev.filter((row) => row.id !== grant.id),
                        );
                        router.refresh();
                      }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </DashboardPanel>
      ) : null}
    </div>
  );
}
