"use client";

import { useTranslations } from "next-intl";
import {
  AnimatedBadge,
  type AnimatedBadgeStatus,
} from "@/components/motion/animated-badge";
import { DEPLOYMENT_STATUS_LABEL_KEYS } from "@/lib/workspace/deployment-status";

const STATUS: Record<
  string,
  { status: AnimatedBadgeStatus; labelKey: string }
> = {
  running: {
    status: "success",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.running,
  },
  error: { status: "danger", labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.error },
  provisioning: {
    status: "loading",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.provisioning,
  },
  copying: {
    status: "loading",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.copying,
  },
  copy_failed: {
    status: "danger",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.copy_failed,
  },
  restoring: {
    status: "loading",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.restoring,
  },
  restore_failed: {
    status: "danger",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.restore_failed,
  },
  restore_cleanup_required: {
    status: "danger",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.restore_cleanup_required,
  },
  upgrading: {
    status: "loading",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.upgrading,
  },
  deleting: {
    status: "loading",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.deleting,
  },
  setup_required: {
    status: "warning",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.setup_required,
  },
  sleeping: {
    status: "neutral",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.sleeping,
  },
  stopped: {
    status: "neutral",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.stopped,
  },
  starting: {
    status: "loading",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.starting,
  },
  stopping: {
    status: "loading",
    labelKey: DEPLOYMENT_STATUS_LABEL_KEYS.stopping,
  },
};

export function StatusBadge({ status }: { status: string }) {
  const t = useTranslations("console.sandboxes");
  const state = STATUS[status];
  return (
    <AnimatedBadge status={state?.status ?? "neutral"} size="sm">
      {state ? t(state.labelKey) : t("statusUnknown")}
    </AnimatedBadge>
  );
}
