"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowUpRight } from "lucide-react";
import { apiRequest } from "@/lib/client/api";
import {
  DisplayError,
  displayErrorText,
} from "@/components/dashboard/display-error";
import { Button } from "@/components/motion/button";
import { useState } from "react";
import { useTranslations } from "next-intl";
import { CopyButton } from "@/components/dashboard/CopyButton";

type Grant = {
  id: string;
  name: string;
  allowedTools: string[];
  expiresAt: string;
  revokedAt: string | null;
  oauthExpiresAt?: string | null;
};
export function SandboxMcpExport({
  sandboxId,
  endpoint,
  exportable,
  workspaceSlug,
}: {
  sandboxId: string;
  endpoint: string | null;
  exportable: boolean;
  workspaceSlug?: string;
}) {
  const t = useTranslations("console.sandboxes");
  const common = useTranslations("common");
  const params = useParams<{ workspace?: string }>();
  const slug = workspaceSlug ?? params?.workspace ?? "";
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  async function refresh() {
    setBusy(true);
    setError("");
    try {
      const response = await apiRequest<{ tokens: Grant[] }>(
        `/api/v1/sandboxes/${sandboxId}/mcp-tokens`,
        { cache: "no-store" },
      );
      if (!response.ok)
        throw new DisplayError(response.message ?? t("mcpOperationFailed"));
      setGrants(response.data.tokens);
    } catch (cause) {
      setError(displayErrorText(cause, t("mcpOperationFailed")));
    } finally {
      setBusy(false);
    }
  }
  async function revoke(id: string) {
    setBusy(true);
    setError("");
    try {
      const response = await apiRequest(
        `/api/v1/sandboxes/${sandboxId}/mcp-tokens/${id}`,
        { method: "DELETE" },
      );
      if (!response.ok)
        throw new DisplayError(response.message ?? t("mcpOperationFailed"));
      setGrants(
        (items) =>
          items?.map((grant) =>
            grant.id === id
              ? { ...grant, revokedAt: new Date().toISOString() }
              : grant,
          ) ?? null,
      );
    } catch (cause) {
      setError(displayErrorText(cause, t("mcpOperationFailed")));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-3 py-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">
          {t("mcpExportTitle")}
        </h3>
        {slug ? (
          <Link
            href={`/app/${encodeURIComponent(slug)}/settings/tokens?tab=sandboxes`}
            className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
          >
            {t("mcpManageAllGrants")}
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </Link>
        ) : null}
      </div>
      {!exportable ? (
        <p className="text-xs text-muted-foreground">
          {t("mcpProtectedRuntime")}
        </p>
      ) : (
        <>
          <p className="text-xs leading-5 text-muted-foreground">
            {t("mcpChatgptInstructions")}
          </p>
          {endpoint ? (
            <div className="flex items-center gap-2 rounded-xl border border-border p-3">
              <code className="min-w-0 flex-1 break-all text-xs">
                {endpoint}
              </code>
              <CopyButton text={endpoint} label={t("mcpCopyEndpoint")} />
            </div>
          ) : (
            <p role="alert" className="text-sm text-destructive">
              {t("mcpConfigureOrigin")}
            </p>
          )}
          <p className="text-xs leading-5 text-muted-foreground">
            {t("mcpScopeWarning")}
          </p>
        </>
      )}
      <Button
        type="button"
        disabled={busy}
        onClick={refresh}
        variant="secondary"
        size="sm"
      >
        {t("mcpViewGrants")}
      </Button>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {grants ? (
        <div className="space-y-2" aria-live="polite">
          {grants.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("mcpNoGrants")}</p>
          ) : (
            grants.map((grant) => (
              <div
                key={grant.id}
                className="flex items-start justify-between gap-3 rounded-xl border border-border p-3"
              >
                <div className="min-w-0">
                  <p className="break-all text-sm">{grant.name}</p>
                  <p className="break-all text-xs text-muted-foreground">
                    {grant.allowedTools.join(", ")}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {grant.revokedAt
                      ? t("mcpRevoked")
                      : t("mcpGrantExpiry", {
                          date: new Date(
                            grant.oauthExpiresAt ?? grant.expiresAt,
                          ).toLocaleString(),
                        })}
                  </p>
                </div>
                {!grant.revokedAt ? (
                  confirmingId === grant.id ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmingId(null)}
                        variant="ghost"
                        size="sm"
                      >
                        {common("cancel")}
                      </Button>
                      <Button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setConfirmingId(null);
                          void revoke(grant.id);
                        }}
                        variant="primary"
                        size="sm"
                        className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                      >
                        {common("confirm")}
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmingId(grant.id)}
                      variant="secondary"
                      size="sm"
                      className="shrink-0"
                    >
                      {t("mcpRevoke")}
                    </Button>
                  )
                ) : null}
              </div>
            ))
          )}
        </div>
      ) : null}
    </section>
  );
}
