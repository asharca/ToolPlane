"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { useTranslations } from "next-intl";
import { Blocks, Plus } from "lucide-react";
import { DashboardHeader } from "@/components/dashboard/DashboardHeader";
import {
  DashboardEmptyState,
  DashboardToolbar,
} from "@/components/dashboard/DashboardUI";
import {
  DialogBody,
  DialogCancel,
  DialogField,
  DialogFooter,
  DialogHeader,
} from "@/components/dashboard/dialog";
import { Button } from "@/components/motion/button";
import {
  CenterMorphModal,
  CenterMorphModalContent,
  CenterMorphModalTrigger,
} from "@/components/motion/center-morph-modal";
import { Input } from "@/components/motion/input";
import { FormSelect } from "@/components/ui/FormSelect";
import { createExternalAppAction } from "@/lib/external-apps/actions";
import type {
  ExternalAppListItem,
  ExternalAppTargetOption,
} from "@/lib/external-apps/service";
import { ExternalAppMcpPolicyFields } from "./ExternalAppMcpPolicyFields";
import { useExternalAppAction } from "./useExternalAppAction";

type Targets = Record<"assistants" | "agents", ExternalAppTargetOption[]>;

export function ExternalAppsList({
  slug,
  apps,
  targets,
}: {
  slug: string;
  apps: ExternalAppListItem[];
  targets: Targets;
}) {
  const t = useTranslations("console.externalApps");
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-6">
      <DashboardHeader title={t("title")} visible />
      <DashboardToolbar
        actions={
          <CenterMorphModal open={open} onOpenChange={setOpen}>
            <CenterMorphModalTrigger>
              <Button type="button" variant="primary" size="md">
                <Plus className="size-4" aria-hidden />
                {t("newApp")}
              </Button>
            </CenterMorphModalTrigger>
            <CenterMorphModalContent ariaLabel={t("newApp")}>
              <NewAppForm slug={slug} targets={targets} />
            </CenterMorphModalContent>
          </CenterMorphModal>
        }
      />
      {apps.length ? (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {apps.map((app) => (
            <li key={app.id}>
              <Link
                href={`/app/${encodeURIComponent(slug)}/external-apps/${app.id}`}
                className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/50"
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                  <Blocks className="size-4" aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">
                    {app.name}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {t(app.target.kind)} · {app.target.name}
                  </span>
                </span>
                {app.active ? null : (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {t("disabled")}
                  </span>
                )}
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <DashboardEmptyState
          icon={Blocks}
          title={t("empty")}
          description={t("emptyDescription")}
        />
      )}
    </div>
  );
}

function NewAppForm({ slug, targets }: { slug: string; targets: Targets }) {
  const t = useTranslations("console.externalApps");
  const router = useRouter();
  const id = useId();
  const { pending, run } = useExternalAppAction();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"assistant" | "agent">("assistant");
  const [targetId, setTargetId] = useState("");
  const [shared, setShared] = useState<Set<string>>(() => new Set());
  const [requireUserMcpTokens, setRequireUserMcpTokens] = useState(false);
  const options = kind === "assistant" ? targets.assistants : targets.agents;
  const selectedTarget = options.find((option) => option.id === targetId);
  return (
    <form
      className="flex min-h-0 flex-col"
      aria-busy={pending}
      onSubmit={(event) => {
        event.preventDefault();
        run(
          () =>
            createExternalAppAction(slug, {
              name,
              target: { kind, id: targetId },
              sharedMcpIds: [...shared],
              requireUserMcpTokens,
            }),
          (appId) =>
            router.push(
              `/app/${encodeURIComponent(slug)}/external-apps/${appId}`,
            ),
        );
      }}
    >
      <DialogHeader title={t("newApp")} />
      <DialogBody className="space-y-4">
        <DialogField label={t("name")} htmlFor={id}>
          <Input
            id={id}
            value={name}
            onChange={setName}
            required
            autoFocus
            maxLength={80}
            autoComplete="off"
          />
        </DialogField>
        <DialogField
          label={t("target")}
          description={options.length ? undefined : t("noTargets")}
        >
          <div className="grid gap-2 sm:grid-cols-[9rem_1fr]">
            <FormSelect
              label={t("target")}
              value={kind}
              onValueChange={(next) => {
                setKind(next === "agent" ? "agent" : "assistant");
                setTargetId("");
                setShared(new Set());
                setRequireUserMcpTokens(false);
              }}
              options={[
                { value: "assistant", label: t("assistant") },
                { value: "agent", label: t("agent") },
              ]}
            />
            <FormSelect
              key={kind}
              label={t(kind)}
              value={targetId}
              onValueChange={(next) => {
                setTargetId(next);
                setShared(new Set());
                setRequireUserMcpTokens(false);
              }}
              disabled={!options.length}
              options={options.map((option) => ({
                value: option.id,
                label: option.name,
              }))}
            />
          </div>
        </DialogField>
        {selectedTarget?.mcp.length ? (
          <ExternalAppMcpPolicyFields
            mcp={selectedTarget.mcp}
            shared={shared}
            onToggleShared={(mcpId, checked) =>
              setShared((current) => {
                const next = new Set(current);
                if (checked) next.add(mcpId);
                else next.delete(mcpId);
                return next;
              })
            }
            requireUserMcpTokens={requireUserMcpTokens}
            onRequireUserMcpTokensChange={setRequireUserMcpTokens}
            disabled={pending}
          />
        ) : null}
      </DialogBody>
      <DialogFooter cancel={<DialogCancel disabled={pending} />}>
        <Button
          type="submit"
          variant="primary"
          size="md"
          disabled={pending || !name.trim() || !targetId}
        >
          {t("create")}
        </Button>
      </DialogFooter>
    </form>
  );
}
