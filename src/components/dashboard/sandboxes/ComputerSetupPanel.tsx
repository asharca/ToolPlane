"use client";

import { useEffect, useId, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import {
  ArrowDown,
  ArrowUp,
  KeyRound,
  Play,
  Plus,
  Save,
  Trash2,
} from "lucide-react";
import { apiRequest } from "@/lib/client/api";
import { Button, StatefulButton } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import {
  AnimatedBadge,
  type AnimatedBadgeStatus,
} from "@/components/motion/animated-badge";
import { FormSelect } from "@/components/ui/FormSelect";
import { ConfirmSubmitButton } from "@/components/dashboard/ConfirmSubmitButton";
import { notify } from "@/components/dashboard/Toaster";
import {
  SETUP_LIMITS,
  SETUP_SECRET_NAME,
  type ComputerSetupView,
  type SetupEntryView,
  type SetupResultStatus,
  type SetupRunStatus,
  type SetupTemplate,
} from "@/lib/sandboxes/vm/computer-contract";
import { formatInTimeZone } from "@/lib/timezone";
import {
  computerApiBase,
  elapsedSeconds,
  useComputerErrorMessage,
  useComputerSetup,
} from "./computer-client";

const STATUS_TONE: Record<
  SetupRunStatus | SetupResultStatus,
  AnimatedBadgeStatus
> = {
  pending: "neutral",
  running: "loading",
  skipped: "neutral",
  succeeded: "success",
  failed: "danger",
  timed_out: "danger",
  cancelled: "warning",
};

function SetupStatusBadge({
  status,
}: {
  status: SetupRunStatus | SetupResultStatus;
}) {
  const t = useTranslations("console.sandboxes");
  return (
    <AnimatedBadge status={STATUS_TONE[status]} size="sm">
      {t(`setupStatus.${status}`)}
    </AnimatedBadge>
  );
}

/** Names are localized and editable, so a template is recognized by its scripts. */
export function hasTemplateEntry(
  entries: { setup: string; check?: string | null }[],
  template: SetupTemplate,
) {
  return entries.some(
    (entry) =>
      entry.setup.trim() === template.setup.trim() ||
      entry.check?.trim() === template.check.trim(),
  );
}

type DraftEntry = {
  key: string;
  id?: string;
  name: string;
  setup: string;
  check: string;
};

let draftKey = 0;

function toDraft(entries: SetupEntryView[]): DraftEntry[] {
  return entries.map((entry) => ({
    key: entry.id,
    id: entry.id,
    name: entry.name,
    setup: entry.setup,
    check: entry.check ?? "",
  }));
}

function sameEntries(draft: DraftEntry[], saved: SetupEntryView[]) {
  return (
    draft.length === saved.length &&
    draft.every((entry, index) => {
      const other = saved[index];
      return (
        other !== undefined &&
        entry.id === other.id &&
        entry.name === other.name &&
        entry.setup === other.setup &&
        entry.check === (other.check ?? "")
      );
    })
  );
}

const byteLength = (value: string) => new TextEncoder().encode(value).length;

const textareaClass =
  "block w-full resize-y rounded-lg border border-border bg-background px-3 py-2 font-mono text-xs leading-5 text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60";

function useDurationLabel() {
  const t = useTranslations("console.sandboxes");
  return (seconds: number | null) =>
    seconds === null
      ? "—"
      : seconds < 60
        ? t("setupDurationSeconds", { seconds })
        : t("setupDurationMinutes", {
            minutes: Math.floor(seconds / 60),
            seconds: seconds % 60,
          });
}

/** Ordered setup scripts, the latest run and write-only secrets of one computer. */
export function ComputerSetupPanel({
  workspace,
  sandboxId,
  initial,
  timeZone,
}: {
  workspace: string;
  sandboxId: string;
  initial: ComputerSetupView;
  timeZone: string;
}) {
  const t = useTranslations("console.sandboxes");
  const errorMessage = useComputerErrorMessage();
  const router = useRouter();
  const formId = useId();
  const { view, save, run, refresh } = useComputerSetup(
    workspace,
    sandboxId,
    initial,
  );
  const [base, setBase] = useState(view.entries);
  const [draft, setDraft] = useState(() => toDraft(view.entries));
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  if (view.entries !== base) {
    // Adopt saved entries from elsewhere (e.g. the desktop CTA) unless edited here.
    if (sameEntries(draft, base)) setDraft(toDraft(view.entries));
    setBase(view.entries);
  }
  const dirty = !sameEntries(draft, view.entries);
  const latestRun = view.latestRun;
  const running = latestRun?.status === "running";
  const oversized = draft.some(
    (entry) =>
      byteLength(entry.setup) > SETUP_LIMITS.setupBytes ||
      byteLength(entry.check) > SETUP_LIMITS.checkBytes,
  );
  const full = draft.length >= SETUP_LIMITS.entries;

  const update = (key: string, patch: Partial<DraftEntry>) =>
    setDraft((current) =>
      current.map((entry) =>
        entry.key === key ? { ...entry, ...patch } : entry,
      ),
    );
  const move = (index: number, offset: -1 | 1) =>
    setDraft((current) => {
      const target = index + offset;
      if (target < 0 || target >= current.length) return current;
      const next = [...current];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || oversized) return;
    setSaving(true);
    const response = await save(
      draft.map((entry) => ({
        ...(entry.id ? { id: entry.id } : {}),
        name: entry.name.trim(),
        setup: entry.setup,
        check: entry.check.trim() ? entry.check : null,
      })),
    );
    setSaving(false);
    if (!response.ok || !response.data) {
      notify(
        errorMessage(response.ok ? "" : response.code, "setupSaveFailed"),
        { severity: "error" },
      );
      return;
    }
    setDraft(toDraft(response.data.entries));
    setBase(response.data.entries);
    notify(t("setupSaved"));
  }

  async function startRun() {
    if (starting) return;
    setStarting(true);
    const response = await run();
    setStarting(false);
    if (!response.ok) {
      notify(errorMessage(response.code, "setupRunFailed"), {
        severity: "error",
      });
      return;
    }
    notify(t("setupRunStarted"));
    router.refresh();
  }

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-8 px-1 py-4">
        {running && latestRun?.blocking ? (
          <p
            role="status"
            className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-300"
          >
            {t(
              latestRun?.trigger === "rebuild"
                ? "setupBlockingRebuild"
                : "setupBlockingFirstBoot",
            )}
          </p>
        ) : null}

        <section aria-labelledby={`${formId}-title`} className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2
              id={`${formId}-title`}
              className="text-base font-semibold text-foreground"
            >
              {t("setupScripts")}
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              {view.templates.length ? (
                <FormSelect
                  label={t("setupAddFromTemplate")}
                  value=""
                  disabled={full}
                  options={[
                    {
                      value: "",
                      label: t("setupAddFromTemplate"),
                      disabled: true,
                    },
                    ...view.templates.map((template) => ({
                      value: template.id,
                      label: t(`setupTemplate.${template.id}`),
                      disabled: hasTemplateEntry(draft, template),
                    })),
                  ]}
                  onValueChange={(id) => {
                    const template = view.templates.find(
                      (item) => item.id === id,
                    );
                    if (!template) return;
                    setDraft((current) =>
                      current.length >= SETUP_LIMITS.entries
                        ? current
                        : [
                            ...current,
                            {
                              key: `new-${++draftKey}`,
                              name: t(`setupTemplate.${template.id}`),
                              setup: template.setup,
                              check: template.check,
                            },
                          ],
                    );
                  }}
                />
              ) : null}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={full}
                onClick={() =>
                  setDraft((current) => [
                    ...current,
                    {
                      key: `new-${++draftKey}`,
                      name: "",
                      setup: "",
                      check: "",
                    },
                  ])
                }
              >
                <Plus className="size-4" />
                {t("setupAddEntry")}
              </Button>
            </div>
          </div>

          <form
            id={formId}
            onSubmit={submit}
            aria-busy={saving}
            className="space-y-3"
          >
            {draft.length ? (
              <ol className="space-y-3">
                {draft.map((entry, index) => {
                  const label = entry.name.trim() || `#${index + 1}`;
                  const setupTooLarge =
                    byteLength(entry.setup) > SETUP_LIMITS.setupBytes;
                  const checkTooLarge =
                    byteLength(entry.check) > SETUP_LIMITS.checkBytes;
                  return (
                    <li
                      key={entry.key}
                      className="space-y-3 rounded-xl border border-border bg-card p-3"
                    >
                      <div className="flex items-end gap-2">
                        <span className="mb-2.5 w-5 shrink-0 text-right font-mono text-xs text-muted-foreground">
                          {index + 1}
                        </span>
                        <Input
                          label={t("setupEntryName")}
                          value={entry.name}
                          required
                          maxLength={SETUP_LIMITS.name}
                          onChange={(name) => update(entry.key, { name })}
                          className="min-w-0 flex-1"
                        />
                        <div className="mb-0.5 flex shrink-0 items-center">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            disabled={index === 0}
                            aria-label={t("setupMoveUp", { name: label })}
                            title={t("setupMoveUp", { name: label })}
                            onClick={() => move(index, -1)}
                          >
                            <ArrowUp className="size-4" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            disabled={index === draft.length - 1}
                            aria-label={t("setupMoveDown", { name: label })}
                            title={t("setupMoveDown", { name: label })}
                            onClick={() => move(index, 1)}
                          >
                            <ArrowDown className="size-4" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            aria-label={t("setupRemoveEntry", { name: label })}
                            title={t("setupRemoveEntry", { name: label })}
                            onClick={() =>
                              setDraft((current) =>
                                current.filter(
                                  (item) => item.key !== entry.key,
                                ),
                              )
                            }
                          >
                            <Trash2 className="size-4" />
                          </Button>
                        </div>
                      </div>
                      <div className="space-y-1.5">
                        <label
                          htmlFor={`${formId}-${entry.key}-setup`}
                          className="block text-xs font-medium text-muted-foreground"
                        >
                          {t("setupCommand")}
                        </label>
                        <textarea
                          id={`${formId}-${entry.key}-setup`}
                          value={entry.setup}
                          required
                          rows={6}
                          spellCheck={false}
                          aria-invalid={setupTooLarge || undefined}
                          placeholder={t("setupCommandPlaceholder")}
                          onChange={(event) =>
                            update(entry.key, { setup: event.target.value })
                          }
                          className={`${textareaClass} min-h-28`}
                        />
                        {setupTooLarge ? (
                          <p role="alert" className="text-xs text-destructive">
                            {t("setupTooLarge", {
                              size: SETUP_LIMITS.setupBytes / 1024,
                            })}
                          </p>
                        ) : null}
                      </div>
                      <details
                        className="group"
                        open={checkTooLarge || undefined}
                      >
                        <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground hover:text-foreground">
                          {t("setupCheck")}
                          {entry.check.trim() ? (
                            <span className="ml-2 text-foreground">
                              {t("setupCheckSet")}
                            </span>
                          ) : null}
                        </summary>
                        <div className="mt-2 space-y-1.5">
                          <label
                            htmlFor={`${formId}-${entry.key}-check`}
                            className="block text-xs text-muted-foreground"
                          >
                            {t("setupCheckHint")}
                          </label>
                          <textarea
                            id={`${formId}-${entry.key}-check`}
                            value={entry.check}
                            rows={3}
                            spellCheck={false}
                            aria-invalid={checkTooLarge || undefined}
                            onChange={(event) =>
                              update(entry.key, { check: event.target.value })
                            }
                            className={textareaClass}
                          />
                          {checkTooLarge ? (
                            <p
                              role="alert"
                              className="text-xs text-destructive"
                            >
                              {t("setupTooLarge", {
                                size: SETUP_LIMITS.checkBytes / 1024,
                              })}
                            </p>
                          ) : null}
                        </div>
                      </details>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">
                {t("setupEmpty")}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2">
              {dirty ? (
                <span className="mr-auto text-xs text-muted-foreground">
                  {t("setupUnsaved")}
                </span>
              ) : null}
              <StatefulButton
                type="submit"
                variant="secondary"
                size="sm"
                disabled={!dirty || saving || oversized}
                state={saving ? "loading" : "idle"}
                loadingText={t("saving")}
              >
                <Save className="size-4" />
                {t("setupSave")}
              </StatefulButton>
              <StatefulButton
                type="button"
                variant="primary"
                size="sm"
                disabled={
                  dirty || running || starting || view.entries.length === 0
                }
                title={dirty ? t("setupSaveFirst") : undefined}
                state={starting ? "loading" : "idle"}
                loadingText={t("setupRunning")}
                onClick={startRun}
              >
                <Play className="size-4" />
                {t("setupRunNow")}
              </StatefulButton>
            </div>
          </form>
        </section>

        {latestRun ? (
          <SetupRunPanel run={latestRun} timeZone={timeZone} />
        ) : null}

        <SetupSecrets
          secretsUrl={`${computerApiBase(workspace, sandboxId)}/setup/secrets`}
          secrets={view.secrets}
          refresh={refresh}
          timeZone={timeZone}
        />
      </div>
    </div>
  );
}

function SetupRunPanel({
  run,
  timeZone,
}: {
  run: NonNullable<ComputerSetupView["latestRun"]>;
  timeZone: string;
}) {
  const t = useTranslations("console.sandboxes");
  const locale = useLocale();
  const duration = useDurationLabel();
  const running = run.status === "running";
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);

  return (
    <section aria-labelledby={`setup-run-${run.id}`} className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2
          id={`setup-run-${run.id}`}
          className="text-base font-semibold text-foreground"
        >
          {t("setupLatestRun")}
        </h2>
        <SetupStatusBadge status={run.status} />
        <span
          className="text-xs text-muted-foreground"
          suppressHydrationWarning
        >
          {t(`setupTrigger.${run.trigger}`)} ·{" "}
          {formatInTimeZone(
            run.startedAt,
            timeZone,
            {
              month: "short",
              day: "numeric",
              hour: "numeric",
              minute: "2-digit",
            },
            locale,
          )}{" "}
          · {duration(elapsedSeconds(run.startedAt, run.finishedAt, now))}
        </span>
      </div>
      {run.results.length ? (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {run.results.map((result) => {
            const row = (
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                <SetupStatusBadge status={result.status} />
                <span className="min-w-0 truncate text-sm text-foreground">
                  {result.name}
                </span>
                <span className="ml-auto font-mono text-xs text-muted-foreground">
                  {result.exitCode !== null && result.status === "failed"
                    ? `${t("setupExitCode", { code: result.exitCode })} · `
                    : null}
                  {duration(
                    elapsedSeconds(result.startedAt, result.finishedAt, now),
                  )}
                </span>
              </span>
            );
            return (
              <li key={result.entryId} className="px-3 py-2">
                {result.output ? (
                  <details>
                    <summary className="flex cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
                      {row}
                      <span className="sr-only">{t("setupShowLog")}</span>
                    </summary>
                    <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted/50 p-3 font-mono text-xs leading-5 text-foreground">
                      {result.output}
                    </pre>
                  </details>
                ) : (
                  <div className="flex items-center gap-2">{row}</div>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

function SetupSecrets({
  secretsUrl,
  secrets,
  refresh,
  timeZone,
}: {
  secretsUrl: string;
  secrets: ComputerSetupView["secrets"];
  refresh: () => Promise<void>;
  timeZone: string;
}) {
  const t = useTranslations("console.sandboxes");
  const common = useTranslations("common");
  const locale = useLocale();
  const errorMessage = useComputerErrorMessage();
  const formId = useId();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const nameInvalid = name !== "" && !SETUP_SECRET_NAME.test(name);
  const valueTooLarge = byteLength(value) > SETUP_LIMITS.secretValueBytes;
  const replacing = secrets.some((secret) => secret.name === name);
  const full = !replacing && secrets.length >= SETUP_LIMITS.secrets;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || nameInvalid || valueTooLarge || full || !name || !value) return;
    setBusy(true);
    const response = await apiRequest(
      `${secretsUrl}/${encodeURIComponent(name)}`,
      { method: "PUT", json: { value } },
    );
    setBusy(false);
    if (!response.ok) {
      notify(errorMessage(response.code, "secretSaveFailed"), {
        severity: "error",
      });
      return;
    }
    setName("");
    setValue("");
    notify(t("secretSaved"));
    await refresh();
  }

  async function remove(secret: string) {
    const response = await apiRequest(
      `${secretsUrl}/${encodeURIComponent(secret)}`,
      { method: "DELETE" },
    );
    if (!response.ok) {
      notify(errorMessage(response.code, "secretDeleteFailed"), {
        severity: "error",
      });
      return;
    }
    notify(t("secretDeleted"));
    await refresh();
  }

  return (
    <section aria-labelledby={`${formId}-title`} className="space-y-3">
      <div>
        <h2
          id={`${formId}-title`}
          className="text-base font-semibold text-foreground"
        >
          {t("setupSecrets")}
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t("setupSecretsHint")}
        </p>
      </div>
      {secrets.length ? (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {secrets.map((secret) => (
            <li
              key={secret.name}
              className="flex flex-wrap items-center gap-2 px-3 py-2"
            >
              <KeyRound className="size-4 shrink-0 text-muted-foreground" />
              <span className="font-mono text-sm text-foreground">
                {secret.name}
              </span>
              <span
                className="text-xs text-muted-foreground"
                suppressHydrationWarning
              >
                {t("secretUpdatedAt", {
                  date: formatInTimeZone(
                    secret.updatedAt,
                    timeZone,
                    {
                      month: "short",
                      day: "numeric",
                      year: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    },
                    locale,
                  ),
                })}
              </span>
              <span className="ml-auto flex items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={t("secretReplaceFor", { name: secret.name })}
                  onClick={() => {
                    setName(secret.name);
                    setValue("");
                    document.getElementById(`${formId}-value`)?.focus();
                  }}
                >
                  {t("secretReplace")}
                </Button>
                <form action={() => remove(secret.name)}>
                  <ConfirmSubmitButton
                    triggerLabel={<Trash2 className="size-4" />}
                    triggerAriaLabel={t("secretDeleteFor", {
                      name: secret.name,
                    })}
                    triggerVariant="ghost"
                    triggerSize="sm"
                    tone="danger"
                    prompt={t("secretDeletePrompt", { name: secret.name })}
                    promptClassName="text-xs text-muted-foreground"
                    confirmLabel={common("confirm")}
                    cancelLabel={common("cancel")}
                  />
                </form>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        onSubmit={submit}
        autoComplete="off"
        aria-busy={busy}
        className="grid gap-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto] sm:items-start"
      >
        <Input
          label={t("secretName")}
          value={name}
          required
          maxLength={64}
          spellCheck={false}
          placeholder="API_TOKEN"
          error={
            nameInvalid
              ? t("secretNameInvalid")
              : full
                ? t("secretLimit", { count: SETUP_LIMITS.secrets })
                : undefined
          }
          onChange={(next) => setName(next.toUpperCase())}
          classNames={{ input: "font-mono" }}
        />
        <Input
          id={`${formId}-value`}
          label={t("secretValue")}
          type="password"
          value={value}
          required
          autoComplete="new-password"
          error={valueTooLarge ? t("secretValueTooLarge") : undefined}
          onChange={setValue}
        />
        <StatefulButton
          type="submit"
          variant="secondary"
          size="md"
          className="sm:mt-6"
          disabled={
            busy || !name || !value || nameInvalid || valueTooLarge || full
          }
          state={busy ? "loading" : "idle"}
          loadingText={t("saving")}
        >
          {replacing ? t("secretReplace") : t("secretAdd")}
        </StatefulButton>
      </form>
    </section>
  );
}
