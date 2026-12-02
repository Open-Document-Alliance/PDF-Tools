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
  // statusMessage: what the cancelled task's status says, when there is more
  // to report than "nothing was written" (folders it could not remove).
  constructor(statusMessage = undefined) {
    super("The task was cancelled before anything was written.");
    this.name = "TaskCancelledError";
    this.code = "TASK_CANCELLED";
    if (typeof statusMessage === "string") this.statusMessage = statusMessage.slice(0, 500);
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

// The current task's abort signal, or null outside a task.
export function currentTaskSignal() {
  return taskContext.getStore()?.signal ?? null;
}

// Lets a long-running tool say what it is doing. Outside a task it does nothing.
export function reportTaskStatus(message) {
  taskContext.getStore()?.setStatus(message);
}

// Lets a tool that stopped early at a cancel, keeping work it saved on
// purpose (resumable OCR), say so in place of the generic late-cancel status.
export function reportCancelOutcome(message) {
  taskContext.getStore()?.setCancelOutcome(message);
}

// The current task's id, or null outside a task (including a call that runs
// synchronously because the background slot is taken).
export function currentTaskId() {
  return taskContext.getStore()?.id ?? null;
}

// PDF_TOOLS_TASK_PROMOTE_AFTER_MS, clamped to 0-10 s. Unset, empty or not a
// number gives the default, so a typo never promotes every call.
export function taskPromoteAfterMs(value) {
  const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(parsed) ? Math.min(10_000, Math.max(0, parsed)) : 1500;
}

export function taskParams() {
  return { "~standard": {
    version: 1, vendor: "pdf-tools",
    validate(value) {
      const valid = value && typeof value === "object" && !Array.isArray(value)
        && typeof value.taskId === "string" && value.taskId.length > 0 && value.taskId.length <= 128;
      // tasks/update's inputResponses are lifted out of params by the SDK, and
      // no PDF Tools task asks for input, so only the id is checked here.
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
  maxWorking = 1,
  maxStored = 256,
} = {}) {
  const tasks = new Map();

  function iso(time) { return new Date(time).toISOString(); }

  function prune() {
    const time = now();
    for (const [id, task] of tasks) {
      if (TERMINAL.has(task.status) && time - task.finishedAt > retentionMs) tasks.delete(id);
    }
    // Bound memory: past maxStored, the oldest finished results go first.
    // A task still running is never evicted.
    if (tasks.size > maxStored) {
      const finished = [...tasks.values()].filter(task => TERMINAL.has(task.status)).sort((a, b) => a.finishedAt - b.finishedAt);
      for (const task of finished.slice(0, tasks.size - maxStored)) tasks.delete(task.id);
    }
  }

  function workingCount() {
    let count = 0;
    for (const task of tasks.values()) if (!TERMINAL.has(task.status)) count += 1;
    return count;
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
    workingCount() { return workingCount(); },

    // Tool names of the tasks still working, leaving out `exceptId` (a call
    // in its own grace period is a working task too).
    workingLabels(exceptId = null) {
      return [...tasks.values()].filter(task => !TERMINAL.has(task.status) && task.id !== exceptId).map(task => task.label);
    },

    // Runs `work()` and returns { result } when it finishes within the grace
    // period (or when no task slot is free), otherwise { task } for the client.
    // Only maxWorking tasks run in the background at once; another long call
    // meanwhile runs synchronously, as it did before tasks existed.
    async run(label, work) {
      prune();
      if (workingCount() >= maxWorking) return { result: await work() };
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
        id: task.id,
        signal: controller.signal,
        setStatus: message => {
          if (!TERMINAL.has(task.status) && typeof message === "string") touch(task, { statusMessage: message.slice(0, 500) });
        },
        setCancelOutcome: message => {
          if (!TERMINAL.has(task.status) && typeof message === "string") task.cancelOutcome = message.slice(0, 500);
        },
      };
      const settled = taskContext.run(context, async () => work()).then(
        result => {
          touch(task, { status: "completed", result, finishedAt: now(),
            // A tool error is still the tool's answer, kept in the result; the
            // status says so for a client that reads only the status.
            statusMessage: result?.isError === true ? "Finished with an error; the result says what happened."
              : !task.cancelRequested ? "Done."
              : task.cancelOutcome ?? "The cancel arrived too late to stop this call, which finished; its result says what it did." });
        },
        error => {
          task.thrown = error;
          if (error instanceof TaskCancelledError || (task.cancelRequested && controller.signal.aborted && error?.name === "AbortError")) {
            touch(task, { status: "cancelled", finishedAt: now(), statusMessage: error.statusMessage ?? "Cancelled before anything was written." });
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
