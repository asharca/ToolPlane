"use client";

import { ExternalLink, RefreshCw } from "lucide-react";
import { useTranslations } from "next-intl";
import { useId, useState } from "react";
import { ConfirmSubmitButton } from "@/components/dashboard/ConfirmSubmitButton";
import { CopyButton } from "@/components/dashboard/CopyButton";
import { DashboardPanel } from "@/components/dashboard/DashboardUI";
import { DialogField } from "@/components/dashboard/dialog";
import { notify } from "@/components/dashboard/Toaster";
import {
  Alert,
  AlertContent,
  AlertDescription,
  AlertIcon,
} from "@/components/motion/alert";
import { Button, ButtonLink } from "@/components/motion/button";
import { Checkbox } from "@/components/motion/checkbox";
import { Input } from "@/components/motion/input";
import { Switch } from "@/components/motion/switch";
import { FormSelect } from "@/components/ui/FormSelect";
import {
  rotateExternalAppWidgetIdAction,
  updateExternalAppWidgetAction,
} from "@/lib/external-apps/actions";
import type { ExternalAppDetail } from "@/lib/external-apps/service";
import { useExternalAppAction } from "./useExternalAppAction";

type WidgetApp = Pick<
  ExternalAppDetail,
  "id" | "name" | "target" | "mcp" | "requireUserMcpTokens" | "widget"
>;

const TEXTAREA_CLASS =
  "w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function ExternalAppWidgetSection({
  slug,
  app,
  appOrigin,
}: {
  slug: string;
  app: WidgetApp;
  appOrigin: string;
}) {
  const t = useTranslations("console.externalApps.widget");
  const tCommon = useTranslations("console.common");
  const id = useId();
  const { pending, run } = useExternalAppAction();
  const isAgent = app.target.kind === "agent";
  const maxConcurrentCap = isAgent ? 2 : 20;

  const [enabled, setEnabled] = useState(app.widget.enabled);
  const [confirmPublicAgent, setConfirmPublicAgent] = useState(
    app.widget.enabled,
  );
  const [originsText, setOriginsText] = useState(
    app.widget.allowedOrigins.join("\n"),
  );
  const [title, setTitle] = useState(app.widget.config.title);
  const [welcomeMessage, setWelcomeMessage] = useState(
    app.widget.config.welcomeMessage,
  );
  const [placeholder, setPlaceholder] = useState(app.widget.config.placeholder);
  const [starterPromptsText, setStarterPromptsText] = useState(
    app.widget.config.starterPrompts.join("\n"),
  );
  const [accentColor, setAccentColor] = useState(app.widget.config.accentColor);
  const [position, setPosition] = useState<"bottom-right" | "bottom-left">(
    app.widget.config.position,
  );
  const [theme, setTheme] = useState<"auto" | "light" | "dark">(
    app.widget.config.theme,
  );
  const [visitorRpm, setVisitorRpm] = useState(String(app.widget.visitorRpm));
  const [visitorDaily, setVisitorDaily] = useState(
    String(app.widget.visitorDaily),
  );
  const [maxConcurrent, setMaxConcurrent] = useState(
    String(Math.min(app.widget.maxConcurrent, maxConcurrentCap)),
  );

  const hasRestrictedMcp = app.mcp.some(
    (mcp) =>
      !mcp.shared && (mcp.identity === "user" || mcp.identity === "refused"),
  );
  const hasUnsharedUserMcp = app.mcp.some(
    (mcp) => !mcp.shared && mcp.identity === "user",
  );
  const blockedByStrictMcp = app.requireUserMcpTokens && hasUnsharedUserMcp;
  const parsedOrigins = splitLines(originsText);
  const needsAgentConfirm = isAgent && enabled && !app.widget.enabled;
  const snippetAttrs = app.widget.publicId
    ? [
        `src="${appOrigin}/embed/widget.js"`,
        `data-app="${app.widget.publicId}"`,
        ...(app.widget.config.position !== "bottom-right"
          ? [`data-position="${app.widget.config.position}"`]
          : []),
        ...(app.widget.config.theme !== "auto"
          ? [`data-theme="${app.widget.config.theme}"`]
          : []),
        ...(HEX_COLOR.test(app.widget.config.accentColor)
          ? [`data-accent="${app.widget.config.accentColor}"`]
          : []),
      ]
    : null;
  const snippet = snippetAttrs
    ? `<script ${snippetAttrs.join(" ")} async></script>`
    : null;
  const previewHref = app.widget.publicId
    ? `/embed/apps/${encodeURIComponent(app.widget.publicId)}?mode=inline`
    : null;
  const swatchColor = HEX_COLOR.test(accentColor.trim())
    ? accentColor.trim()
    : undefined;

  return (
    <DashboardPanel title={t("title")}>
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault();
          run(
            () =>
              updateExternalAppWidgetAction(slug, app.id, {
                enabled,
                allowedOrigins: parsedOrigins,
                visitorRpm: Number(visitorRpm),
                visitorDaily: Number(visitorDaily),
                maxConcurrent: Number(maxConcurrent),
                config: {
                  title,
                  welcomeMessage,
                  placeholder,
                  starterPrompts: splitLines(starterPromptsText),
                  accentColor: accentColor.trim(),
                  position,
                  theme,
                },
                confirmPublicAgent: isAgent ? confirmPublicAgent : undefined,
              }),
            () => notify(t("saved")),
          );
        }}
      >
        <Switch
          checked={enabled}
          disabled={pending}
          label={t(enabled ? "enabled" : "disabled")}
          ariaLabel={t("enableToggle")}
          onCheckedChange={(next) => {
            setEnabled(next);
            if (!next) setConfirmPublicAgent(false);
          }}
        />

        {isAgent ? (
          <Alert variant="warning">
            <AlertIcon />
            <AlertContent className="space-y-3">
              <AlertDescription>{t("agentWarning")}</AlertDescription>
              {needsAgentConfirm ? (
                <Checkbox
                  checked={confirmPublicAgent}
                  onCheckedChange={setConfirmPublicAgent}
                  label={t("agentConfirm")}
                />
              ) : null}
            </AlertContent>
          </Alert>
        ) : null}

        {blockedByStrictMcp ? (
          <Alert variant="warning">
            <AlertIcon />
            <AlertContent>
              <AlertDescription>{t("mcpStrictWarning")}</AlertDescription>
            </AlertContent>
          </Alert>
        ) : hasRestrictedMcp ? (
          <Alert variant="warning">
            <AlertIcon />
            <AlertContent>
              <AlertDescription>{t("mcpWarning")}</AlertDescription>
            </AlertContent>
          </Alert>
        ) : null}

        <DialogField
          label={t("allowedOrigins")}
          htmlFor={`${id}-origins`}
          description={t("allowedOriginsHint")}
          dirty={originsText !== app.widget.allowedOrigins.join("\n")}
        >
          <textarea
            id={`${id}-origins`}
            rows={3}
            value={originsText}
            onChange={(event) => setOriginsText(event.target.value)}
            placeholder="https://example.com"
            className={`${TEXTAREA_CLASS} font-mono text-xs`}
          />
        </DialogField>

        <div className="grid gap-4 sm:grid-cols-2">
          <DialogField
            label={t("widgetTitle")}
            htmlFor={`${id}-title`}
            dirty={title !== app.widget.config.title}
          >
            <Input
              id={`${id}-title`}
              value={title}
              onChange={setTitle}
              placeholder={app.name}
              maxLength={60}
            />
          </DialogField>
          <DialogField
            label={t("placeholder")}
            htmlFor={`${id}-placeholder`}
            dirty={placeholder !== app.widget.config.placeholder}
          >
            <Input
              id={`${id}-placeholder`}
              value={placeholder}
              onChange={setPlaceholder}
              maxLength={120}
            />
          </DialogField>
        </div>

        <DialogField
          label={t("welcomeMessage")}
          htmlFor={`${id}-welcome`}
          dirty={welcomeMessage !== app.widget.config.welcomeMessage}
        >
          <textarea
            id={`${id}-welcome`}
            rows={2}
            value={welcomeMessage}
            onChange={(event) => setWelcomeMessage(event.target.value)}
            maxLength={400}
            className={TEXTAREA_CLASS}
          />
        </DialogField>

        <DialogField
          label={t("starterPrompts")}
          htmlFor={`${id}-prompts`}
          description={t("starterPromptsHint")}
          dirty={
            starterPromptsText !== app.widget.config.starterPrompts.join("\n")
          }
        >
          <textarea
            id={`${id}-prompts`}
            rows={3}
            value={starterPromptsText}
            onChange={(event) => setStarterPromptsText(event.target.value)}
            className={TEXTAREA_CLASS}
          />
        </DialogField>

        <div className="grid gap-4 sm:grid-cols-3">
          <DialogField label={t("position")}>
            <FormSelect
              label={t("position")}
              value={position}
              onValueChange={(value) =>
                setPosition(
                  value === "bottom-left" ? "bottom-left" : "bottom-right",
                )
              }
              options={[
                { value: "bottom-right", label: t("positionRight") },
                { value: "bottom-left", label: t("positionLeft") },
              ]}
            />
          </DialogField>
          <DialogField label={t("theme")}>
            <FormSelect
              label={t("theme")}
              value={theme}
              onValueChange={(value) =>
                setTheme(value === "light" || value === "dark" ? value : "auto")
              }
              options={[
                { value: "auto", label: t("themeAuto") },
                { value: "light", label: t("themeLight") },
                { value: "dark", label: t("themeDark") },
              ]}
            />
          </DialogField>
          <DialogField
            label={t("accentColor")}
            htmlFor={`${id}-accent`}
            dirty={accentColor !== app.widget.config.accentColor}
          >
            <div className="flex items-center gap-2">
              <span
                className="size-8 shrink-0 rounded-md border border-border bg-muted"
                style={
                  swatchColor ? { backgroundColor: swatchColor } : undefined
                }
                aria-hidden
              />
              <Input
                id={`${id}-accent`}
                value={accentColor}
                onChange={setAccentColor}
                placeholder="#111827"
                maxLength={7}
                className="min-w-0 flex-1 font-mono"
              />
            </div>
          </DialogField>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <DialogField
            label={t("visitorRpm")}
            htmlFor={`${id}-rpm`}
            dirty={visitorRpm !== String(app.widget.visitorRpm)}
          >
            <Input
              id={`${id}-rpm`}
              type="number"
              min={1}
              max={120}
              required
              value={visitorRpm}
              onChange={setVisitorRpm}
            />
          </DialogField>
          <DialogField
            label={t("visitorDaily")}
            htmlFor={`${id}-daily`}
            dirty={visitorDaily !== String(app.widget.visitorDaily)}
          >
            <Input
              id={`${id}-daily`}
              type="number"
              min={1}
              max={5000}
              required
              value={visitorDaily}
              onChange={setVisitorDaily}
            />
          </DialogField>
          <DialogField
            label={t("maxConcurrent")}
            htmlFor={`${id}-concurrent`}
            dirty={maxConcurrent !== String(app.widget.maxConcurrent)}
          >
            <Input
              id={`${id}-concurrent`}
              type="number"
              min={1}
              max={maxConcurrentCap}
              required
              value={maxConcurrent}
              onChange={setMaxConcurrent}
            />
          </DialogField>
        </div>

        <Button
          type="submit"
          variant="primary"
          size="md"
          disabled={
            pending ||
            (enabled && parsedOrigins.length === 0) ||
            (needsAgentConfirm && !confirmPublicAgent)
          }
        >
          {t("save")}
        </Button>
      </form>

      {app.widget.enabled && snippet && previewHref ? (
        <div className="mt-6 space-y-3 border-t border-border pt-5">
          <DialogField label={t("snippet")} htmlFor={`${id}-snippet`}>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id={`${id}-snippet`}
                value={snippet}
                readOnly
                className="min-w-0 flex-1 font-mono text-xs"
              />
              <CopyButton text={snippet} label={t("copy")} />
              <ButtonLink
                href={previewHref}
                target="_blank"
                rel="noreferrer"
                variant="ghost"
                size="sm"
              >
                <ExternalLink className="size-3.5" aria-hidden />
                {t("preview")}
              </ButtonLink>
            </div>
          </DialogField>
          <form
            action={() =>
              run(
                () => rotateExternalAppWidgetIdAction(slug, app.id),
                () => notify(t("rotated")),
              )
            }
          >
            <ConfirmSubmitButton
              tone="danger"
              disabled={pending}
              triggerSize="sm"
              triggerLabel={
                <>
                  <RefreshCw className="size-3.5" aria-hidden />
                  {t("rotate")}
                </>
              }
              confirmLabel={t("rotate")}
              cancelLabel={tCommon("close")}
              prompt={t("rotatePrompt")}
            />
          </form>
        </div>
      ) : null}
    </DashboardPanel>
  );
}
