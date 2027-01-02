/**
 * Which runs of one project the failure-alert sweep reads from
 * `GET /api/v1/runs`, and how (jaewilson07/trigger-dev-workflows#244). The
 * server ignores parameters it does not know and then answers with its newest
 * 25 runs, so only `page[size]` (at most 100), `page[after]` and `filter[...]`
 * are used here.
 *
 * Relative imports only, so the tests can reach it: the key, base URL and
 * `fetch` come from the caller (`failureAlertFetch.ts`).
 */

import { TASK_RUNS_CAP, type RawRun } from "./failureAlertCore.js";

/** The failing statuses the server's filter accepts. It answers 400 to
 * `COMPLETED_WITH_ERRORS` and to unknown names; those are only seen through
 * the last-hour list. */
const FAILED_STATUSES = ["FAILED", "CRASHED", "SYSTEM_FAILURE", "TIMED_OUT", "INTERRUPTED"];
const PAGE_SIZE = TASK_RUNS_CAP;
const MAX_PAGES = 60;
const RECENT_MS = 3_600_000;
const REQUEST_TIMEOUT_MS = 30_000;
const PROJECT_DEADLINE_MS = 5 * 60_000;

/** A list could not be read in full. */
export class RunListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunListError";
  }
}

export type ListFailureAlertRunsArgs = {
  projectKey: string;
  secretKey: string;
  baseUrl: string;
  windowStart: Date;
  fetchImpl: typeof fetch;
  now?: Date;
  requestTimeoutMs?: number;
  /** For the whole of one project's reading. */
  deadlineMs?: number;
};

type Page = { data: RawRun[]; next: string | null };

/**
 * The runs to assess for one project: for each task with a failed run in the
 * window or any run in the last hour, that task's newest 100 runs in the
 * window. Throws `RunListError` rather than return a shorter list.
 */
export async function listFailureAlertRuns(args: ListFailureAlertRunsArgs): Promise<RawRun[]> {
  const { projectKey, secretKey, baseUrl, windowStart, fetchImpl } = args;
  const now = args.now ?? new Date();
  const deadline = AbortSignal.timeout(args.deadlineMs ?? PROJECT_DEADLINE_MS);

  function failure(step: string, status: number | string, what: string): RunListError {
    const answered = typeof status === "number" ? `HTTP ${status}` : status;
    return new RunListError(`${projectKey}: listing ${step}: ${what} (${answered})`);
  }

  // Errors from `fetch` and from parsing are reported by name only: their
  // messages can quote the Authorization header or the response body.
  async function readPage(step: string, params: Record<string, string>): Promise<Page> {
    const url = new URL(`${baseUrl}/api/v1/runs`);
    url.searchParams.set("page[size]", String(PAGE_SIZE));
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);

    let status: number | string = "no response";
    let body: { data?: unknown; pagination?: { next?: unknown } } | null;
    try {
      const res = await fetchImpl(url.toString(), {
        headers: { Authorization: `Bearer ${secretKey}` },
        signal: AbortSignal.any([deadline, AbortSignal.timeout(args.requestTimeoutMs ?? REQUEST_TIMEOUT_MS)]),
      });
      status = res.status;
      if (res.status !== 200) throw failure(step, status, "request refused");
      body = (await res.json()) as typeof body;
    } catch (err) {
      if (err instanceof RunListError) throw err;
      throw failure(step, status, `request failed with ${err instanceof Error ? err.name : typeof err}`);
    }

    if (!Array.isArray(body?.data)) throw failure(step, status, "no data list in the answer");
    if (!body.pagination) throw failure(step, status, "no pagination in the answer");
    const next = body.pagination.next;
    return { data: body.data as RawRun[], next: typeof next === "string" && next ? next : null };
  }

  async function readAllPages(step: string, params: Record<string, string>): Promise<RawRun[]> {
    const runs: RawRun[] = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const answer: Page = await readPage(step, cursor ? { ...params, "page[after]": cursor } : params);
      runs.push(...answer.data);
      cursor = answer.next;
      if (!cursor) return runs;
      if (cursors.has(cursor)) throw failure(step, 200, "repeated cursor");
      cursors.add(cursor);
    }
    throw failure(step, 200, `more than ${MAX_PAGES} pages`);
  }

  const windowFrom = String(windowStart.getTime());
  const failed = await readAllPages("failed runs", {
    "filter[status]": FAILED_STATUSES.join(","),
    "filter[createdAt][from]": windowFrom,
  });
  // Keeps recovery working when a task's last failure is older than the window.
  const recent = await readAllPages("last hour", {
    "filter[createdAt][from]": String(now.getTime() - RECENT_MS),
  });

  const runsById = new Map<string, RawRun>();
  for (const taskId of new Set([...failed, ...recent].map((r) => r.taskIdentifier))) {
    const { data } = await readPage(`task ${taskId}`, {
      "filter[taskIdentifier]": taskId,
      "filter[createdAt][from]": windowFrom,
    });
    for (const r of data) runsById.set(r.id, r);
  }
  return [...runsById.values()];
}
