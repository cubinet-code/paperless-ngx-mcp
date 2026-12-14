import { PaperlessAPI } from "../../api/PaperlessAPI";
import { PaginatedResponse } from "./paginate";

const TERMINAL_TASK_STATES = new Set(["success", "failure", "revoked"]);

export function isTerminalTaskStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL_TASK_STATES.has(status);
}

export interface ConsumeTask {
  task_id: string;
  status: string;
  result_data?: unknown;
  related_document_ids?: number[] | null;
  [key: string]: unknown;
}

const POLL_INTERVAL_MS = 1500;

/**
 * Polls `/tasks/?task_id=<uuid>` until the task reaches a terminal state
 * (success / failure / revoked) or `timeoutMs` elapses. Returns the matching
 * task, or the last-seen still-running task (or null) if it never finished in
 * time. The deadline is checked before sleeping, so `timeoutMs=0` polls exactly
 * once and returns immediately without waiting.
 */
export async function pollConsumeTask(
  api: PaperlessAPI,
  taskUuid: string,
  timeoutMs: number
): Promise<ConsumeTask | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tasks = await api.request<PaginatedResponse<ConsumeTask>>(
      `/tasks/?task_id=${encodeURIComponent(taskUuid)}`
    );
    const task = tasks.results.find((t) => t.task_id === taskUuid);
    if (task && isTerminalTaskStatus(task.status)) {
      return task;
    }
    if (Date.now() >= deadline) {
      return task ?? null;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

/**
 * How long a bulk tool waits for Paperless to run its queued task. Most bulk
 * operations finish in well under a second; this only bounds the slow ones.
 * It stays well under 60 s: MCP clients commonly give a request 60 s (Claude
 * Code does for HTTP servers), and a client that ignores progress
 * notifications would give up just before a 60 s wait returns.
 */
export const BULK_TASK_WAIT_MS = 50_000;

export interface BulkTaskOutcome {
  result: string;
  task_id?: string;
  status?: string;
  note?: string;
}

/**
 * Paperless 3.5+ queues every document bulk operation and answers
 * `{result: "OK", task_id}` before anything has changed. Waits for that task so
 * the caller sees the outcome: a failed task becomes an error rather than an
 * "OK", and a task still running after `timeoutMs` is reported with its id.
 * A response without `task_id` is passed through unchanged.
 */
export async function awaitBulkTask(
  api: PaperlessAPI,
  response: { result: string; task_id?: string },
  timeoutMs: number = BULK_TASK_WAIT_MS
): Promise<BulkTaskOutcome> {
  if (!response.task_id) return { result: response.result };
  let task: ConsumeTask | null;
  try {
    task = await pollConsumeTask(api, response.task_id, timeoutMs);
  } catch (err) {
    // The operation is queued at this point; throwing would invite a retry
    // that runs it twice. Users without the view-task permission get a 403.
    const reason = err instanceof Error ? err.message : String(err);
    return {
      result: response.result,
      task_id: response.task_id,
      status: "unknown",
      note: `The operation was queued, but its status could not be read (${reason}). Check the documents to confirm the change; do not repeat the call.`,
    };
  }
  if (task && (task.status === "failure" || task.status === "revoked")) {
    const detail = task.result_data == null ? "" : `: ${typeof task.result_data === "string" ? task.result_data : JSON.stringify(task.result_data)}`;
    throw new Error(`Paperless bulk task ${response.task_id} ended with ${task.status}${detail}`);
  }
  if (task && isTerminalTaskStatus(task.status)) {
    return { result: response.result, task_id: response.task_id, status: task.status };
  }
  return {
    result: response.result,
    task_id: response.task_id,
    status: task?.status ?? "pending",
    note: `Still running after ${Math.round(timeoutMs / 1000)} s. Check it with list_tasks task_id="${response.task_id}".`,
  };
}
