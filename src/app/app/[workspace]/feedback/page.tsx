import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { resolveWorkspaceScope } from "@/lib/workspace/scope";
import { DashboardHeader } from "@/components/dashboard/DashboardHeader";
import { DashboardPage } from "@/components/dashboard/DashboardUI";
import { FeedbackClient } from "@/components/dashboard/FeedbackClient";
import {
  FEEDBACK_CATEGORIES,
  type FeedbackCategory,
} from "@/lib/feedback/types";

export const dynamic = "force-dynamic";

function normalizeCategory(
  value: string | undefined,
): FeedbackCategory | undefined {
  if (value && (FEEDBACK_CATEGORIES as readonly string[]).includes(value)) {
    return value as FeedbackCategory;
  }
  return undefined;
}

function cleanParam(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export default async function WorkspaceFeedbackPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{
    category?: string;
    failureCode?: string;
    workSessionId?: string;
    taskId?: string;
    conversationId?: string;
    agentId?: string;
    new?: string;
  }>;
}) {
  const [{ workspace }, query, user, t] = await Promise.all([
    params,
    searchParams,
    getCurrentUser(),
    getTranslations("console.feedback"),
  ]);

  const baseHref = `/app/${encodeURIComponent(workspace)}/feedback`;
  if (!user) {
    redirect(`/app/login?next=${encodeURIComponent(baseHref)}`);
  }

  const ws = await resolveWorkspaceScope({ slug: workspace }, user.id);
  if (!ws) redirect("/app");

  const category = normalizeCategory(query.category);
  const failureCode = cleanParam(query.failureCode);
  const workSessionId = cleanParam(query.workSessionId);
  const taskId = cleanParam(query.taskId);
  const conversationId = cleanParam(query.conversationId);
  const agentId = cleanParam(query.agentId);
  const autoOpen = Boolean(
    query.new === "1" ||
      failureCode ||
      workSessionId ||
      taskId ||
      conversationId ||
      agentId,
  );

  return (
    <DashboardPage className="max-w-4xl py-8">
      <DashboardHeader title={t("title")} visible />
      <FeedbackClient
        workspaceId={ws.id}
        workspaceSlug={ws.slug}
        autoOpen={autoOpen}
        initialPrefill={{
          category,
          failureCode,
          workSessionId,
          taskId,
          conversationId,
          agentId,
        }}
      />
    </DashboardPage>
  );
}
