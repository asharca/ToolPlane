"use client";

import { apiRequest } from "@/lib/client/api";
import { AnimatedBadge } from "@/components/motion/animated-badge";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";

type Status = {
  connected: boolean;
  capabilities?: string[];
  connectedAt: string | null;
  lastSeen: string | null;
  root: string | null;
  platform: string | null;
  arch: string | null;
  shell: string | null;
};

function runtimeSignature(status: Status): string {
  return [
    status.connected,
    status.connectedAt,
    status.root,
    status.platform,
    status.arch,
    status.shell,
  ].join("|");
}

export function SandboxConnectorStatus({
  workspace,
  sandboxId,
  initialStatus,
  className,
}: {
  workspace: string;
  sandboxId: string;
  initialStatus?: Status;
  className?: string;
}) {
  const [status, setStatus] = useState<Status | null>(initialStatus ?? null);
  const lastRuntimeRef = useRef(
    initialStatus ? runtimeSignature(initialStatus) : null,
  );
  const t = useTranslations("console.sandboxes");
  const router = useRouter();

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    function commitStatus(next: Status) {
      if (cancelled) return;
      setStatus(next);
      const signature = runtimeSignature(next);
      if (
        lastRuntimeRef.current !== null &&
        signature !== lastRuntimeRef.current
      ) {
        router.refresh();
      }
      lastRuntimeRef.current = signature;
    }

    async function check() {
      try {
        const res = await apiRequest<Status>(
          `/api/v1/workspaces/${encodeURIComponent(workspace)}/sandboxes/${encodeURIComponent(sandboxId)}/connector-status`,
          { cache: "no-store" },
        );
        if (!res.ok) throw new Error();
        commitStatus(res.data);
      } catch {
        commitStatus({
          connected: false,
          connectedAt: null,
          lastSeen: null,
          root: null,
          platform: null,
          arch: null,
          shell: null,
        });
      }
      if (!cancelled) timer = setTimeout(check, 2500);
    }

    void check();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [router, sandboxId, workspace]);

  const connected = Boolean(status?.connected);
  const label = connected
    ? status?.capabilities?.includes("acp_v1")
      ? t("localAcp")
      : t("connectorConnected")
    : status
      ? t("waitingForConnector")
      : t("checkingConnector");
  const details = [
    [status?.platform, status?.arch].filter(Boolean).join("/"),
    status?.shell,
    status?.root,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <AnimatedBadge
      aria-live="polite"
      title={details || undefined}
      status={connected ? "success" : "neutral"}
      size="sm"
      className={className}
    >
      {label}
    </AnimatedBadge>
  );
}
