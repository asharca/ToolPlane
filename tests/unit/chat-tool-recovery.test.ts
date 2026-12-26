// @vitest-environment node
import type { Context, ToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { runNativeAgent, type NativeRunOptions } from "@/lib/agents/native";

const stream = vi.hoisted(() => vi.fn());
vi.mock("@/lib/agents/model", () => ({
  buildModel: () => ({ model: {}, models: { streamSimple: stream } }),
  resolveModelContext: () => ({ estimated: false }),
}));
vi.mock("@/lib/observability/events", () => ({
  observe: (_entry: unknown, run: () => Promise<string>) => run(),
  recordEvent: vi.fn(),
}));

const call: ToolCall = {
  type: "toolCall",
  id: "attempt-1",
  name: "update",
  arguments: {},
};
function response(...content: (ToolCall | { type: "text"; text: string })[]) {
  return {
    async *[Symbol.asyncIterator]() {
      yield* [];
    },
    result: async () => ({ content, stopReason: "stop", usage: {} }),
  };
}
function run(
  execute: () => Promise<unknown>,
  options: Partial<NativeRunOptions>,
) {
  return runNativeAgent({
    provider: {
      name: "fixture",
      baseUrl: "https://invalid.test",
      format: "openai",
      apiKey: "fixture",
    },
    modelId: "fixture",
    messages: [],
    systemPrompt: "",
    maxSteps: 2,
    tools: {
      update: {
        name: "update",
        description: "Update a record",
        parameters: { type: "object", properties: {} },
        execute,
      },
    },
    ...options,
  });
}

describe("Assistant tool outcomes", () => {
  it("passes an MCP error to the model and allows a corrected answer", async () => {
    const result = {
      isError: true,
      content: [{ type: "text", text: "Choose an existing record" }],
    };
    stream
      .mockReset()
      .mockReturnValueOnce(response(call))
      .mockImplementationOnce((_model, context: Context) => {
        expect(context.messages.at(-1)).toMatchObject({
          role: "toolResult",
          isError: true,
          content: [{ type: "text", text: JSON.stringify(result) }],
        });
        return response({ type: "text", text: "Which record should I use?" });
      });
    const onToolResult = vi.fn();
    await expect(run(async () => result, { onToolResult })).resolves.toBe(
      "Which record should I use?",
    );
    expect(onToolResult).toHaveBeenCalledWith(call, result, true);
  });

  it("does not publish an unconfirmed mutation as a retryable tool error", async () => {
    const controller = new AbortController();
    const onToolResult = vi.fn();
    const execute = vi.fn(async () => {
      controller.abort(new Error("Outcome unknown"));
      throw new Error("Private transport detail");
    });
    stream
      .mockReset()
      .mockReturnValueOnce(response(call, { ...call, id: "attempt-2" }));
    await expect(
      run(execute, { signal: controller.signal, onToolResult }),
    ).rejects.toThrow("Outcome unknown");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(onToolResult).not.toHaveBeenCalled();
  });
});
