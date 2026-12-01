"use client";

import { mermaid } from "@streamdown/mermaid";
import { SafeStreamdown } from "@/components/dashboard/SafeStreamdown";
import { mermaidAssistantMarkdownComponents } from "@/components/dashboard/ConversationMessage";

export default function MermaidAssistantMarkdown({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  return (
    <SafeStreamdown
      assistant
      mode={streaming ? "streaming" : "static"}
      parseIncompleteMarkdown={streaming}
      isAnimating={streaming}
      plugins={{ mermaid }}
      components={mermaidAssistantMarkdownComponents}
      mermaid={{ config: { securityLevel: "strict" } }}
      preserveSoftBreaks
      linkSafety={{ enabled: true }}
    >
      {text}
    </SafeStreamdown>
  );
}
