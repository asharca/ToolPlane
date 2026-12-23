"use client";

import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import { KeyRound, Trash2 } from "lucide-react";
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
import { Button, ButtonLink } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { Switch } from "@/components/motion/switch";
import {
  createExternalAppKeyAction,
  deleteExternalAppAction,
  revokeExternalAppKeyAction,
  setExternalAppActiveAction,
  updateExternalAppAction,
} from "@/lib/external-apps/actions";
import type { ExternalAppDetail } from "@/lib/external-apps/service";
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
      <Settings slug={slug} app={app} />
      <ExternalAppWidgetSection slug={slug} app={app} appOrigin={appOrigin} />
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
  return useTranslations("console.common")("close");
}

function Keys({ slug, app }: SectionProps) {
  const t = useTranslations("console.externalApps");
  const id = useId();
  const { pending, run } = useExternalAppAction();
  const [name, setName] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  return (
    <div className="space-y-3">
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
                  run(() => revokeExternalAppKeyAction(slug, app.id, key.id))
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
const IDENTITY_LABEL = {
  shared: "identityShared",
  user: "identityUser",
  anonymous: "identityAnonymous",
  refused: "identityRefused",
} as const;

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
  return (
    <DashboardPanel title={t("settings")}>
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault();
          run(
            () =>
              updateExternalAppAction(slug, app.id, {
                name,
                sharedMcpIds: [...shared],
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
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">{t("mcp")}</legend>
            <p className="text-xs text-muted-foreground">
              {t("mcpDescription")}
            </p>
            <ul className="divide-y divide-border rounded-xl border border-border">
              {app.mcp.map((mcp) => (
                <li
                  key={mcp.id}
                  className="flex items-center justify-between gap-3 px-3.5 py-3"
                >
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{mcp.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {t(
                        IDENTITY_LABEL[
                          shared.has(mcp.id) ? "shared" : mcp.identity
                        ],
                      )}
                      {mcp.identity === "user" && !shared.has(mcp.id) ? (
                        <span className="font-mono"> · {mcp.id}</span>
                      ) : null}
                    </p>
                  </div>
                  {mcp.identity === "anonymous" ? null : (
                    <Switch
                      checked={shared.has(mcp.id)}
                      disabled={pending}
                      ariaLabel={t("shareFor", { name: mcp.name })}
                      onCheckedChange={(checked) =>
                        setShared((current) => {
                          const next = new Set(current);
                          if (checked) next.add(mcp.id);
                          else next.delete(mcp.id);
                          return next;
                        })
                      }
                    />
                  )}
                </li>
              ))}
            </ul>
          </fieldset>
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
    </DashboardPanel>
  );
}
