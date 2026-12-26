"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Button } from "@/components/motion/button/base";
import { Checkbox } from "@/components/motion/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/motion/radio";
import { notify } from "@/components/dashboard/Toaster";
import { apiRequest } from "@/lib/client/api";
import { acpEngineLabel } from "@/lib/agents/acp-engine";
import type { ConsoleTaskTree } from "@/lib/a2a/console-tasks";
import type { HandoffOptions } from "@/lib/a2a/console-handoff";
import { workHref } from "./work-types";

type Node = ConsoleTaskTree["nodes"][number];

function taskHref(slug: string, agent: string, a2a: string) {
  return `/app/${encodeURIComponent(slug)}/work?${new URLSearchParams({ agent, a2a })}`;
}

export function TaskLocation({ slug, node }: { slug: string; node: Node }) {
  const t = useTranslations("console.work.a2a");
  const entry = node.entry;
  const href =
    entry?.kind === "work"
      ? workHref(slug, entry.sourceId)
      : entry?.kind === "chat"
        ? `/app/${encodeURIComponent(slug)}/work?${new URLSearchParams({ agent: node.agentId, c: entry.sourceId })}`
        : node.contextId
          ? taskHref(slug, node.agentId, node.id)
          : null;
  const pending = (node.pendingApprovals ?? 0) + (node.pendingUiRequests ?? 0);
  const engine = node.acpEngine
    ? acpEngineLabel(node.acpEngine, node.acpEngineVersion)
    : node.executionBackend === "pi-sdk"
      ? "Pi SDK"
      : node.executionBackend === "omp"
        ? "OMP"
        : node.executionBackend === "pi-harness"
          ? "Pi Harness"
          : t("remote");
  return (
    <>
      <span className="text-xs text-muted-foreground">{engine}</span>
      {href ? (
        <Link
          className="text-xs font-medium text-primary hover:underline"
          href={href}
        >
          {pending ? t("pending", { count: pending }) : t("openSession")}
        </Link>
      ) : null}
    </>
  );
}

export function TaskHandoff({
  slug,
  base,
  rootTaskId,
  taskId,
}: {
  slug: string;
  base: string;
  rootTaskId: string;
  taskId: string;
}) {
  const router = useRouter();
  const t = useTranslations("console.work.a2a");
  const common = useTranslations("common");
  const [options, setOptions] = useState<HandoffOptions | null>(null);
  const [pending, setPending] = useState(false);
  const [summary, setSummary] = useState("");
  const [targetId, setTargetId] = useState("");
  const [selections, setSelections] = useState<string[]>([]);
  const requestId = useRef<string | null>(null);
  const target = options?.targets.find((item) => item.id === targetId);
  async function open() {
    setPending(true);
    const result = await apiRequest<HandoffOptions>(
      `${base}/tasks?${new URLSearchParams({ rootTaskId, selectedTaskId: taskId, handoff: "1" })}`,
      { cache: "no-store", signal: AbortSignal.timeout(15_000) },
    );
    setPending(false);
    if (!result.ok)
      return notify(t(result.status === 404 ? "revoked" : "loadFailed"), {
        severity: "error",
      });
    if (!result.data.targets.length)
      return notify(t("noTargets"), { severity: "error" });
    setOptions(result.data);
    setTargetId("");
    setSelections([]);
  }
  async function submit() {
    if (!target || pending || !summary.trim()) return;
    setPending(true);
    requestId.current ??= crypto.randomUUID();
    const result = await apiRequest<{ agentId: string; taskId: string }>(
      `${base}/tasks`,
      {
        method: "POST",
        cache: "no-store",
        signal: AbortSignal.timeout(20_000),
        json: {
          action: "handoff",
          rootTaskId,
          taskId,
          targetId,
          targetRevisionId: target.revisionId,
          requestId: requestId.current,
          summary,
          selections,
        },
      },
    );
    if (!result.ok) {
      setPending(false);
      if (result.status === 404) setOptions(null);
      notify(
        t(
          result.status === 404
            ? "revoked"
            : result.status === 409
              ? "limit"
              : result.status === 400 || result.status === 413
                ? "invalid"
                : "handoffFailed",
        ),
        { severity: "error" },
      );
      return;
    }
    notify(t("sent", { agent: target.name }));
    router.push(taskHref(slug, result.data.agentId, result.data.taskId));
  }
  if (!options)
    return (
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={pending}
        onClick={open}
      >
        {t("handoff")}
      </Button>
    );
  return (
    <section
      className="space-y-3 rounded-xl border p-4 text-sm"
      aria-busy={pending}
    >
      <fieldset>
        <legend className="mb-2 font-medium">{t("target")}</legend>
        <RadioGroup value={targetId} onValueChange={setTargetId}>
          {options.targets.map((item) => (
            <RadioGroupItem
              key={item.id}
              value={item.id}
              disabled={pending}
              label={`${item.name} · ${item.acpEngine ? acpEngineLabel(item.acpEngine, item.acpEngineVersion) : "Pi SDK"}`}
            />
          ))}
        </RadioGroup>
      </fieldset>
      <label className="block space-y-1">
        <span>{t("summary")}</span>
        <textarea
          value={summary}
          onChange={(event) => setSummary(event.target.value)}
          rows={4}
          maxLength={8000}
          disabled={pending}
          placeholder={t("summaryHint")}
          className="block w-full resize-y rounded-lg border bg-background p-2"
        />
      </label>
      {options.outputs.length ? (
        <fieldset className="space-y-2 [overflow-wrap:anywhere]">
          <legend className="font-medium">{t("outputs")}</legend>
          {options.outputs.map(({ key, label }) => (
            <Checkbox
              key={key}
              label={label}
              checked={selections.includes(key)}
              disabled={
                pending ||
                (selections.length >= 31 && !selections.includes(key))
              }
              onCheckedChange={(checked) =>
                setSelections((current) =>
                  checked
                    ? [...current, key]
                    : current.filter((item) => item !== key),
                )
              }
            />
          ))}
        </fieldset>
      ) : null}
      <p className="text-xs text-muted-foreground">{t("isolation")}</p>
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={pending}
          onClick={() => setOptions(null)}
        >
          {common("cancel")}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!target || !summary.trim() || pending}
          onClick={submit}
        >
          {t("submit")}
        </Button>
      </div>
    </section>
  );
}
