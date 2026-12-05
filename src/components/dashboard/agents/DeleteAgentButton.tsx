"use client";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Trash2 } from "lucide-react";
import { deleteAgentAction } from "@/lib/agents/config-actions";
import { safeRelativePath } from "@/lib/auth/safe-redirect";
import { ConfirmSubmitButton } from "@/components/dashboard/ConfirmSubmitButton";
import { notify } from "@/components/dashboard/Toaster";

export function DeleteAgentButton({
  slug,
  agentId,
  returnTo,
  prompt,
}: {
  slug: string;
  agentId: string;
  returnTo?: string;
  prompt?: string;
  compact?: boolean;
}) {
  const t = useTranslations("console.agents");
  const router = useRouter();

  return (
    <form
      action={async (formData) => {
        const result = await deleteAgentAction(formData);
        if ("error" in result) {
          notify(t(`deleteAgentErrors.${result.error}`), { severity: "error" });
          return;
        }
        notify(t("agentDeleted"));
        router.push(safeRelativePath(returnTo) ?? `/app/${slug}/agents`);
      }}
      className="flex flex-wrap items-center gap-2.5"
    >
      <input type="hidden" name="workspace" value={slug} />
      <input type="hidden" name="agentId" value={agentId} />
      <ConfirmSubmitButton
        triggerLabel={<Trash2 className="size-[18px] shrink-0" />}
        triggerAriaLabel={t("deleteAgent")}
        triggerTitle={t("deleteAgent")}
        confirmLabel={t("confirmDelete")}
        cancelLabel={t("cancel")}
        prompt={
          prompt ?? t("deleteThisAgentAndItsSandboxesAndAllItsConversations")
        }
        pendingLabel={t("deleting")}
        triggerVariant="ghost"
        triggerSize="icon"
      />
    </form>
  );
}
