import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";

const VALID_TODO_STATUSES = new Set([
  "pending",
  "in_progress",
  "completed",
  "abandoned",
  "blocked",
]);

export function officialTodoPath(sdkEntry) {
  return realpathSync(
    join(dirname(sdkEntry), "../examples/extensions/todo.ts"),
  );
}

function normalizeTodoRecord(todo) {
  if (
    todo === null ||
    typeof todo !== "object" ||
    typeof todo.id !== "number" ||
    !Number.isInteger(todo.id) ||
    typeof todo.text !== "string" ||
    typeof todo.done !== "boolean"
  ) {
    return null;
  }
  const status =
    typeof todo.status === "string" && VALID_TODO_STATUSES.has(todo.status)
      ? todo.status
      : undefined;
  const phase =
    typeof todo.phase === "string" && todo.phase.trim()
      ? todo.phase.trim()
      : undefined;
  const blocker =
    typeof todo.blocker === "string" && todo.blocker.trim()
      ? todo.blocker.trim()
      : undefined;
  return {
    id: todo.id,
    text: todo.text,
    done: todo.done,
    ...(status !== undefined ? { status } : {}),
    ...(phase !== undefined ? { phase } : {}),
    ...(blocker !== undefined ? { blocker } : {}),
  };
}

// Read-only projection of native session todo state. SessionManager's current
// branch is the single source of truth across restarts and tree navigation.
export function nativeTodos(sessionManager) {
  return todoSnapshot(sessionManager.getBranch().findLast(isTodoResult));
}

export function isTodoResult(entry) {
  return (
    entry.type === "message" &&
    entry.message.role === "toolResult" &&
    entry.message.toolName === "todo"
  );
}

export function todoSnapshot(entry) {
  const candidate = entry?.message.details?.todos;
  // Third-party todo tools remain native, but their unrelated details schemas
  // are not an invitation to invent a conversion or reject tool execution.
  if (!Array.isArray(candidate)) return [];
  const normalized = candidate.map(normalizeTodoRecord);
  return normalized.every((item) => item !== null) ? normalized : [];
}

function formatTodoMarker(todo) {
  if (todo.status === "in_progress") return "[~]";
  if (todo.status === "abandoned") return "[-]";
  if (todo.status === "blocked") return "[!]";
  return todo.done || todo.status === "completed" ? "[x]" : "[ ]";
}

function formatTodoLines(todos) {
  return todos.length
    ? todos
        .map(
          (todo) =>
            `${formatTodoMarker(todo)} #${todo.id}: ${todo.text}${todo.blocker ? ` (blocked: ${todo.blocker})` : ""}`,
        )
        .join("\n")
    : "No todos";
}

const TODO_PARAMETERS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    action: {
      type: "string",
      enum: ["plan", "update", "list", "add", "toggle", "clear"],
      description:
        "plan: set or replace the full ordered step checklist (mark current step in_progress); update: update one or more step statuses as work progresses; list/add/toggle/clear: inspect or adjust individual items.",
    },
    todos: {
      type: "array",
      description:
        "Full ordered checklist for action='plan' (3-8 concise imperative steps).",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "integer" },
          text: { type: "string", description: "Short imperative step title" },
          status: {
            type: "string",
            enum: [
              "pending",
              "in_progress",
              "completed",
              "abandoned",
              "blocked",
            ],
          },
          phase: { type: "string" },
          blocker: { type: "string" },
        },
        required: ["text"],
      },
    },
    updates: {
      type: "array",
      description:
        "Batch status transitions for action='update' (e.g. mark finished step 'completed' and next step 'in_progress' in one call).",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "integer" },
          status: {
            type: "string",
            enum: [
              "pending",
              "in_progress",
              "completed",
              "abandoned",
              "blocked",
            ],
          },
          text: { type: "string" },
          phase: { type: "string" },
          blocker: { type: "string" },
        },
        required: ["id"],
      },
    },
    id: {
      type: "integer",
      description: "Todo ID (for toggle or single-item update)",
    },
    text: {
      type: "string",
      description: "Todo text (for add or single-item update)",
    },
    status: {
      type: "string",
      enum: ["pending", "in_progress", "completed", "abandoned", "blocked"],
      description: "Step status (for add or single-item update)",
    },
    phase: { type: "string" },
    blocker: { type: "string" },
  },
  required: ["action"],
};

function installEnhancedTodoTool(official) {
  const registered = official.tools.get("todo");
  if (!registered?.definition) return;
  let todos = [];
  let nextId = 1;
  const cloneTodos = () => todos.map((todo) => ({ ...todo }));
  const reconstruct = (_event, ctx) => {
    const branchTodos = nativeTodos(ctx.sessionManager);
    todos = branchTodos.map((todo) => ({ ...todo }));
    nextId = todos.reduce((max, todo) => Math.max(max, todo.id), 0) + 1;
  };
  official.handlers.set("session_start", [reconstruct]);
  official.handlers.set("session_tree", [reconstruct]);
  registered.definition = {
    ...registered.definition,
    name: "todo",
    label: "Todo",
    description:
      "Manage the live step checklist for multi-step tasks. Use action='plan' upfront to declare ordered steps (first step 'in_progress', others 'pending'), then action='update' with updates=[{id,status}] as you finish each step and start the next.",
    parameters: TODO_PARAMETERS_SCHEMA,
    async execute(_toolCallId, params) {
      const action = params?.action;
      if (action === "list") {
        return {
          content: [{ type: "text", text: formatTodoLines(todos) }],
          details: { action: "list", todos: cloneTodos(), nextId },
        };
      }
      if (action === "plan") {
        if (!Array.isArray(params.todos) || params.todos.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "Error: non-empty todos array required for plan",
              },
            ],
            details: {
              action: "plan",
              todos: cloneTodos(),
              nextId,
              error: "todos required",
            },
          };
        }
        let seq = 1;
        const usedIds = new Set();
        const planned = [];
        for (const item of params.todos) {
          const text = typeof item?.text === "string" ? item.text.trim() : "";
          if (!text) continue;
          let id =
            typeof item.id === "number" &&
            Number.isInteger(item.id) &&
            item.id > 0 &&
            !usedIds.has(item.id)
              ? item.id
              : seq;
          while (usedIds.has(id)) id++;
          usedIds.add(id);
          seq = Math.max(seq, id + 1);
          const status =
            typeof item.status === "string" &&
            VALID_TODO_STATUSES.has(item.status)
              ? item.status
              : "pending";
          const phase =
            typeof item.phase === "string" && item.phase.trim()
              ? item.phase.trim()
              : undefined;
          const blocker =
            typeof item.blocker === "string" && item.blocker.trim()
              ? item.blocker.trim()
              : undefined;
          planned.push({
            id,
            text,
            done: status === "completed",
            status,
            ...(phase !== undefined ? { phase } : {}),
            ...(blocker !== undefined ? { blocker } : {}),
          });
        }
        if (!planned.length) {
          return {
            content: [
              { type: "text", text: "Error: todo step text cannot be empty" },
            ],
            details: {
              action: "plan",
              todos: cloneTodos(),
              nextId,
              error: "empty step text",
            },
          };
        }
        todos = planned;
        nextId = seq;
        return {
          content: [{ type: "text", text: formatTodoLines(todos) }],
          details: { action: "plan", todos: cloneTodos(), nextId },
        };
      }
      if (action === "update") {
        const patches =
          Array.isArray(params.updates) && params.updates.length
            ? params.updates
            : typeof params.id === "number"
              ? [
                  {
                    id: params.id,
                    status: params.status,
                    text: params.text,
                    phase: params.phase,
                    blocker: params.blocker,
                  },
                ]
              : [];
        if (!patches.length) {
          return {
            content: [
              {
                type: "text",
                text: "Error: id or updates array required for update",
              },
            ],
            details: {
              action: "update",
              todos: cloneTodos(),
              nextId,
              error: "id or updates required",
            },
          };
        }
        const missing = patches.find(
          (patch) => !todos.some((todo) => todo.id === patch.id),
        );
        if (missing) {
          return {
            content: [{ type: "text", text: `Todo #${missing.id} not found` }],
            details: {
              action: "update",
              todos: cloneTodos(),
              nextId,
              error: `#${missing.id} not found`,
            },
          };
        }
        for (const patch of patches) {
          const target = todos.find((todo) => todo.id === patch.id);
          if (!target) continue;
          if (typeof patch.text === "string" && patch.text.trim()) {
            target.text = patch.text.trim();
          }
          if (
            typeof patch.status === "string" &&
            VALID_TODO_STATUSES.has(patch.status)
          ) {
            target.status = patch.status;
            target.done = patch.status === "completed";
            if (patch.status !== "blocked" && patch.blocker === undefined) {
              delete target.blocker;
            }
          }
          if (typeof patch.phase === "string") {
            if (patch.phase.trim()) target.phase = patch.phase.trim();
            else delete target.phase;
          }
          if (typeof patch.blocker === "string") {
            if (patch.blocker.trim()) target.blocker = patch.blocker.trim();
            else delete target.blocker;
          }
        }
        return {
          content: [{ type: "text", text: formatTodoLines(todos) }],
          details: { action: "update", todos: cloneTodos(), nextId },
        };
      }
      if (action === "add") {
        const text = typeof params.text === "string" ? params.text : "";
        if (!text) {
          return {
            content: [{ type: "text", text: "Error: text required for add" }],
            details: {
              action: "add",
              todos: cloneTodos(),
              nextId,
              error: "text required",
            },
          };
        }
        const status =
          typeof params.status === "string" &&
          VALID_TODO_STATUSES.has(params.status)
            ? params.status
            : undefined;
        const phase =
          typeof params.phase === "string" && params.phase.trim()
            ? params.phase.trim()
            : undefined;
        const blocker =
          typeof params.blocker === "string" && params.blocker.trim()
            ? params.blocker.trim()
            : undefined;
        const newTodo = {
          id: nextId++,
          text,
          done: status === "completed",
          ...(status !== undefined ? { status } : {}),
          ...(phase !== undefined ? { phase } : {}),
          ...(blocker !== undefined ? { blocker } : {}),
        };
        todos.push(newTodo);
        return {
          content: [
            {
              type: "text",
              text: `Added todo #${newTodo.id}: ${newTodo.text}`,
            },
          ],
          details: { action: "add", todos: cloneTodos(), nextId },
        };
      }
      if (action === "toggle") {
        if (params.id === undefined) {
          return {
            content: [{ type: "text", text: "Error: id required for toggle" }],
            details: {
              action: "toggle",
              todos: cloneTodos(),
              nextId,
              error: "id required",
            },
          };
        }
        const todo = todos.find((item) => item.id === params.id);
        if (!todo) {
          return {
            content: [{ type: "text", text: `Todo #${params.id} not found` }],
            details: {
              action: "toggle",
              todos: cloneTodos(),
              nextId,
              error: `#${params.id} not found`,
            },
          };
        }
        todo.done = !todo.done;
        if ("status" in todo) {
          todo.status = todo.done ? "completed" : "pending";
        }
        return {
          content: [
            {
              type: "text",
              text: `Todo #${todo.id} ${todo.done ? "completed" : "uncompleted"}`,
            },
          ],
          details: { action: "toggle", todos: cloneTodos(), nextId },
        };
      }
      if (action === "clear") {
        const count = todos.length;
        todos = [];
        nextId = 1;
        return {
          content: [{ type: "text", text: `Cleared ${count} todos` }],
          details: { action: "clear", todos: [], nextId: 1 },
        };
      }
      return {
        content: [{ type: "text", text: `Unknown action: ${action}` }],
        details: {
          action: "list",
          todos: cloneTodos(),
          nextId,
          error: `unknown action: ${action}`,
        },
      };
    },
  };
}

export function configureNativeTodo(base, path) {
  const official = base.extensions.find(
    (extension) => extension.resolvedPath === path,
  );
  const packageTodo = base.extensions.find(
    (extension) =>
      extension.resolvedPath !== path && extension.tools.has("todo"),
  );
  if (packageTodo) {
    base.extensions = base.extensions.filter(
      (extension) => extension.resolvedPath !== path,
    );
    // DefaultResourceLoader diagnoses collisions before extensionsOverride. Its
    // diagnostic for this deliberately removed fallback is no longer applicable;
    // retain every package collision and all actual module-loading errors.
    if (official)
      base.errors = base.errors.filter(
        (issue) =>
          issue.path !== official.path ||
          issue.error !== `Tool "todo" conflicts with ${packageTodo.path}`,
      );
    return base;
  }
  if (official) {
    installEnhancedTodoTool(official);
  }
  const command = official?.commands.get("todos");
  if (command) {
    const interactiveHandler = command.handler;
    command.handler = async (args, ctx) => {
      if (ctx.mode !== "rpc") return interactiveHandler(args, ctx);
      const todos = nativeTodos(ctx.sessionManager);
      ctx.ui.notify(formatTodoLines(todos), "info");
    };
  }
  return base;
}
