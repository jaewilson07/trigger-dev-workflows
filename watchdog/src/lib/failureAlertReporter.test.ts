import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createGitHubIssueClient,
  GitHubAccessError,
  keepExactTaskMatches,
  newestCommentByIssue,
  recentCommentsPath,
  runFailureAlertSweep,
  type FiledResult,
  type GitHubIssueClient,
} from "./failureAlertReporter.js";
import type { RawRun } from "./failureAlertCore.js";
import { MONITORED_PROJECTS } from "./failureRepoMap.js";

function run(overrides: Partial<RawRun> & { taskIdentifier: string; status: string; createdAt: string }): RawRun {
  return {
    id: overrides.id ?? `run_${Math.random().toString(36).slice(2)}`,
    friendlyId: overrides.friendlyId ?? null,
    version: overrides.version ?? "v1",
    error: overrides.error,
    ...overrides,
  };
}

type FakeIssue = {
  number: number;
  title: string;
  body: string;
  comments: string[];
  state: "open" | "closed";
};

/** A fake GitHubIssueClient with in-memory state, keyed by the repo it was built for. */
function makeFakeClientFactory() {
  const issuesByRepo = new Map<string, FakeIssue[]>();
  let nextNumber = 1;

  const factory = (_ghToken: string, repo: string): GitHubIssueClient => {
    const issues = (): FakeIssue[] => issuesByRepo.get(repo) ?? issuesByRepo.set(repo, []).get(repo)!;
    const find = (number: number): FakeIssue => issues().find((i) => i.number === number)!;
    return {
      async listIssues() {
        return issues().map((i) => ({
          number: i.number,
          html_url: `https://github.com/${repo}/issues/${i.number}`,
          title: i.title,
          body: i.body,
          state: i.state,
          closedAt: i.state === "closed" ? new Date() : null,
        }));
      },
      async listCommentTimes() {
        // Every comment counts as "just now".
        return new Map(issues().filter((i) => i.comments.length > 0).map((i) => [i.number, new Date()]));
      },
      async createIssue(title, body) {
        const number = nextNumber++;
        issues().push({ number, title, body, comments: [], state: "open" });
        return { number, html_url: `https://github.com/${repo}/issues/${number}` };
      },
      async commentOnIssue(issueNumber, body) {
        find(issueNumber).comments.push(body);
      },
      async closeIssue(issueNumber) {
        find(issueNumber).state = "closed";
      },
    };
  };

  return { factory, issuesByRepo };
}

/** Seed a pre-migration issue (no task marker, only the fingerprint marker +
 * the old title convention) directly into the fake store, bypassing
 * `createIssue` -- this is what #219-#228 (filed before this change) look
 * like today. */
function seedLegacyIssue(
  issuesByRepo: Map<string, FakeIssue[]>,
  repo: string,
  issue: { number: number; taskId: string; project: string; fingerprint: string }
): void {
  const arr = issuesByRepo.get(repo) ?? [];
  arr.push({
    number: issue.number,
    title: `${issue.taskId}: 1 consecutive failures (${issue.project})`,
    body: `some body\n\n<!-- trigger-failure:${issue.fingerprint} -->`,
    comments: [],
    state: "open",
  });
  issuesByRepo.set(repo, arr);
}

test("runFailureAlertSweep: creates one issue per task with >=2 consecutive failures", async () => {
  const { factory, issuesByRepo } = makeFakeClientFactory();
  const runs: RawRun[] = [
    run({ taskIdentifier: "crew-rag-domo-scrape", status: "CRASHED", createdAt: "2026-09-26T10:00:00Z" }),
    run({ taskIdentifier: "crew-rag-domo-scrape", status: "CRASHED", createdAt: "2026-09-26T09:00:00Z" }),
  ];

  const result = await runFailureAlertSweep({
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey) => (projectKey === "watchdog" ? runs : []),
    makeClient: factory,
  });

  assert.equal(result.errors.length, 0);
  assert.equal(result.filed.length, 1);
  const filed = result.filed[0] as FiledResult;
  assert.equal(filed.action, "created");
  assert.equal(filed.repo, "hector-dcs/crew-rag-domo");
  assert.ok(issuesByRepo.get("hector-dcs/crew-rag-domo")?.length === 1);
});

test("runFailureAlertSweep: a single failure with a prior success on the SAME version is a one-off flake, does not file", async () => {
  const { factory } = makeFakeClientFactory();
  const runs: RawRun[] = [
    run({ taskIdentifier: "job-search", status: "CRASHED", createdAt: "2026-09-26T10:00:00Z", version: "v1" }),
    run({ taskIdentifier: "job-search", status: "COMPLETED", createdAt: "2026-09-26T09:00:00Z", version: "v1" }),
  ];

  const result = await runFailureAlertSweep({
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey) => (projectKey === "executive-assistant" ? runs : []),
    makeClient: factory,
  });

  assert.equal(result.filed.length, 0);
});

test("runFailureAlertSweep: a task's very first run ever failing does NOT file on its own (one failure is never enough)", async () => {
  const { factory } = makeFakeClientFactory();
  const runs: RawRun[] = [
    run({ taskIdentifier: "grafana-docs-ingest", status: "COMPLETED_WITH_ERRORS", createdAt: "2026-09-26T10:00:00Z" }),
  ];

  const result = await runFailureAlertSweep({
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey) => (projectKey === "watchdog" ? runs : []),
    makeClient: factory,
  });

  assert.equal(result.filed.length, 0);
});

test("runFailureAlertSweep: an existing open issue for the same fingerprint gets a comment (once), then throttles further comments within 24h", async () => {
  const { factory, issuesByRepo } = makeFakeClientFactory();
  const errorPayload = { name: "HTTPError", message: "private package index never declared" };
  const makeRuns = (): RawRun[] => [
    run({
      taskIdentifier: "crew-rag-domo-scrape",
      status: "CRASHED",
      createdAt: "2026-09-26T10:00:00Z",
      error: errorPayload,
    }),
    run({
      taskIdentifier: "crew-rag-domo-scrape",
      status: "CRASHED",
      createdAt: "2026-09-26T09:00:00Z",
      error: errorPayload,
    }),
  ];

  const deps = {
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey: string) => (projectKey === "watchdog" ? makeRuns() : []),
    makeClient: factory,
  };

  // Sweep 1: no open issue yet -> creates one.
  const first = await runFailureAlertSweep(deps);
  assert.equal(first.filed[0]!.action, "created");

  // Sweep 2 (e.g. 30 min later): the issue is open with the same
  // fingerprint and has NO comment yet -> posts the first comment.
  const second = await runFailureAlertSweep(deps);
  assert.equal(second.filed[0]!.action, "commented", "first comment on the existing issue is not throttled");

  // Sweep 3: a comment now exists (posted "just now" per the fake client)
  // -> throttled, at most one comment per issue per 24h.
  const third = await runFailureAlertSweep(deps);
  assert.equal(third.filed[0]!.action, "throttled", "a second comment within 24h is throttled");

  assert.equal(issuesByRepo.get("hector-dcs/crew-rag-domo")?.length, 1, "no duplicate issue created");
});

test("runFailureAlertSweep: falls back to the default repo when the owning repo 403s/404s", async () => {
  const calls: string[] = [];
  const fallbackFactory = (_ghToken: string, repo: string): GitHubIssueClient => {
    calls.push(repo);
    if (repo === "hector-dcs/crew-rag-domo") {
      return {
        listIssues: async () => {
          throw new GitHubAccessError("blocked", 404);
        },
        listCommentTimes: async () => new Map(),
        createIssue: async () => {
          throw new GitHubAccessError("blocked", 404);
        },
        commentOnIssue: async () => {
          throw new GitHubAccessError("blocked", 404);
        },
        closeIssue: async () => {
          throw new GitHubAccessError("blocked", 404);
        },
      };
    }
    return {
      async listIssues() {
        return [];
      },
      async createIssue(_title, body) {
        assert.ok(body.includes("hector-dcs/crew-rag-domo"), "fallback body must name the intended repo");
        return { number: 999, html_url: "https://github.com/jaewilson07/trigger-dev-workflows/issues/999" };
      },
      async commentOnIssue() {},
      async listCommentTimes() {
        return new Map();
      },
      async closeIssue() {},
    };
  };

  const runs: RawRun[] = [
    run({ taskIdentifier: "crew-rag-domo-scrape", status: "CRASHED", createdAt: "2026-09-26T10:00:00Z" }),
    run({ taskIdentifier: "crew-rag-domo-scrape", status: "CRASHED", createdAt: "2026-09-26T09:00:00Z" }),
  ];

  const result = await runFailureAlertSweep({
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey) => (projectKey === "watchdog" ? runs : []),
    makeClient: fallbackFactory,
  });

  assert.equal(result.filed.length, 1);
  assert.equal(result.filed[0]!.repo, "jaewilson07/trigger-dev-workflows");
  assert.equal(result.filed[0]!.issueNumber, 999);
});

test("runFailureAlertSweep: covers all three monitored projects by default", async () => {
  const seen: string[] = [];
  await runFailureAlertSweep({
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey) => {
      seen.push(projectKey);
      return [];
    },
    makeClient: makeFakeClientFactory().factory,
  });
  assert.deepEqual(
    seen.sort(),
    MONITORED_PROJECTS.map((p) => p.key).sort()
  );
});

test("runFailureAlertSweep: a GH token resolution failure fails the sweep, without the error's text", async () => {
  const sweeping = runFailureAlertSweep({
    resolveGhToken: async () => {
      throw new TypeError("answer body: ghp_leaked_by_the_secret_store");
    },
    fetchRuns: async () => [],
    fetchRunDetail: async () => ({}),
  });

  await assert.rejects(sweeping, (err: Error) => {
    assert.match(err.message, /resolveGhToken failed \(TypeError\)/);
    assert.doesNotMatch(`${err.message}\n${err.stack}\n${JSON.stringify(err)}`, /answer body|ghp_/);
    assert.equal(err.cause, undefined);
    return true;
  });
});

// ---------------------------------------------------------------------------
// Recovery: close-on-success (jaewilson07/trigger-dev-workflows#206 follow-up)
// ---------------------------------------------------------------------------

test("runFailureAlertSweep: when the newest run succeeds, any open issue the task filed gets a recovery comment and is closed", async () => {
  const { factory, issuesByRepo } = makeFakeClientFactory();
  const failingRuns = (): RawRun[] => [
    run({ taskIdentifier: "crew-rag-domo-scrape", status: "CRASHED", createdAt: "2026-09-26T09:00:00Z" }),
    run({ taskIdentifier: "crew-rag-domo-scrape", status: "CRASHED", createdAt: "2026-09-26T08:00:00Z" }),
  ];

  // Sweep 1: files the issue.
  const first = await runFailureAlertSweep({
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey) => (projectKey === "watchdog" ? failingRuns() : []),
    makeClient: factory,
  });
  assert.equal(first.filed[0]!.action, "created");
  const issueNumber = first.filed[0]!.issueNumber;

  // Sweep 2: the task's newest run now succeeds -> recover.
  const recoveryRuns: RawRun[] = [
    run({
      taskIdentifier: "crew-rag-domo-scrape",
      status: "COMPLETED",
      createdAt: "2026-09-26T10:00:00Z",
      friendlyId: "run_recovered",
    }),
    ...failingRuns(),
  ];
  const second = await runFailureAlertSweep({
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey) => (projectKey === "watchdog" ? recoveryRuns : []),
    makeClient: factory,
  });

  assert.equal(second.filed.length, 1);
  assert.equal(second.filed[0]!.action, "recovered");
  assert.equal(second.filed[0]!.issueNumber, issueNumber);

  const issue = issuesByRepo.get("hector-dcs/crew-rag-domo")!.find((i) => i.number === issueNumber)!;
  assert.equal(issue.state, "closed");
  assert.equal(issue.comments.length, 1);
  assert.match(issue.comments[0]!, /recovered: run run_recovered succeeded at 2026-09-26T10:00:00Z/);
});

test("runFailureAlertSweep: recovery is idempotent -- sweeping again after the issue is closed does not re-comment", async () => {
  const { factory, issuesByRepo } = makeFakeClientFactory();
  const failingRuns = (): RawRun[] => [
    run({ taskIdentifier: "crew-rag-domo-scrape", status: "CRASHED", createdAt: "2026-09-26T09:00:00Z" }),
    run({ taskIdentifier: "crew-rag-domo-scrape", status: "CRASHED", createdAt: "2026-09-26T08:00:00Z" }),
  ];
  const deps1 = {
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey: string) => (projectKey === "watchdog" ? failingRuns() : []),
    makeClient: factory,
  };
  const first = await runFailureAlertSweep(deps1);
  const issueNumber = first.filed[0]!.issueNumber;

  const recoveryRuns: RawRun[] = [
    run({ taskIdentifier: "crew-rag-domo-scrape", status: "COMPLETED", createdAt: "2026-09-26T10:00:00Z" }),
    ...failingRuns(),
  ];
  const deps2 = {
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey: string) => (projectKey === "watchdog" ? recoveryRuns : []),
    makeClient: factory,
  };

  const second = await runFailureAlertSweep(deps2);
  assert.equal(second.filed[0]!.action, "recovered");

  const third = await runFailureAlertSweep(deps2);
  assert.equal(third.filed.length, 0, "the issue is already closed -- it is no longer matched as open");

  const issue = issuesByRepo.get("hector-dcs/crew-rag-domo")!.find((i) => i.number === issueNumber)!;
  assert.equal(issue.comments.length, 1, "still only one recovery comment ever posted");
});

test("runFailureAlertSweep: recovery falls back to legacy matching (title prefix + trigger-failure marker) for an issue filed before the task marker existed", async () => {
  const { factory, issuesByRepo } = makeFakeClientFactory();
  seedLegacyIssue(issuesByRepo, "jaewilson07/trigger-dev-workflows", {
    number: 226,
    taskId: "infra-deliver-gdoc",
    project: "watchdog",
    fingerprint: "516988b8dcfb09b1",
  });

  const recoveryRuns: RawRun[] = [
    run({
      taskIdentifier: "infra-deliver-gdoc",
      status: "COMPLETED",
      createdAt: "2026-09-27T09:00:00Z",
      friendlyId: "run_fixed",
    }),
    run({ taskIdentifier: "infra-deliver-gdoc", status: "CRASHED", createdAt: "2026-09-26T14:00:00Z" }),
  ];

  const result = await runFailureAlertSweep({
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey) => (projectKey === "watchdog" ? recoveryRuns : []),
    makeClient: factory,
  });

  assert.equal(result.filed.length, 1);
  assert.equal(result.filed[0]!.action, "recovered");
  assert.equal(result.filed[0]!.issueNumber, 226);
  const issue = issuesByRepo.get("jaewilson07/trigger-dev-workflows")!.find((i) => i.number === 226)!;
  assert.equal(issue.state, "closed");
});

test("runFailureAlertSweep: recovery never touches an open issue that has no trigger-failure marker at all", async () => {
  const { factory, issuesByRepo } = makeFakeClientFactory();
  // An unrelated issue that happens to share a title prefix, but was never
  // filed by this watchdog (no trigger-failure marker anywhere in the body).
  issuesByRepo.set("jaewilson07/trigger-dev-workflows", [
    { number: 42, title: "infra-deliver-gdoc: rewrite the delivery pipeline", body: "unrelated human-filed issue", comments: [], state: "open" },
  ]);

  const recoveryRuns: RawRun[] = [
    run({ taskIdentifier: "infra-deliver-gdoc", status: "COMPLETED", createdAt: "2026-09-27T09:00:00Z" }),
  ];

  const result = await runFailureAlertSweep({
    resolveGhToken: async () => "fake-token",
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey) => (projectKey === "watchdog" ? recoveryRuns : []),
    makeClient: factory,
  });

  assert.equal(result.filed.length, 0);
  const issue = issuesByRepo.get("jaewilson07/trigger-dev-workflows")!.find((i) => i.number === 42)!;
  assert.equal(issue.state, "open", "untouched");
  assert.equal(issue.comments.length, 0);
});

// ---------------------------------------------------------------------------
// Real error detail (jaewilson07/trigger-dev-workflows#206 follow-up)
// ---------------------------------------------------------------------------

test("runFailureAlertSweep: a newly created issue uses the REAL error fetched from run detail, not the list endpoint's fallback", async () => {
  const { factory, issuesByRepo } = makeFakeClientFactory();
  const runs: RawRun[] = [
    run({
      taskIdentifier: "crew-rag-domo-scrape",
      status: "CRASHED",
      createdAt: "2026-09-26T10:00:00Z",
      friendlyId: "run_newest",
    }),
    run({ taskIdentifier: "crew-rag-domo-scrape", status: "CRASHED", createdAt: "2026-09-26T09:00:00Z" }),
  ];

  const result = await runFailureAlertSweep({
    resolveGhToken: async () => "fake-token",
    fetchRuns: async (projectKey) => (projectKey === "watchdog" ? runs : []),
    fetchRunDetail: async (_projectKey, runId) => {
      assert.equal(runId, "run_newest", "fetches detail for the newest failing run in the streak");
      return { error: { name: "HTTPError", message: "private package index never declared" } };
    },
    makeClient: factory,
  });

  assert.equal(result.filed.length, 1);
  const issue = issuesByRepo.get("hector-dcs/crew-rag-domo")![0]!;
  assert.ok(issue.body.includes("private package index never declared"));
  assert.ok(!issue.body.includes("run ended with status"));
});

test("runFailureAlertSweep: when fetching run detail fails, the issue keeps the fallback text but says retrieval failed", async () => {
  const { factory, issuesByRepo } = makeFakeClientFactory();
  const runs: RawRun[] = [
    run({ taskIdentifier: "crew-rag-domo-scrape", status: "CRASHED", createdAt: "2026-09-26T10:00:00Z" }),
    run({ taskIdentifier: "crew-rag-domo-scrape", status: "CRASHED", createdAt: "2026-09-26T09:00:00Z" }),
  ];

  const result = await runFailureAlertSweep({
    resolveGhToken: async () => "fake-token",
    fetchRuns: async (projectKey) => (projectKey === "watchdog" ? runs : []),
    fetchRunDetail: async () => {
      throw new Error("GET /api/v3/runs/run_newest failed with 500");
    },
    makeClient: factory,
  });

  assert.equal(result.filed.length, 1);
  const issue = issuesByRepo.get("hector-dcs/crew-rag-domo")![0]!;
  assert.ok(issue.body.includes("run ended with status"));
  assert.ok(issue.body.includes("error detail unavailable: GET /api/v3/runs/run_newest failed with 500"));
});

test("keepExactTaskMatches: GitHub's fuzzy phrase search can't close a different task's issue", () => {
  // GitHub tokenizes on `-` and `:`, so searching for the phrase
  // "trigger-failure-task:job-search" also returns job-search-api's issue.
  // Closing that one on job-search's recovery would hide a live failure.
  const items = [
    { number: 1, html_url: "u1", title: "job-search: 2 consecutive failures (ea)", body: "x\n<!-- trigger-failure-task:job-search -->" },
    { number: 2, html_url: "u2", title: "job-search-api: 2 consecutive failures (ea)", body: "x\n<!-- trigger-failure-task:job-search-api -->" },
    { number: 3, html_url: "u3", title: "job-search: 2 consecutive failures (ea)", body: "legacy\n<!-- trigger-failure:516988b8dcfb09b1 -->" },
    { number: 4, html_url: "u4", title: "job-search-api: 3 consecutive failures (ea)", body: "legacy\n<!-- trigger-failure:0a1b2c3d4e5f6071 -->" },
    { number: 5, html_url: "u5", title: "job-search: someone's hand-written issue", body: "no marker" },
  ];
  assert.deepEqual(
    keepExactTaskMatches(items, "job-search", "marker").map((i) => i.number),
    [1],
  );
  assert.deepEqual(
    keepExactTaskMatches(items, "job-search", "legacy").map((i) => i.number),
    [3],
  );
});

test("comment throttle reads the NEWEST comment of each issue, not the first one listed", () => {
  // The comment list is oldest first, so taking the first one returned the
  // first comment ever and the 24h throttle never engaged: #221 got a comment
  // every 30 minutes on 2026-09-27.
  const comment = (number: number, created_at: string) => ({ created_at, issue_url: `https://api.github.com/x/${number}` });
  const newest = newestCommentByIssue([
    comment(221, "2026-09-26T19:00:00Z"),
    comment(221, "2026-09-27T23:00:00Z"),
    comment(5, "2026-09-27T22:30:00Z"),
  ]);

  assert.equal(newest.get(221)?.toISOString(), "2026-09-27T23:00:00.000Z");
  assert.equal(newest.get(5)?.toISOString(), "2026-09-27T22:30:00.000Z");
  assert.equal(newest.get(9), undefined);

  const path = recentCommentsPath("o/r", new Date("2026-09-26T23:30:00Z"));
  assert.match(path, /^\/repos\/o\/r\/issues\/comments\?/);
  assert.match(path, /since=2026-09-26T23%3A30%3A00\.000Z/);
});

// ---------------------------------------------------------------------------
// The real GitHub client against a fake GitHub (#391)
// ---------------------------------------------------------------------------

const TOKEN = "ghp_fake_token_for_tests";
const DEFAULT_REPO = "jaewilson07/trigger-dev-workflows";
const DOMO_REPO = "hector-dcs/crew-rag-domo";
const SWEEP_NOW = new Date("2027-01-02T12:00:00Z");

type HubIssue = {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  closed_at: string | null;
  pull_request?: object;
  author_association: string;
  user: { login: string };
};

/** The account whose token the sweep uses. */
const SELF = "sweep-account";

function hubIssue(number: number, taskId: string, overrides: Partial<HubIssue> & { project?: string } = {}): HubIssue {
  const { project = "watchdog", ...rest } = overrides;
  return {
    number,
    title: `${taskId}: 2 consecutive failures (${project})`,
    body: `**Project:** ${project}\n\n<!-- trigger-failure:0123456789abcdef -->\n<!-- trigger-failure-task:${taskId} -->`,
    state: "open",
    closed_at: null,
    author_association: "OWNER",
    user: { login: SELF },
    ...rest,
  };
}

function closedAt(number: number, taskId: string, at: string, overrides: Parameters<typeof hubIssue>[2] = {}): HubIssue {
  return hubIssue(number, taskId, { state: "closed", closed_at: at, ...overrides });
}

/**
 * GitHub's REST API as far as the client uses it: the issues list (pull
 * requests included, cursor paging through `Link`), comment lists, search
 * (open issues only) and the three writes.
 */
function fakeGitHub(
  issuesByRepo: Record<string, HubIssue[]> = {},
  intercept: (method: string, url: URL) => Response | undefined = () => undefined,
  /** What GitHub calls the sweep's own account on the issues it files. */
  selfAssociation = "OWNER",
) {
  const repos = new Map(Object.entries(issuesByRepo));
  const comments: Array<{ repo: string; number: number; body: string; created_at: string }> = [];
  const requests: Array<{ method: string; url: URL }> = [];
  let nextNumber = 1000;
  const issuesOf = (repo: string): HubIssue[] => repos.get(repo) ?? repos.set(repo, []).get(repo)!;

  function page(url: URL, all: unknown[]): Response {
    const size = Number(url.searchParams.get("per_page") ?? 30);
    const start = Number(url.searchParams.get("after") ?? 0);
    const headers: Record<string, string> = {};
    if (start + size < all.length) {
      const next = new URL(url);
      next.searchParams.set("after", String(start + size));
      headers.link = `<${next}>; rel="next"`;
    }
    return Response.json(all.slice(start, start + size), { headers });
  }

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    requests.push({ method, url });
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(new Headers(init?.headers).get("Authorization"), `Bearer ${TOKEN}`);
    const intercepted = intercept(method, url);
    if (intercepted) return intercepted;

    if (url.pathname === "/user") return Response.json({ login: SELF });

    if (url.pathname === "/search/issues") {
      const q = url.searchParams.get("q")!;
      const [bodyPhrase, titlePhrase] = [...q.matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
      const items = issuesOf(/repo:(\S+)/.exec(q)![1]!).filter(
        (i) => i.state === "open" && i.body.includes(bodyPhrase!) && i.title.includes(titlePhrase ?? ""),
      );
      return Response.json({ items });
    }

    const [, repo, rest] = /^\/repos\/([^/]+\/[^/]+)\/issues(.*)$/.exec(url.pathname)!;
    const sent = init?.body ? (JSON.parse(String(init.body)) as Record<string, string>) : {};
    const commentsPath = /^\/(\d+)\/comments$/.exec(rest!);

    if (method === "GET" && rest === "") {
      const state = url.searchParams.get("state") ?? "open";
      return page(url, issuesOf(repo!).filter((i) => state === "all" || i.state === state));
    }
    if (method === "GET" && (rest === "/comments" || commentsPath)) {
      const since = Date.parse(url.searchParams.get("since") ?? "1970-01-01");
      return page(
        url,
        comments
          .filter((c) => c.repo === repo && Date.parse(c.created_at) >= since)
          .filter((c) => !commentsPath || c.number === Number(commentsPath[1]))
          .map((c) => ({ created_at: c.created_at, issue_url: `https://api.github.com/repos/${repo}/issues/${c.number}` })),
      );
    }
    if (method === "POST" && rest === "") {
      const created: HubIssue = {
        number: nextNumber++,
        title: sent.title!,
        body: sent.body!,
        state: "open",
        closed_at: null,
        author_association: selfAssociation,
        user: { login: SELF },
      };
      issuesOf(repo!).push(created);
      return Response.json({ number: created.number, html_url: "https://example.invalid" }, { status: 201 });
    }
    if (method === "POST" && commentsPath) {
      comments.push({ repo: repo!, number: Number(commentsPath[1]), body: sent.body!, created_at: SWEEP_NOW.toISOString() });
      return Response.json({}, { status: 201 });
    }
    assert.equal(method, "PATCH");
    const issue = issuesOf(repo!).find((i) => i.number === Number(rest!.slice(1)))!;
    issue.state = "closed";
    issue.closed_at = SWEEP_NOW.toISOString();
    return Response.json({});
  }) as typeof fetch;

  return {
    fetchImpl,
    requests,
    comments,
    issuesOf,
    makeClient: (token: string, repo: string) => createGitHubIssueClient(token, repo, fetchImpl),
    /** `"repo#number"` of every issue created during the test. */
    created: () => [...repos].flatMap(([repo, list]) => list.filter((i) => i.number >= 1000).map((i) => `${repo}#${i.number}`)),
    reads: () => requests.filter((r) => r.method === "GET").length,
  };
}

/** Two failed runs of one task, the newer one at `newestAt`. */
function failing(taskId: string, newestAt = "2027-01-01T10:00:00Z"): RawRun[] {
  const older = new Date(Date.parse(newestAt) - 3_600_000).toISOString();
  return [
    run({ taskIdentifier: taskId, status: "FAILED", createdAt: newestAt }),
    run({ taskIdentifier: taskId, status: "FAILED", createdAt: older }),
  ];
}

function succeeded(taskId: string): RawRun[] {
  return [run({ taskIdentifier: taskId, status: "COMPLETED", createdAt: "2027-01-02T11:00:00Z" })];
}

function sweep(hub: ReturnType<typeof fakeGitHub>, runsByProject: Record<string, RawRun[]>, now = SWEEP_NOW) {
  return runFailureAlertSweep({
    now,
    resolveGhToken: async () => TOKEN,
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey) => runsByProject[projectKey] ?? [],
    makeClient: hub.makeClient,
  });
}

async function rejectsNaming(promise: Promise<unknown>, ...names: string[]): Promise<void> {
  await assert.rejects(promise, (err: Error) => {
    for (const name of names) assert.ok(err.message.includes(name), `"${err.message}" does not name ${name}`);
    assert.ok(!`${err.message}\n${err.stack}\n${JSON.stringify(err)}`.includes(TOKEN), "error holds the token");
    return true;
  });
}

test("an issue closed after the newest failing run is not filed again", async () => {
  const hub = fakeGitHub({ [DEFAULT_REPO]: [closedAt(1, "daily-report", "2027-01-01T18:00:00Z")] });

  const result = await sweep(hub, { watchdog: failing("daily-report") });

  assert.deepEqual(hub.created(), []);
  assert.deepEqual(hub.comments, []);
  assert.deepEqual(result.errors, []);
});

test("a failure newer than the closing is filed", async () => {
  const hub = fakeGitHub({ [DEFAULT_REPO]: [closedAt(1, "daily-report", "2027-01-01T09:30:00Z")] });

  await sweep(hub, { watchdog: failing("daily-report") });

  assert.deepEqual(hub.created(), [`${DEFAULT_REPO}#1000`]);
});

test("the latest closing counts when a task has several closed issues", async () => {
  const hub = fakeGitHub({
    [DEFAULT_REPO]: [
      closedAt(1, "daily-report", "2026-12-01T00:00:00Z"),
      closedAt(2, "daily-report", "2027-01-01T18:00:00Z"),
    ],
  });

  await sweep(hub, { watchdog: failing("daily-report") });

  assert.deepEqual(hub.created(), []);
});

test("a closed issue filed before the task marker still counts", async () => {
  const hub = fakeGitHub({
    [DEFAULT_REPO]: [
      closedAt(1, "daily-report", "2027-01-01T18:00:00Z", { body: "<!-- trigger-failure:0123456789abcdef -->" }),
    ],
  });

  await sweep(hub, { watchdog: failing("daily-report") });

  assert.deepEqual(hub.created(), []);
});

test("a closed issue of another task, another project or no task does not stop a filing", async () => {
  const at = "2027-01-01T18:00:00Z";
  for (const unmatched of [
    closedAt(1, "daily-report-weekly", at),
    closedAt(1, "deliver-notion", at, { project: "indb-blues" }),
    closedAt(1, "daily-report", at, { body: "no marker at all" }),
  ]) {
    const hub = fakeGitHub({ [DEFAULT_REPO]: [unmatched] });
    const taskId = unmatched.title.startsWith("deliver-notion") ? "deliver-notion" : "daily-report";

    await sweep(hub, { "executive-assistant": failing(taskId) });

    assert.equal(hub.created().length, 1, unmatched.title);
  }
});

test("a reopened issue is an open issue: it gets the comment, and no second issue", async () => {
  const hub = fakeGitHub();
  await sweep(hub, { watchdog: failing("daily-report") });
  await sweep(hub, { watchdog: succeeded("daily-report") });
  const [issue] = hub.issuesOf(DEFAULT_REPO);
  assert.equal(issue!.state, "closed");

  // A person reopens it; GitHub clears closed_at.
  issue!.state = "open";
  issue!.closed_at = null;
  const aDayLater = new Date(SWEEP_NOW.getTime() + 25 * 3_600_000);
  const result = await sweep(hub, { watchdog: failing("daily-report") }, aDayLater);

  assert.deepEqual(result.filed.map((f) => f.action), ["commented"]);
  assert.equal(hub.created().length, 1);
});

test("a pull request that quotes the markers is not an issue", async () => {
  const hub = fakeGitHub({
    [DEFAULT_REPO]: [
      closedAt(1, "daily-report", "2027-01-01T18:00:00Z", { pull_request: {} }),
      hubIssue(2, "recovering", { pull_request: {} }),
    ],
  });

  await sweep(hub, { watchdog: [...failing("daily-report"), ...succeeded("recovering")] });

  assert.equal(hub.created().length, 1);
  assert.deepEqual(hub.comments, []);
});

test("the number of GitHub reads does not grow with the number of tasks", async () => {
  async function readsFor(taskCount: number): Promise<number> {
    const hub = fakeGitHub();
    const ids = Array.from({ length: taskCount }, (_, i) => `task-${i}`);
    const broken = { watchdog: ids.flatMap((id) => failing(id)) };
    await sweep(hub, broken);
    await sweep(hub, broken); // comments on each
    hub.requests.length = 0;
    await sweep(hub, broken); // each is throttled
    await sweep(hub, { watchdog: ids.flatMap(succeeded) }); // each recovers
    return hub.reads();
  }

  assert.equal(await readsFor(25), await readsFor(1));
});

test("an issue beyond the first page of the list is found", async () => {
  const others = Array.from({ length: 250 }, (_, i) => hubIssue(i + 1, `other-${i}`));
  const hub = fakeGitHub({ [DEFAULT_REPO]: [...others, closedAt(900, "daily-report", "2027-01-01T18:00:00Z")] });

  await sweep(hub, { watchdog: failing("daily-report") });

  assert.deepEqual(hub.created(), []);
});

test("an issue list that cannot be read in full files nothing there, handles the other repos, then fails", async () => {
  const next = (url: string) => Response.json([], { headers: { link: `<${url}>; rel="next"` } });
  let pages = 0;
  const broken: Array<[RegExp, () => Response]> = [
    [/500/, () => new Response("boom", { status: 500 })],
    [/429/, () => new Response("slow down", { status: 429 })],
    [/rate limit/, () => new Response("API rate limit exceeded", { status: 403, headers: { "x-ratelimit-remaining": "0" } })],
    [/rate limit/, () => new Response("secondary", { status: 403, headers: { "retry-after": "60" } })],
    [/pages/, () => next(`https://api.github.com/repositories/1/issues?after=${++pages}`)],
    [/repeated/, () => next("https://api.github.com/repositories/1/issues?after=same")],
    [/another host/, () => next("https://example.invalid/issues")],
    [/200/, () => Response.json({ message: "not a list" })],
    [/TypeError/, () => {
      throw new TypeError(`Headers.append: "Bearer ${TOKEN}" is an invalid header value.`);
    }],
  ];
  for (const [reason, answer] of broken) {
    const hub = fakeGitHub({}, (method, url) =>
      method === "GET" && (url.pathname === `/repos/${DOMO_REPO}/issues` || url.pathname.startsWith("/repositories/"))
        ? answer()
        : undefined,
    );

    const sweeping = sweep(hub, {
      watchdog: [...failing("crew-rag-domo-scrape"), ...failing("daily-report")],
      "indb-blues": failing("blues-drop"),
    });

    await rejectsNaming(sweeping, DOMO_REPO);
    await assert.rejects(sweeping, reason);
    assert.deepEqual(hub.created(), [`${DEFAULT_REPO}#1000`, `${DEFAULT_REPO}#1001`], String(reason));
  }
});

test("an unreadable default repo files nothing and fails once, naming it", async () => {
  const hub = fakeGitHub({}, (method) => (method === "GET" ? new Response("boom", { status: 502 }) : undefined));

  const sweeping = sweep(hub, { watchdog: [...failing("one"), ...failing("two"), ...succeeded("three")] });

  await rejectsNaming(sweeping, DEFAULT_REPO);
  assert.equal(hub.reads(), 1);
  assert.deepEqual(hub.created(), []);
});

test("comments that cannot be read: no comment and no second issue, and the sweep fails", async () => {
  let refuse = false;
  const hub = fakeGitHub({}, (method, url) =>
    refuse && method === "GET" && url.pathname.endsWith("/comments")
      ? new Response("no", { status: 403 })
      : undefined,
  );
  await sweep(hub, { watchdog: failing("crew-rag-domo-scrape") });
  refuse = true;

  await rejectsNaming(sweep(hub, { watchdog: failing("crew-rag-domo-scrape") }), DOMO_REPO);

  assert.deepEqual(hub.created(), [`${DOMO_REPO}#1000`]);
  assert.deepEqual(hub.comments, []);
});

test("a repo that refuses the token falls back to the default, and its closed issues count there", async () => {
  const refused = (_method: string, url: URL) =>
    url.href.includes(DOMO_REPO) ? new Response("Not Found", { status: 404 }) : undefined;
  const hub = fakeGitHub({}, refused);

  await sweep(hub, { watchdog: failing("crew-rag-domo-scrape") });
  assert.deepEqual(hub.created(), [`${DEFAULT_REPO}#1000`]);

  const closed = fakeGitHub(
    { [DEFAULT_REPO]: [closedAt(1, "crew-rag-domo-scrape", "2027-01-01T18:00:00Z")] },
    refused,
  );
  await sweep(closed, { watchdog: failing("crew-rag-domo-scrape") });
  assert.deepEqual(closed.created(), []);
});

test("a repo that can be read but not written still falls back to the default", async () => {
  const hub = fakeGitHub({}, (method, url) =>
    method === "POST" && url.href.includes(DOMO_REPO) ? new Response("read only", { status: 403 }) : undefined,
  );

  await sweep(hub, { watchdog: failing("crew-rag-domo-scrape") });

  assert.deepEqual(hub.created(), [`${DEFAULT_REPO}#1000`]);
});

test("a project that cannot be read: the others are handled, then the sweep fails naming it", async () => {
  const hub = fakeGitHub();

  const sweeping = runFailureAlertSweep({
    now: SWEEP_NOW,
    resolveGhToken: async () => TOKEN,
    fetchRunDetail: async () => ({}),
    fetchRuns: async (projectKey) => {
      if (projectKey === "watchdog") throw new Error("more than 60 pages");
      return projectKey === "indb-blues" ? failing("blues-drop") : [];
    },
    makeClient: hub.makeClient,
  });

  await rejectsNaming(sweeping, "watchdog", "more than 60 pages");
  assert.equal(hub.created().length, 1);
});

// One task id in two projects, and what one sweep remembers (#391 review).

const EA = "executive-assistant";
const IB = "indb-blues";
const actions = (result: { filed: FiledResult[] }) => result.filed.map((f) => `${f.project} ${f.action}`);

for (const [broken, healthy] of [
  [EA, IB],
  [IB, EA],
] as const) {
  test(`${healthy}'s success does not close ${broken}'s issue for the same task id`, async () => {
    const hub = fakeGitHub();
    const runs = { [broken]: failing("deliver-notion"), [healthy]: succeeded("deliver-notion") };

    await sweep(hub, runs);
    const second = await sweep(hub, runs);
    const third = await sweep(hub, runs);

    assert.deepEqual(hub.issuesOf(DEFAULT_REPO).map((i) => i.state), ["open"]);
    assert.deepEqual(actions(second), [`${broken} commented`]);
    assert.deepEqual(actions(third), [`${broken} throttled`]);
  });

  test(`${broken}'s own success closes its issue, whatever ${healthy} does`, async () => {
    const hub = fakeGitHub();
    await sweep(hub, { [broken]: failing("deliver-notion"), [healthy]: succeeded("deliver-notion") });

    const result = await sweep(hub, { [broken]: succeeded("deliver-notion"), [healthy]: succeeded("deliver-notion") });

    assert.deepEqual(actions(result), [`${broken} recovered`]);
    assert.deepEqual(hub.issuesOf(DEFAULT_REPO).map((i) => i.state), ["closed"]);
  });
}

test("a failing run created at the moment the issue was closed is not filed again", async () => {
  const at = "2027-01-01T10:00:00Z";
  const hub = fakeGitHub({ [DEFAULT_REPO]: [closedAt(1, "daily-report", at)] });

  await sweep(hub, { watchdog: failing("daily-report", at) });

  assert.deepEqual(hub.created(), []);
});

test("an issue created in a sweep is seen by the rest of that sweep", async () => {
  const hub = fakeGitHub();

  const result = await sweep(hub, { [EA]: failing("deliver-notion"), [IB]: failing("deliver-notion") });

  assert.deepEqual(actions(result), [`${EA} created`, `${IB} commented`]);
  assert.equal(hub.created().length, 1);
});

test("a comment posted in a sweep throttles the rest of that sweep", async () => {
  const hub = fakeGitHub();
  await sweep(hub, { [EA]: failing("deliver-notion") });

  const result = await sweep(hub, { [EA]: failing("deliver-notion"), [IB]: failing("deliver-notion") });

  assert.deepEqual(actions(result), [`${EA} commented`, `${IB} throttled`]);
  assert.equal(hub.comments.length, 1);
});

/** An open issue that names no project, so it belongs to either. */
function unplaced(): HubIssue {
  return hubIssue(1, "deliver-notion", {
    body: "<!-- trigger-failure:0123456789abcdef -->\n<!-- trigger-failure-task:deliver-notion -->",
  });
}

test("an issue closed in a sweep is not closed again by that sweep", async () => {
  const hub = fakeGitHub({ [DEFAULT_REPO]: [unplaced()] });

  const result = await sweep(hub, { [EA]: succeeded("deliver-notion"), [IB]: succeeded("deliver-notion") });

  assert.deepEqual(actions(result), [`${EA} recovered`]);
  assert.equal(hub.comments.length, 1);
});

test("an issue closed in a sweep counts as closed for the rest of that sweep", async () => {
  const hub = fakeGitHub({ [DEFAULT_REPO]: [unplaced()] });

  const result = await sweep(hub, { [EA]: succeeded("deliver-notion"), [IB]: failing("deliver-notion") });

  assert.deepEqual(actions(result), [`${EA} recovered`, `${IB} already-closed`]);
  assert.deepEqual(hub.created(), []);
});

// Who may speak for the sweep, issues in the fallback repo, and missing run detail (#392).

const SPACE_REPO = "jaewilson07/datacrew-space";
const OUTSIDER = { user: { login: "passer-by" }, author_association: "NONE" };
const LATE = "2027-01-01T18:00:00Z";

/** The owning repo can be read but refuses every write. */
const readOnlyDomo = (method: string, url: URL): Response | undefined =>
  method !== "GET" && url.href.includes(DOMO_REPO) ? new Response("read only", { status: 403 }) : undefined;

test("a recovered task closes the issue filed in the fallback repo when the owner only refuses writes", async () => {
  const hub = fakeGitHub({}, readOnlyDomo);
  await sweep(hub, { watchdog: failing("crew-rag-domo-scrape") });

  const result = await sweep(hub, { watchdog: succeeded("crew-rag-domo-scrape") });

  assert.deepEqual(actions(result), ["watchdog recovered"]);
  assert.deepEqual(hub.issuesOf(DEFAULT_REPO).map((i) => i.state), ["closed"]);
});

test("a recovered task closes its issues in the owning repo and in the fallback repo", async () => {
  const hub = fakeGitHub({
    [DOMO_REPO]: [hubIssue(1, "crew-rag-domo-scrape")],
    [DEFAULT_REPO]: [hubIssue(2, "crew-rag-domo-scrape"), hubIssue(3, "crew-rag-domo-scrape", { project: "indb-blues" })],
  });

  await sweep(hub, { watchdog: succeeded("crew-rag-domo-scrape") });

  assert.deepEqual(hub.issuesOf(DOMO_REPO).map((i) => i.state), ["closed"]);
  assert.deepEqual(hub.issuesOf(DEFAULT_REPO).map((i) => i.state), ["closed", "open"]);
});

test("a refused close in the owning repo is recorded, and the fallback repo is still closed", async () => {
  const hub = fakeGitHub(
    { [DOMO_REPO]: [hubIssue(1, "crew-rag-domo-scrape")], [DEFAULT_REPO]: [hubIssue(2, "crew-rag-domo-scrape")] },
    readOnlyDomo,
  );

  const result = await sweep(hub, { watchdog: succeeded("crew-rag-domo-scrape") });

  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0]!, /watchdog\/crew-rag-domo-scrape: .*403/);
  assert.deepEqual(hub.issuesOf(DEFAULT_REPO).map((i) => i.state), ["closed"]);
});

test("an unreadable owning repo does not keep the fallback repo's issue open", async () => {
  const hub = fakeGitHub({ [DEFAULT_REPO]: [hubIssue(1, "crew-rag-domo-scrape")] }, (_method, url) =>
    url.href.includes(DOMO_REPO) ? new Response("boom", { status: 500 }) : undefined,
  );

  await rejectsNaming(sweep(hub, { watchdog: succeeded("crew-rag-domo-scrape") }), DOMO_REPO);

  assert.deepEqual(hub.issuesOf(DEFAULT_REPO).map((i) => i.state), ["closed"]);
});

test("recovery in the fallback repo adds no read per task", async () => {
  async function readsFor(taskIds: string[]): Promise<number> {
    const hub = fakeGitHub();
    await sweep(hub, { watchdog: taskIds.flatMap(succeeded) });
    return hub.reads();
  }

  const one = await readsFor(["domo-docs-report"]);
  assert.equal(one, 2);
  assert.equal(await readsFor(["domo-docs-report", "domo-community-journal", "slack-community-journal"]), one);
});

/** A sweep whose run detail cannot be fetched, or answers `error`. */
function sweepWithDetail(hub: ReturnType<typeof fakeGitHub>, runs: Record<string, RawRun[]>, error: string | null) {
  return runFailureAlertSweep({
    now: SWEEP_NOW,
    resolveGhToken: async () => TOKEN,
    fetchRunDetail: async () => {
      if (error === null) throw new Error("detail answered 500");
      return { error: { name: "Error", message: error } };
    },
    fetchRuns: async (projectKey) => runs[projectKey] ?? [],
    makeClient: hub.makeClient,
  });
}

const RUNS = { watchdog: failing("daily-report") };

test("with run detail unavailable, the task's open issue takes the failure", async () => {
  const hub = fakeGitHub();
  await sweepWithDetail(hub, RUNS, "disk full");

  const result = await sweepWithDetail(hub, RUNS, null);

  assert.deepEqual(actions(result), ["watchdog commented"]);
  assert.equal(hub.created().length, 1);
});

test("with run detail unavailable, an open issue in the fallback repo takes the failure", async () => {
  const hub = fakeGitHub({ [DEFAULT_REPO]: [hubIssue(1, "crew-rag-domo-scrape")] });

  const result = await sweepWithDetail(hub, { watchdog: failing("crew-rag-domo-scrape") }, null);

  assert.deepEqual(actions(result), ["watchdog commented"]);
  assert.deepEqual(hub.created(), []);
});

test("with run detail unavailable, a closed issue or another project's does not take the failure", async () => {
  const hub = fakeGitHub({
    [DEFAULT_REPO]: [
      closedAt(1, "daily-report", "2026-12-01T00:00:00Z"),
      hubIssue(2, "daily-report", { project: "indb-blues" }),
    ],
  });

  await sweepWithDetail(hub, RUNS, null);

  assert.equal(hub.created().length, 1);
  assert.deepEqual(hub.comments, []);
});

test("with run detail available, a different error of the same task gets its own issue", async () => {
  const hub = fakeGitHub();
  await sweepWithDetail(hub, RUNS, "disk full");

  await sweepWithDetail(hub, RUNS, "token expired");

  assert.equal(hub.created().length, 2);
});

for (const author_association of ["NONE", "CONTRIBUTOR", "FIRST_TIMER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN"]) {
  test(`a closed issue from a ${author_association} account does not suppress`, async () => {
    const hub = fakeGitHub({
      [DEFAULT_REPO]: [closedAt(1, "daily-report", LATE, { ...OUTSIDER, author_association })],
    });

    await sweep(hub, RUNS);

    assert.equal(hub.created().length, 1);
  });
}

for (const author_association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
  test(`a closed issue from another ${author_association} account suppresses`, async () => {
    const hub = fakeGitHub({
      [DEFAULT_REPO]: [closedAt(1, "daily-report", LATE, { user: { login: "teammate" }, author_association })],
    });

    await sweep(hub, RUNS);

    assert.deepEqual(hub.created(), []);
  });
}

test("an outsider's open issue is not commented on, does not absorb and is not closed", async () => {
  // The fingerprint this failure would have, taken from an issue the sweep files.
  const model = fakeGitHub();
  await sweep(model, RUNS);
  const copied = { ...model.issuesOf(DEFAULT_REPO)[0]!, ...OUTSIDER, number: 1 };

  for (const detailAvailable of [true, false]) {
    const hub = fakeGitHub({ [DEFAULT_REPO]: [{ ...copied }] });
    await (detailAvailable ? sweep(hub, RUNS) : sweepWithDetail(hub, RUNS, null));
    assert.equal(hub.created().length, 1, `detail available: ${detailAvailable}`);
    assert.deepEqual(hub.comments, []);
  }

  const hub = fakeGitHub({ [DEFAULT_REPO]: [{ ...copied }] });
  await sweep(hub, { watchdog: succeeded("daily-report") });
  assert.deepEqual(hub.issuesOf(DEFAULT_REPO).map((i) => i.state), ["open"]);
  assert.deepEqual(hub.comments, []);
});

test("the sweep's own issues count even where GitHub calls its account an outsider", async () => {
  const hub = fakeGitHub({}, undefined, "NONE");
  await sweep(hub, RUNS);

  const result = await sweep(hub, RUNS);

  assert.deepEqual(actions(result), ["watchdog commented"]);
  assert.equal(hub.created().length, 1);
});

test("the sweep asks who it is only when an outsider's marked issue needs it", async () => {
  const asked = (hub: ReturnType<typeof fakeGitHub>) => hub.requests.filter((r) => r.url.pathname === "/user").length;

  const clean = fakeGitHub({ [DEFAULT_REPO]: [hubIssue(1, "other"), hubIssue(2, "x", { ...OUTSIDER, body: "hi" })] });
  await sweep(clean, RUNS);
  assert.equal(asked(clean), 0);

  const marked = fakeGitHub({ [DEFAULT_REPO]: [hubIssue(1, "other", OUTSIDER), hubIssue(2, "more", OUTSIDER)] });
  await sweep(marked, { watchdog: [...failing("one"), ...failing("two")] });
  assert.equal(asked(marked), 1);
});

test("if the sweep cannot learn who it is, it files nothing there and fails", async () => {
  const hub = fakeGitHub({ [DEFAULT_REPO]: [hubIssue(1, "other", OUTSIDER)] }, (_method, url) =>
    url.pathname === "/user" ? new Response("no", { status: 500 }) : undefined,
  );

  await rejectsNaming(sweep(hub, RUNS), DEFAULT_REPO);

  assert.deepEqual(hub.created(), []);
});
