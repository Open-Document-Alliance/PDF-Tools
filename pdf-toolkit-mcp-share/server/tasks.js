// MCP Tasks (`io.modelcontextprotocol/tasks`, revision 2026-07-28) for the
// tools whose work can run long: the server alone decides when a call becomes
// a task. A task-eligible call first runs for a short grace period; if it has
// finished, its result is returned directly as before, and only a call still
// running is handed back as a task the client polls with tasks/get.
//
// Clients that do not declare the extension on a request never get a task.
// Cancellation is cooperative: tasks/cancel aborts the task's signal, and the
// tools check it at their last point before anything is written. A cancel that
// arrives after that point cannot unwrite the outputs, so such a task reports
// `completed` with its real result rather than claiming it was cancelled.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const TASK_RETENTION_MS = 60 * 60_000;
const TERMINAL = new Set(["completed", "failed", "cancelled"]);

const taskContext = new AsyncLocalStorage();

export class TaskCancelledError extends Error {
  constructor() {
    super("The task was cancelled before anything was written.");
    this.name = "TaskCancelledError";
    this.code = "TASK_CANCELLED";
  }
}

// Called by long-running tools at their last point before writing. Outside a
// task it does nothing.
export function taskCheckpoint() {
  const current = taskContext.getStore();
  if (current?.signal.aborted) throw new TaskCancelledError();
}

// True once the current task was asked to stop. Lets a tool whose finished
// steps are kept on purpose (resumable OCR checkpoints) stop between steps.
export function taskCancelRequested() {
  return taskContext.getStore()?.signal.aborted === true;
}

// Lets a long-running tool say what it is doing. Outside a task it does nothing.
export function reportTaskStatus(message) {
  taskContext.getStore()?.setStatus(message);
}

export function taskParams(kind) {
  return { "~standard": {
    version: 1, vendor: "pdf-tools",
    validate(value) {
      const valid = value && typeof value === "object" && !Array.isArray(value)
        && typeof value.taskId === "string" && value.taskId.length > 0 && value.taskId.length <= 128
        && (kind !== "update" || (value.inputResponses && typeof value.inputResponses === "object"));
      return valid ? { value } : { issues: [{ message: "taskId must be a string" }] };
    },
  } };
}

function unknownTask() {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");
}

export function createTaskStore({
  now = Date.now,
  retentionMs = TASK_RETENTION_MS,
  promoteAfterMs = 1500,
  pollIntervalMs = 1000,
  maxTasks = 64,
} = {}) {
  const tasks = new Map();

  function iso(time) { return new Date(time).toISOString(); }

  function prune() {
    const time = now();
    for (const [id, task] of tasks) {
      if (TERMINAL.has(task.status) && time - task.finishedAt > retentionMs) tasks.delete(id);
    }
  }

  function view(task) {
    // ttlMs counts from creation: open while the work runs, then the time
    // already spent plus the retention period once it has a result.
    return {
      taskId: task.id,
      status: task.status,
      ...(task.statusMessage ? { statusMessage: task.statusMessage } : {}),
      createdAt: iso(task.createdAt),
      lastUpdatedAt: iso(task.updatedAt),
      ttlMs: TERMINAL.has(task.status) ? task.finishedAt - task.createdAt + retentionMs : null,
      ...(TERMINAL.has(task.status) ? {} : { pollIntervalMs }),
    };
  }

  function touch(task, changes) {
    Object.assign(task, changes, { updatedAt: now() });
  }

  return {
    size() { prune(); return tasks.size; },

    // Runs `work()` and returns { result } when it finishes within the grace
    // period (or when no task slot is free), otherwise { task } for the client.
    async run(label, work) {
      prune();
      if (tasks.size >= maxTasks) return { result: await work() };
      const controller = new AbortController();
      const task = {
        id: `task-${randomBytes(16).toString("hex")}`,
        status: "working",
        statusMessage: `Running ${label}.`,
        createdAt: now(),
        updatedAt: now(),
        controller,
        cancelRequested: false,
        label,
      };
      tasks.set(task.id, task);
      const context = {
        signal: controller.signal,
        setStatus: message => {
          if (!TERMINAL.has(task.status) && typeof message === "string") touch(task, { statusMessage: message.slice(0, 500) });
        },
      };
      const settled = taskContext.run(context, async () => work()).then(
        result => {
          touch(task, { status: "completed", result, finishedAt: now(),
            statusMessage: task.cancelRequested ? "The cancel arrived after work was saved; the result says what was written." : "Done." });
        },
        error => {
          task.thrown = error;
          if (error instanceof TaskCancelledError || (task.cancelRequested && controller.signal.aborted && error?.name === "AbortError")) {
            touch(task, { status: "cancelled", finishedAt: now(), statusMessage: "Cancelled before anything was written." });
          } else {
            touch(task, {
              status: "failed",
              finishedAt: now(),
              error: { code: ProtocolErrorCode.InternalError, message: "The task failed inside PDF Tools." },
              statusMessage: "Failed inside PDF Tools.",
            });
          }
        },
      );
      let timer;
      const promoted = await Promise.race([
        settled.then(() => false),
        new Promise(resolve => { timer = setTimeout(() => resolve(true), promoteAfterMs); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
      if (!promoted && task.status === "completed") {
        tasks.delete(task.id);
        return { result: task.result };
      }
      if (!promoted && task.status === "failed") {
        tasks.delete(task.id);
        throw task.thrown;
      }
      return { task: { resultType: "task", ...view(task) } };
    },

    get(taskId) {
      prune();
      const task = tasks.get(taskId);
      if (!task) throw unknownTask();
      return {
        ...view(task),
        ...(task.status === "completed" ? { toolName: task.label, result: task.result } : {}),
        ...(task.status === "failed" ? { error: task.error } : {}),
      };
    },

    cancel(taskId) {
      prune();
      const task = tasks.get(taskId);
      if (!task) throw unknownTask();
      if (!TERMINAL.has(task.status) && !task.cancelRequested) {
        task.cancelRequested = true;
        touch(task, { statusMessage: "Cancelling: stopping before anything is written." });
        task.controller.abort();
      }
      return {};
    },

    // No PDF Tools task asks for input, so there is never an outstanding key:
    // the spec says to ignore such responses and acknowledge.
    update(taskId) {
      prune();
      if (!tasks.has(taskId)) throw unknownTask();
      return {};
    },
  };
}
