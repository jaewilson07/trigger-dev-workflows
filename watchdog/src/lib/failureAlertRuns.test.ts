import assert from "node:assert/strict";
import { test } from "node:test";
import { assessTaskRuns, groupRunsByTask, type RawRun } from "./failureAlertCore.js";
import { runFailureAlertSweep, type GitHubIssueClient } from "./failureAlertReporter.js";
import { listFailureAlertRuns, type ListFailureAlertRunsArgs } from "./failureAlertRuns.js";

const KEY = "tr_prod_fake_secret_for_tests";
const NOW = new Date("2027-01-02T12:00:00Z");
const HOUR = 3_600_000;
const WINDOW_START = new Date(NOW.getTime() - 7 * 24 * HOUR);
const STATUSES = [
  "FAILED",
  "CRASHED",
  "SYSTEM_FAILURE",
  "TIMED_OUT",
  "INTERRUPTED",
  "COMPLETED",
  "CANCELED",
  "EXPIRED",
];

let nextId = 0;

function run(taskIdentifier: string, status: string, hoursAgo: number): RawRun {
  const createdAt = new Date(NOW.getTime() - hoursAgo * HOUR).toISOString();
  return { id: `run_${++nextId}`, taskIdentifier, status, createdAt, version: "v1" };
}

/** `count` successful runs of one task, one every `everyHours`, newest 6 minutes ago. */
function busyRuns(taskIdentifier: string, count: number, everyHours: number): RawRun[] {
  return Array.from({ length: count }, (_, i) => run(taskIdentifier, "COMPLETED", 0.1 + i * everyHours));
}

/**
 * `GET /api/v1/runs` as the live server behaves (#244): newest first, unknown
 * parameters ignored, 25 rows by default, `page[size]` over 100 and unknown
 * statuses answer 400, cursor paging.
 */
function fakeServer(runs: RawRun[]) {
  const requests: URL[] = [];
  const newestFirst = [...runs].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push(url);
    assert.equal(url.pathname, "/api/v1/runs");
    assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${KEY}`);

    const size = Number(url.searchParams.get("page[size]") ?? 25);
    if (size > 100) return Response.json({ error: "page size" }, { status: 400 });
    const statuses = url.searchParams.get("filter[status]")?.split(",");
    if (statuses?.some((s) => !STATUSES.includes(s))) return Response.json({ error: "status" }, { status: 400 });
    const from = url.searchParams.get("filter[createdAt][from]");
    const fromMs = from === null ? null : /^\d+$/.test(from) ? Number(from) : Date.parse(from);
    const task = url.searchParams.get("filter[taskIdentifier]");

    const matching = newestFirst.filter(
      (r) =>
        (!statuses || statuses.includes(r.status)) &&
        (fromMs === null || Date.parse(r.createdAt) >= fromMs) &&
        (task === null || r.taskIdentifier === task),
    );
    const after = url.searchParams.get("page[after]");
    const start = after === null ? 0 : matching.findIndex((r) => r.id === after) + 1;
    const data = matching.slice(start, start + size);
    const next = start + size < matching.length ? data[data.length - 1]!.id : undefined;
    return Response.json({ data, pagination: { next } });
  }) as typeof fetch;

  return { fetchImpl, requests };
}

function list(fetchImpl: typeof fetch, overrides: Partial<ListFailureAlertRunsArgs> = {}): Promise<RawRun[]> {
  return listFailureAlertRuns({
    projectKey: "watchdog",
    secretKey: KEY,
    baseUrl: "https://trigger.test",
    windowStart: WINDOW_START,
    now: NOW,
    fetchImpl,
    ...overrides,
  });
}

function lookedUp(requests: URL[]): string[] {
  return requests.flatMap((u) => u.searchParams.get("filter[taskIdentifier]") ?? []);
}

async function rejectsWithoutKey(promise: Promise<unknown>, expected: RegExp): Promise<void> {
  await assert.rejects(promise, (err: Error) => {
    assert.match(err.message, expected);
    assert.equal(err.cause, undefined);
    assert.ok(!`${err.message}\n${err.stack}`.includes(KEY), "error text holds the key");
    return true;
  });
}

test("a daily failing task hidden behind a day of busy runs is filed by the sweep", async () => {
  const daily = [1, 2, 3, 4, 5, 6, 7].map((day) => run("domo-docs-report", "FAILED", day * 24 - 6));
  const { fetchImpl } = fakeServer([...busyRuns("minute-tick", 7 * 24 * 12, 1 / 12), ...daily]);

  const titles: string[] = [];
  const client: GitHubIssueClient = {
    listIssues: async () => [],
    listCommentTimes: async () => new Map(),
    createIssue: async (title) => {
      titles.push(title);
      return { number: 1, html_url: "https://example.invalid/1" };
    },
    commentOnIssue: async () => {},
    closeIssue: async () => {},
  };
  const result = await runFailureAlertSweep({
    now: NOW,
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey, windowStart) =>
      projectKey === "watchdog" ? list(fetchImpl, { windowStart }) : [],
    makeClient: () => client,
  });

  assert.deepEqual(result.errors, []);
  assert.deepEqual(titles, ["domo-docs-report: 7 consecutive failures (watchdog)"]);
});

test("a recovery in the last hour is seen when the failure is older than the window", async () => {
  const { fetchImpl } = fakeServer([
    run("weekly-report", "FAILED", 8 * 24),
    run("weekly-report", "COMPLETED", 0.9),
    ...busyRuns("minute-tick", 200, 1 / 60),
  ]);

  const runs = groupRunsByTask(await list(fetchImpl)).get("weekly-report") ?? [];

  assert.equal(assessTaskRuns("weekly-report", runs).recoveredRun?.status, "COMPLETED");
});

test("a failing status the filter does not know is still found through the last hour", async () => {
  const { fetchImpl } = fakeServer([run("new-status-task", "SOMETHING_NEW", 0.5)]);

  assert.deepEqual(
    (await list(fetchImpl)).map((r) => r.status),
    ["SOMETHING_NEW"],
  );
});

test("a task with no recent or failed run is not looked up", async () => {
  const { fetchImpl, requests } = fakeServer([
    run("quiet-success", "COMPLETED", 30),
    run("broken", "CRASHED", 30),
    run("recent", "COMPLETED", 0.5),
  ]);

  await list(fetchImpl);

  assert.deepEqual(lookedUp(requests).sort(), ["broken", "recent"]);
});

test("every page of the failed and last-hour lists is followed, and each run counts once", async () => {
  const failures = Array.from({ length: 250 }, (_, i) => run(`failing-${i}`, "FAILED", 24 + i / 100));
  const recent = Array.from({ length: 150 }, (_, i) => run(`recent-${i}`, "FAILED", i / 200));
  const { fetchImpl, requests } = fakeServer([...failures, ...recent]);

  const runs = await list(fetchImpl);

  assert.equal(lookedUp(requests).length, 400);
  assert.equal(runs.length, 400);
  assert.equal(new Set(runs.map((r) => r.id)).size, 400);
});

test("a task's list is its newest 100 runs in the window, read once", async () => {
  const { fetchImpl, requests } = fakeServer(busyRuns("minute-tick", 300, 1 / 60));

  assert.equal((await list(fetchImpl)).length, 100);
  assert.equal(lookedUp(requests).length, 1);
});

function manyFailures(): RawRun[] {
  return Array.from({ length: 250 }, (_, i) => run("broken", "FAILED", 2 + i / 100));
}

test("a failure on a middle page is an error, not a shorter list", async () => {
  const server = fakeServer(manyFailures());
  const fetchImpl = (async (input: string, init?: RequestInit) =>
    new URL(input).searchParams.has("page[after]")
      ? new Response(`boom ${KEY}`, { status: 502 })
      : server.fetchImpl(input, init)) as typeof fetch;

  await rejectsWithoutKey(list(fetchImpl), /watchdog.*failed runs.*502/);
});

test("the page bound is an error naming the step", async () => {
  let pages = 0;
  const fetchImpl = (async () =>
    Response.json({ data: [], pagination: { next: `cursor-${++pages}` } })) as typeof fetch;

  await rejectsWithoutKey(list(fetchImpl), /watchdog.*failed runs.*60 pages.*200/);
  assert.equal(pages, 60);
});

test("a repeated cursor is an error", async () => {
  const fetchImpl = (async () => Response.json({ data: [], pagination: { next: "same" } })) as typeof fetch;

  await rejectsWithoutKey(list(fetchImpl), /watchdog.*failed runs.*repeated cursor.*200/);
});

test("a body without a data list or pagination is an error", async () => {
  for (const body of [{}, { data: "no", pagination: {} }, { data: [] }, null]) {
    const fetchImpl = (async () => Response.json(body)) as typeof fetch;
    await rejectsWithoutKey(list(fetchImpl), /watchdog.*failed runs.*200/);
  }
  const notJson = (async () => new Response(`<html>${KEY}`)) as typeof fetch;
  await rejectsWithoutKey(list(notJson), /watchdog.*failed runs.*200/);
});

test("a fetch error that quotes the key does not carry it into the message", async () => {
  const fetchImpl = (async () => {
    throw new TypeError(`Headers.append: "Bearer ${KEY}" is an invalid header value.`);
  }) as typeof fetch;

  await rejectsWithoutKey(list(fetchImpl), /watchdog.*failed runs.*TypeError.*no response/);
});

/** Answers after `delayMs`, or rejects as `fetch` does when the signal aborts first. */
function slowFetch(delayMs: number): typeof fetch {
  let page = 0;
  return (async (_input: string, init?: RequestInit) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, delayMs);
      init!.signal!.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init!.signal!.reason);
      });
    });
    return Response.json({ data: [], pagination: { next: `cursor-${++page}` } });
  }) as typeof fetch;
}

test("each request has its own deadline", async () => {
  await rejectsWithoutKey(
    list(slowFetch(5_000), { requestTimeoutMs: 20 }),
    /watchdog.*failed runs.*TimeoutError.*no response/,
  );
});

test("one project's reading has an overall deadline", async () => {
  await rejectsWithoutKey(
    list(slowFetch(20), { requestTimeoutMs: 5_000, deadlineMs: 100 }),
    /watchdog.*failed runs.*TimeoutError/,
  );
});

// The window and the status filter (#391).

test("a failure older than the window does not get its task looked up", async () => {
  const { fetchImpl, requests } = fakeServer([run("long-gone", "FAILED", 8 * 24), run("broken", "FAILED", 30)]);

  const runs = await list(fetchImpl);

  assert.deepEqual(lookedUp(requests), ["broken"]);
  assert.deepEqual(runs.map((r) => r.taskIdentifier), ["broken"]);
});

test("a task's list leaves out its runs older than the window", async () => {
  const inside = run("broken", "FAILED", 30);
  const { fetchImpl } = fakeServer([inside, run("broken", "FAILED", 8 * 24), run("broken", "FAILED", 9 * 24)]);

  assert.deepEqual((await list(fetchImpl)).map((r) => r.id), [inside.id]);
});

for (const status of ["FAILED", "CRASHED", "SYSTEM_FAILURE", "TIMED_OUT", "INTERRUPTED"]) {
  test(`a ${status} run older than an hour gets its task read`, async () => {
    const { fetchImpl } = fakeServer([run("broken", status, 30)]);

    assert.deepEqual((await list(fetchImpl)).map((r) => r.status), [status]);
  });
}

test("failures behind an expired run are listed and assessed", async () => {
  const { fetchImpl } = fakeServer([
    run("minute-tick", "EXPIRED", 0.5),
    run("minute-tick", "FAILED", 30),
    run("minute-tick", "FAILED", 31),
  ]);

  const runs = groupRunsByTask(await list(fetchImpl)).get("minute-tick") ?? [];

  assert.equal(assessTaskRuns("minute-tick", runs).consecutiveFailures, 2);
});
