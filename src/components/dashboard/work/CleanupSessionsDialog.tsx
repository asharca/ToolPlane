"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import {
  DialogHeader,
  DialogBody,
  DialogFooter,
  DialogCancel,
} from "@/components/dashboard/dialog";
import { Button } from "@/components/motion/button";
import { Checkbox } from "@/components/motion/checkbox";
import { RadioGroup, RadioGroupItem } from "@/components/motion/radio";
import { notify } from "@/components/dashboard/Toaster";
import { apiRequest } from "@/lib/client/api";

export type CleanupAction = "release" | "delete";
export type CleanupKind = "work" | "channel" | "a2a";

/** Resources of one Agent a cleanup run succeeded on, by kind. */
export type CleanedSessions = {
  agentId: string;
  workSessionIds: string[];
  /** Channel conversation ids. */
  conversationIds: string[];
  a2aContextIds: string[];
};

type CleanupTarget = { kind: CleanupKind; id: string };

type CleanupPreview = {
  action: CleanupAction;
  idleDays: number;
  candidates: Array<
    CleanupTarget & {
      title: string | null;
      lastActiveAt: string;
      hasSandbox: boolean;
    }
  >;
  skipped: number;
  truncated: boolean;
  /** Requested kinds this user may not clean on this Agent. */
  unavailableKinds: CleanupKind[];
};

type CleanupFailureCode =
  | "not_found"
  | "not_eligible"
  | "work_active"
  | "sandbox_busy"
  | "forbidden"
  | "failed";

type CleanupExecution = {
  succeeded: CleanupTarget[];
  failed: Array<CleanupTarget & { code: CleanupFailureCode }>;
};

const ENDPOINT = "/api/v1/work-sessions/cleanup";
// Each release checkpoints a sandbox (~7s); small batches keep progress moving.
const EXECUTE_BATCH = 5;
const PREVIEW_DELAY_MS = 300;
const DEFAULT_IDLE_DAYS: Record<CleanupAction, IdleRange> = {
  release: 0,
  delete: 7,
};
/** Idle-time presets; 0 means every session that is not running. */
const IDLE_RANGES = [0, 1, 7, 30] as const;
type IdleRange = (typeof IDLE_RANGES)[number];
const KINDS: readonly CleanupKind[] = ["work", "channel", "a2a"];
const FAILURE_CODES: Record<CleanupFailureCode, true> = {
  not_found: true,
  not_eligible: true,
  work_active: true,
  sandbox_busy: true,
  forbidden: true,
  failed: true,
};

function previewKey(
  agentId: string,
  action: CleanupAction,
  idleDays: IdleRange,
  kinds: readonly CleanupKind[],
) {
  return `${agentId}:${action}:${idleDays}:${kinds.join(",")}`;
}

/**
 * Releases the sandboxes of, or deletes, an Agent's idle Work sessions,
 * channel conversations and A2A contexts. The server previews the eligible
 * resources, then re-checks each one on execution.
 */
export function CleanupSessionsDialog({
  agent,
  onClose,
  onCleaned,
}: {
  agent: { id: string; name: string } | null;
  onClose: () => void;
  /** Runs after the dialog closes with the resources the action succeeded on. */
  onCleaned: (action: CleanupAction, cleaned: CleanedSessions) => void;
}) {
  const t = useTranslations("console.work.cleanup");
  const [action, setAction] = useState<CleanupAction>("release");
  const [idleDays, setIdleDays] = useState<IdleRange>(
    DEFAULT_IDLE_DAYS.release,
  );
  const [selectedKinds, setSelectedKinds] = useState<ReadonlySet<CleanupKind>>(
    () => new Set(KINDS),
  );
  // Permissions do not change while the dialog is open, so kinds the server
  // refused stay out of later previews.
  const [unavailableKinds, setUnavailableKinds] = useState<
    ReadonlySet<CleanupKind>
  >(() => new Set());
  const [preview, setPreview] = useState<{
    key: string;
    data: CleanupPreview | null;
    /** Server-provided safe text when the preview failed. */
    error: string | null;
  } | null>(null);
  const [progress, setProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [error, setError] = useState("");
  const agentId = agent?.id ?? null;
  const kinds = KINDS.filter(
    (kind) => selectedKinds.has(kind) && !unavailableKinds.has(kind),
  );
  const kindsKey = kinds.join(",");
  const requestKey =
    agentId && kinds.length
      ? previewKey(agentId, action, idleDays, kinds)
      : null;
  const current = preview && preview.key === requestKey ? preview : null;
  const previewing = requestKey !== null && !current;
  const candidates = current?.data?.candidates ?? [];
  const running = progress !== null;
  const kindCounts = KINDS.map((kind) => ({
    kind,
    count: candidates.filter((candidate) => candidate.kind === kind).length,
  })).filter(({ count }) => count > 0);

  useEffect(() => {
    if (!agentId || !kindsKey) return;
    const requested = kindsKey.split(",") as CleanupKind[];
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const result = await apiRequest<CleanupPreview>(ENDPOINT, {
        method: "POST",
        json: { mode: "preview", agentId, action, idleDays, kinds: requested },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!result.ok) {
        setPreview({
          key: previewKey(agentId, action, idleDays, requested),
          data: null,
          error: result.message,
        });
        return;
      }
      const refused = new Set(result.data.unavailableKinds);
      if (refused.size)
        setUnavailableKinds((known) => new Set([...known, ...refused]));
      // Keyed by the kinds left after refusals, so dropping them reuses this result.
      setPreview({
        key: previewKey(
          agentId,
          action,
          idleDays,
          requested.filter((kind) => !refused.has(kind)),
        ),
        data: result.data,
        error: null,
      });
    }, PREVIEW_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [agentId, action, idleDays, kindsKey]);

  function changeAction(next: string) {
    if (next !== "release" && next !== "delete") return;
    setAction(next);
    setIdleDays(DEFAULT_IDLE_DAYS[next]);
    setError("");
  }

  function toggleKind(kind: CleanupKind, checked: boolean) {
    setSelectedKinds((currentKinds) => {
      const next = new Set(currentKinds);
      if (checked) next.add(kind);
      else next.delete(kind);
      return next;
    });
    setError("");
  }

  async function execute() {
    if (!agentId || !current?.data || running) return;
    const { action: runAction, idleDays: runIdleDays } = current.data;
    const targets = current.data.candidates.map(({ kind, id }) => ({
      kind,
      id,
    }));
    if (!targets.length) return;
    const succeeded: CleanupTarget[] = [];
    const failed: CleanupExecution["failed"] = [];
    let requestError: string | null = null;
    setError("");
    setProgress({ done: 0, total: targets.length });
    for (let start = 0; start < targets.length; start += EXECUTE_BATCH) {
      const batch = targets.slice(start, start + EXECUTE_BATCH);
      const result = await apiRequest<CleanupExecution>(ENDPOINT, {
        method: "POST",
        json: {
          mode: "execute",
          agentId,
          action: runAction,
          idleDays: runIdleDays,
          targets: batch,
        },
      });
      if (!result.ok) {
        requestError = result.message ?? t("failed");
        break;
      }
      succeeded.push(...result.data.succeeded);
      failed.push(...result.data.failed);
      setProgress({ done: start + batch.length, total: targets.length });
    }
    setProgress(null);
    if (requestError && !succeeded.length && !failed.length) {
      setError(requestError);
      return;
    }
    if (succeeded.length)
      notify(
        t(runAction === "release" ? "released" : "deleted", {
          count: succeeded.length,
        }),
      );
    const failures = new Map<CleanupFailureCode, number>();
    for (const { code } of failed) {
      const reason = Object.hasOwn(FAILURE_CODES, code) ? code : "failed";
      failures.set(reason, (failures.get(reason) ?? 0) + 1);
    }
    for (const [code, count] of failures)
      notify(t("notCleaned", { count, reason: t(`failures.${code}`) }), {
        severity: "error",
      });
    if (requestError) notify(requestError, { severity: "error" });
    const idsOf = (kind: CleanupKind) =>
      succeeded.filter((target) => target.kind === kind).map(({ id }) => id);
    onClose();
    onCleaned(runAction, {
      agentId,
      workSessionIds: idsOf("work"),
      conversationIds: idsOf("channel"),
      a2aContextIds: idsOf("a2a"),
    });
  }

  const title = t("title", { name: agent?.name ?? "" });
  return (
    <CenterMorphModal
      open={Boolean(agent)}
      onOpenChange={(open) => {
        if (!open && !running) onClose();
      }}
    >
      <CenterMorphModalContent
        ariaLabel={title}
        dismissible={!running}
        showCloseButton={!running}
        className="max-w-md"
      >
        <DialogHeader title={title} />
        <DialogBody>
          <fieldset>
            <legend className="mb-3 text-sm font-medium">{t("action")}</legend>
            <RadioGroup value={action} onValueChange={changeAction}>
              <RadioGroupItem
                value="release"
                label={t("release")}
                disabled={running}
              />
              <RadioGroupItem
                value="delete"
                label={t("delete")}
                disabled={running}
              />
            </RadioGroup>
          </fieldset>
          <fieldset>
            <legend className="mb-3 text-sm font-medium">{t("kinds")}</legend>
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              {KINDS.map((kind) => {
                const unavailable = unavailableKinds.has(kind);
                const checked = kinds.includes(kind);
                return (
                  <span
                    key={kind}
                    title={unavailable ? t("kindUnavailable") : undefined}
                  >
                    <Checkbox
                      checked={checked}
                      onCheckedChange={(next) => toggleKind(kind, next)}
                      // The last checked kind stays checked.
                      disabled={
                        running ||
                        unavailable ||
                        (checked && kinds.length === 1)
                      }
                      label={t(`kindLabels.${kind}`)}
                    />
                  </span>
                );
              })}
            </div>
          </fieldset>
          <fieldset>
            <legend className="mb-3 text-sm font-medium">
              {t("idleDays")}
            </legend>
            <RadioGroup
              orientation="horizontal"
              value={String(idleDays)}
              onValueChange={(value) => {
                const next = IDLE_RANGES.find((days) => String(days) === value);
                if (next !== undefined) setIdleDays(next);
              }}
            >
              {IDLE_RANGES.map((days) => (
                <RadioGroupItem
                  key={days}
                  value={String(days)}
                  label={days ? t("idleRange", { days }) : t("idleRangeAll")}
                  disabled={running}
                />
              ))}
            </RadioGroup>
          </fieldset>
          <div aria-live="polite" className="min-h-10 space-y-1 text-sm">
            {agentId === null ? null : requestKey === null ? (
              <p className="font-medium">{t("candidates", { count: 0 })}</p>
            ) : previewing ? (
              <p className="text-muted-foreground">{t("previewing")}</p>
            ) : current?.data ? (
              <>
                <p className="font-medium">
                  {t("candidates", { count: candidates.length })}
                  {kindCounts.length > 1
                    ? t("breakdown", {
                        items: kindCounts
                          .map(({ kind, count }) =>
                            t("breakdownItem", {
                              kind: t(`kindShortLabels.${kind}`),
                              count,
                            }),
                          )
                          .join(" · "),
                      })
                    : null}
                </p>
                {current.data.skipped > 0 || current.data.truncated ? (
                  <p className="text-muted-foreground">
                    {[
                      current.data.skipped > 0
                        ? t("skipped", { count: current.data.skipped })
                        : null,
                      current.data.truncated
                        ? t("truncated", { count: candidates.length })
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" ")}
                  </p>
                ) : null}
              </>
            ) : (
              <p role="alert" className="text-destructive">
                {current?.error ?? t("previewError")}
              </p>
            )}
          </div>
          <p
            className={
              action === "delete"
                ? "text-sm text-destructive"
                : "text-sm text-muted-foreground"
            }
          >
            {t(action === "release" ? "releaseWarning" : "deleteWarning")}
          </p>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter cancel={<DialogCancel disabled={running} />}>
          <Button
            type="button"
            size="md"
            variant={action === "delete" ? "destructive" : "primary"}
            disabled={running || previewing || !candidates.length}
            aria-busy={running}
            onClick={() => void execute()}
          >
            {progress
              ? t("progress", { done: progress.done, total: progress.total })
              : t(action === "release" ? "confirmRelease" : "confirmDelete")}
          </Button>
        </DialogFooter>
      </CenterMorphModalContent>
    </CenterMorphModal>
  );
}
