"use client";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations, useLocale } from "next-intl";
import { Inbox } from "lucide-react";
import { Button } from "@/components/motion/button";
import { Input } from "@/components/motion/input";
import { FormSelect } from "@/components/ui/FormSelect";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import { DialogHeader, DialogBody } from "@/components/dashboard/dialog";
import { notify } from "@/components/dashboard/Toaster";
import { apiRequest } from "@/lib/client/api";
import type { WorkInbox } from "@/lib/work/inbox";
import { inboxAlertKeys, newInboxAlerts } from "@/lib/work/inbox-alerts";
import { ToolApprovalRequest } from "./ToolApprovalRequest";
import { workHref, type WorkAgent, type WorkItem } from "./work-types";

type Item = WorkInbox["items"][number];
function group(item: Item) {
  if (item.snoozedUntil) return "later";
  if (item.kind === "approved" || item.kind === "denied") return "results";
  return item.kind === "completed" ? "completed" : "pending";
}
const groups = [
  "pending",
  "completed",
  "later",
  "results",
  "channels",
] as const;
export function WorkInboxButton({
  slug,
  agents,
  selected,
  alertsEnabled,
  notifyCompletion,
  notifyInbox,
}: {
  slug: string;
  agents: WorkAgent[];
  selected: WorkItem | null | undefined;
  alertsEnabled: boolean;
  notifyCompletion: (id: string, startedAt: number) => void;
  notifyInbox: (userId: string, key: string) => void;
}) {
  const t = useTranslations("console.work.inbox");
  const approvalT = useTranslations("console.toolApproval");
  const locale = useLocale();
  const router = useRouter();
  const params = useSearchParams();
  const [open, setOpen] = useState(params.get("inbox") === "1");
  const [view, setView] = useState<string>("pending");
  const [agent, setAgent] = useState("all");
  const [code, setCode] = useState("");
  const [data, setData] = useState<WorkInbox>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const previous = useRef<{ userId: string; keys: string[] } | null>(null);
  const reload = useRef<(() => void) | null>(null);
  const refresh = useCallback(() => reload.current?.(), []);
  const base = `/api/v1/workspaces/${encodeURIComponent(slug)}`;
  const endpoint = `${base}/work-inbox`;
  const received = useEffectEvent((snapshot: WorkInbox) => {
    const keys = inboxAlertKeys(snapshot.items);
    const added = newInboxAlerts(
      previous.current?.userId === snapshot.userId
        ? previous.current.keys
        : null,
      keys,
    );
    previous.current = { userId: snapshot.userId, keys };
    setData(snapshot);
    setFailed(false);
    if (alertsEnabled && added.length) {
      const fresh = new Set(added);
      for (const item of snapshot.items) {
        if (!fresh.has(item.key) || item.snoozedUntil) continue;
        if (
          (item.kind === "completed" || item.kind === "failed") &&
          item.workSessionId &&
          item.turnStartedAt
        ) {
          // The selected session has its own active -> done SSE transition.
          if (item.workSessionId !== selected?.id)
            notifyCompletion(item.workSessionId, item.turnStartedAt);
        } else notifyInbox(snapshot.userId, item.key);
      }
    }
  });
  useEffect(() => {
    let active: AbortController | undefined;
    let timer: number;
    async function sync() {
      active?.abort();
      window.clearTimeout(timer);
      if (!document.hidden || alertsEnabled || open) {
        const controller = new AbortController();
        active = controller;
        const result = await apiRequest<WorkInbox>(endpoint, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (result.ok && Array.isArray(result.data?.items))
          received(result.data);
        else {
          setFailed(true);
          setData(undefined);
          if (!result.ok && [401, 403, 404].includes(result.status))
            previous.current = null;
        }
      }
      timer = window.setTimeout(sync, open ? 2000 : 8000);
    }
    reload.current = sync;
    void sync();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      reload.current = null;
      active?.abort();
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [endpoint, open, alertsEnabled, refresh]);
  const items = data?.items ?? [];
  const matching = items.filter((i) => agent === "all" || agent === i.agentId);
  const visible = matching.filter((i) => group(i) === view);
  const count = items.filter((i) => group(i) === "pending").length;
  const viewing = items.find(
    (i) =>
      i.kind === "completed" &&
      i.workSessionId === selected?.id &&
      i.at === Date.parse(selected?.completedAt ?? ""),
  );
  const autoRead = useEffectEvent(async (key: string) => {
    if (document.hidden || !document.hasFocus() || open) return;
    const res = await apiRequest(endpoint, {
      method: "POST",
      json: { action: "read", key },
    });
    if (res.ok) refresh();
  });
  useEffect(() => {
    if (viewing && !open) void autoRead(viewing.key);
  }, [viewing, open]);
  async function mutate(
    key: string,
    json: Record<string, string>,
    url = endpoint,
  ) {
    if (busy) return;
    setBusy(key);
    const result = await apiRequest(url, { method: "POST", json });
    setBusy(null);
    if (!result.ok)
      notify(json.decision ? approvalT("failed") : t("actionFailed"), {
        severity: "error",
      });
    else if (json.decision) notify(approvalT("recorded"));
    else if (json.action === "bind") {
      setCode("");
      notify(t("bound"));
    } else if (json.action === "unbind") notify(t("unbound"));
    else if (json.action === "snooze") notify(t("snoozed"));
    if (
      (result.ok || result.status === 409 || result.status === 404) &&
      json.decision
    )
      setData((value) =>
        value
          ? { ...value, items: value.items.filter((i) => i.key !== key) }
          : value,
      );
    refresh();
  }
  function visit(item: Item) {
    setOpen(false);
    const href = item.workSessionId
      ? workHref(slug, item.workSessionId)
      : "/app/" +
        encodeURIComponent(slug) +
        "/work?c=" +
        encodeURIComponent(item.conversationId ?? "");
    router.push(href);
    if (selected?.id === item.workSessionId) router.refresh();
  }
  const agentName = (id: string | null) =>
    agents.find((a) => a.id === id)?.name;
  const title = t("title");
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="relative"
        title={title}
        aria-label={`${title} · ${count}`}
        onClick={() => setOpen(true)}
      >
        <Inbox className="size-4" />
        {count > 0 ? (
          <span className="absolute -right-1 -top-1 rounded-full bg-primary px-1 text-[10px] font-medium text-primary-foreground">
            {count}
          </span>
        ) : null}
      </Button>
      <CenterMorphModal open={open} onOpenChange={setOpen}>
        <CenterMorphModalContent ariaLabel={title} className="max-w-xl">
          <DialogHeader title={title} />
          <DialogBody className="space-y-3 px-4 pt-0 sm:px-6">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <FormSelect
                label={title}
                value={view}
                onValueChange={setView}
                options={groups.map((g) => ({
                  value: g,
                  label:
                    g === "channels"
                      ? t(g)
                      : t(g) +
                        " · " +
                        matching.filter((i) => group(i) === g).length,
                }))}
              />
              {view !== "channels" ? (
                <FormSelect
                  label={t("all")}
                  value={agent}
                  onValueChange={setAgent}
                  options={[
                    { value: "all", label: t("all") },
                    ...agents.map((a) => ({ value: a.id, label: a.name })),
                  ]}
                />
              ) : null}
            </div>
            {failed ? (
              <div role="alert">
                {t("loadFailed")}{" "}
                <Button variant="ghost" onClick={refresh}>
                  {t("retry")}
                </Button>
              </div>
            ) : !data ? (
              <p role="status">{t("loading")}</p>
            ) : view === "channels" ? (
              <>
                <p className="text-sm text-muted-foreground">{t("pair")}</p>
                <form
                  className="flex items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void mutate("bind", { action: "bind", code: code.trim() });
                  }}
                >
                  <Input
                    value={code}
                    autoComplete="off"
                    aria-label={t("code")}
                    placeholder={t("code")}
                    onChange={setCode}
                  />
                  <Button type="submit" disabled={!!busy || !code.trim()}>
                    {t("bind")}
                  </Button>
                </form>
                {data.bindings.map((b) => (
                  <div
                    key={b.id}
                    className="flex items-center justify-between gap-2 text-sm"
                  >
                    <span className="min-w-0 break-all">
                      {agentName(b.agentId)} · {b.name}
                    </span>
                    <Button
                      variant="ghost"
                      disabled={!!busy}
                      onClick={() =>
                        void mutate(b.id, { action: "unbind", id: b.id })
                      }
                    >
                      {t("unbind")}
                    </Button>
                  </div>
                ))}
              </>
            ) : visible.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                {t("empty")}
              </p>
            ) : (
              visible.map((item) => {
                const card = item.approval;
                return (
                  <article
                    key={item.key}
                    className="space-y-2 border-b border-border py-3 text-sm last:border-0"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      <span className="break-all">
                        {[agentName(item.agentId), t(item.kind)]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                      <span>
                        {item.snoozedUntil
                          ? t("due", {
                              time: new Date(
                                item.snoozedUntil,
                              ).toLocaleTimeString(locale, {
                                timeStyle: "medium",
                              }),
                            })
                          : new Date(item.at).toLocaleString(locale, {
                              dateStyle: "short",
                              timeStyle: "short",
                            })}
                      </span>
                    </div>
                    {item.title ? (
                      <p className="line-clamp-2 break-all font-medium">
                        {item.title}
                      </p>
                    ) : null}
                    {item.detail ? (
                      <p className="line-clamp-4 whitespace-pre-wrap break-all">
                        {item.detail}
                      </p>
                    ) : null}
                    {card ? (
                      <ToolApprovalRequest
                        card={card}
                        busy={busy === item.key}
                        disabled={!!busy || !open}
                        onExpire={refresh}
                        onDecide={({ id, decision }) =>
                          void mutate(
                            item.key,
                            { kind: item.kind, decision },
                            base +
                              "/approvals/" +
                              encodeURIComponent(id) +
                              "/decide",
                          )
                        }
                      />
                    ) : null}
                    <div className="flex flex-wrap items-center gap-1">
                      {item.workSessionId || item.conversationId ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => visit(item)}
                        >
                          {t("open")}
                        </Button>
                      ) : null}
                      {item.kind === "failed" || item.kind === "completed" ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!!busy}
                          onClick={() =>
                            void mutate(item.key, {
                              action: "read",
                              key: item.key,
                            })
                          }
                        >
                          {item.kind === "failed" ? t("dismiss") : t("read")}
                        </Button>
                      ) : null}
                      {view === "pending" || view === "later" ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!!busy}
                          onClick={() =>
                            void mutate(item.key, {
                              action: item.snoozedUntil ? "restore" : "snooze",
                              key: item.key,
                            })
                          }
                        >
                          {item.snoozedUntil ? t("restore") : t("later")}
                        </Button>
                      ) : null}
                    </div>
                  </article>
                );
              })
            )}
          </DialogBody>
        </CenterMorphModalContent>
      </CenterMorphModal>
    </>
  );
}
