"use client";

import { useActionState, useState } from "react";
import { useTranslations } from "next-intl";
import {
  Alert,
  AlertContent,
  AlertDescription,
  AlertIcon,
} from "@/components/motion/alert";
import { Button } from "@/components/motion/button";
import { Switch } from "@/components/motion/switch";
import {
  updateMcpSandboxPlacementAction,
  type McpSandboxPlacementActionState,
} from "@/lib/workspace/actions";
import { notify } from "./Toaster";

/** Opt-in: mount each Agent session's /workspace volume in this MCP. */
export function McpSandboxPlacementEditor({
  workspace,
  deploymentId,
  initialEnabled,
}: {
  workspace: string;
  deploymentId: string;
  initialEnabled: boolean;
}) {
  const t = useTranslations("console.mcp");
  const [saved, setSaved] = useState(initialEnabled);
  const [enabled, setEnabled] = useState(initialEnabled);
  const [state, formAction, isPending] = useActionState<
    McpSandboxPlacementActionState,
    FormData
  >(async (previous, formData) => {
    const result = await updateMcpSandboxPlacementAction(previous, formData);
    if (result.savedAt) {
      setSaved(formData.get("runInAgentSandbox") === "on");
      notify(t("sandboxPlacementSaved"));
    }
    return result;
  }, {});
  const dirty = enabled !== saved;

  return (
    <form action={formAction} className="space-y-4">
      <input type="hidden" name="workspace" value={workspace} />
      <input type="hidden" name="deploymentId" value={deploymentId} />
      {enabled ? (
        <input type="hidden" name="runInAgentSandbox" value="on" />
      ) : null}
      <div className="flex items-center justify-between gap-4">
        <span className="text-sm font-medium text-foreground">
          {t("runInAgentSandbox")}
        </span>
        <Switch
          checked={enabled}
          onCheckedChange={setEnabled}
          aria-label={t("runInAgentSandbox")}
        />
      </div>
      {enabled ? (
        <Alert variant="warning" className="p-3">
          <AlertIcon />
          <AlertContent>
            <AlertDescription className="text-xs text-foreground">
              {t("runInAgentSandboxWarning")}
            </AlertDescription>
          </AlertContent>
        </Alert>
      ) : null}
      {state.error ? (
        <p role="alert" className="text-sm text-destructive">
          {t(
            state.error === "unsupported"
              ? "sandboxPlacementUnsupported"
              : "toolAccessDenied",
          )}
        </p>
      ) : null}
      {dirty ? (
        <Button type="submit" size="sm" disabled={isPending}>
          {isPending
            ? t("savingToolExposure")
            : enabled
              ? t("confirmRunInAgentSandbox")
              : t("saveToolExposure")}
        </Button>
      ) : null}
    </form>
  );
}
