import { mermaid } from "@streamdown/mermaid";
import type { PluginConfig } from "streamdown";

/** Loaded on demand by `AssistantMarkdown` so the mermaid runtime stays out of the conversation bundle. */
export const mermaidPlugins: PluginConfig = { mermaid };
