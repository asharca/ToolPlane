"use client";

import { useTranslations } from "next-intl";
import type { LiveTaskOutput } from "@/lib/agents/execution/live-output-types";
import { StreamingResponse } from "@/components/agents/streaming-response";
import { ConversationContentBlocks } from "@/components/dashboard/ConversationContentBlocks";
import { formatContentDuration } from "@/lib/conversation/content-blocks";
import { liveTurnParts } from "@/lib/conversation/content-projection";
import { agentTurnTimeline } from "@/lib/agents/turn-timeline";
import { WorkTurnTrace } from "./WorkTurnTrace";
import type { LiveOutputConnection } from "./useLiveTaskOutput";
import { AgentMessageQueueView } from "@/components/dashboard/AgentMessageQueue";

const stageKeys = {
  queued: "executionQueued",
  preparing: "executionPreparing",
  "waiting-model": "executionWaitingModel",
  generating: "executionGenerating",
  "tool-running": "executionToolRunning",
} as const;

export function LiveOutputStatus({
  connection,
}: {
  connection: LiveOutputConnection;
}) {
  const t = useTranslations("console.liveOutput");
  return (
    <p role="status" className="text-xs text-muted-foreground">
      {t(connection)}
    </p>
  );
}

/** The same activity and tool primitives as Work, without native dialog authority. */
export function LiveOutputView({
  output,
  hideText = false,
  showQueue = true,
}: {
  output: LiveTaskOutput;
  hideText?: boolean;
  showQueue?: boolean;
}) {
  const t = useTranslations("console.work");
  const liveT = useTranslations("console.liveOutput");
  const active = output.active && !output.done;
  // Tool errors are results the model handles; only the runtime outcome fails a run.
  const failed = output.activities.some(
    (activity) => activity.type === "runtime" && activity.status === "failed",
  );
  const stage = output.executionStage
    ? t(stageKeys[output.executionStage])
    : t("thinking");
  const timeline = output.done ? agentTurnTimeline(output) : null;
  const cancelled = output.activities.some(
    (activity) =>
      activity.type === "runtime" && activity.status === "cancelled",
  );
  return (
    <div
      className="min-w-0 space-y-3"
      data-message-id={`live-${output.taskId}`}
      aria-busy={active || undefined}
    >
      {timeline ? (
        <div className="text-[11px] text-muted-foreground">
          <WorkTurnTrace
            messageId={output.taskId}
            timing={timeline}
            durationMs={timeline.completedAt - timeline.startedAt}
            parts={output.activities}
            modelName={output.modelName}
            status={failed ? "failed" : cancelled ? "cancelled" : "completed"}
          >
            <span data-ui="task-output-duration">
              {formatContentDuration(timeline.completedAt - timeline.startedAt)}
            </span>
          </WorkTurnTrace>
        </div>
      ) : null}
      <StreamingResponse
        status={active ? "streaming" : failed ? "error" : "complete"}
        copyText={!hideText ? output.text : undefined}
        announce={false}
      >
        <ConversationContentBlocks
          messageId={`live-${output.taskId}`}
          parts={liveTurnParts({
            activities: output.activities,
            text: hideText ? "" : output.text,
            todos: output.todos,
          })}
          streaming={active}
          activeLabel={stage}
        />
      </StreamingResponse>
      {showQueue && active ? (
        <AgentMessageQueueView queue={output.messageQueue} />
      ) : null}
      {!hideText && output.truncated ? (
        <p className="text-xs text-muted-foreground">{liveT("truncated")}</p>
      ) : null}
    </div>
  );
}
