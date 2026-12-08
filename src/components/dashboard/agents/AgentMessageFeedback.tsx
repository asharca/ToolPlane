"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { ThumbsDown, ThumbsUp } from "lucide-react";
import { Button } from "@/components/motion/button";
import type { FeedbackDto } from "@/lib/agents/evolution/contracts";
import { evolutionErrorCode, evolutionRequest } from "./evolution-client";
import { notify } from "../Toaster";

export function AgentMessageFeedback({
  agentId,
  conversationId,
  messageId,
  initialFeedback,
}: {
  agentId: string;
  conversationId: string;
  messageId: string;
  initialFeedback?: FeedbackDto | null;
}) {
  const t = useTranslations("console.evolution");
  const url = `/api/v1/agents/${encodeURIComponent(agentId)}/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/feedback`;
  const [feedback, setFeedback] = useState<FeedbackDto | null>(
    initialFeedback ?? null,
  );
  const [loaded, setLoaded] = useState(initialFeedback !== undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (initialFeedback !== undefined) {
      setFeedback(initialFeedback);
      setLoaded(true);
      setError("");
      setUnavailable(false);
      return;
    }
    const controller = new AbortController();
    setLoaded(false);
    setFeedback(null);
    setError("");
    setUnavailable(false);
    evolutionRequest<FeedbackDto | null>(
      url,
      "GET",
      undefined,
      controller.signal,
    )
      .then((value) => {
        setFeedback(value);
        setLoaded(true);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        const code = evolutionErrorCode(cause);
        if (code === "NOT_FOUND" || code === "FORBIDDEN") {
          setUnavailable(true);
          return;
        }
        setError(code);
      });
    return () => controller.abort();
  }, [initialFeedback, url]);

  async function save(rating: FeedbackDto["rating"] | null) {
    setBusy(true);
    setError("");
    try {
      const saved = await evolutionRequest<FeedbackDto | null>(url, "PUT", {
        rating,
        comment: rating ? (feedback?.comment ?? "") : "",
      });
      setFeedback(saved);
      notify(t("feedbackSaved"));
    } catch (cause) {
      const code = evolutionErrorCode(cause);
      setError(code);
      notify(
        t.has(`errors.${code}`)
          ? t(`errors.${code}`)
          : t("errors.EVOLUTION_FAILED"),
        { severity: "error" },
      );
    } finally {
      setBusy(false);
    }
  }

  if (unavailable) return null;

  return (
    <div
      className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1"
      aria-busy={busy}
    >
      {(["positive", "negative"] as const).map((rating) => (
        <Button
          key={rating}
          type="button"
          variant="ghost"
          size="icon"
          className={`size-7 ${feedback?.rating === rating ? "bg-primary/10 text-primary" : ""}`}
          aria-label={t(rating)}
          aria-pressed={feedback?.rating === rating}
          disabled={!loaded || busy}
          onClick={() => void save(feedback?.rating === rating ? null : rating)}
        >
          {rating === "positive" ? (
            <ThumbsUp className="size-3.5" />
          ) : (
            <ThumbsDown className="size-3.5" />
          )}
        </Button>
      ))}
      {error ? (
        <span role="alert" className="text-xs text-destructive">
          {t.has(`errors.${error}`)
            ? t(`errors.${error}`)
            : t("errors.EVOLUTION_FAILED")}
        </span>
      ) : null}
    </div>
  );
}
