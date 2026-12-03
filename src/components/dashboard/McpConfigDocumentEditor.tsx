"use client";

import { useId, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  Braces,
  Check,
  Eye,
  EyeOff,
  FileCode2,
  KeyRound,
  Loader2,
  Lock,
  PackageCheck,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Undo2,
} from "lucide-react";
import { FileDiff } from "@/components/agents/file-diff";
import {
  Alert,
  AlertContent,
  AlertDescription,
  AlertIcon,
  AlertTitle,
} from "@/components/motion/alert";
import { AnimatedBadge } from "@/components/motion/animated-badge";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import {
  previewMcpConfigAction,
  revealMcpVariableAction,
  saveMcpConfigAction,
  setMcpVariablesAction,
  updateMcpDependenciesAction,
} from "@/lib/workspace/mcp-config-actions";
import type {
  McpConfigFailure,
  McpConfigPreview,
  McpConfigVariable,
  McpConfigView,
} from "@/lib/workspace/mcp-config-types";
import { notify } from "./Toaster";

type TranslateFn = (
  key: string,
  values?: Record<string, string | number>,
) => string;

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function formatMcpConfigError(
  failure: McpConfigFailure,
  t: TranslateFn,
): string {
  if (failure.issue) {
    return t(`intake.issues.${failure.issue.code}`, {
      value: failure.issue.value ?? "",
    });
  }
  return t(`config.errors.${failure.error}`);
}

type PreviewSuccess = Extract<McpConfigPreview, { ok: true }>;

export function McpConfigDocumentEditor({
  workspace,
  deploymentId,
  view,
}: {
  workspace: string;
  deploymentId: string;
  view: McpConfigView;
}) {
  const t = useTranslations("console.mcp");
  const common = useTranslations("common");
  const router = useRouter();
  const [document, setDocument] = useState(view.document);
  const [preview, setPreview] = useState<PreviewSuccess | null>(null);
  const [missingValues, setMissingValues] = useState<Record<string, string>>(
    {},
  );
  const [revealedMissing, setRevealedMissing] = useState<
    Record<string, boolean>
  >({});
  const [error, setError] = useState<string | null>(null);
  const [isPreviewPending, startPreview] = useTransition();
  const [isSavePending, startSave] = useTransition();

  const activeRevision = useMemo(
    () =>
      view.revisions.find((rev) => rev.id === view.activeRevisionId) ??
      view.revisions.find((rev) => rev.active) ??
      null,
    [view.activeRevisionId, view.revisions],
  );

  const dirty = document !== view.document;
  const busy = isPreviewPending || isSavePending;
  const previewChanges = useMemo(() => {
    if (!preview) return [];
    const seen = new Map<string, number>();
    return preview.changes.map((change) => {
      const signature = `${change.type}:${change.line}`;
      const occurrence = (seen.get(signature) ?? 0) + 1;
      seen.set(signature, occurrence);
      return { ...change, key: `${signature}#${occurrence}` };
    });
  }, [preview]);

  function handlePreview() {
    if (!view.canManage || busy) return;
    setError(null);
    startPreview(async () => {
      try {
        const result = await previewMcpConfigAction({
          workspace,
          deploymentId,
          document,
        });
        if (!result.ok) {
          setPreview(null);
          setError(formatMcpConfigError(result, t));
          return;
        }
        setPreview(result);
        setMissingValues({});
        setRevealedMissing({});
      } catch {
        setPreview(null);
        setError(t("config.errors.saveFailed"));
      }
    });
  }

  function handleConfirmSave() {
    if (!view.canManage || !preview || busy) return;
    setError(null);
    startSave(async () => {
      try {
        const values: Record<string, string> = {};
        for (const [key, val] of Object.entries(missingValues)) {
          if (val.trim().length > 0) {
            values[key] = val;
          }
        }
        const result = await saveMcpConfigAction({
          workspace,
          deploymentId,
          document,
          values: Object.keys(values).length > 0 ? values : undefined,
        });
        if (!result.ok) {
          setError(formatMcpConfigError(result, t));
          return;
        }
        setDocument(preview.document);
        setPreview(null);
        setMissingValues({});
        setRevealedMissing({});
        notify(
          result.status === "setup_required"
            ? t("config.configSavedSetupRequired", {
                revision: result.revision,
              })
            : t("config.configSaved", { revision: result.revision }),
        );
        router.refresh();
      } catch {
        setError(t("config.errors.saveFailed"));
      }
    });
  }

  function handleReset() {
    setDocument(view.document);
    setPreview(null);
    setMissingValues({});
    setRevealedMissing({});
    setError(null);
  }

  function handleFormat() {
    if (!view.canManage || busy) return;
    try {
      const parsed: unknown = JSON.parse(document);
      setDocument(JSON.stringify(parsed, null, 2));
      setError(null);
    } catch {
      setError(t("config.errors.invalidConfig"));
    }
  }

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <FileCode2 className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold text-foreground">
              {t("config.documentTitle")}
            </h2>
            <AnimatedBadge status="neutral" size="sm" showIcon={false}>
              {t(`config.format.${view.format}`)}
            </AnimatedBadge>
            {activeRevision ? (
              <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                {t("config.activeRevisionBadge", {
                  revision: activeRevision.revision,
                })}
              </AnimatedBadge>
            ) : null}
            {!view.canManage ? (
              <AnimatedBadge status="warning" size="sm" showIcon={false}>
                {t("config.readOnlyBadge")}
              </AnimatedBadge>
            ) : null}
            {dirty ? (
              <AnimatedBadge status="warning" size="sm" showIcon={false}>
                {common("modified")}
              </AnimatedBadge>
            ) : null}
          </div>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {t("config.documentDescription")}
          </p>
        </div>
      </header>

      <div className="space-y-4 px-5 py-4">
        {!view.canManage ? (
          <p className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs leading-5 text-muted-foreground">
            {t("config.readOnlyNotice")}
          </p>
        ) : null}

        {view.kind === "stdio" && !view.runtime.canUseArbitraryCommands ? (
          <p className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs leading-5 text-muted-foreground">
            {t("config.arbitraryCommandHint")}
          </p>
        ) : null}

        {view.ignoredFields.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-muted/25 px-3 py-2 text-xs">
            <span className="font-medium text-muted-foreground">
              {t("config.ignoredFieldsLabel")}:
            </span>
            {view.ignoredFields.map((field) => (
              <code
                key={field}
                className="rounded bg-background px-1.5 py-0.5 font-mono text-xs text-foreground"
              >
                {field}
              </code>
            ))}
          </div>
        ) : null}

        <div>
          <textarea
            id="mcp-config-document"
            name="document"
            value={document}
            readOnly={!view.canManage}
            disabled={busy}
            onChange={(event) => {
              setDocument(event.target.value);
              setPreview(null);
              setError(null);
            }}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                if (view.canManage && !busy && document.trim().length > 0) {
                  handlePreview();
                }
              }
            }}
            spellCheck={false}
            aria-label={t("config.documentTitle")}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? "mcp-config-document-error" : undefined}
            className="h-[min(26rem,52dvh)] min-h-44 max-h-[65dvh] w-full resize-y rounded-lg border border-border bg-muted/25 p-3.5 font-mono text-xs leading-6 text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring read-only:cursor-default read-only:bg-muted/15"
          />
        </div>

        {error ? (
          <p
            id="mcp-config-document-error"
            role="alert"
            className="text-sm text-destructive"
          >
            {error}
          </p>
        ) : null}

        {view.canManage ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {document.trim().startsWith("{") ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={handleFormat}
              >
                <Braces className="size-3.5" />
                {t("formatJson")}
              </Button>
            ) : null}
            {dirty || preview ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={handleReset}
              >
                <RotateCcw className="size-3.5" />
                {t("config.resetButton")}
              </Button>
            ) : null}
            <Button
              type="button"
              variant={preview ? "secondary" : "primary"}
              size="sm"
              disabled={busy || document.trim().length === 0}
              onClick={handlePreview}
            >
              {isPreviewPending ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Eye className="size-3.5" />
              )}
              {isPreviewPending
                ? t("config.previewing")
                : t("config.previewButton")}
            </Button>
          </div>
        ) : null}

        {preview ? (
          <section
            aria-label={t("config.previewTitle")}
            className="space-y-4 rounded-xl border border-border bg-muted/20 p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-foreground">
                {t("config.previewTitle")}
              </h3>
              {preview.restartRequired ? (
                <span className="text-xs text-muted-foreground">
                  {t("config.restartRequiredNotice")}
                </span>
              ) : null}
            </div>

            {preview.extractedSecrets.length > 0 ? (
              <Alert variant="warning" className="p-3">
                <AlertIcon>
                  <Lock className="size-4" />
                </AlertIcon>
                <AlertContent className="space-y-1.5">
                  <AlertTitle className="text-xs">
                    {t("config.extractedSecretsLabel")}
                  </AlertTitle>
                  <AlertDescription className="flex flex-wrap gap-1.5">
                    {preview.extractedSecrets.map((key) => (
                      <code
                        key={key}
                        className="rounded bg-background/80 px-1.5 py-0.5 font-mono text-xs text-foreground"
                      >
                        {key}
                      </code>
                    ))}
                  </AlertDescription>
                </AlertContent>
              </Alert>
            ) : null}

            {preview.ignoredFields.length > 0 ? (
              <div className="space-y-1.5 rounded-lg border border-border bg-background/60 px-3 py-2.5">
                <span className="block text-xs font-medium text-muted-foreground">
                  {t("config.ignoredFieldsLabel")}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {preview.ignoredFields.map((field) => (
                    <code
                      key={field}
                      className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground"
                    >
                      {field}
                    </code>
                  ))}
                </div>
              </div>
            ) : null}

            {preview.missingVariables.length > 0 ? (
              <Alert variant="warning" className="p-3">
                <AlertIcon />
                <AlertContent className="space-y-2.5">
                  <div className="space-y-0.5">
                    <AlertTitle className="text-xs">
                      {t("config.missingVariablesLabel")}
                    </AlertTitle>
                    <AlertDescription className="text-xs">
                      {t("config.missingVariablesHint")}
                    </AlertDescription>
                  </div>
                  <div className="space-y-2">
                    {preview.missingVariables.map((key) => {
                      const isVisible = Boolean(revealedMissing[key]);
                      return (
                        <div
                          key={key}
                          className="grid gap-2 sm:grid-cols-[minmax(8rem,0.4fr)_minmax(0,1fr)] sm:items-center"
                        >
                          <label
                            htmlFor={`preview-missing-${key}`}
                            className="truncate font-mono text-xs font-medium text-foreground"
                          >
                            {key}
                          </label>
                          <div className="flex items-center gap-1.5">
                            <Input
                              id={`preview-missing-${key}`}
                              type={isVisible ? "text" : "password"}
                              value={missingValues[key] ?? ""}
                              onChange={(val) =>
                                setMissingValues((prev) => ({
                                  ...prev,
                                  [key]: val,
                                }))
                              }
                              placeholder={t("config.variableValuePlaceholder")}
                              disabled={busy}
                              className="min-w-0 flex-1 font-mono text-xs"
                            />
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              aria-label={
                                isVisible
                                  ? t("config.hideTypedValue")
                                  : t("config.showTypedValue")
                              }
                              onClick={() =>
                                setRevealedMissing((prev) => ({
                                  ...prev,
                                  [key]: !prev[key],
                                }))
                              }
                            >
                              {isVisible ? (
                                <EyeOff className="size-3.5" />
                              ) : (
                                <Eye className="size-3.5" />
                              )}
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </AlertContent>
              </Alert>
            ) : null}

            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted-foreground">
                {t("config.diffLabel")}
              </span>
              {previewChanges.length === 0 ? (
                <p className="rounded-lg border border-border bg-background px-3 py-2 text-xs text-muted-foreground">
                  {t("config.noDiffChanges")}
                </p>
              ) : (
                <FileDiff
                  file={t("config.diffLabel")}
                  language="json"
                  lines={previewChanges.map((change, idx) => ({
                    id: change.key,
                    type: change.type,
                    oldLine: change.type === "removed" ? idx + 1 : undefined,
                    newLine: change.type === "added" ? idx + 1 : undefined,
                    content: change.line,
                  }))}
                />
              )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => setPreview(null)}
              >
                {t("config.cancelPreviewButton")}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={handleConfirmSave}
              >
                {isSavePending ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Check className="size-3.5" />
                )}
                {isSavePending
                  ? t("config.savingConfig")
                  : t("config.confirmSaveButton")}
              </Button>
            </div>
          </section>
        ) : null}
      </div>
    </section>
  );
}

type VariableRow = {
  id: number;
  key: string;
  secret: boolean;
  set: boolean;
  required: boolean;
  isNew: boolean;
  value: string;
  /** Stored value after an explicit reveal; an unchanged value is not resubmitted. */
  original?: string;
  visible: boolean;
  removed: boolean;
};

function createVariableRows(variables: McpConfigVariable[]): VariableRow[] {
  return variables.map((v, index) => ({
    id: index,
    key: v.key,
    secret: v.secret,
    set: v.set,
    required: v.required,
    isNew: false,
    value: "",
    visible: false,
    removed: false,
  }));
}

export function McpConfigVariablesPanel({
  workspace,
  deploymentId,
  variables,
  canManage,
}: {
  workspace: string;
  deploymentId: string;
  variables: McpConfigVariable[];
  canManage: boolean;
}) {
  const t = useTranslations("console.mcp");
  const router = useRouter();
  const fieldId = useId();
  const [rows, setRows] = useState<VariableRow[]>(() =>
    createVariableRows(variables),
  );
  const nextId = useRef(variables.length);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const [revealingId, setRevealingId] = useState<number | null>(null);
  const [revealFailedId, setRevealFailedId] = useState<number | null>(null);

  const changes = useMemo(() => {
    const values: Record<string, string> = {};
    const remove: string[] = [];
    for (const row of rows) {
      const key = row.key.trim();
      if (!key) continue;
      if (row.removed) {
        if (!row.isNew && row.set) remove.push(key);
        continue;
      }
      if (row.value.length > 0 && row.value !== row.original) {
        values[key] = row.value;
      }
    }
    return { values, remove };
  }, [rows]);

  const invalidKey = rows.some(
    (row) =>
      !row.removed &&
      Boolean(row.key.trim()) &&
      !ENV_KEY_PATTERN.test(row.key.trim()),
  );
  const activeKeys = rows
    .filter((row) => !row.removed && row.key.trim().length > 0)
    .map((row) => row.key.trim());
  const duplicateKey = new Set(activeKeys).size !== activeKeys.length;
  const incompleteNew = rows.some(
    (row) =>
      row.isNew &&
      !row.removed &&
      Boolean(row.key.trim()) !== Boolean(row.value),
  );
  const hasMutations =
    Object.keys(changes.values).length > 0 || changes.remove.length > 0;
  const canSave =
    canManage &&
    hasMutations &&
    !invalidKey &&
    !duplicateKey &&
    !incompleteNew &&
    !isPending;

  function updateRow(id: number, patch: Partial<VariableRow>) {
    setRows((current) =>
      current.map((row) => (row.id === id ? { ...row, ...patch } : row)),
    );
  }

  async function toggleVisible(row: VariableRow) {
    setRevealFailedId(null);
    if (row.visible) {
      updateRow(row.id, { visible: false });
      return;
    }
    if (!row.set || row.value) {
      updateRow(row.id, { visible: true });
      return;
    }
    if (row.original !== undefined) {
      updateRow(row.id, { value: row.original, visible: true });
      return;
    }
    setRevealingId(row.id);
    try {
      const result = await revealMcpVariableAction({
        workspace,
        deploymentId,
        key: row.key,
      });
      if (!result.ok) {
        setRevealFailedId(row.id);
        return;
      }
      const value = result.value;
      setRows((current) =>
        current.map((candidate) =>
          candidate.id === row.id && !candidate.value
            ? { ...candidate, value, original: value, visible: true }
            : candidate,
        ),
      );
    } catch {
      setRevealFailedId(row.id);
    } finally {
      setRevealingId(null);
    }
  }

  function addRow() {
    if (!canManage) return;
    setRows((current) => [
      ...current,
      {
        id: nextId.current++,
        key: "",
        secret: true,
        set: false,
        required: false,
        isNew: true,
        value: "",
        visible: false,
        removed: false,
      },
    ]);
  }

  function removeRow(row: VariableRow) {
    if (!canManage) return;
    if (row.isNew) {
      setRows((current) => current.filter((item) => item.id !== row.id));
      return;
    }
    updateRow(row.id, { removed: true, value: "" });
  }

  function handleSaveVariables() {
    if (!canSave) return;
    setError(null);
    startTransition(async () => {
      try {
        const result = await setMcpVariablesAction({
          workspace,
          deploymentId,
          values: changes.values,
          remove: changes.remove.length > 0 ? changes.remove : undefined,
        });
        if (!result.ok) {
          setError(formatMcpConfigError(result, t));
          return;
        }
        notify(t("config.variablesSaved"));
        router.refresh();
      } catch {
        setError(t("config.errors.saveFailed"));
      }
    });
  }

  return (
    <section
      id="variables"
      className="scroll-mt-6 overflow-hidden rounded-xl border border-border bg-card"
    >
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <KeyRound className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold text-foreground">
              {t("config.variablesTitle")}
            </h2>
            <AnimatedBadge status="neutral" size="sm" showIcon={false}>
              {
                rows.filter((r) => !r.removed && (r.set || Boolean(r.value)))
                  .length
              }
            </AnimatedBadge>
          </div>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {t("config.variablesDescription")}
          </p>
        </div>
        {canManage ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={isPending}
            onClick={addRow}
          >
            <Plus className="size-3.5" />
            {t("config.addVariable")}
          </Button>
        ) : null}
      </header>

      {rows.length === 0 ? (
        <div className="px-5 py-6 text-sm text-muted-foreground">
          {t("config.noVariables")}
        </div>
      ) : (
        <div className="divide-y divide-border">
          {rows.map((row) => {
            const keyTrimmed = row.key.trim();
            const keyInvalid =
              Boolean(keyTrimmed) && !ENV_KEY_PATTERN.test(keyTrimmed);
            return (
              <div
                key={row.id}
                className={`space-y-2.5 px-5 py-3.5 ${
                  row.removed ? "bg-muted/25 opacity-75" : ""
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {row.isNew ? (
                      <Input
                        id={`${fieldId}-${row.id}-key`}
                        value={row.key}
                        onChange={(val) => updateRow(row.id, { key: val })}
                        placeholder={t("config.variableKeyPlaceholder")}
                        disabled={!canManage || isPending || row.removed}
                        aria-label={t("variableName")}
                        error={keyInvalid || undefined}
                        className="h-8 w-44 font-mono text-xs"
                      />
                    ) : (
                      <label
                        htmlFor={`${fieldId}-${row.id}-value`}
                        className="font-mono text-xs font-semibold text-foreground"
                      >
                        {row.key}
                      </label>
                    )}

                    {row.required && !row.set && !row.value ? (
                      <AnimatedBadge
                        status="warning"
                        size="sm"
                        showIcon={false}
                      >
                        {t("config.variableRequiredMissing")}
                      </AnimatedBadge>
                    ) : row.required ? (
                      <AnimatedBadge
                        status="neutral"
                        size="sm"
                        showIcon={false}
                      >
                        {t("required")}
                      </AnimatedBadge>
                    ) : null}

                    {row.removed ? (
                      <AnimatedBadge status="danger" size="sm" showIcon={false}>
                        {t("config.markedForRemoval")}
                      </AnimatedBadge>
                    ) : row.set ? (
                      <AnimatedBadge
                        status="success"
                        size="sm"
                        showIcon={false}
                      >
                        {t("config.variableConfigured")}
                      </AnimatedBadge>
                    ) : !row.required ? (
                      <AnimatedBadge
                        status="neutral"
                        size="sm"
                        showIcon={false}
                      >
                        {t("config.variableNotSet")}
                      </AnimatedBadge>
                    ) : null}
                  </div>

                  {canManage && row.removed ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={isPending}
                      onClick={() => updateRow(row.id, { removed: false })}
                    >
                      <Undo2 className="size-3.5" />
                      {t("config.undoRemoveVariable")}
                    </Button>
                  ) : null}
                </div>

                {canManage && !row.removed ? (
                  <div className="flex items-center gap-2">
                    <Input
                      id={`${fieldId}-${row.id}-value`}
                      type={row.visible ? "text" : "password"}
                      value={row.value}
                      onChange={(val) => updateRow(row.id, { value: val })}
                      placeholder={
                        row.set
                          ? t("config.variableReplacePlaceholder")
                          : t("config.variableValuePlaceholder")
                      }
                      disabled={isPending}
                      error={revealFailedId === row.id || undefined}
                      className="min-w-0 flex-1 font-mono text-xs"
                      classNames={{ field: "h-9" }}
                    />
                    {row.set || row.value.length > 0 ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="h-9 shrink-0 px-2.5"
                        disabled={isPending || revealingId === row.id}
                        aria-pressed={row.visible}
                        aria-label={
                          row.visible
                            ? t("config.hideTypedValue")
                            : t("config.showTypedValue")
                        }
                        onClick={() => void toggleVisible(row)}
                      >
                        {revealingId === row.id ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : row.visible ? (
                          <EyeOff className="size-3.5" />
                        ) : (
                          <Eye className="size-3.5" />
                        )}
                      </Button>
                    ) : null}
                    {row.isNew || row.set ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        className="h-9 shrink-0 px-2.5"
                        disabled={isPending}
                        aria-label={t("config.removeVariable")}
                        onClick={() => removeRow(row)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                ) : null}
                {revealFailedId === row.id && !row.removed ? (
                  <p className="text-xs text-destructive" role="alert">
                    {t("revealSensitiveConfigFailed")}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {canManage ? (
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-3.5">
          <div className="min-h-5">
            {invalidKey ? (
              <p role="alert" className="text-xs text-destructive">
                {t("validEnvironmentVariableName")}
              </p>
            ) : duplicateKey ? (
              <p role="alert" className="text-xs text-destructive">
                {t("duplicateEnvironmentVariable")}
              </p>
            ) : incompleteNew ? (
              <p role="alert" className="text-xs text-destructive">
                {t("enterValueForNewVariable")}
              </p>
            ) : error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                {t("variablesSaveHint")}
              </p>
            )}
          </div>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={!canSave}
            onClick={handleSaveVariables}
          >
            {isPending ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Check className="size-3.5" />
            )}
            {isPending
              ? t("config.savingVariables")
              : t("config.saveVariablesButton")}
          </Button>
        </footer>
      ) : null}
    </section>
  );
}

export function McpConfigResolvedPanel({
  workspace,
  deploymentId,
  resolved,
  canManage,
}: {
  workspace: string;
  deploymentId: string;
  resolved: Array<{ label: string; value: string }>;
  canManage: boolean;
}) {
  const t = useTranslations("console.mcp");
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  function handleUpdateDependencies() {
    if (!canManage || isPending) return;
    setError(null);
    startTransition(async () => {
      try {
        const result = await updateMcpDependenciesAction({
          workspace,
          deploymentId,
        });
        if (!result.ok) {
          setError(formatMcpConfigError(result, t));
          return;
        }
        notify(
          t("config.dependenciesUpdated", {
            revision: result.revision,
          }),
        );
        router.refresh();
      } catch {
        setError(t("config.errors.saveFailed"));
      }
    });
  }

  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      <header className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <PackageCheck className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold text-foreground">
              {t("config.resolvedTitle")}
            </h2>
          </div>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            {t("config.resolvedDescription")}
          </p>
        </div>
        {canManage ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={isPending}
            onClick={handleUpdateDependencies}
          >
            <RefreshCw
              className={`size-3.5 ${isPending ? "animate-spin" : ""}`}
            />
            {isPending
              ? t("config.updatingDependencies")
              : t("config.updateDependenciesButton")}
          </Button>
        ) : null}
      </header>

      {error ? (
        <div className="border-b border-border px-5 py-3">
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        </div>
      ) : null}

      {resolved.length === 0 ? (
        <div className="px-5 py-5 text-xs text-muted-foreground">
          {t("config.noResolvedLocks")}
        </div>
      ) : (
        <dl className="divide-y divide-border">
          {resolved.map((item) => (
            <div
              key={`${item.label}:${item.value}`}
              className="flex flex-wrap items-baseline justify-between gap-2 px-5 py-3"
            >
              <dt className="text-xs font-medium text-muted-foreground">
                {item.label}
              </dt>
              <dd className="min-w-0 break-all font-mono text-xs text-foreground">
                {item.value}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
