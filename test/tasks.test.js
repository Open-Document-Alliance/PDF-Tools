// MCP Tasks: the store (unit) and the server over stdio (end to end).
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTaskStore, reportTaskStatus, taskCancelRequested, taskCheckpoint, TaskCancelledError } from "../server/tasks.js";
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
    expect(store.get(second.task.taskId)).toMatchObject({ status: "completed", result: { content: [{ type: "text", text: "saved" }] } });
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

  it("runs directly when every task slot is taken", async () => {
    const store = createTaskStore({ promoteAfterMs: 0, maxTasks: 1 });
    const gate = deferred();
    await store.run("tool", async () => gate.promise);
    expect(await store.run("tool", async () => ({ content: [] }))).toEqual({ result: { content: [] } });
    gate.resolve({ content: [] });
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
    const written = await fs.readdir(path.join(stateRoot, "cancelled")).catch(() => []);
    expect(written.filter(name => name.endsWith(".pdf"))).toEqual([]);
  });

  it("returns a quick call directly, and never a task to a client without the extension or on the 2025 revision", async () => {
    server = startPdfToolsServer({ root: ROOT, stateRoot });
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

  it("keeps tools outside the long-running set synchronous", async () => {
    server = startPdfToolsServer({ root: ROOT, stateRoot, env: { PDF_TOOLS_TASK_PROMOTE_AFTER_MS: "0" } });
    await server.request("server/discover", { _meta: modernMeta(TASKS) });
    const listed = await server.request("tools/call", { name: "list_pdfs", arguments: { directory: stateRoot }, _meta: modernMeta(TASKS) });
    expect(listed.result.resultType).toBe("complete");
  });
});
