"use client";

import { Laptop } from "lucide-react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";
import { notify } from "@/components/dashboard/Toaster";
import { DialogBody, DialogHeader } from "@/components/dashboard/dialog";
import { Button } from "@/components/motion/button";
import {
  CenterMorphModal,
  CenterMorphModalContent,
} from "@/components/motion/center-morph-modal";
import { apiRequest } from "@/lib/client/api";
import type { LocalAcpDevice } from "@/lib/sandboxes/local-acp";

export function LocalAcpControl({ slug }: { slug: string }) {
  const t = useTranslations("console.localAcp");
  const common = useTranslations("common");
  const [open, setOpen] = useState(false);
  const [devices, setDevices] = useState<LocalAcpDevice[]>();
  const [unavailable, setUnavailable] = useState(false);
  const [selected, setSelected] = useState("");
  const [prompt, setPrompt] = useState("");
  const [posting, setPosting] = useState(false);
  const pending = useRef(false);
  const url = `/api/v1/workspaces/${encodeURIComponent(slug)}/connectors/acp`;
  useEffect(() => {
    if (!open || posting) return;
    const controller = new AbortController();
    let timer: number;
    async function refresh() {
      const result = await apiRequest<{ devices: LocalAcpDevice[] }>(url, {
        signal: controller.signal,
        cache: "no-store",
      });
      if (controller.signal.aborted) return;
      setUnavailable(!result.ok);
      setDevices(result.ok ? result.data.devices : undefined);
      if (!result.ok && result.status === 403) return;
      timer = window.setTimeout(refresh, 2000);
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [url, open, posting]);

  const device =
    devices?.find((item) => item.id === selected) ??
    (!selected
      ? (devices?.find((item) => item.engine) ?? devices?.[0])
      : undefined);
  async function dispatch(action: "run" | "cancel") {
    const id = action === "run" ? device?.startId : device?.cancelId;
    if (!device || !id || pending.current) return;
    pending.current = true;
    setPosting(true);
    setSelected(device.id);
    const result = await apiRequest(url, {
      method: "POST",
      json: {
        sandboxId: device.id,
        action,
        id,
        ...(action === "run" ? { prompt } : {}),
      },
    });
    if (result.ok && action === "run") setPrompt("");
    if (!result.ok) notify(t("dispatchError"), { severity: "error" });
    setDevices(undefined);
    pending.current = false;
    setPosting(false);
  }

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        type="button"
        className="h-8 shrink-0 px-2"
        title={t("title")}
        aria-label={t("title")}
        onClick={() => setOpen(true)}
      >
        <Laptop className="size-4" />
        <span className="hidden lg:inline">{t("title")}</span>
      </Button>
      <CenterMorphModal
        open={open}
        onOpenChange={(value) => {
          setOpen(value);
          if (!value) setDevices(undefined);
        }}
      >
        <CenterMorphModalContent
          ariaLabel={t("title")}
          closeButtonLabel={common("cancel")}
          className="max-w-xl"
        >
          <DialogHeader title={t("title")} />
          <DialogBody>
            <div className="space-y-4 text-sm">
              <p className="text-muted-foreground">{t("boundary")}</p>
              {devices?.length ? (
                <div className="flex flex-wrap gap-2">
                  {devices.map((item) => (
                    <Button
                      key={item.id}
                      size="sm"
                      type="button"
                      variant={device?.id === item.id ? "primary" : "ghost"}
                      aria-pressed={device?.id === item.id}
                      disabled={posting}
                      onClick={() => {
                        setSelected(item.id);
                        setPrompt("");
                      }}
                    >
                      {item.name}
                      {item.engine && ` · ${item.engine}`}
                    </Button>
                  ))}
                </div>
              ) : null}
              <p role="status">
                {unavailable
                  ? t("unavailable")
                  : device
                    ? t(`status.${device.status}`)
                    : devices
                      ? t("setup")
                      : t("loading")}
              </p>
              {device?.text ? (
                <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-3 text-sm">
                  {device.text}
                </pre>
              ) : null}
              {device?.startId ? (
                <form
                  className="space-y-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void dispatch("run");
                  }}
                >
                  <textarea
                    aria-label={t("task")}
                    placeholder={t("task")}
                    value={prompt}
                    onChange={(event) => {
                      setSelected(device.id);
                      setPrompt(event.target.value);
                    }}
                    disabled={posting}
                    maxLength={8000}
                    rows={4}
                    className="w-full resize-y rounded-lg border border-border bg-background p-3"
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    disabled={posting || !prompt.trim()}
                  >
                    {t("run")}
                  </Button>
                </form>
              ) : device?.cancelId ? (
                <Button
                  type="button"
                  disabled={posting}
                  onClick={() => void dispatch("cancel")}
                >
                  {common("cancel")}
                </Button>
              ) : null}
              {!device?.engine && (
                <Link
                  className="inline-block text-primary underline"
                  href={`/app/${encodeURIComponent(slug)}/sandboxes${device ? `/${encodeURIComponent(device.id)}` : ""}`}
                >
                  {t("connect")}
                </Link>
              )}
            </div>
          </DialogBody>
        </CenterMorphModalContent>
      </CenterMorphModal>
    </>
  );
}
