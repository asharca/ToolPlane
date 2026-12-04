"use client";

import { useTranslations } from "next-intl";
import { TodoList, type TodoItem } from "@/components/agents/todo-list";
import type { TodoBlockItem } from "@/lib/conversation/content-blocks";
import { useAgentUiLabels } from "./agent-ui-labels";
import {
  SubagentSourceLabel,
  subagentSourceKey,
} from "./agents/SubagentActivity";

function itemStatus(todo: TodoBlockItem): TodoItem["status"] {
  if (todo.status === "in_progress") return "in-progress";
  if (todo.status === "abandoned") return "cancelled";
  return todo.status === "completed" || (!todo.status && todo.done)
    ? "completed"
    : "pending";
}

/**
 * One checklist per agent and phase. The icon carries each status, so a row
 * adds text only for what it cannot show: a block and its reason. A finished
 * checklist folds to its header.
 */
export function ConversationTodoLists({
  todos,
}: {
  todos: readonly TodoBlockItem[];
}) {
  const t = useTranslations("console.work.nativeUi");
  const agentUi = useAgentUiLabels();
  const groups = new Map<
    string,
    { phase: string; source: TodoBlockItem["source"]; items: TodoItem[] }
  >();
  for (const todo of todos) {
    const phase = todo.phase ?? "";
    const key = JSON.stringify([subagentSourceKey(todo.source), phase]);
    let group = groups.get(key);
    if (!group) {
      group = { phase, source: todo.source, items: [] };
      groups.set(key, group);
    }
    group.items.push({
      id: String(todo.id),
      title: <span title={todo.text}>{todo.text}</span>,
      status: itemStatus(todo),
      detail: todo.blocker ? (
        <span className="whitespace-pre-wrap break-words text-amber-700 dark:text-amber-400">
          {t("blocker", { reason: todo.blocker })}
        </span>
      ) : todo.status === "blocked" ? (
        t("todoStatus.blocked")
      ) : undefined,
    });
  }
  return [...groups].map(([key, { phase, source, items }]) => (
    <TodoList
      key={key}
      defaultOpen={!items.every((item) => item.status === "completed")}
      labels={agentUi.todoList}
      title={
        source ? (
          <>
            <SubagentSourceLabel source={source} /> · {phase || t("todos")}
          </>
        ) : (
          phase || t("todos")
        )
      }
      items={items}
    />
  ));
}
