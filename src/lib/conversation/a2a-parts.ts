import { MAX_A2A_INLINE_BYTES } from "@/lib/transport-policy";

const MAX_INLINE_BASE64_LENGTH = Math.ceil(MAX_A2A_INLINE_BYTES / 3) * 4;
const SAFE_FILE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const SAFE_MEDIA_TYPE = /^[\w.+-]+\/[\w.+-]+$/;

export type A2AWirePart = {
  text?: string;
  data?: Record<string, unknown>;
  raw?: string;
  mediaType?: string;
  filename?: string;
  metadata?: Record<string, unknown>;
};

export type A2AContentPart = {
  type: string;
  [key: string]: unknown;
};

export function taskFileUrl(fileId: string, taskId: string): string {
  return `/api/v1/a2a/files/${encodeURIComponent(fileId)}/download?task=${encodeURIComponent(taskId)}`;
}

export function a2aWireContentParts(
  parts: readonly A2AWirePart[],
  options: { taskId: string; producer?: string },
): A2AContentPart[] {
  const result: A2AContentPart[] = [];
  const producer = options.producer?.trim() || undefined;

  for (const part of parts) {
    if (!part || typeof part !== "object") continue;

    const fileId = part.metadata?.toolplaneFileId;
    if (typeof fileId === "string" && SAFE_FILE_ID.test(fileId)) {
      const filename =
        typeof part.filename === "string" && part.filename
          ? part.filename
          : undefined;
      const mediaType =
        typeof part.mediaType === "string" && part.mediaType
          ? part.mediaType
          : "application/octet-stream";
      result.push({
        type: "file",
        url: taskFileUrl(fileId, options.taskId),
        ...(filename ? { filename } : {}),
        mediaType,
        providerMetadata: {
          toolplane: {
            origin: "artifact",
            ...(filename ? { filename } : {}),
            ...(producer
              ? { producer: { agentId: null, name: producer } }
              : {}),
          },
        },
      });
      continue;
    }

    if (typeof part.text === "string") {
      result.push({ type: "text", text: part.text, state: "done" });
      continue;
    }

    if (part.data && typeof part.data === "object") {
      result.push({
        type: "text",
        text: `\`\`\`json\n${JSON.stringify(part.data, null, 2)}\n\`\`\``,
        state: "done",
      });
      continue;
    }

    if (
      typeof part.raw !== "string" ||
      part.raw.length > MAX_INLINE_BASE64_LENGTH ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(part.raw)
    ) {
      continue;
    }

    let decodedLength: number;
    try {
      const decoded = atob(part.raw);
      if (decoded.length > MAX_A2A_INLINE_BYTES || btoa(decoded) !== part.raw) {
        continue;
      }
      decodedLength = decoded.length;
    } catch {
      continue;
    }

    const mediaType =
      typeof part.mediaType === "string" && SAFE_MEDIA_TYPE.test(part.mediaType)
        ? part.mediaType
        : "application/octet-stream";
    const filename =
      typeof part.filename === "string" && part.filename
        ? part.filename
        : undefined;
    result.push({
      type: "file",
      url: `data:${mediaType};base64,${part.raw}`,
      ...(filename ? { filename } : {}),
      mediaType,
      providerMetadata: {
        toolplane: {
          origin: "artifact",
          ...(filename ? { filename } : {}),
          size: decodedLength,
          ...(producer ? { producer: { agentId: null, name: producer } } : {}),
        },
      },
    });
  }

  return result;
}

function isPlainTextWirePart(part: unknown): part is { text: string } {
  if (!part || typeof part !== "object" || Array.isArray(part)) return false;
  const record = part as Record<string, unknown>;
  const metadata =
    record.metadata && typeof record.metadata === "object"
      ? (record.metadata as Record<string, unknown>)
      : undefined;
  return (
    typeof record.text === "string" &&
    metadata?.toolplaneFileId === undefined &&
    record.raw === undefined &&
    record.data === undefined
  );
}

/** True when an A2A artifact is the turn's primary `result` text reply rather than a deliverable. */
export function isA2AReplyArtifact(artifact: {
  name?: string | null;
  parts?: readonly unknown[];
}): boolean {
  const normalizedName = (artifact.name ?? "").trim().toLowerCase();
  if (normalizedName !== "result") return false;
  return (
    Array.isArray(artifact.parts) &&
    artifact.parts.length > 0 &&
    artifact.parts.every(isPlainTextWirePart)
  );
}

export function extractA2AReplyText(
  artifacts: readonly {
    name?: string | null;
    parts?: readonly unknown[];
  }[],
): string {
  return artifacts
    .filter(isA2AReplyArtifact)
    .flatMap((artifact) =>
      (artifact.parts ?? []).flatMap((part) =>
        isPlainTextWirePart(part) && part.text.trim() ? [part.text.trim()] : [],
      ),
    )
    .join("\n\n");
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Promotes `result` text-only A2A artifacts into the message stream when no agent
 * message already carries that reply, keeping deliverable artifacts strictly last.
 */
export function partitionA2ATaskConversation<
  M extends {
    id: string;
    taskId: string;
    role: string;
    parts: unknown[];
    time: string | null;
  },
  A extends {
    id: string;
    taskId: string;
    name: string | null;
    parts: unknown[];
  },
>(
  messages: readonly M[],
  artifacts: readonly A[],
): { messages: M[]; artifacts: A[] } {
  const nextMessages = [...messages];
  const deliverables: A[] = [];

  for (const artifact of artifacts) {
    if (!isA2AReplyArtifact(artifact)) {
      deliverables.push(artifact);
      continue;
    }
    const replyText = normalizeText(
      artifact.parts
        .flatMap((part) => (isPlainTextWirePart(part) ? [part.text] : []))
        .join("\n"),
    );
    if (!replyText) continue;
    const alreadyInMessages = nextMessages.some((message) => {
      if (message.taskId !== artifact.taskId || message.role === "user")
        return false;
      const existing = normalizeText(
        message.parts
          .flatMap((part) =>
            part &&
            typeof part === "object" &&
            typeof (part as { text?: unknown }).text === "string"
              ? [(part as { text: string }).text]
              : [],
          )
          .join("\n"),
      );
      return existing === replyText || existing.includes(replyText);
    });
    if (alreadyInMessages) continue;
    const synthetic = {
      id: `${artifact.id}:reply`,
      taskId: artifact.taskId,
      role: "agent",
      parts: artifact.parts,
      time: null,
    } as M;
    const lastForTask = nextMessages.findLastIndex(
      (message) => message.taskId === artifact.taskId,
    );
    if (lastForTask >= 0) {
      nextMessages.splice(lastForTask + 1, 0, synthetic);
    } else {
      nextMessages.push(synthetic);
    }
  }

  return { messages: nextMessages, artifacts: deliverables };
}

/**
 * Converts non-reply A2A artifacts (`outputs`, files, structured JSON, named docs)
 * into trailing deliverable `file` parts for unified conversation rendering & side-panel inspection.
 */
export function a2aDeliverableParts(
  artifacts: readonly {
    artifactId: string;
    name?: string | null;
    parts?: readonly A2AWirePart[];
  }[],
  options: { taskId: string; producer?: string },
): A2AContentPart[] {
  const result: A2AContentPart[] = [];
  const producer = options.producer?.trim() || undefined;

  for (const artifact of artifacts) {
    if (isA2AReplyArtifact(artifact)) continue;
    const rawName = artifact.name?.trim() || undefined;
    const genericName =
      !rawName ||
      rawName.toLowerCase() === "outputs" ||
      rawName.toLowerCase() === "result";
    const parts = artifact.parts ?? [];

    parts.forEach((part, index) => {
      if (!part || typeof part !== "object") return;
      const suffix = parts.length > 1 ? `-${index + 1}` : "";
      const wireFiles = a2aWireContentParts([part], options).filter(
        (wirePart) => wirePart.type === "file",
      );
      if (wireFiles.length > 0) {
        for (const wirePart of wireFiles) {
          const fallbackName =
            typeof wirePart.filename === "string" && wirePart.filename
              ? wirePart.filename
              : !genericName && rawName
                ? `${rawName}${suffix}`
                : undefined;
          const existingToolplane =
            wirePart.providerMetadata &&
            typeof wirePart.providerMetadata === "object" &&
            "toolplane" in wirePart.providerMetadata &&
            wirePart.providerMetadata.toolplane &&
            typeof wirePart.providerMetadata.toolplane === "object"
              ? (wirePart.providerMetadata.toolplane as Record<string, unknown>)
              : undefined;
          result.push({
            ...wirePart,
            ...(fallbackName ? { filename: fallbackName } : {}),
            ...(fallbackName && existingToolplane
              ? {
                  providerMetadata: {
                    toolplane: { ...existingToolplane, filename: fallbackName },
                  },
                }
              : {}),
          });
        }
        return;
      }
      if (typeof part.text === "string") {
        if (!part.text.trim()) return;
        const baseName =
          part.filename?.trim() ||
          (!genericName && rawName
            ? `${rawName}${suffix}`
            : `deliverable${suffix}`);
        const filename = /\.[a-z0-9]{1,8}$/i.test(baseName)
          ? baseName
          : `${baseName}.md`;
        result.push({
          type: "file",
          url: "",
          textContent: part.text,
          filename,
          mediaType:
            typeof part.mediaType === "string" &&
            SAFE_MEDIA_TYPE.test(part.mediaType)
              ? part.mediaType
              : "text/markdown",
          providerMetadata: {
            toolplane: {
              origin: "artifact",
              filename,
              size: new TextEncoder().encode(part.text).byteLength,
              ...(producer
                ? { producer: { agentId: null, name: producer } }
                : {}),
            },
          },
        });
        return;
      }
      if (part.data && typeof part.data === "object") {
        const serialized = JSON.stringify(part.data, null, 2);
        const baseName =
          part.filename?.trim() ||
          (!genericName && rawName ? `${rawName}${suffix}` : `data${suffix}`);
        const filename = /\.json$/i.test(baseName)
          ? baseName
          : `${baseName}.json`;
        result.push({
          type: "file",
          url: "",
          textContent: serialized,
          filename,
          mediaType: "application/json",
          providerMetadata: {
            toolplane: {
              origin: "artifact",
              filename,
              size: new TextEncoder().encode(serialized).byteLength,
              ...(producer
                ? { producer: { agentId: null, name: producer } }
                : {}),
            },
          },
        });
      }
    });
  }

  return result;
}
