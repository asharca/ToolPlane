"use client";

import { apiRequest } from "@/lib/client/api";
import {
  DisplayError,
  displayErrorText,
} from "@/components/dashboard/display-error";
import { Button } from "@/components/motion/button";
import { DeleteButton } from "@/components/motion/delete-button";
import { Input } from "@/components/motion/input";
import { withOccurrenceKeys } from "@/lib/collection-keys";

import { Fragment, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
  ArrowLeft,
  Check,
  Loader2,
  Pencil,
  Plus,
  Search,
  Sparkles,
} from "lucide-react";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import {
  DialogBody,
  DialogCancel,
  DialogField,
  DialogFooter,
  DialogHeader,
} from "@/components/dashboard/dialog";

type Prompt = { id: string; title: string; content: string };

function extractVariables(template: string): string[] {
  const seen = new Set<string>();
  const matches = template.matchAll(/\{\{([a-zA-Z0-9_\u4e00-\u9fff -]+)\}\}/g);
  for (const match of matches) {
    const key = match[1]?.trim();
    if (key) seen.add(key);
  }
  return Array.from(seen);
}

function interpolateTemplate(
  template: string,
  values: Record<string, string>,
): string {
  return template.replace(
    /\{\{([a-zA-Z0-9_\u4e00-\u9fff -]+)\}\}/g,
    (full, name: string) => {
      const value = values[name.trim()];
      return value && value.length > 0 ? value : full;
    },
  );
}

function highlightQuery(text: string, query: string) {
  const q = query.trim();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx === -1) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded bg-primary/20 px-0.5 text-foreground">
        {text.slice(idx, idx + q.length)}
      </mark>
      {text.slice(idx + q.length)}
    </>
  );
}

function renderTemplateChips(template: string, query: string) {
  const parts = template.split(/(\{\{[^}]+\}\})/g);
  return withOccurrenceKeys(parts, (part) => part).map(
    ({ item: part, key }) => {
      const match = /^\{\{([a-zA-Z0-9_\u4e00-\u9fff -]+)\}\}$/.exec(part);
      if (match?.[1]) {
        return (
          <span
            key={key}
            className="mx-0.5 inline-block rounded border border-dashed border-border bg-muted/60 px-1 py-px font-mono text-[11px] text-foreground"
          >
            {match[1].trim()}
          </span>
        );
      }
      return <Fragment key={key}>{highlightQuery(part, query)}</Fragment>;
    },
  );
}

export function ComposerPromptManager({
  agentId,
  onClose,
  onInsert,
}: {
  agentId: string;
  onClose: () => void;
  onInsert: (text: string) => void;
}) {
  const t = useTranslations("console.workComposer");
  const common = useTranslations("common");
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Partial<Prompt> | null>(null);
  const [editingBase, setEditingBase] = useState<Partial<Prompt> | null>(null);
  const [filling, setFilling] = useState<Prompt | null>(null);
  const [fillValues, setFillValues] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const endpoint = `/api/v1/agents/${encodeURIComponent(agentId)}/composer-prompts`;
  const loadFailed = t("loadFailed");
  useEffect(() => {
    const controller = new AbortController();
    void apiRequest<{ prompts: Prompt[] }>(endpoint, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (response) => {
        if (!response.ok)
          throw new DisplayError(response.message ?? loadFailed);
        const data = response.data;
        if (!controller.signal.aborted) setPrompts(data.prompts);
      })
      .catch((cause) => {
        if (!controller.signal.aborted)
          setError(displayErrorText(cause, loadFailed));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [endpoint, loadFailed]);

  async function mutate(body: Record<string, unknown>): Promise<boolean> {
    setSaving(true);
    setError("");
    try {
      const response = await apiRequest(endpoint, {
        method: "POST",
        json: body,
      });
      if (!response.ok)
        throw new DisplayError(response.message ?? t("saveFailed"));
      const listed = await apiRequest<{ prompts: Prompt[] }>(endpoint, {
        cache: "no-store",
      });
      if (!listed.ok) throw new DisplayError(listed.message ?? t("loadFailed"));
      setPrompts(listed.data.prompts);
      setEditing(null);
      return true;
    } catch (cause) {
      setError(displayErrorText(cause, t("saveFailed")));
      return false;
    } finally {
      setSaving(false);
    }
  }

  function startEditing(prompt: Partial<Prompt>) {
    setFilling(null);
    setEditing(prompt);
    setEditingBase(prompt);
  }

  function choosePrompt(prompt: Prompt) {
    const vars = extractVariables(prompt.content);
    if (vars.length > 0) {
      setFilling(prompt);
      setFillValues({});
      return;
    }
    onInsert(prompt.content);
    onClose();
  }

  const formId = `composer-prompt-form-${agentId}`;
  const fillFormId = `composer-prompt-fill-${agentId}`;
  const titleDirty = Boolean(
    editing && (editing.title ?? "") !== (editingBase?.title ?? ""),
  );
  const contentDirty = Boolean(
    editing && (editing.content ?? "") !== (editingBase?.content ?? ""),
  );
  const editingVariables = editing?.content
    ? extractVariables(editing.content)
    : [];
  const fillingVariables = filling ? extractVariables(filling.content) : [];
  const resolvedPreview = filling
    ? interpolateTemplate(filling.content, fillValues)
    : "";
  const errorMessage = error ? (
    <p role="alert" className="text-sm text-destructive">
      {error}
    </p>
  ) : null;

  return (
    <CenterMorphModal
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <CenterMorphModalContent
        ariaLabel={t("prompts")}
        closeButtonLabel={common("close")}
        showCloseButton={!saving}
        dismissible={!saving}
        className="flex max-h-[calc(100dvh-2rem)] max-w-2xl flex-col"
      >
        <DialogHeader
          title={
            filling ? `${t("fillVariables")} · ${filling.title}` : t("prompts")
          }
        />
        {editing ? (
          <>
            <DialogBody>
              <form
                id={formId}
                onSubmit={(event) => {
                  event.preventDefault();
                  void mutate({ action: "save", ...editing });
                }}
                className="space-y-5"
              >
                <DialogField
                  label={t("promptTitle")}
                  htmlFor={`${formId}-title`}
                  dirty={titleDirty}
                >
                  <Input
                    autoFocus
                    required
                    disabled={saving}
                    maxLength={120}
                    value={String(editing.title ?? "")}
                    id={`${formId}-title`}
                    onChange={(value) =>
                      setEditing({ ...editing, title: value })
                    }
                    className="w-full"
                  />
                </DialogField>
                <DialogField
                  label={t("promptContent")}
                  htmlFor={`${formId}-content`}
                  dirty={contentDirty}
                >
                  <textarea
                    id={`${formId}-content`}
                    required
                    disabled={saving}
                    maxLength={20_000}
                    rows={8}
                    className="block min-h-36 w-full resize-y rounded-lg bg-muted/35 p-3 text-sm leading-6 outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    value={editing.content ?? ""}
                    onChange={(event) =>
                      setEditing({ ...editing, content: event.target.value })
                    }
                  />
                  {editingVariables.length > 0 ? (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <span>{t("detectedVariables")}:</span>
                      {editingVariables.map((name) => (
                        <span
                          key={name}
                          className="rounded border border-dashed border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                        >
                          {`{{${name}}}`}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </DialogField>
              </form>
            </DialogBody>
            <DialogFooter
              start={errorMessage}
              cancel={
                <Button
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    setEditing(null);
                    setEditingBase(null);
                  }}
                  variant="ghost"
                  size="md"
                >
                  {common("cancel")}
                </Button>
              }
            >
              <Button
                type="submit"
                form={formId}
                disabled={saving}
                variant="primary"
                size="md"
              >
                {saving ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Check className="size-4" />
                )}
                {common("save")}
              </Button>
            </DialogFooter>
          </>
        ) : filling ? (
          <>
            <DialogBody className="space-y-4">
              <form
                id={fillFormId}
                onSubmit={(event) => {
                  event.preventDefault();
                  onInsert(resolvedPreview);
                  onClose();
                }}
                className="space-y-4"
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  {fillingVariables.map((name, index) => (
                    <DialogField
                      key={name}
                      label={name}
                      htmlFor={`${fillFormId}-${name}`}
                    >
                      <Input
                        id={`${fillFormId}-${name}`}
                        autoFocus={index === 0}
                        placeholder={`{{${name}}}`}
                        value={fillValues[name] ?? ""}
                        onChange={(value) =>
                          setFillValues((previous) => ({
                            ...previous,
                            [name]: value,
                          }))
                        }
                        className="w-full"
                      />
                    </DialogField>
                  ))}
                </div>
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">
                    {t("promptPreview")}
                  </div>
                  <pre className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/30 p-3 font-sans text-xs leading-6 text-foreground">
                    {resolvedPreview}
                  </pre>
                </div>
              </form>
            </DialogBody>
            <DialogFooter
              cancel={
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  onClick={() => setFilling(null)}
                >
                  <ArrowLeft className="size-4" />
                  {common("back")}
                </Button>
              }
            >
              <Button
                type="submit"
                form={fillFormId}
                variant="primary"
                size="md"
              >
                <Sparkles className="size-4" />
                {t("insertPrompt")}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogBody className="space-y-3">
              <Input
                leftIcon={<Search className="size-4" />}
                aria-label={t("searchPrompts")}
                placeholder={t("searchPrompts")}
                value={String(query)}
                onChange={(value) => setQuery(value)}
                className="w-full"
              />
              <div className="min-h-32">
                {loading ? (
                  <Loader2
                    className="mx-auto my-10 size-5 animate-spin"
                    aria-label={common("loading")}
                  />
                ) : (
                  prompts
                    .filter((prompt) =>
                      `${prompt.title} ${prompt.content}`
                        .toLowerCase()
                        .includes(query.toLowerCase()),
                    )
                    .map((prompt) => {
                      const vars = extractVariables(prompt.content);
                      return (
                        <div
                          key={prompt.id}
                          className="flex items-center gap-1 border-b border-border py-2 last:border-0"
                        >
                          <Button
                            type="button"
                            onClick={() => choosePrompt(prompt)}
                            variant="ghost"
                            size="sm"
                            className="h-auto min-w-0 flex-1 flex-col items-start py-2 text-left"
                          >
                            <span className="flex w-full items-center gap-2">
                              <span className="min-w-0 truncate text-sm font-medium">
                                {highlightQuery(prompt.title, query)}
                              </span>
                              {vars.length > 0 ? (
                                <span className="shrink-0 rounded-full border border-border bg-muted/50 px-1.5 py-px font-mono text-[10px] font-normal text-muted-foreground tabular-nums">
                                  {`{{${vars.length}}}`}
                                </span>
                              ) : null}
                            </span>
                            <span className="line-clamp-2 w-full break-words text-xs font-normal text-muted-foreground">
                              {renderTemplateChips(prompt.content, query)}
                            </span>
                          </Button>
                          <Button
                            type="button"
                            aria-label={t("editPrompt", {
                              title: prompt.title,
                            })}
                            title={t("editPrompt", { title: prompt.title })}
                            onClick={() =>
                              startEditing({
                                id: prompt.id,
                                title: prompt.title,
                                content: prompt.content,
                              })
                            }
                            variant="ghost"
                            size="icon"
                          >
                            <Pencil className="size-4" />
                          </Button>
                          <DeleteButton
                            disabled={saving}
                            labels={{
                              delete: t("deletePrompt", {
                                title: prompt.title,
                              }),
                              cancel: common("cancel"),
                              confirm: t("confirmDelete"),
                              deleting: common("loading"),
                              deleted: common("delete"),
                            }}
                            onDelete={async () => {
                              const ok = await mutate({
                                action: "delete",
                                id: prompt.id,
                              });
                              if (!ok) throw new Error("delete-failed");
                            }}
                            className="h-8 border-transparent bg-transparent"
                          />
                        </div>
                      );
                    })
                )}
                {!loading && !prompts.length ? (
                  <p className="py-10 text-center text-sm text-muted-foreground">
                    {t("noPrompts")}
                  </p>
                ) : null}
              </div>
            </DialogBody>
            <DialogFooter
              start={errorMessage}
              cancel={<DialogCancel>{common("close")}</DialogCancel>}
            >
              <Button
                type="button"
                onClick={() => startEditing({ title: "", content: "" })}
                variant="primary"
                size="md"
              >
                <Plus className="size-4" />
                {t("addPrompt")}
              </Button>
            </DialogFooter>
          </>
        )}
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}
