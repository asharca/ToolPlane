import { getLocale, getTranslations } from "next-intl/server";
import { listApiTokens } from "@/lib/auth/tokens";
import { db } from "@/lib/db";
import { formatInTimeZone, resolveUserTimeZone } from "@/lib/timezone";
import { TimeZoneSettings } from "@/components/timezone/TimeZoneSettings";
import { LocaleSwitcher } from "@/components/layout/LocaleSwitcher";
import { ThemeToggle } from "@/components/theme/ThemeToggle";
import { ChangePasswordForm } from "@/components/auth/PasswordRecoveryForms";
import { DialogBody } from "./dialog";
import { ModalSidebarLayout } from "./ModalSidebarLayout";
import { TokenManager } from "./TokenManager";
import type { WorkspaceAccountUser } from "./WorkspaceAccountPage";

export type PersonalSettingsSection = "preferences" | "security" | "tokens";

export async function PersonalSettingsContent({
  user,
  section = "preferences",
  workspaceSlug = "",
}: {
  user: WorkspaceAccountUser;
  section?: PersonalSettingsSection;
  workspaceSlug?: string;
}) {
  const [t, workspacesT, authT, locale, tokens, authDetails] =
    await Promise.all([
      getTranslations("console.settings"),
      getTranslations("console.workspaces"),
      getTranslations("auth"),
      getLocale(),
      listApiTokens(user.id),
      db.user.findUnique({
        where: { id: user.id },
        select: {
          passwordHash: true,
          oidcIdentities: {
            orderBy: { createdAt: "asc" },
            select: { id: true, issuer: true, email: true },
          },
        },
      }),
    ]);
  const hasPassword = Boolean(authDetails?.passwordHash);
  const oidcIdentities = authDetails?.oidcIdentities ?? [];
  const timeZone = resolveUserTimeZone(user);
  const date = (value: Date | null) =>
    value
      ? formatInTimeZone(value, timeZone, { dateStyle: "medium" }, locale)
      : null;

  const sections = [
    {
      id: "preferences",
      label: t("preferences"),
      content: (
        <DialogBody>
          <div className="space-y-5 rounded-xl border border-border bg-card p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-sm font-medium">{authT("email")}</span>
              <p className="break-all text-sm">{user.email}</p>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-sm font-medium">{t("language")}</span>
              <LocaleSwitcher />
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium">
                {workspacesT("appearance")}
              </span>
              <ThemeToggle showLabel />
            </div>
            <div className="border-t border-border pt-5">
              <TimeZoneSettings timeZoneOverride={user.timeZoneOverride} />
            </div>
          </div>
        </DialogBody>
      ),
    },
    {
      id: "security",
      label: t("security"),
      content: (
        <DialogBody>
          <div className="space-y-5 rounded-xl border border-border bg-card p-5">
            {oidcIdentities.length > 0 ? (
              <div className="space-y-2 border-b border-border pb-5">
                <h3 className="text-sm font-medium text-foreground">
                  {t("ssoConnectedTitle")}
                </h3>
                <p className="text-xs text-muted-foreground">
                  {t("ssoConnectedDesc")}
                </p>
                <ul className="space-y-2 pt-1">
                  {oidcIdentities.map((identity) => (
                    <li
                      key={identity.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs"
                    >
                      <span className="break-all font-mono text-foreground">
                        {identity.issuer}
                      </span>
                      {identity.email ? (
                        <span className="break-all text-muted-foreground">
                          {identity.email}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {hasPassword ? (
              <>
                <p className="text-sm text-muted-foreground">
                  {t("passwordSettingsDesc")}
                </p>
                <ChangePasswordForm email={user.email} />
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t("ssoPasswordManaged")}
              </p>
            )}
          </div>
        </DialogBody>
      ),
    },
    {
      id: "tokens",
      label: t("tokens"),
      content: (
        <DialogBody>
          <TokenManager
            workspaceSlug={workspaceSlug}
            tokens={tokens.map((token) => ({
              id: token.id,
              name: token.name,
              prefix: token.prefix,
              createdAt: date(token.createdAt) ?? "",
              lastUsedAt: date(token.lastUsedAt),
            }))}
          />
        </DialogBody>
      ),
    },
  ];

  return (
    <ModalSidebarLayout
      label={workspacesT("accountNavigation")}
      sections={sections}
      initialSection={section}
    />
  );
}
