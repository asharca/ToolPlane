import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ComponentProps } from "react";
import type * as AssistantConversationModule from "@/components/dashboard/chat/AssistantConversation";

const modelProps = {
  providers: [{ id: "provider-1", name: "OpenAI", models: ["gpt-4o"] }],
  defaultModelSelection: { providerId: "provider-1", model: "gpt-4o" },
  modelSelection: null,
  onModelChange: vi.fn(),
};

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }),
}));

function DraftConversation({
  component: Component,
  remountOnFinish = false,
  ...props
}: Omit<
  ComponentProps<typeof AssistantConversationModule.AssistantConversation>,
  "draftText" | "onDraftTextChange"
> & {
  component: typeof AssistantConversationModule.AssistantConversation;
  remountOnFinish?: boolean;
}) {
  const [draftText, setDraftText] = useState("");
  const [version, setVersion] = useState(0);
  return (
    <Component
      {...props}
      key={version}
      draftText={draftText}
      onDraftTextChange={setDraftText}
      onConversationChanged={() => {
        props.onConversationChanged();
        if (remountOnFinish) setVersion((previous) => previous + 1);
      }}
    />
  );
}

/** Streaming replies wrap freshly revealed characters in fade-in spans. */
function streamedText(text: string) {
  return (_: string, element: Element | null) =>
    element?.tagName === "P" && element.textContent === text;
}

describe("WorkspaceAssistantChat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: vi.fn(),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stops the newly admitted Run rather than the previous completed snapshot and reports a refused stop", async () => {
    const { AssistantConversation } = await vi.importActual<
      typeof AssistantConversationModule
    >("@/components/dashboard/chat/AssistantConversation");
    const stream: { controller?: ReadableStreamDefaultController<Uint8Array> } =
      {};
    const stopped: string[] = [];
    let admitted = false;
    let completed = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/turns") && init?.method === "POST") {
          admitted = true;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                stream.controller = controller;
                controller.enqueue(
                  new TextEncoder().encode(
                    'data: {"type":"start","messageId":"new-answer"}\n\ndata: {"type":"text-start","id":"text"}\n\ndata: {"type":"text-delta","id":"text","delta":"New Run is active"}\n\n',
                  ),
                );
              },
            }),
            {
              headers: {
                "content-type": "text/event-stream",
                "x-vercel-ai-ui-message-stream": "v1",
                "X-Chat-Run-Id": "new-run",
                "X-Chat-Cursor": "3",
              },
            },
          );
        }
        if (url.endsWith("/turns") && init?.method === "DELETE") {
          stopped.push(JSON.parse(String(init.body)).turnId);
          return Response.json({
            stopRequested: false,
            turnId: stopped.at(-1),
          });
        }
        if (url.includes("state=1"))
          return Response.json({
            runId: admitted ? "new-run" : "old-run",
            cursor: 3,
            status: admitted && !completed ? "pending" : "completed",
            phase: admitted && !completed ? "generating" : "completed",
            stopRequested: false,
            confirmations: [],
            messages: [
              {
                id: admitted ? "new-answer" : "old-answer",
                role: "assistant",
                parts: [
                  {
                    type: "text",
                    text: admitted
                      ? "New Run is active"
                      : "Previous completed Run",
                  },
                ],
              },
            ],
          });
        return Response.json({ revision: 1, templates: [] });
      }),
    );
    const view = render(
      <DraftConversation
        component={AssistantConversation}
        remountOnFinish
        {...modelProps}
        assistantName="Test Assistant"
        threadId="thread-1"
        revision={1}
        readOnly={false}
        initialMessages={[]}
        onConversationChanged={vi.fn()}
        onStartBranch={vi.fn()}
      />,
    );
    try {
      await screen.findByText("Previous completed Run");
      await userEvent.type(
        screen.getByRole("textbox", { name: "Send message" }),
        "Next intentional turn",
      );
      await userEvent.click(
        screen.getByRole("button", { name: "Send message" }),
      );
      await screen.findByText(streamedText("New Run is active"));
      const composer = screen.getByRole("textbox", { name: "Send message" });
      expect(composer).toHaveValue("");
      await userEvent.type(composer, "Keep the next unsent draft");
      await userEvent.click(
        screen.getByRole("button", { name: "Request stop" }),
      );
      await waitFor(() => expect(stopped).toEqual(["new-run"]));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "did not accept a stop request",
      );
      expect(
        screen.queryByText("Stop requested · awaiting confirmation"),
      ).not.toBeInTheDocument();
      completed = true;
      await act(async () => {
        stream.controller?.enqueue(
          new TextEncoder().encode(
            'data: {"type":"text-end","id":"text"}\n\ndata: {"type":"finish"}\n\ndata: [DONE]\n\n',
          ),
        );
        stream.controller?.close();
        stream.controller = undefined;
      });
      await screen.findByRole("button", { name: "Send message" });
      expect(screen.getByRole("textbox", { name: "Send message" })).toHaveValue(
        "Keep the next unsent draft",
      );
    } finally {
      stream.controller?.close();
      view.unmount();
    }
  });

  it("stops another tab's pending Run restored by polling after this tab completed its own turn", async () => {
    const { AssistantConversation } = await vi.importActual<
      typeof AssistantConversationModule
    >("@/components/dashboard/chat/AssistantConversation");
    const intervals = vi.spyOn(globalThis, "setInterval");
    let admitted = false;
    let remotePending = false;
    let stopRequested = false;
    let acknowledged = false;
    const stopped: string[] = [];
    const submissions: string[] = [];
    const requests = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/turns") && init?.method === "POST") {
          admitted = true;
          submissions.push(String(init.body));
          const frames = [
            { type: "start", messageId: "answer-A" },
            { type: "text-start", id: "text" },
            { type: "text-delta", id: "text", delta: "Local A completed" },
            { type: "text-end", id: "text" },
            { type: "finish", finishReason: "stop" },
          ];
          return new Response(
            `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
            {
              headers: {
                "content-type": "text/event-stream",
                "x-vercel-ai-ui-message-stream": "v1",
                "X-Chat-Run-Id": "run-A",
                "X-Chat-Cursor": "5",
              },
            },
          );
        }
        if (url.endsWith("/turns") && init?.method === "DELETE") {
          stopped.push(JSON.parse(String(init.body)).turnId);
          stopRequested = true;
          return Response.json({ stopRequested: true, turnId: stopped.at(-1) });
        }
        if (url.includes("state=1")) {
          if (!admitted) return new Response(null, { status: 204 });
          return Response.json({
            runId: remotePending ? "run-B" : "run-A",
            cursor: remotePending ? 8 : 5,
            status: acknowledged
              ? "cancelled"
              : remotePending
                ? "pending"
                : "completed",
            phase: acknowledged
              ? "cancelled"
              : remotePending
                ? "generating"
                : "completed",
            stopRequested,
            confirmations: [],
            messages: [
              {
                id: remotePending ? "user-B" : "user-A",
                role: "user",
                parts: [
                  {
                    type: "text",
                    text: remotePending
                      ? "Another tab's intentional request"
                      : "This tab's intentional request",
                  },
                ],
              },
              {
                id: remotePending ? "answer-B" : "answer-A",
                role: "assistant",
                parts: [
                  {
                    type: "text",
                    text: remotePending
                      ? "Other tab B is generating"
                      : "Local A completed",
                  },
                ],
              },
            ],
          });
        }
        if (url.endsWith("/templates"))
          return Response.json({ revision: 1, templates: [] });
        throw new Error(`Unexpected cross-tab lifecycle request: ${url}`);
      },
    );
    vi.stubGlobal("fetch", requests);
    const view = render(
      <DraftConversation
        component={AssistantConversation}
        {...modelProps}
        assistantName="Test Assistant"
        threadId="thread-1"
        revision={1}
        readOnly={false}
        initialMessages={[]}
        onConversationChanged={vi.fn()}
        onStartBranch={vi.fn()}
      />,
    );
    try {
      const send = screen.getByRole("button", { name: "Send message" });
      await waitFor(() =>
        expect(
          screen.getByRole("textbox", { name: "Send message" }),
        ).toBeEnabled(),
      );
      await userEvent.type(
        screen.getByRole("textbox", { name: "Send message" }),
        "This tab's intentional request",
      );
      await userEvent.click(send);
      await screen.findByText("Local A completed");
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Request stop" }),
        ).not.toBeInTheDocument(),
      );
      remotePending = true;
      const poll = intervals.mock.calls.find(
        ([, delay]) => delay === 2000,
      )?.[0];
      if (typeof poll !== "function")
        throw new Error("Assistant snapshot polling was not registered");
      await act(async () => {
        poll();
      });
      await screen.findByText(streamedText("Other tab B is generating"));
      await userEvent.click(
        screen.getByRole("button", { name: "Request stop" }),
      );
      await waitFor(() => expect(stopped).toEqual(["run-B"]));
      expect(
        await screen.findByText(/Stop requested · awaiting confirmation/),
      ).toBeInTheDocument();
      expect(screen.getAllByText("Local A completed")).toHaveLength(1);
      expect(
        screen.getAllByText(streamedText("Other tab B is generating")),
      ).toHaveLength(1);
      expect(submissions).toHaveLength(1);
      expect(
        requests.mock.calls.some(([url]) =>
          String(url).includes("afterSequence="),
        ),
      ).toBe(false);
      acknowledged = true;
      await act(async () => {
        poll();
      });
      await waitFor(() => {
        expect(
          screen.queryByText(/Stop requested · awaiting confirmation/),
        ).not.toBeInTheDocument();
        expect(
          screen.queryByRole("button", { name: "Request stop" }),
        ).not.toBeInTheDocument();
      });
    } finally {
      view.unmount();
      intervals.mockRestore();
    }
  });

  it("replaces a retried branch across tabs and rejects late polls, regressing cursors and revoked history", async () => {
    const { AssistantConversation } = await vi.importActual<
      typeof AssistantConversationModule
    >("@/components/dashboard/chat/AssistantConversation");
    const intervals = vi.spyOn(globalThis, "setInterval");
    const requests: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      if (String(input).includes("state=1")) {
        const { promise, resolve } = Promise.withResolvers<Response>();
        requests.push(resolve);
        return promise;
      }
      return Response.json({ revision: 1, templates: [] });
    });
    const answer = (id: string, text: string) => ({
      id,
      role: "assistant" as const,
      parts: [{ type: "text" as const, text }],
    });
    const original = answer("original", "Previous branch");
    const changed = answer("retry", "Regenerated answer");
    const next = answer("next", "Second turn");
    const state = (message: typeof next, cursor: number) =>
      Response.json({
        runId: message.id,
        cursor,
        status: "completed",
        phase: "completed",
        confirmations: [],
        stopRequested: false,
        messages: [message],
        history: message.id === "original" ? [original] : [changed, message],
      });
    const view = render(
      <DraftConversation
        component={AssistantConversation}
        {...modelProps}
        assistantName="Test Assistant"
        threadId="thread-1"
        revision={1}
        readOnly={false}
        initialMessages={[original]}
        onConversationChanged={vi.fn()}
        onStartBranch={vi.fn()}
      />,
    );
    try {
      const poll = intervals.mock.calls.find(
        ([, delay]) => delay === 2000,
      )?.[0];
      if (typeof poll !== "function") throw new Error("Missing Assistant poll");
      await act(async () => {
        poll();
        requests[1](state(next, 8));
      });
      await act(async () => {
        requests[0](state(original, 20));
      });
      await act(async () => {
        poll();
        requests[2](state(answer("next", "Partial"), 6));
      });
      expect(screen.queryByText("Previous branch")).not.toBeInTheDocument();
      expect(screen.queryByText("Partial")).not.toBeInTheDocument();
      expect(screen.getAllByText("Regenerated answer")).toHaveLength(1);
      expect(screen.getAllByText("Second turn")).toHaveLength(1);
      await act(async () => {
        poll();
        poll();
        requests[4](new Response(null, { status: 404 }));
      });
      await act(async () => {
        requests[3](state(next, 10));
      });
      expect(screen.queryByText("Regenerated answer")).not.toBeInTheDocument();
      expect(screen.queryByText("Second turn")).not.toBeInTheDocument();
    } finally {
      view.unmount();
      intervals.mockRestore();
    }
  });

  it("reconciles one canonical turn without duplicating optimistic users or streamed assistant IDs", async () => {
    const { reconcileAssistantMessages } = await vi.importActual<
      typeof AssistantConversationModule
    >("@/components/dashboard/chat/AssistantConversation");
    const messages: Parameters<typeof reconcileAssistantMessages>[0] = [
      {
        id: "history",
        role: "user",
        parts: [{ type: "text", text: "Earlier turn" }],
      },
      {
        id: "client-user",
        role: "user",
        parts: [{ type: "text", text: "Raw template args" }],
      },
      {
        id: "server-assistant",
        role: "assistant",
        parts: [{ type: "text", text: "Before" }],
      },
      {
        id: "server-assistant",
        role: "assistant",
        parts: [{ type: "text", text: "Before disconnect." }],
      },
    ];
    const saved: Parameters<typeof reconcileAssistantMessages>[1] = [
      {
        id: "server-user",
        role: "user",
        parts: [{ type: "text", text: "Expanded server prompt" }],
      },
      {
        id: "server-assistant",
        role: "assistant",
        parts: [{ type: "text", text: "Before" }],
      },
    ];
    const visible = reconcileAssistantMessages(
      messages,
      saved,
      "client-user",
      true,
    );
    expect(visible.map((message) => message.id)).toEqual([
      "history",
      "server-user",
      "server-assistant",
    ]);
    expect(visible[1].parts).toEqual([
      { type: "text", text: "Expanded server prompt" },
    ]);
    expect(visible[2].parts).toEqual([
      { type: "text", text: "Before disconnect." },
    ]);
    expect(
      reconcileAssistantMessages(visible, saved, "client-user", true),
    ).toEqual(visible);
    expect(
      reconcileAssistantMessages(visible, saved, "client-user")[2].parts,
    ).toEqual(saved[1].parts);
  });

  it("never presents an empty thread as disconnected while restoring or after a no-run response", async () => {
    const { AssistantConversation } = await vi.importActual<
      typeof AssistantConversationModule
    >("@/components/dashboard/chat/AssistantConversation");
    const deferred: { resolve?: (response: Response) => void } = {};
    const stateResponse = new Promise<Response>((resolve) => {
      deferred.resolve = resolve;
    });
    const requests = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("state=1")
        ? stateResponse
        : Response.json({ revision: 1, templates: [] }),
    );
    vi.stubGlobal("fetch", requests);
    render(
      <DraftConversation
        component={AssistantConversation}
        {...modelProps}
        assistantName="Test Assistant"
        threadId="thread-empty"
        revision={1}
        readOnly={false}
        initialMessages={[]}
        onConversationChanged={vi.fn()}
        onStartBranch={vi.fn()}
      />,
    );
    expect(screen.queryByText(/Disconnected/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Reconnect/ }),
    ).not.toBeInTheDocument();
    deferred.resolve?.(new Response(null, { status: 204 }));
    await userEvent.type(
      screen.getByRole("textbox", { name: "Send message" }),
      "A new intentional turn",
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Send message" }),
      ).toBeEnabled(),
    );
    expect(screen.queryByText(/Disconnected/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Reconnect/ }),
    ).not.toBeInTheDocument();
    expect(
      requests.mock.calls.every(([url]) => !String(url).endsWith("/turns")),
    ).toBe(true);
  });

  it("offers reconnection only after a saved pending run loses its subscription", async () => {
    const { AssistantConversation } = await vi.importActual<
      typeof AssistantConversationModule
    >("@/components/dashboard/chat/AssistantConversation");
    const requests = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("state=1"))
        return Response.json({
          runId: "run-pending",
          cursor: 7,
          status: "pending",
          phase: "running",
          stopRequested: false,
          messages: [],
          confirmations: [],
        });
      if (url.includes("/turns/stream?"))
        throw new Error("Subscription disconnected");
      return Response.json({ revision: 1, templates: [] });
    });
    vi.stubGlobal("fetch", requests);
    render(
      <DraftConversation
        component={AssistantConversation}
        {...modelProps}
        assistantName="Test Assistant"
        threadId="thread-pending"
        revision={1}
        readOnly={false}
        initialMessages={[]}
        onConversationChanged={vi.fn()}
        onStartBranch={vi.fn()}
      />,
    );
    expect(
      await screen.findByRole("button", { name: /Reconnect/ }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Disconnected/)).toBeInTheDocument();
    expect(requests).toHaveBeenCalledWith(
      "/api/v1/chat/threads/thread-pending/turns/stream?runId=run-pending&afterSequence=7",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(
      requests.mock.calls.every(([url]) => !String(url).endsWith("/turns")),
    ).toBe(true);
  });

  it("restores unknown tool outcomes and readable text without submitting execution", async () => {
    const { AssistantConversation } = await vi.importActual<
      typeof AssistantConversationModule
    >("@/components/dashboard/chat/AssistantConversation");
    const requests = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("state=1")
        ? Response.json({
            runId: "run-1",
            cursor: 9,
            status: "failed",
            phase: "execution_unknown",
            stopRequested: false,
            messages: [
              {
                id: "answer",
                role: "assistant",
                parts: [
                  {
                    type: "data-prompt-template",
                    data: { unrecognized: true },
                  },
                  { type: "text", text: "Saved readable answer" },
                ],
              },
            ],
            confirmations: [
              {
                id: "confirm-1",
                toolName: "remote_write",
                input: { value: 1 },
                status: "execution_unknown",
              },
              {
                id: "confirmed-success",
                toolName: "remote_lookup",
                input: { query: "saved" },
                status: "succeeded",
                result: {
                  content: [
                    {
                      type: "text",
                      text: "Durably committed result before output publication",
                    },
                  ],
                },
              },
            ],
          })
        : Response.json({ revision: 1, templates: [] }),
    );
    vi.stubGlobal("fetch", requests);
    render(
      <DraftConversation
        component={AssistantConversation}
        {...modelProps}
        assistantName="Test Assistant"
        threadId="thread-1"
        revision={2}
        readOnly={false}
        initialMessages={[]}
        onConversationChanged={vi.fn()}
        onStartBranch={vi.fn()}
      />,
    );
    expect(
      await screen.findByText("Saved readable answer"),
    ).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Outcome unknown");
    await userEvent.click(
      screen.getByRole("button", { name: /remote_lookup/ }),
    );
    expect(
      screen.getByText(/Durably committed result before output publication/),
    ).toBeInTheDocument();
    expect(screen.getByText("Output")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Approve this tool call" }),
    ).not.toBeInTheDocument();
    expect(
      requests.mock.calls.every(([url]) => !String(url).endsWith("/turns")),
    ).toBe(true);
  });

  it.each(["ambiguous transport failure", "runtime_not_ready"])(
    "reuses the exact admitted request and key after %s",
    async (failure) => {
      const { AssistantConversation } = await vi.importActual<
        typeof AssistantConversationModule
      >("@/components/dashboard/chat/AssistantConversation");
      const bodies: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          if (String(input).endsWith("/turns") && init?.method === "POST") {
            bodies.push(String(init.body));
            return failure === "runtime_not_ready"
              ? Response.json(
                  { code: "runtime_not_ready", error: "Service is starting." },
                  { status: 503, headers: { "Retry-After": "5" } },
                )
              : new Response("Transport unavailable", { status: 503 });
          }
          if (String(input).includes("state=1"))
            return new Response(null, { status: 204 });
          return Response.json({ revision: 1, templates: [] });
        }),
      );
      render(
        <DraftConversation
          component={AssistantConversation}
          {...modelProps}
          assistantName="Test Assistant"
          threadId="thread-1"
          revision={1}
          readOnly={false}
          initialMessages={[]}
          onConversationChanged={vi.fn()}
          onStartBranch={vi.fn()}
        />,
      );
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Send message" }),
        ).toBeDisabled(),
      );
      await userEvent.type(
        screen.getByRole("textbox", { name: "Send message" }),
        "Only one intentional turn",
      );
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Send message" }),
        ).toBeEnabled(),
      );
      await userEvent.click(
        screen.getByRole("button", { name: "Send message" }),
      );
      const retryButton = await screen.findByRole("button", {
        name: "Retry the same submission",
      });
      if (failure === "runtime_not_ready") {
        expect(screen.getByRole("alert")).toHaveTextContent(
          "platform runtime owner",
        );
        expect(screen.getByRole("alert")).toHaveTextContent(
          "No new turn was started",
        );
        expect(
          screen.queryByRole("button", { name: /Reconnect/ }),
        ).not.toBeInTheDocument();
      }
      expect(bodies).toHaveLength(1);
      await userEvent.click(retryButton);
      await waitFor(() => expect(bodies).toHaveLength(2));
      expect(bodies[1]).toBe(bodies[0]);
      expect(JSON.parse(bodies[0]).idempotencyKey).toEqual(expect.any(String));
    },
  );
});
