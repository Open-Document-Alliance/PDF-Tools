// Records, for one tool call, that a worker pool turned it away because every
// slot was taken (pdf-lib's mutation slots, or the PDF.js slot and its queue).
// Several tools turn that refusal into their own typed result, so the
// dispatcher reads the reason here rather than from an error it never sees.
// Outside a traced call, noting a refusal does nothing.
import { AsyncLocalStorage } from "node:async_hooks";

const refusals = new AsyncLocalStorage();

export const SLOT_REFUSAL_REASONS = Object.freeze({
  mutation_concurrency_limit: "pdf-lib",
  worker_queue_limit: "pdfjs",
  worker_queue_timeout: "pdfjs",
});

export function noteSlotRefusal(reason) {
  const trace = refusals.getStore();
  if (trace && trace.reason === null && Object.hasOwn(SLOT_REFUSAL_REASONS, reason)) trace.reason = reason;
}

// Runs `work` and returns { trace, promise }: trace.reason is the first slot
// refusal the call met, or null.
export function traceSlotRefusals(work) {
  const trace = { reason: null };
  return { trace, promise: refusals.run(trace, work) };
}
