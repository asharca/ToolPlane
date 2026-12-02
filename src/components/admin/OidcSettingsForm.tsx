"use client";

import { Plug, RotateCcw, Save } from "lucide-react";
import { useTranslations } from "next-intl";
import { useActionState, useId, useRef, useState } from "react";
import { AdminBadge, AdminPanel } from "@/components/admin/AdminUI";
import { CopyButton } from "@/components/dashboard/CopyButton";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { notify } from "@/components/dashboard/Toaster";
import { Button, StatefulButton } from "@/components/motion/button";
import { Checkbox } from "@/components/motion/checkbox";
import { Input } from "@/components/motion/input";
import { Switch } from "@/components/motion/switch";
import {
  testOidcConnectionAction,
  updateOidcSettingsAction,
} from "@/lib/admin/oidc-settings-actions";
import type { AdminSettingsActionState } from "@/lib/admin/settings-actions";
import type { OidcAdminOverview } from "@/lib/auth/oidc-settings";

export function OidcSettingsForm({
  overview,
}: {
  overview: OidcAdminOverview;
}) {
  const t = useTranslations("admin");
  const baseId = useId();

  const [enabled, setEnabled] = useState(overview.enabled);
  const [allowPasswordLogin, setAllowPasswordLogin] = useState(
    overview.allowPasswordLogin,
  );
  const [displayName, setDisplayName] = useState(overview.displayName);
  const [issuer, setIssuer] = useState(overview.issuer);
  const [clientId, setClientId] = useState(overview.clientId);
  const [clientSecret, setClientSecret] = useState("");
  const [clearClientSecret, setClearClientSecret] = useState(false);
  const [scopes, setScopes] = useState(overview.scopes);
  const [testing, setTesting] = useState(false);

  const enabledCheckbox = useRef<HTMLInputElement>(null);
  const passwordCheckbox = useRef<HTMLInputElement>(null);
  const clearSecretCheckbox = useRef<HTMLInputElement>(null);

  const [state, action, pending] = useActionState<
    AdminSettingsActionState,
    FormData
  >(async (prev, form) => {
    const result = await updateOidcSettingsAction(prev, form);
    if (result.error) notify(result.error, { severity: "error" });
    else if (result.ok) {
      setClientSecret("");
      setClearClientSecret(false);
      notify(t("oidcSaved"));
    }
    return result;
  }, {});

  const sourceLabel =
    overview.source === "database"
      ? t("settingsSourceAdmin")
      : overview.source === "environment"
        ? t("settingsSourceEnvironment")
        : t("settingsSourceDefault");

  const handleTestConnection = async () => {
    if (testing || pending) return;
    setTesting(true);
    try {
      const result = await testOidcConnectionAction({ issuer });
      if (result.ok) {
        notify(
          t("oidcTestSuccess", {
            issuer: result.issuer,
            count: result.keyCount,
          }),
        );
      } else {
        notify(result.error, { severity: "error" });
      }
    } catch {
      notify(t("oidcErrors.connectionFailed"), { severity: "error" });
    } finally {
      setTesting(false);
    }
  };

  return (
    <AdminPanel
      title={t("oidcTitle")}
      description={t("oidcDescription")}
      actions={
        <AdminBadge tone={overview.source === "database" ? "info" : "neutral"}>
          {sourceLabel}
        </AdminBadge>
      }
    >
      <div className="space-y-6">
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="text-xs font-medium text-muted-foreground">
              {t("oidcRedirectUri")}
            </dt>
            <dd className="mt-1 flex min-w-0 items-center gap-2 rounded-lg border border-border bg-muted/40 py-1 pr-1 pl-3">
              <code
                title={overview.redirectUri}
                className="min-w-0 flex-1 truncate font-mono text-xs text-foreground"
              >
                {overview.redirectUri}
              </code>
              <CopyButton text={overview.redirectUri} />
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs font-medium text-muted-foreground">
              {t("oidcWebOrigin")}
            </dt>
            <dd className="mt-1 flex min-w-0 items-center gap-2 rounded-lg border border-border bg-muted/40 py-1 pr-1 pl-3">
              <code
                title={overview.webOrigin}
                className="min-w-0 flex-1 truncate font-mono text-xs text-foreground"
              >
                {overview.webOrigin}
              </code>
              <CopyButton text={overview.webOrigin} />
            </dd>
          </div>
        </dl>

        <form action={action} className="space-y-5">
          <div className="space-y-4">
            <div className="space-y-1.5">
              <input type="hidden" name="enabled" value={String(enabled)} />
              <input
                ref={enabledCheckbox}
                type="checkbox"
                hidden
                checked={enabled}
                disabled={pending}
                onChange={(event) => {
                  const nextEnabled = event.target.checked;
                  setEnabled(nextEnabled);
                  if (!nextEnabled && !allowPasswordLogin) {
                    passwordCheckbox.current?.click();
                  }
                }}
              />
              <Switch
                checked={enabled}
                onCheckedChange={() => enabledCheckbox.current?.click()}
                disabled={pending}
                label={t("oidcEnabledLabel")}
              />
              <p className="text-xs text-muted-foreground">
                {t("oidcEnabledHint")}
              </p>
            </div>

            <div className="space-y-1.5">
              <input
                type="hidden"
                name="allowPasswordLogin"
                value={String(allowPasswordLogin)}
              />
              <input
                ref={passwordCheckbox}
                type="checkbox"
                hidden
                checked={allowPasswordLogin}
                disabled={pending}
                onChange={(event) =>
                  setAllowPasswordLogin(event.target.checked)
                }
              />
              <Switch
                checked={allowPasswordLogin}
                onCheckedChange={() => passwordCheckbox.current?.click()}
                disabled={pending || !enabled}
                label={t("oidcAllowPasswordLoginLabel")}
              />
              <p className="text-xs text-muted-foreground">
                {t("oidcAllowPasswordLoginHint")}
              </p>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Input
                id={`${baseId}-display-name`}
                name="displayName"
                label={t("oidcDisplayName")}
                type="text"
                value={displayName}
                onChange={setDisplayName}
                placeholder="SSO"
                maxLength={64}
                disabled={pending}
              />
            </div>

            <div className="space-y-1.5">
              <Input
                id={`${baseId}-scopes`}
                name="scopes"
                label={t("oidcScopes")}
                type="text"
                value={scopes}
                onChange={setScopes}
                placeholder="openid profile email"
                disabled={pending}
                spellCheck={false}
              />
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <Input
                id={`${baseId}-issuer`}
                name="issuer"
                label={t("oidcIssuer")}
                type="url"
                value={issuer}
                onChange={setIssuer}
                placeholder="https://sso.example.com/realms/main"
                disabled={pending}
                required={enabled}
                spellCheck={false}
              />
            </div>

            <div className="space-y-1.5">
              <Input
                id={`${baseId}-client-id`}
                name="clientId"
                label={t("oidcClientId")}
                type="text"
                value={clientId}
                onChange={setClientId}
                placeholder="toolplane"
                maxLength={512}
                disabled={pending}
                required={enabled}
                spellCheck={false}
              />
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor={`${baseId}-client-secret`}
                  className="block text-sm font-medium text-foreground"
                >
                  {t("oidcClientSecret")}
                </label>
                {overview.hasClientSecret ? (
                  <AdminBadge tone="neutral">
                    {t("oidcClientSecretStored")}
                  </AdminBadge>
                ) : null}
              </div>
              <Input
                id={`${baseId}-client-secret`}
                name="clientSecret"
                type="password"
                value={clientSecret}
                onChange={(value) => {
                  setClientSecret(value);
                  if (value && clearClientSecret) {
                    clearSecretCheckbox.current?.click();
                  }
                }}
                placeholder={
                  overview.hasClientSecret
                    ? t("oidcClientSecretKeepPlaceholder")
                    : ""
                }
                disabled={pending}
                autoComplete="new-password"
                spellCheck={false}
              />
              {overview.hasClientSecret ? (
                <div>
                  <input
                    type="hidden"
                    name="clearClientSecret"
                    value={String(clearClientSecret)}
                  />
                  <input
                    ref={clearSecretCheckbox}
                    type="checkbox"
                    hidden
                    checked={clearClientSecret}
                    disabled={pending}
                    onChange={(event) =>
                      setClearClientSecret(event.target.checked)
                    }
                  />
                  <Checkbox
                    checked={clearClientSecret}
                    onCheckedChange={() => clearSecretCheckbox.current?.click()}
                    disabled={pending}
                    label={t("oidcClearClientSecret")}
                  />
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <SubmitButton
              pendingLabel={t("saving")}
              savedLabel={t("saved")}
              error={state.error}
              variant="primary"
              size="md"
            >
              <Save className="size-4" />
              {t("saveChanges")}
            </SubmitButton>
            <StatefulButton
              type="button"
              variant="secondary"
              size="md"
              state={testing ? "loading" : "idle"}
              loadingText={t("oidcTestingConnection")}
              disabled={pending || testing || !issuer.trim()}
              onClick={handleTestConnection}
            >
              <Plug className="size-4" />
              {t("oidcTestConnection")}
            </StatefulButton>
            {overview.source === "database" ? (
              <Button
                type="submit"
                name="intent"
                value="reset"
                formNoValidate
                disabled={pending}
                variant="secondary"
                size="md"
              >
                <RotateCcw className="size-4" />
                {t("restoreEnvironmentDefault")}
              </Button>
            ) : null}
          </div>

          {state.error ? (
            <p role="alert" className="text-sm text-destructive">
              {state.error}
            </p>
          ) : null}
        </form>
      </div>
    </AdminPanel>
  );
}
