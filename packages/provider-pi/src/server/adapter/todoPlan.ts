import type { OrchestrationV2PlanStep } from "@prismux/core-contracts";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { piRecordField as recordField, piRecordString as recordString } from "../rpc.js";
import { decodePiJson } from "./limits.js";
import { contentText } from "./toolOutput.js";

const PI_TODO_TOOL_NAMES = new Set([
  "todo",
  "todos",
  "todowrite",
  "todo_write",
  "update_plan",
  "updateplan",
  "update_steps",
  "updatesteps",
  "write_todos",
  "writetodos",
]);

function normalizePiTodoToolName(raw: string): string {
  const tail =
    raw
      .trim()
      .split(/(?:__|[./:])/u)
      .at(-1) ?? raw;
  return tail
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/gu, "_");
}

function normalizePiPlanStepStatus(
  raw: unknown,
): "pending" | "running" | "completed" | "cancelled" {
  if (typeof raw !== "string") return "pending";
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/gu, "_");
  switch (normalized) {
    case "completed":
    case "complete":
    case "done":
    case "finished":
    case "success":
    case "succeeded":
      return "completed";
    case "running":
    case "in_progress":
    case "inprogress":
    case "active":
    case "working":
    case "started":
      return "running";
    case "cancelled":
    case "canceled":
    case "skipped":
    case "omitted":
      return "cancelled";
    default:
      return "pending";
  }
}

function parsePiTodoStep(entry: unknown, index: number): OrchestrationV2PlanStep | undefined {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed) return undefined;
    const checkbox = /^(?:[-*+]\s+)?\[([ xX~/-])\]\s+(.+)$/u.exec(trimmed);
    if (checkbox) {
      const marker = checkbox[1]?.toLowerCase() ?? " ";
      const text = checkbox[2]?.trim() ?? "";
      if (!text || marker === "-") return undefined;
      return {
        id: `pi-step-${index + 1}`,
        text,
        status:
          marker === "x" ? "completed" : marker === "/" || marker === "~" ? "running" : "pending",
      };
    }
    return { id: `pi-step-${index + 1}`, text: trimmed, status: "pending" };
  }
  if (!Predicate.isObject(entry)) return undefined;
  const text =
    recordString(entry, "title") ??
    recordString(entry, "content") ??
    recordString(entry, "step") ??
    recordString(entry, "text") ??
    recordString(entry, "task") ??
    recordString(entry, "description") ??
    recordString(entry, "subject") ??
    recordString(entry, "label") ??
    recordString(entry, "activeForm");
  if (text === undefined || text.trim().length === 0) return undefined;
  const rawStatus =
    recordString(entry, "status") ??
    recordString(entry, "state") ??
    (recordField(entry, "completed") === true || recordField(entry, "done") === true
      ? "completed"
      : "pending");
  const status = normalizePiPlanStepStatus(rawStatus);
  if (status === "cancelled") return undefined;
  const rawId = recordString(entry, "id")?.trim();
  return {
    id: rawId && rawId.length > 0 ? rawId : `pi-step-${index + 1}`,
    text: text.trim(),
    status,
  };
}

function extractPiTodoContainer(container: unknown):
  | {
      readonly items: ReadonlyArray<unknown>;
      readonly explanation?: string;
    }
  | undefined {
  if (Array.isArray(container)) {
    return container.length > 0 ? { items: container } : undefined;
  }
  if (typeof container === "string") {
    const trimmed = container.trim();
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      const parsed = Option.getOrUndefined(decodePiJson(trimmed));
      if (parsed !== undefined) return extractPiTodoContainer(parsed);
    }
    return undefined;
  }
  if (!Predicate.isObject(container)) return undefined;
  const explanation =
    recordString(container, "explanation")?.trim() ||
    recordString(container, "summary")?.trim() ||
    recordString(container, "note")?.trim() ||
    undefined;
  for (const key of ["todos", "steps", "plan", "items", "tasks", "entries"] as const) {
    const field = recordField(container, key);
    if (Array.isArray(field) && field.length > 0) {
      return explanation ? { items: field, explanation } : { items: field };
    }
    if (typeof field === "string") {
      const nested = extractPiTodoContainer(field);
      if (nested) {
        return explanation && !nested.explanation ? { ...nested, explanation } : nested;
      }
    }
  }
  return undefined;
}

/**
 * Extracts normalized `todo_list` steps from Pi todo/plan tool invocations
 * (`todo`, `TodoWrite`, `todowrite`, `update_plan`, `update_steps`, `write_todos`).
 */
export function extractPiTodoPlan(
  toolName: string,
  args: unknown,
  resultRecord?: unknown,
):
  | { readonly steps: ReadonlyArray<OrchestrationV2PlanStep>; readonly explanation?: string }
  | undefined {
  if (!PI_TODO_TOOL_NAMES.has(normalizePiTodoToolName(toolName))) {
    return undefined;
  }
  const extracted =
    extractPiTodoContainer(args) ??
    extractPiTodoContainer(recordField(resultRecord, "structuredContent")) ??
    extractPiTodoContainer(recordField(resultRecord, "details")) ??
    extractPiTodoContainer(contentText(recordField(resultRecord, "content")));
  if (!extracted) return undefined;
  const steps = extracted.items.flatMap((entry, index) => {
    const parsed = parsePiTodoStep(entry, index);
    return parsed ? [parsed] : [];
  });
  if (steps.length === 0) return undefined;
  return extracted.explanation === undefined
    ? { steps }
    : { steps, explanation: extracted.explanation };
}
