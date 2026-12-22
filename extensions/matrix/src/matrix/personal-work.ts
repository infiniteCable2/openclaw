import type { WorkItem, WorkList, WorkResult, ProgressContent } from "./progress-wire.js";

export function workState(data: ProgressContent): WorkItem["state"] {
  if (data.state === "sealed") {
    return "running";
  }
  if (data.state === "blocked" || data.state === "rejected") {
    return "failed";
  }
  if (
    data.state === "waiting" &&
    data.steps.some(
      (s) => s.state === "waiting" && (s.kind === "approval" || s.kind === "question"),
    )
  ) {
    return "needs_input";
  }
  return data.state;
}

// One unsupported optional field must not invalidate an entire encrypted window.
const unsafeText = /[\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
function usableEvent(value: string) {
  return (
    value.length >= 2 &&
    value.length <= 255 &&
    value.startsWith("$") &&
    !/[\s\u0085]/u.test(value) &&
    !unsafeText.test(value)
  );
}
function displayItem(item: WorkItem) {
  const result = { ...item };
  if (
    (result.request_event_id !== undefined && !usableEvent(result.request_event_id)) ||
    (result.thread_id !== undefined && !usableEvent(result.thread_id))
  ) {
    delete result.request_event_id;
    delete result.thread_id;
  }
  if (
    result.title !== undefined &&
    (!result.title.trim() || result.title.length > 200 || unsafeText.test(result.title))
  ) {
    delete result.title;
  }
  for (const key of ["started_ms", "updated_ms", "next_ms"] as const) {
    const value = result[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      delete result[key];
    }
  }
  return result;
}
const priority: Record<WorkItem["state"], number> = {
  needs_input: 0,
  running: 1,
  waiting: 1,
  joined: 2,
  scheduled: 3,
  unknown: 4,
  failed: 4,
  cancelled: 4,
  completed: 4,
};

export function fitWorkResult(
  query: WorkList,
  generation: string,
  rev: number,
  items: WorkItem[],
  complete: boolean,
) {
  const result: WorkResult = {
    ...query,
    generation,
    rev,
    kind: rev === 1 ? "work_snapshot" : "work_change",
    complete,
    items: [],
  };
  const sorted = items.toSorted(
    (a, b) => priority[a.state] - priority[b.state] || (b.updated_ms ?? 0) - (a.updated_ms ?? 0),
  );
  // Count each encoded entry once. Reserve space for complete=false even on a full page.
  let bytes = Buffer.byteLength(JSON.stringify({ ...result, complete: false }));
  const seen = new Set<string>();
  for (const source of sorted) {
    if (seen.has(source.id)) {
      continue;
    }
    seen.add(source.id);
    const item = displayItem(source);
    if (result.items.length === 24) {
      result.complete = false;
      break;
    }
    bytes += Buffer.byteLength(JSON.stringify(item)) + (result.items.length ? 1 : 0);
    if (bytes > 16384) {
      result.complete = false;
      break;
    }
    result.items.push(item);
  }
  return result;
}
