"use client";

import { useTranslations } from "next-intl";
import { Switch } from "@/components/motion/switch";
import type { McpIdentity } from "@/lib/external-apps/mcp-identity";

const IDENTITY_LABEL = {
  shared: "identityShared",
  user: "identityUser",
  anonymous: "identityAnonymous",
  refused: "identityRefused",
} as const;

export function ExternalAppMcpPolicyFields({
  mcp,
  shared,
  onToggleShared,
  requireUserMcpTokens,
  onRequireUserMcpTokensChange,
  disabled = false,
  showConnectionRef = false,
}: {
  mcp: ReadonlyArray<{
    id: string;
    name: string;
    url: string | null;
    identity: McpIdentity;
  }>;
  shared: ReadonlySet<string>;
  onToggleShared: (mcpId: string, checked: boolean) => void;
  requireUserMcpTokens: boolean;
  onRequireUserMcpTokensChange: (checked: boolean) => void;
  disabled?: boolean;
  showConnectionRef?: boolean;
}) {
  const t = useTranslations("console.externalApps");
  const hasUnsharedUserMcp = mcp.some(
    (item) => item.identity === "user" && !shared.has(item.id),
  );

  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{t("mcp")}</legend>
      <p className="text-xs text-muted-foreground">{t("mcpDescription")}</p>
      <ul className="divide-y divide-border rounded-xl border border-border">
        {mcp.map((item) => {
          const isShared = shared.has(item.id);
          const isUnsharedUser = item.identity === "user" && !isShared;
          return (
            <li
              key={item.id}
              className="flex items-center justify-between gap-3 px-3.5 py-3"
            >
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{item.name}</p>
                <p className="truncate text-xs text-muted-foreground">
                  {t(IDENTITY_LABEL[isShared ? "shared" : item.identity])}
                  {showConnectionRef && isUnsharedUser ? (
                    <span className="font-mono">
                      {" "}
                      · {item.url ? `${item.url} · ${item.id}` : item.id}
                    </span>
                  ) : null}
                </p>
              </div>
              {item.identity === "anonymous" ? null : (
                <Switch
                  checked={isShared}
                  disabled={disabled}
                  ariaLabel={t("shareFor", { name: item.name })}
                  onCheckedChange={(checked) =>
                    onToggleShared(item.id, checked)
                  }
                />
              )}
            </li>
          );
        })}
      </ul>
      {hasUnsharedUserMcp ? (
        <div className="flex items-start justify-between gap-3 rounded-xl border border-border px-3.5 py-3">
          <div className="min-w-0">
            <p className="text-sm font-medium">{t("requireUserMcpTokens")}</p>
            <p className="text-xs text-muted-foreground">
              {t("requireUserMcpTokensDescription")}
            </p>
          </div>
          <Switch
            checked={requireUserMcpTokens}
            disabled={disabled}
            ariaLabel={t("requireUserMcpTokens")}
            onCheckedChange={onRequireUserMcpTokensChange}
          />
        </div>
      ) : null}
    </fieldset>
  );
}
