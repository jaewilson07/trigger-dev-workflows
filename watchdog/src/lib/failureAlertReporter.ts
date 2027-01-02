/**
 * IO shell for the failure-alert watchdog task
 * (jaewilson07/trigger-dev-workflows#206). Files/comments-on GitHub issues
 * for tasks `failureAlertCore.ts` decides warrant one. Everything
 * decision-y lives in that pure module; this file is GitHub API calls and
 * sweep wiring.
 *
 * Deliberately has NO import of `@datacrew/trigger-shared` (see
 * `failureAlertFetch.ts`'s doc comment for why) — `fetchRuns` is a required
 * dependency of `runFailureAlertSweep`, supplied by the real
 * `fetchRunsForProject` only at the trigger-task call site
 * (`../trigger/failureAlertReport.ts`), so this file and its tests stay on
 * relative-only imports and run under watchdog's plain `tsc`-then-`node
 * --test` harness.
 */

import {
  applyFetchedRunError,
  assessTaskRuns,
  buildFailureComment,
  buildFailureIssue,
  buildFallbackNote,
  buildRecoveryComment,
  groupRunsByTask,
  shouldThrottleComment,
  type FailureContext,
  type RawRun,
  type RunErrorFetchResult,
  type TaskAssessment,
} from "./failureAlertCore.js";
import { DEFAULT_OWNING_REPO, getOwningRepo, MONITORED_PROJECTS } from "./failureRepoMap.js";
import {
  buildFingerprintMarker,
  buildTaskMarker,
  extractFingerprintMarker,
  extractTaskMarker,
} from "./failureFingerprint.js";
import { redactSecrets } from "./redactSecrets.js";

const GITHUB_API_BASE_URL = "https://api.github.com";
const PAGE_SIZE = 100;
/** 10,000 issues and pull requests, or comments of one day, per repo. */
const MAX_PAGES = 100;
const REQUEST_TIMEOUT_MS = 30_000;
const LIST_DEADLINE_MS = 5 * 60_000;
const COMMENT_THROTTLE_MS = 24 * 3_600_000;
/** `author_association` values of people who may speak for the sweep. Anyone
 * can open an issue in a public repo, and carry the markers in it. */
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const ANY_MARKER_RE = /<!--\s*trigger-failure/;

/**
 * Raised when a GitHub API call returns 403/404 — the signal to fall back
 * to `DEFAULT_OWNING_REPO` (#206: "if the target repo returns 403/404 ...
 * fall back to filing in jaewilson07/trigger-dev-workflows").
 */
export class GitHubAccessError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "GitHubAccessError";
    this.status = status;
  }
}

/** A GitHub call that did not answer, was rate limited, or whose list could
 * not be read in full. Not a reason to file in another repo. */
export class GitHubRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubRequestError";
  }
}

/** A repo's issues or comments could not be read, so nothing is filed there. */
export class RepoUnreadError extends Error {
  repo: string;
  constructor(repo: string, what: string, cause: unknown) {
    super(`${repo}: failed to read ${what} — ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "RepoUnreadError";
    this.repo = repo;
  }
}

// ---------------------------------------------------------------------------
// GitHub issue client
// ---------------------------------------------------------------------------

export type GitHubIssueRef = { number: number; html_url: string };

export type RepoIssue = GitHubIssueRef & {
  title: string;
  body: string;
  state: "open" | "closed";
  /** `null` while open, including after a reopen. */
  closedAt: Date | null;
};

export type GitHubIssueClient = {
  /** Every issue of this client's repo, open and closed, without pull
   * requests and without issues from untrusted accounts. Throws rather than
   * return a shorter list. */
  listIssues(): Promise<RepoIssue[]>;
  /** Issue number -> time of its newest comment, for comments since `since`.
   * Throws rather than return a shorter list. */
  listCommentTimes(since: Date): Promise<Map<number, Date>>;
  createIssue(title: string, body: string, labels: string[]): Promise<GitHubIssueRef>;
  commentOnIssue(issueNumber: number, body: string): Promise<void>;
  /** Close an issue as resolved (`state_reason: "completed"`). */
  closeIssue(issueNumber: number): Promise<void>;
};

type IssueListItem = GitHubIssueRef & {
  title: string;
  body: string | null;
  state: "open" | "closed";
  closed_at: string | null;
  author_association: string;
  user: { login: string } | null;
  pull_request?: unknown;
};

/** A 403 is also how GitHub says "slow down". */
async function isRateLimit(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  if (res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0") return true;
  return /rate limit/i.test(await res.clone().text());
}

/**
 * `repo` is fixed per client instance (unlike `vendorDocsIngest.ts`'s
 * `createGitHubIssueClient`, which hardcodes its own single
 * `FAILURE_ISSUE_REPO`) — this one is built fresh per intended-owner repo,
 * and again against the fallback repo when the first attempt 403/404s.
 */
export function createGitHubIssueClient(
  ghToken: string,
  repo: string,
  fetchImpl: typeof fetch = fetch
): GitHubIssueClient {
  const headers = {
    Authorization: `Bearer ${ghToken}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "trigger-dev-workflows-failure-alert",
  };

  async function request(url: string, init?: RequestInit, deadline?: AbortSignal): Promise<Response> {
    const path = url.startsWith(GITHUB_API_BASE_URL) ? url.slice(GITHUB_API_BASE_URL.length) : url;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let res: Response;
    let rateLimited: boolean;
    try {
      res = await fetchImpl(url, {
        ...init,
        headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
        signal: deadline ? AbortSignal.any([deadline, timeout]) : timeout,
      });
      rateLimited = await isRateLimit(res);
    } catch (err) {
      // By name only: these messages can quote the Authorization header.
      throw new GitHubRequestError(
        `GitHub API ${path} failed with ${err instanceof Error ? err.name : typeof err} (no response)`,
      );
    }
    if (rateLimited) throw new GitHubRequestError(`GitHub API ${path} -> ${res.status} (rate limit)`);
    if (res.status === 403 || res.status === 404) {
      throw new GitHubAccessError(`GitHub API ${path} -> ${res.status}`, res.status);
    }
    return res;
  }

  /** Every page of a list, by the `Link` header: GitHub pages these by cursor. */
  async function readAllPages<T>(path: string): Promise<T[]> {
    const deadline = AbortSignal.timeout(LIST_DEADLINE_MS);
    const items: T[] = [];
    const seen = new Set<string>();
    let url = `${GITHUB_API_BASE_URL}${path}`;
    for (let page = 0; page < MAX_PAGES; page++) {
      seen.add(url);
      const res = await request(url, undefined, deadline);
      const fail = (what: string): GitHubRequestError =>
        new GitHubRequestError(`GitHub API ${path} -> ${res.status}: ${what}`);
      if (res.status !== 200) throw fail("request refused");
      let data: unknown;
      try {
        data = await res.json();
      } catch (err) {
        throw fail(`unreadable answer (${err instanceof Error ? err.name : typeof err})`);
      }
      if (!Array.isArray(data)) throw fail("no list in the answer");
      items.push(...(data as T[]));

      const next = /<([^>]*)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
      if (!next) return items;
      if (!next.startsWith(`${GITHUB_API_BASE_URL}/`)) throw fail("next page on another host");
      if (seen.has(next)) throw fail("repeated next page");
      url = next;
    }
    throw new GitHubRequestError(`GitHub API ${path}: more than ${MAX_PAGES} pages`);
  }

  async function write(method: string, path: string, body: unknown): Promise<Response> {
    return request(`${GITHUB_API_BASE_URL}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  /** The login the token belongs to. */
  async function ownLogin(): Promise<string> {
    let res: Response;
    let login: unknown;
    try {
      res = await request(`${GITHUB_API_BASE_URL}/user`);
      login = res.status === 200 ? ((await res.json()) as { login?: unknown }).login : undefined;
    } catch (err) {
      // Never an access error: a refusal here says nothing about the repo.
      if (err instanceof GitHubAccessError) throw new GitHubRequestError(err.message);
      if (err instanceof GitHubRequestError) throw err;
      throw new GitHubRequestError(`GitHub API /user: unreadable answer (${err instanceof Error ? err.name : typeof err})`);
    }
    if (typeof login !== "string") throw new GitHubRequestError(`GitHub API /user -> ${res.status}: no login`);
    return login;
  }

  /**
   * Issues from people with a say in the repo, and the sweep's own: GitHub can
   * call the token's account an outsider (it may file in a public repo it has
   * no role in), and ignoring its issues would file them again every sweep. Who
   * that account is, is only asked when an outsider's issue carries a marker.
   */
  async function trustedOnly(items: IssueListItem[]): Promise<IssueListItem[]> {
    const outsiders = items.filter((i) => !TRUSTED_ASSOCIATIONS.has(i.author_association));
    const self = outsiders.some((i) => ANY_MARKER_RE.test(i.body ?? "")) ? await ownLogin() : null;
    return items.filter(
      (i) => TRUSTED_ASSOCIATIONS.has(i.author_association) || (self !== null && i.user?.login === self),
    );
  }

  return {
    async listIssues() {
      // Oldest first, so an issue opened while paging lands at the end. No
      // `since`: an open issue may not have been updated for a long time. No
      // label filter: labels get changed by hand, and `createIssue` may file
      // without any.
      const items = await readAllPages<IssueListItem>(
        `/repos/${repo}/issues?state=all&sort=created&direction=asc&per_page=${PAGE_SIZE}`,
      );
      return (await trustedOnly(items.filter((i) => !i.pull_request)))
        .map((i) => ({
          number: i.number,
          html_url: i.html_url,
          title: i.title,
          body: i.body ?? "",
          state: i.state,
          closedAt: i.closed_at ? new Date(i.closed_at) : null,
        }));
    },

    async listCommentTimes(since) {
      const comments = await readAllPages<{ created_at: string; issue_url: string }>(
        recentCommentsPath(repo, since),
      );
      return newestCommentByIssue(comments);
    },

    async createIssue(title, body, labels) {
      const attempt = (withLabels: boolean): Promise<Response> =>
        write("POST", `/repos/${repo}/issues`, withLabels ? { title, body, labels } : { title, body });

      let res = await attempt(true);
      if (!res.ok && res.status === 422) {
        // Best-effort per #206: a label problem (e.g. an org that disabled
        // auto-creating labels) must not fail the whole run — retry with no
        // labels rather than lose the issue entirely.
        res = await attempt(false);
      }
      if (!res.ok) {
        throw new Error(`GitHub issue create failed: ${res.status} ${await res.text()}`);
      }
      return (await res.json()) as GitHubIssueRef;
    },

    async commentOnIssue(issueNumber, body) {
      const res = await write("POST", `/repos/${repo}/issues/${issueNumber}/comments`, { body });
      if (!res.ok) {
        throw new Error(`GitHub issue comment failed: ${res.status} ${await res.text()}`);
      }
    },

    async closeIssue(issueNumber) {
      const res = await write("PATCH", `/repos/${repo}/issues/${issueNumber}`, {
        state: "closed",
        state_reason: "completed",
      });
      if (!res.ok) {
        throw new Error(`GitHub issue close failed: ${res.status} ${await res.text()}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Matching, in memory — pure, so `failureAlertReporter.test.ts` can drive it
// without a network call.
// ---------------------------------------------------------------------------

/**
 * One list of a repo's recent comments, for every issue at once. The endpoint
 * lists oldest first unless told otherwise, so asking for one comment returned
 * the FIRST one and the 24h throttle never engaged (#221 was commented on every
 * 30 minutes): read every comment of the throttle window instead.
 */
export function recentCommentsPath(repo: string, since: Date): string {
  return `/repos/${repo}/issues/comments?per_page=${PAGE_SIZE}&since=${encodeURIComponent(since.toISOString())}`;
}

export function newestCommentByIssue(comments: Array<{ created_at: string; issue_url: string }>): Map<number, Date> {
  const newest = new Map<number, Date>();
  for (const c of comments) {
    const issueNumber = Number(c.issue_url.split("/").pop());
    const at = new Date(c.created_at);
    const known = newest.get(issueNumber);
    if (!known || at > known) newest.set(issueNumber, at);
  }
  return newest;
}

type MarkedIssue = GitHubIssueRef & { title?: string; body?: string | null };

/**
 * Keep only the issues that name exactly this task: the full task marker
 * (`job-search` must not match job-search-api's issue), or (legacy, pre-marker
 * issues) a fingerprint marker plus the exact `${taskId}: ` title prefix.
 */
export function keepExactTaskMatches(
  items: MarkedIssue[],
  taskId: string,
  mode: "marker" | "legacy",
): GitHubIssueRef[] {
  return items
    .filter((i) =>
      mode === "marker"
        ? (i.body ?? "").includes(buildTaskMarker(taskId))
        : (i.title ?? "").startsWith(`${taskId}: `) && extractFingerprintMarker(i.body ?? "") !== null,
    )
    .map((i) => ({ number: i.number, html_url: i.html_url }));
}

type ClosedIssue = { number: number; closedAt: Date };

/**
 * Whether `issue` is one `taskId` of `projectKey` filed: it names the task by
 * its marker or, filed before that existed, by title prefix and fingerprint
 * marker. The same task id exists in more than one project, so an issue that
 * names another project is not this one's; one that names none is.
 */
function belongsToTask(issue: RepoIssue, projectKey: string, taskId: string): boolean {
  const project = /^\*\*Project:\*\* (\S+)/m.exec(issue.body)?.[1];
  if (project && project !== projectKey) return false;
  const mode = extractTaskMarker(issue.body) === null ? "legacy" : "marker";
  return keepExactTaskMatches([issue], taskId, mode).length > 0;
}

function openIssuesOfTask(issues: RepoIssue[], projectKey: string, taskId: string): RepoIssue[] {
  return issues.filter((i) => i.state === "open" && belongsToTask(i, projectKey, taskId));
}

/**
 * The last closed of this task's closed issues, or `null`. Failures up to then
 * have been dealt with, whatever their error or the reason for closing. A
 * reopened issue is open, so it does not count.
 */
function lastClosedIssue(issues: RepoIssue[], projectKey: string, taskId: string): ClosedIssue | null {
  let last: ClosedIssue | null = null;
  for (const issue of issues) {
    if (issue.state !== "closed" || !issue.closedAt || !belongsToTask(issue, projectKey, taskId)) continue;
    if (!last || issue.closedAt > last.closedAt) last = { number: issue.number, closedAt: issue.closedAt };
  }
  return last;
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export type FiledAction = "created" | "commented" | "throttled" | "recovered" | "already-closed";

export type FiledResult = {
  project: string;
  taskId: string;
  action: FiledAction;
  repo: string;
  issueNumber: number;
};

export type SweepResult = {
  filed: FiledResult[];
  /** `"project/task: message"` — a fetch or GitHub-API failure for one
   * task/project never aborts the rest of the sweep (best-effort, matches
   * `withVendorDocsFailureReporting`'s "never mask other outcomes" rule). */
  errors: string[];
};

/** Thrown when the sweep could not see everything: no GitHub token, or (once
 * everything readable has been handled) a project's runs or a repo's issues
 * could not be read. Such a sweep must not look successful. */
export class SweepIncompleteError extends Error {
  result: SweepResult;
  constructor(unread: string[], result: SweepResult) {
    super(redactSecrets(`failure-alert sweep incomplete: ${unread.join("; ")}`));
    this.name = "SweepIncompleteError";
    this.result = result;
  }
}

type ClientFactory = (ghToken: string, repo: string) => GitHubIssueClient;

/** One repo for one sweep: its issues and recent comments are each read once,
 * on first use, and a failed read stays failed. */
type RepoSession = {
  client: GitHubIssueClient;
  issues(): Promise<RepoIssue[]>;
  commentTimes(): Promise<Map<number, Date>>;
};

function openRepoSessions(ghToken: string, makeClient: ClientFactory, now: Date): (repo: string) => RepoSession {
  const sessions = new Map<string, RepoSession>();
  return (repo) => {
    const known = sessions.get(repo);
    if (known) return known;

    const client = makeClient(ghToken, repo);
    let issues: Promise<RepoIssue[]> | undefined;
    let commentTimes: Promise<Map<number, Date>> | undefined;
    const session: RepoSession = {
      client,
      issues: () =>
        (issues ??= client.listIssues().catch((err: unknown) => {
          // A refusal is what the fallback repo is for; on that repo it is not.
          if (err instanceof GitHubAccessError && repo !== DEFAULT_OWNING_REPO) throw err;
          throw new RepoUnreadError(repo, "issues", err);
        })),
      commentTimes: () =>
        // Never a reason to fall back: the issue is here, so filing it
        // elsewhere would duplicate it.
        (commentTimes ??= client
          .listCommentTimes(new Date(now.getTime() - COMMENT_THROTTLE_MS))
          .catch((err: unknown) => {
            throw new RepoUnreadError(repo, "comments", err);
          })),
    };
    sessions.set(repo, session);
    return session;
  };
}

/** Where the sweep files a task's issues: its owner, and the fallback. */
function targetRepos(owningRepo: string): string[] {
  return [...new Set([owningRepo, DEFAULT_OWNING_REPO])];
}

/** The repo's issues, or none when it refuses to be read and another repo
 * stands in for it (the default repo's refusal is a `RepoUnreadError`). */
async function issuesIfAllowed(session: RepoSession): Promise<RepoIssue[]> {
  try {
    return await session.issues();
  } catch (err) {
    if (err instanceof GitHubAccessError) return [];
    throw err;
  }
}

async function reportOneFailure(
  ctx: FailureContext,
  detailUnavailable: boolean,
  repoSession: (repo: string) => RepoSession,
  now: Date
): Promise<FiledResult> {
  const { project, taskId, assessment } = ctx;
  const intendedRepo = getOwningRepo(project, taskId);

  const done = (repo: string, action: FiledAction, issueNumber: number): FiledResult =>
    ({ project, taskId, action, repo, issueNumber });

  async function addTo(repo: string, issueNumber: number): Promise<FiledResult> {
    const session = repoSession(repo);
    const times = await session.commentTimes();
    if (shouldThrottleComment(times.get(issueNumber) ?? null, now)) return done(repo, "throttled", issueNumber);
    await session.client.commentOnIssue(issueNumber, buildFailureComment(ctx));
    times.set(issueNumber, now);
    return done(repo, "commented", issueNumber);
  }

  async function fileAgainst(repo: string, fallbackFrom: string | null): Promise<FiledResult> {
    const session = repoSession(repo);
    const issue = buildFailureIssue(ctx);
    const issues = await session.issues();

    const marker = buildFingerprintMarker(issue.fingerprint);
    const existing = issues.find((i) => i.state === "open" && i.body.includes(marker));
    if (existing) return addTo(repo, existing.number);

    const closed = lastClosedIssue(issues, project, taskId);
    if (closed && new Date(assessment.streak[0]!.createdAt) <= closed.closedAt) {
      return done(repo, "already-closed", closed.number);
    }

    const body = fallbackFrom ? buildFallbackNote(fallbackFrom) + issue.body : issue.body;
    const created = await session.client.createIssue(issue.title, body, issue.labels);
    issues.push({ ...created, title: issue.title, body, state: "open", closedAt: null });
    return done(repo, "created", created.number);
  }

  // Without the run's error the fingerprint says nothing about which failure
  // this is, so any open issue of the task takes it.
  if (detailUnavailable) {
    for (const repo of targetRepos(intendedRepo)) {
      const open = openIssuesOfTask(await issuesIfAllowed(repoSession(repo)), project, taskId);
      const newest = open[open.length - 1];
      if (newest) return addTo(repo, newest.number);
    }
  }

  try {
    return await fileAgainst(intendedRepo, null);
  } catch (err) {
    if (err instanceof GitHubAccessError && intendedRepo !== DEFAULT_OWNING_REPO) {
      return await fileAgainst(DEFAULT_OWNING_REPO, intendedRepo);
    }
    throw err;
  }
}

/**
 * Recovery: `taskId`'s newest run succeeded — comment-and-close every open
 * issue it filed in `repo`. Called for the owning repo and for the fallback:
 * an issue lands there when the owner can be read but not written.
 */
async function closeRecoveredIssues(
  projectKey: string,
  taskId: string,
  recoveredRun: RawRun,
  repo: string,
  repoSession: (repo: string) => RepoSession,
  now: Date
): Promise<FiledResult[]> {
  const session = repoSession(repo);
  const comment = buildRecoveryComment(recoveredRun);

  const results: FiledResult[] = [];
  for (const issue of openIssuesOfTask(await issuesIfAllowed(session), projectKey, taskId)) {
    const { number } = issue;
    await session.client.commentOnIssue(number, comment);
    await session.client.closeIssue(number);
    issue.state = "closed";
    issue.closedAt = now;
    results.push({ project: projectKey, taskId, action: "recovered", repo, issueNumber: number });
  }
  return results;
}

export type SweepDeps = {
  /** No default — the real implementation (`fetchRunsForProject`,
   * `../lib/failureAlertFetch.ts`) needs `@datacrew/trigger-shared`, which
   * this file deliberately does not import (see the file-level comment). */
  fetchRuns: (projectKey: string, windowStart: Date) => Promise<RawRun[]>;
  /**
   * No default, same reasoning as `fetchRuns` — the real implementation
   * (`fetchRunDetailForProject`, `../lib/failureAlertFetch.ts`) also needs
   * `@datacrew/trigger-shared`. Fetches `GET /api/v3/runs/{runId}` for the
   * newest failing run of a task about to be filed/commented — the list
   * endpoint `fetchRuns` reads from doesn't carry `error`, which is why every
   * issue before this change said the useless `UnknownError: run ended with
   * status FAILED`.
   */
  fetchRunDetail: (projectKey: string, runId: string) => Promise<{ error?: unknown }>;
  resolveGhToken: () => Promise<string>;
  makeClient?: ClientFactory;
  now?: Date;
  /** How far back to look for runs. 7 days matches `trigger-deadman.mjs`'s
   * own freshness window default. */
  windowDays?: number;
};

/**
 * One sweep across all `MONITORED_PROJECTS`. A single project's or task's
 * failure is collected in `errors` and the rest is still handled. If a
 * project's runs or a repo's issues could not be read, it then throws
 * `SweepIncompleteError`. It throws the same at once without a GitHub token.
 */
export async function runFailureAlertSweep(deps: SweepDeps): Promise<SweepResult> {
  const now = deps.now ?? new Date();
  const windowStart = new Date(now.getTime() - (deps.windowDays ?? 7) * 24 * 3_600_000);
  const { fetchRuns, fetchRunDetail } = deps;
  const makeClient = deps.makeClient ?? ((token: string, repo: string) => createGitHubIssueClient(token, repo));

  const filed: FiledResult[] = [];
  const errors: string[] = [];
  const unreadProjects: string[] = [];
  const unreadRepos = new Map<string, string>();

  function recordTaskError(projectKey: string, taskId: string, err: unknown): void {
    if (err instanceof RepoUnreadError) unreadRepos.set(err.repo, err.message);
    else errors.push(`${projectKey}/${taskId}: ${err instanceof Error ? err.message : String(err)}`);
  }

  let ghToken: string;
  try {
    ghToken = await deps.resolveGhToken();
  } catch (err) {
    // By name only: the message can quote the secret store's answer.
    const failure = `resolveGhToken failed (${err instanceof Error ? err.name : typeof err})`;
    throw new SweepIncompleteError([failure], { filed, errors: [failure] });
  }

  const repoSession = openRepoSessions(ghToken, makeClient, now);

  for (const { key: projectKey } of MONITORED_PROJECTS) {
    let runs: RawRun[];
    try {
      runs = await fetchRuns(projectKey, windowStart);
    } catch (err) {
      unreadProjects.push(`${projectKey}: failed to fetch runs — ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    const byTask = groupRunsByTask(runs);
    for (const [taskId, taskRuns] of byTask) {
      const assessment = assessTaskRuns(taskId, taskRuns);

      if (assessment.shouldFile) {
        const newestFailingRun = assessment.streak[0]!;
        const runIdForDetail = newestFailingRun.friendlyId ?? newestFailingRun.id;

        let fetchResult: RunErrorFetchResult;
        try {
          const detail = await fetchRunDetail(projectKey, runIdForDetail);
          fetchResult = { ok: true, error: detail?.error };
        } catch (err) {
          fetchResult = { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
        const enrichedAssessment = applyFetchedRunError(assessment, fetchResult);

        try {
          const ctx = { project: projectKey, taskId, assessment: enrichedAssessment };
          filed.push(await reportOneFailure(ctx, !fetchResult.ok, repoSession, now));
        } catch (err) {
          recordTaskError(projectKey, taskId, err);
        }
        continue;
      }

      if (assessment.recoveredRun) {
        // Each repo on its own, so one that fails does not keep the other open.
        for (const repo of targetRepos(getOwningRepo(projectKey, taskId))) {
          try {
            const run = assessment.recoveredRun;
            filed.push(...(await closeRecoveredIssues(projectKey, taskId, run, repo, repoSession, now)));
          } catch (err) {
            recordTaskError(projectKey, taskId, err);
          }
        }
      }
    }
  }

  const unread = [...unreadProjects, ...unreadRepos.values()];
  errors.push(...unread);
  if (unread.length > 0) throw new SweepIncompleteError(unread, { filed, errors });
  return { filed, errors };
}
