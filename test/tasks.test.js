// MCP Tasks: the store (unit) and the server over stdio (end to end).
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createTaskStore, currentTaskId, reportCancelOutcome, reportTaskStatus, taskCancelRequested, taskCheckpoint, TaskCancelledError, taskPromoteAfterMs,
} from "../server/tasks.js";
import { noteSlotRefusal, traceSlotRefusals } from "../server/slot-refusals.js";
import { legacyInitialize, modernMeta, resultText, startPdfToolsServer } from "./helpers/elicitation-stdio-client.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

describe("task store", () => {
  it("returns a quick result directly and keeps no task for it", async () => {
    const store = createTaskStore({ promoteAfterMs: 50 });
    expect(await store.run("tool", async () => ({ content: [{ type: "text", text: "ok" }] })))
      .toEqual({ result: { content: [{ type: "text", text: "ok" }] } });
    expect(store.size()).toBe(0);
  });

  it("hands back a task for slow work, reports progress, and keeps the result for an hour after it ends", async () => {
    let clock = 1_000_000;
    const store = createTaskStore({ promoteAfterMs: 0, now: () => clock });
    const gate = deferred();
    const { task } = await store.run("tool", async () => {
      reportTaskStatus("Halfway.");
      await gate.promise;
      return { content: [] };
    });
    expect(task).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 1000 });
    expect(task.taskId).toMatch(/^task-[0-9a-f]{32}$/);
    expect(store.get(task.taskId)).toMatchObject({ status: "working", statusMessage: "Halfway." });
    clock += 5000;
    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    const done = store.get(task.taskId);
    expect(done).toMatchObject({ status: "completed", result: { content: [] }, ttlMs: 5000 + 60 * 60_000 });
    clock += 60 * 60_000;
    expect(store.get(task.taskId).status).toBe("completed");
    clock += 1;
    expect(() => store.get(task.taskId)).toThrow(/Task not found/);
  });

  it("cancels at the checkpoint, and reports work that was saved first as completed", async () => {
    const store = createTaskStore({ promoteAfterMs: 0 });
    const atCheckpoint = deferred();
    const first = await store.run("tool", async () => { await atCheckpoint.promise; taskCheckpoint(); return { content: [] }; });
    expect(store.cancel(first.task.taskId)).toEqual({});
    atCheckpoint.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(store.get(first.task.taskId)).toMatchObject({ status: "cancelled", statusMessage: "Cancelled before anything was written." });

    const written = deferred();
    const second = await store.run("tool", async () => { taskCheckpoint(); await written.promise; return { content: [{ type: "text", text: "saved" }] }; });
    store.cancel(second.task.taskId);
    written.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(store.get(second.task.taskId)).toMatchObject({
      status: "completed",
      statusMessage: "The cancel arrived too late to stop this call, which finished; its result says what it did.",
      result: { content: [{ type: "text", text: "saved" }] },
    });
  });

  it("lets work that stopped at a cancel say what it kept", async () => {
    const store = createTaskStore({ promoteAfterMs: 0 });
    const step = deferred();
    const { task } = await store.run("resume_pdf_ocr_job", async () => {
      await step.promise;
      reportCancelOutcome("Stopped at the cancel after saving 1 page in this call.");
      return { content: [] };
    });
    store.cancel(task.taskId);
    step.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(store.get(task.taskId)).toMatchObject({ status: "completed", statusMessage: "Stopped at the cancel after saving 1 page in this call." });
  });

  it("names working tasks other than the caller's own, and parses the promotion delay safely", async () => {
    const store = createTaskStore({ promoteAfterMs: 0 });
    const hold = deferred();
    let ownId;
    const { task } = await store.run("convert_pdf_to_markdown", async () => {
      ownId = currentTaskId();
      expect(store.workingLabels(ownId)).toEqual([]);
      await hold.promise;
      return { content: [] };
    });
    expect(ownId).toBe(task.taskId);
    expect(store.workingLabels()).toEqual(["convert_pdf_to_markdown"]);
    expect(currentTaskId()).toBeNull();
    hold.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(store.workingLabels()).toEqual([]);

    for (const [value, expected] of [[undefined, 1500], ["", 1500], ["soon", 1500], ["0", 0], ["250", 250], ["-5", 0], ["99999", 10_000]]) {
      expect(taskPromoteAfterMs(value), String(value)).toBe(expected);
    }
  });

  it("records the first slot refusal a traced call meets, and only known reasons", async () => {
    const { trace, promise } = traceSlotRefusals(async () => {
      noteSlotRefusal("not_a_slot_reason");
      await new Promise(resolve => setTimeout(() => { noteSlotRefusal("worker_queue_timeout"); resolve(); }, 1));
      noteSlotRefusal("mutation_concurrency_limit");
    });
    await promise;
    expect(trace.reason).toBe("worker_queue_timeout");
    noteSlotRefusal("worker_queue_limit"); // outside a trace: no effect, no error
  });

  it("says a finished call ended with an error, and lets a cancel report what it left", async () => {
    const store = createTaskStore({ promoteAfterMs: 0 });
    const errored = deferred();
    const { task: failing } = await store.run("bulk_fill_from_csv", async () => { await errored.promise; return { isError: true, content: [{ type: "text", text: "refused" }] }; });
    errored.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(store.get(failing.taskId)).toMatchObject({ status: "completed", statusMessage: "Finished with an error; the result says what happened." });

    const step = deferred();
    const { task: cancelled } = await store.run("bulk_fill_from_csv", async () => {
      await step.promise;
      throw new TaskCancelledError("Cancelled before any PDF was written. A folder it created could not be removed and was left in place: \"/x\".");
    });
    store.cancel(cancelled.taskId);
    step.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(store.get(cancelled.taskId)).toMatchObject({ status: "cancelled",
      statusMessage: "Cancelled before any PDF was written. A folder it created could not be removed and was left in place: \"/x\"." });
  });

  it("lets resumable work see the cancel between steps", async () => {
    const store = createTaskStore({ promoteAfterMs: 0 });
    const step = deferred();
    const seen = [];
    const { task } = await store.run("tool", async () => {
      seen.push(taskCancelRequested());
      await step.promise;
      seen.push(taskCancelRequested());
      return { content: [] };
    });
    store.cancel(task.taskId);
    step.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(seen).toEqual([false, true]);
  });

  it("fails with a generic error, never internal details", async () => {
    const store = createTaskStore({ promoteAfterMs: 0 });
    const { task } = await store.run("tool", async () => { await new Promise(resolve => setTimeout(resolve, 5)); throw new Error("/private/path secret detail"); });
    await new Promise(resolve => setTimeout(resolve, 20));
    const failed = store.get(task.taskId);
    expect(failed.status).toBe("failed");
    expect(JSON.stringify(failed)).not.toContain("secret detail");
    expect(failed.error.code).toBe(-32603);
  });

  it("runs one task at a time in the background; finished tasks don't count", async () => {
    const store = createTaskStore({ promoteAfterMs: 0, maxWorking: 1 });
    const gate = deferred();
    const first = await store.run("tool", async () => gate.promise);
    expect(first.task.status).toBe("working");
    expect(store.workingCount()).toBe(1);
    expect(await store.run("tool", async () => ({ content: [] }))).toEqual({ result: { content: [] } });
    gate.resolve({ content: [] });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(store.workingCount()).toBe(0);
    const again = deferred();
    expect((await store.run("tool", async () => again.promise)).task.status).toBe("working");
    again.resolve({ content: [] });
  });

  it("evicts the oldest finished results past the storage bound, never a running task", async () => {
    let clock = 0;
    const store = createTaskStore({ promoteAfterMs: 0, maxWorking: 10, maxStored: 2, now: () => clock });
    const ids = [];
    for (let index = 0; index < 3; index += 1) {
      clock += 1;
      const gate = deferred();
      const { task } = await store.run("tool", async () => gate.promise);
      ids.push(task.taskId);
      gate.resolve({ content: [] });
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const running = deferred();
    const live = await store.run("tool", async () => running.promise);
    expect(() => store.get(ids[0])).toThrow(/Task not found/);
    expect(() => store.get(ids[1])).toThrow(/Task not found/);
    expect(store.get(ids[2]).status).toBe("completed");
    expect(store.get(live.task.taskId).status).toBe("working");
    running.resolve({ content: [] });
  });

  it("answers unknown ids with -32602 and treats checkpoints as no-ops outside a task", () => {
    const store = createTaskStore();
    for (const method of ["get", "cancel", "update"]) {
      expect(() => store[method]("task-missing")).toThrow(expect.objectContaining({ code: -32602 }));
    }
    expect(() => taskCheckpoint()).not.toThrow();
    expect(taskCancelRequested()).toBe(false);
    expect(new TaskCancelledError().code).toBe("TASK_CANCELLED");
  });
});

describe("tasks over stdio", { timeout: 120_000 }, () => {
  let stateRoot;
  let server;

  beforeEach(async () => {
    stateRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pdf-tasks-")));
    await fs.mkdir(path.join(stateRoot, "profiles"), { mode: 0o700 });
    await fs.mkdir(path.join(stateRoot, "home"), { mode: 0o700 });
    await fs.copyFile(path.join(ROOT, "example-fw9.pdf"), path.join(stateRoot, "form.pdf"));
    await fs.writeFile(path.join(stateRoot, "rows.csv"),
      "name,topmostSubform[0].Page1[0].f1_01[0]\nalpha,Jane Q. Example\nbeta,\"Example, Widgets LLC\"\n");
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    await fs.rm(stateRoot, { recursive: true, force: true });
  });

  const bulkArgs = directory => ({
    pdf_path: path.join(stateRoot, "form.pdf"),
    csv_path: path.join(stateRoot, "rows.csv"),
    output_directory: path.join(stateRoot, directory),
    filename_column: "name",
  });

  async function poll(taskId) {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const response = await server.request("tasks/get", { taskId, _meta: modernMeta(TASKS) });
      if (response.error) return response;
      if (["completed", "failed", "cancelled"].includes(response.result.status)) return response;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error("task did not finish");
  }

  it("advertises the extension on the 2026-07-28 revision and runs bulk fill as a task", async () => {
    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "0" } });
    const discover = await server.request("server/discover", { _meta: modernMeta(TASKS) });
    expect(discover.result.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/tasks"]);
    const created = await server.request("tools/call", { name: "bulk_fill_from_csv", arguments: bulkArgs("out"), _meta: modernMeta(TASKS) });
    expect(created.result).toMatchObject({ resultType: "task", status: "working" });
    const done = await poll(created.result.taskId);
    expect(done.result.status).toBe("completed");
    expect(done.result).not.toHaveProperty("toolName");
    expect(done.result.result.structuredContent.row_count).toBe(2);
    expect(resultText(done.result.result)).toContain("Bulk fill complete!");
    expect((await fs.readdir(path.join(stateRoot, "out"))).sort()).toEqual(["alpha.pdf", "beta.pdf"]);
  });

  it("writes no PDFs when cancelled before the commit", async () => {
    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "0" } });
    await server.request("server/discover", { _meta: modernMeta(TASKS) });
    const created = await server.request("tools/call", { name: "bulk_fill_from_csv", arguments: bulkArgs("cancelled"), _meta: modernMeta(TASKS) });
    const ack = await server.request("tasks/cancel", { taskId: created.result.taskId, _meta: modernMeta(TASKS) });
    expect(ack.error).toBeUndefined();
    const done = await poll(created.result.taskId);
    expect(done.result.status).toBe("cancelled");
    // Nothing at all is left behind, not even the output folder it created.
    await expect(fs.access(path.join(stateRoot, "cancelled"))).rejects.toThrow();
  });

  it("ends a cancelled Markdown conversion as cancelled, with no file written", async () => {
    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "0" } });
    await server.request("server/discover", { _meta: modernMeta(TASKS) });
    const target = path.join(stateRoot, "out.md");
    const created = await server.request("tools/call", {
      name: "convert_pdf_to_markdown", _meta: modernMeta(TASKS),
      arguments: { pdf_path: path.join(stateRoot, "form.pdf"), output_path: target, start_page: 1, end_page: 4 },
    });
    expect(created.result).toMatchObject({ resultType: "task", status: "working" });
    const ack = await server.request("tasks/cancel", { taskId: created.result.taskId, _meta: modernMeta(TASKS) });
    expect(ack.error).toBeUndefined();
    const done = await poll(created.result.taskId);
    expect(done.result.status).toBe("cancelled");
    expect(done.result.statusMessage).toBe("Cancelled before anything was written.");
    await expect(fs.access(target)).rejects.toThrow();
  });

  it("ends a cancelled Markdown conversion without an output file as cancelled too", async () => {
    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "0" } });
    await server.request("server/discover", { _meta: modernMeta(TASKS) });
    const created = await server.request("tools/call", {
      name: "convert_pdf_to_markdown", _meta: modernMeta(TASKS),
      arguments: { pdf_path: path.join(stateRoot, "form.pdf"), start_page: 1, end_page: 4 },
    });
    expect(created.result).toMatchObject({ resultType: "task", status: "working" });
    await server.request("tasks/cancel", { taskId: created.result.taskId, _meta: modernMeta(TASKS) });
    const done = await poll(created.result.taskId);
    expect(done.result.status).toBe("cancelled");
  });

  it("tells a PDF.js read turned away while a Markdown task reads that a background task is busy", async () => {
    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "0" } });
    await server.request("server/discover", { _meta: modernMeta(TASKS) });
    const pdf = path.join(stateRoot, "form.pdf");
    const task = await server.request("tools/call", {
      name: "convert_pdf_to_markdown", _meta: modernMeta(TASKS), arguments: { pdf_path: pdf, start_page: 1, end_page: 6 },
    });
    expect(task.result.resultType).toBe("task");
    // One PDF.js slot and eight queue places: twelve reads at once overflow.
    for (const name of ["read_pdf_content", "get_pdf_info", "render_pdf_page"]) {
      const args = { read_pdf_content: { pdf_path: pdf, max_pages: 1 }, get_pdf_info: { pdf_path: pdf }, render_pdf_page: { pdf_path: pdf, page: 1 } }[name];
      const calls = await Promise.all(Array.from({ length: 12 }, () =>
        server.request("tools/call", { name, arguments: args, _meta: modernMeta(TASKS) }, 120_000)));
      const refused = calls.filter(call => call.result.isError === true);
      expect(refused.length, name).toBeGreaterThan(0);
      for (const call of refused) {
        expect(resultText(call.result), name).toContain("finishing a background task that reads PDFs");
        // Only the explanation changes: the tool's own fields stay.
        expect(call.result.structuredContent.error.code, name).toBe("PDF_RESOURCE_LIMIT_EXCEEDED");
        if (name === "read_pdf_content") expect(call.result.structuredContent, name).toHaveProperty("pages_read");
      }
      const status = await server.request("tasks/get", { taskId: task.result.taskId, _meta: modernMeta(TASKS) });
      if (status.result.status !== "working") break; // the task finished: later reads have nothing to blame
    }
    await poll(task.result.taskId);
  });

  it("never blames a call's own task for the slot it is waiting on", async () => {
    server = startPdfToolsServer({ root: ROOT, stateRoot });
    await server.request("server/discover", { _meta: modernMeta(TASKS) });
    const pdf = path.join(stateRoot, "form.pdf");
    const renders = Array.from({ length: 20 }, () =>
      server.request("tools/call", { name: "render_pdf_page", arguments: { pdf_path: pdf, page: 1 }, _meta: modernMeta(TASKS) }, 120_000));
    const markdown = await server.request("tools/call", {
      name: "convert_pdf_to_markdown", _meta: modernMeta(TASKS), arguments: { pdf_path: pdf, start_page: 1, end_page: 1 },
    }, 120_000);
    await Promise.all(renders);
    // Turned away while it was itself the only task: it must not blame one.
    expect(markdown.result.resultType).not.toBe("task");
    expect(markdown.result.isError).toBe(true);
    expect(resultText(markdown.result)).not.toContain("background task");
  });

  it("returns a quick call directly, and never a task to a client without the extension or on the 2025 revision", async () => {
    // The longest grace the server allows (10 s), so "a call that finishes
    // within its grace comes back directly" does not depend on how fast this
    // host fills a form: a slower machine took over the default 1.5 s.
    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "10000" } });
    await server.request("server/discover", { _meta: modernMeta(TASKS) });
    const quick = await server.request("tools/call", { name: "bulk_fill_from_csv", arguments: bulkArgs("quick"), _meta: modernMeta(TASKS) });
    expect(quick.result.resultType).toBe("complete");
    await server.close();

    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "0" } });
    await server.request("server/discover", { _meta: modernMeta({}) });
    const plain = await server.request("tools/call", { name: "bulk_fill_from_csv", arguments: bulkArgs("plain"), _meta: modernMeta({}) });
    expect(plain.result.resultType).toBe("complete");
    expect(resultText(plain.result)).toContain("Bulk fill complete!");
    await server.close();

    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "0" } });
    const init = await legacyInitialize(server, { tasks: {} });
    expect(init.capabilities.extensions?.["io.modelcontextprotocol/tasks"]).toBeUndefined();
    const legacy = await server.request("tools/call", { name: "bulk_fill_from_csv", arguments: bulkArgs("legacy") });
    expect(legacy.result).not.toHaveProperty("taskId");
    expect(resultText(legacy.result)).toContain("Bulk fill complete!");
  });

  it("never hands a task to a 2025 session or to the old tasks capability, and the task methods need the extension", async () => {
    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "0" } });
    await legacyInitialize(server, {});
    // A 2025 session that sends the 2026 envelope anyway still gets a plain result.
    const pinned = await server.request("tools/call", { name: "bulk_fill_from_csv", arguments: bulkArgs("pinned"), _meta: modernMeta(TASKS) });
    expect(pinned.result).not.toHaveProperty("taskId");
    await server.close();

    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "0" } });
    await server.request("server/discover", { _meta: modernMeta(TASKS) });
    const old = await server.request("tools/call", { name: "bulk_fill_from_csv", arguments: bulkArgs("old"), _meta: modernMeta({ tasks: {} }) });
    expect(old.result.resultType).toBe("complete");
    const created = await server.request("tools/call", { name: "bulk_fill_from_csv", arguments: bulkArgs("declared"), _meta: modernMeta(TASKS) });
    expect(created.result.resultType).toBe("task");
    for (const method of ["tasks/get", "tasks/cancel"]) {
      const refused = await server.request(method, { taskId: created.result.taskId, _meta: modernMeta({}) });
      expect(refused.error?.code, method).toBe(-32021);
    }
    const update = await server.request("tasks/update", { taskId: created.result.taskId, inputResponses: {}, _meta: modernMeta({}) });
    expect(update.error?.code).toBe(-32021);
    expect((await poll(created.result.taskId)).result.status).toBe("completed");
  });

  it("keeps the person's replace-or-rename choice in a result that arrives through tasks/get", async () => {
    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "0" } });
    const caps = { ...TASKS, elicitation: { form: {} } };
    await server.request("server/discover", { _meta: modernMeta(caps) });
    const target = path.join(stateRoot, "form.md");
    await fs.writeFile(target, "# existing\n");
    const args = { pdf_path: path.join(stateRoot, "form.pdf"), output_path: target, start_page: 1, end_page: 1 };
    const asked = await server.request("tools/call", { name: "convert_pdf_to_markdown", arguments: args, _meta: modernMeta(caps) });
    expect(asked.result.resultType).toBe("input_required");
    const created = await server.request("tools/call", {
      name: "convert_pdf_to_markdown", arguments: args, _meta: modernMeta(caps),
      inputResponses: { replace_output: { action: "accept", content: { choice: "new_name" } } },
      requestState: asked.result.requestState,
    });
    expect(created.result.resultType).toBe("task");
    const done = await poll(created.result.taskId);
    expect(resultText(done.result.result)).toContain("the person chose a new name: the result was saved as form (2).md and form.md was left unchanged.");
    expect(await fs.readFile(target, "utf8")).toBe("# existing\n");
  });

  it("keeps tools outside the long-running set synchronous", async () => {
    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "0" } });
    await server.request("server/discover", { _meta: modernMeta(TASKS) });
    const listed = await server.request("tools/call", { name: "list_pdfs", arguments: { directory: stateRoot }, _meta: modernMeta(TASKS) });
    expect(listed.result.resultType).toBe("complete");
  });
});
