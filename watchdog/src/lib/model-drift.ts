/**
 * Weekly model-drift watchdog — the self-hosted models on cubby vs. what the
 * HuggingFace Hub now says exists.
 *
 * Extends the dependency-drift seam (`infra-health.ts`'s `latestFromSource`,
 * `hf:` kind added there) rather than standing up a parallel system: the WHAT
 * lives in `../config/model-watch.json`, the decisions in this file (pure), the
 * scheduled entry point in `../trigger/modelDriftReport.ts`.
 *
 * ## State is GitHub, not a file
 *
 * Every filed issue carries hidden markers:
 *
 *   `<!-- model-drift:<repo>@<key> -->`   one per upstream change: the commit, or the
 *                                         hashes of `deployedFiles` when listed
 *   `<!-- model-drift-uncovered:<name> -->`  one per served model nobody watches
 *   `<!-- model-drift-family:<repo> -->`  one per newly seen family repo
 *   `<!-- model-drift-files:<json> -->`   file list at filing time, so the next
 *                                         issue for that repo can say which
 *                                         files are NEW rather than just "changed"
 *
 * The dedupe search deliberately spans open AND closed issues: closing an
 * issue means "seen, decided", and re-filing the same revision every week
 * would train the reader to ignore the label. A crash mid-run just repeats
 * the same searches next time, so the job is resumable and idempotent by
 * construction (same shape as `failureAlertReporter.ts`).
 *
 * No `@datacrew/trigger-shared` import: keeps this file on relative-only
 * imports so it runs under watchdog's plain `tsc`-then-`node --test` harness.
 */

import { createHash } from "node:crypto";


const HF_API = "https://huggingface.co/api/models";
const GITHUB_API = "https://api.github.com";

// ---------------------------------------------------------------------------
// Manifest types
// ---------------------------------------------------------------------------

/** A weight file as deployed: its path in the repo and the sha256 HuggingFace lists for it (LFS). */
export type DeployedFile = { path: string; sha256: string };

export type WatchedRepo = {
  repo: string;
  role: string;
  /**
   * The files we run, by content. When set, "changed" means one of them has different bytes upstream or is
   * gone; README edits and other quants are quiet. Record the hash of the file ON THE HOST, not upstream's.
   */
  deployedFiles?: DeployedFile[];
  /** Commit sha we run. When set, "changed" means upstream sha differs. */
  pinnedRevision?: string;
};

export type FamilyWatch = {
  author: string;
  search: string;
  /** Regex a repo id must match to count as a new family member. */
  pattern: string;
  flags?: string;
  /** ISO date overriding `watchSince`, for a family whose existing members were already reviewed. */
  since?: string;
};

export type WatchedModel = {
  id: string;
  name: string;
  deployedIn: string;
  /** Model names in llama-swap's config that this entry covers (see `coverage`). */
  servedAs?: string[];
  pinnedFiles: string[];
  repos: WatchedRepo[];
  families: FamilyWatch[];
};

export type ModelWatchManifest = {
  issueRepo: string;
  fallbackIssueRepo: string;
  issueLabels: string[];
  /** ISO date; anything created/modified after it and not pinned is "new". */
  watchSince: string;
  maxNewFamilyIssuesPerRun: number;
  filePattern: string;
  /**
   * The llama-swap config in `issueRepo` listing what is served. A name in it that no entry's `servedAs`
   * covers is reported, so swapping a model cannot leave this manifest watching the old one.
   */
  coverage?: { path: string; ignore: string[] };
  models: WatchedModel[];
};

// ---------------------------------------------------------------------------
// HuggingFace
// ---------------------------------------------------------------------------

export type HfModelInfo = {
  id: string;
  sha: string;
  lastModified: string;
  createdAt?: string;
  files: string[];
  /** sha256 by path, for LFS files. */
  hashes?: Record<string, string>;
};

export type HfFamilyHit = { id: string; createdAt: string };

export type HfClient = {
  model(repo: string): Promise<HfModelInfo>;
  search(author: string, search: string): Promise<HfFamilyHit[]>;
};

export function createHfClient(fetchImpl: typeof fetch = fetch, token?: string): HfClient {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  async function getJson(url: string): Promise<unknown> {
    // fetch follows the 307 HF answers with for a renamed repo.
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HuggingFace ${url} -> ${res.status}`);
    return res.json();
  }

  return {
    async model(repo) {
      const d = (await getJson(`${HF_API}/${repo}?blobs=true`)) as {
        id?: string;
        sha?: string;
        lastModified?: string;
        createdAt?: string;
        siblings?: Array<{ rfilename: string; lfs?: { sha256?: string } }>;
      };
      if (!d.sha || !d.lastModified) throw new Error(`HuggingFace ${repo}: response had no sha/lastModified`);
      return {
        id: d.id ?? repo,
        sha: d.sha,
        lastModified: d.lastModified,
        createdAt: d.createdAt,
        files: (d.siblings ?? []).map((s) => s.rfilename),
        hashes: Object.fromEntries(
          (d.siblings ?? []).flatMap((s) => (s.lfs?.sha256 ? [[s.rfilename, s.lfs.sha256] as const] : []))
        ),
      };
    },
    async search(author, search) {
      const q = new URLSearchParams({ author, search, sort: "createdAt", direction: "-1", limit: "100" });
      const d = (await getJson(`${HF_API}?${q}`)) as Array<{ id: string; createdAt?: string }>;
      return d.filter((m) => m.createdAt).map((m) => ({ id: m.id, createdAt: m.createdAt as string }));
    },
  };
}

// ---------------------------------------------------------------------------
// Pure decisions
// ---------------------------------------------------------------------------

export type RepoAssessment = {
  changed: boolean;
  reason: string;
};

/** Deployed files compare by content, pinned repos by commit, unpinned ones by lastModified vs `watchSince`. */
export function assessRepo(watched: WatchedRepo, info: HfModelInfo, watchSince: string): RepoAssessment {
  if (watched.deployedFiles?.length) {
    const hashes = info.hashes ?? {};
    // An API change that drops the hashes must not read as "every file is gone" or as "all current".
    if (!Object.keys(hashes).length) throw new Error(`HuggingFace ${watched.repo}: response had no file hashes`);
    const drift = watched.deployedFiles.flatMap((f) => {
      const upstream = hashes[f.path];
      if (!upstream) return [`\`${f.path}\` is no longer in the repo`];
      return upstream === f.sha256 ? [] : [`\`${f.path}\` was \`${f.sha256}\`, now \`${upstream}\``];
    });
    return drift.length
      ? { changed: true, reason: `deployed weights changed: ${drift.join("; ")}` }
      : { changed: false, reason: "every deployed file matches upstream" };
  }
  if (watched.pinnedRevision) {
    return watched.pinnedRevision === info.sha
      ? { changed: false, reason: "upstream sha equals the pinned revision" }
      : { changed: true, reason: `upstream sha ${short(info.sha)} differs from pinned ${short(watched.pinnedRevision)}` };
  }
  return Date.parse(info.lastModified) > Date.parse(watchSince)
    ? { changed: true, reason: `modified ${info.lastModified}, after watch baseline ${watchSince}` }
    : { changed: false, reason: "not modified since the watch baseline" };
}

export function short(sha: string): string {
  return sha.slice(0, 7);
}

export function matchesFamily(family: FamilyWatch, id: string): boolean {
  return new RegExp(family.pattern, family.flags ?? "").test(id);
}

/** Repos in a family search that are new, matching, and not already watched. */
export function newFamilyRepos(
  family: FamilyWatch,
  hits: HfFamilyHit[],
  alreadyWatched: Set<string>,
  watchSince: string
): HfFamilyHit[] {
  const since = Date.parse(family.since ?? watchSince);
  return hits.filter(
    (h) =>
      Date.parse(h.createdAt) > since &&
      !alreadyWatched.has(h.id.toLowerCase()) &&
      matchesFamily(family, h.id)
  );
}

export function interestingFiles(files: string[], filePattern: string): string[] {
  const re = new RegExp(filePattern, "i");
  return files.filter((f) => re.test(f));
}

/** Names under the top-level `models:` key of a llama-swap config. Throws when there are none. */
export function servedModelNames(configYaml: string): string[] {
  const names: string[] = [];
  let inModels = false;
  for (const line of configYaml.split(/\r?\n/)) {
    if (/^[^\s#]/.test(line)) inModels = /^models:\s*(#.*)?$/.test(line);
    const key = inModels ? line.match(/^ {2}(?:"([^"]+)"|'([^']+)'|([^\s#"'][^\s:]*)):\s*(#.*)?$/) : null;
    if (key) names.push(key[1] ?? key[2] ?? key[3]);
  }
  if (!names.length) throw new Error("llama-swap config has no entries under models:");
  return names;
}

/** Files present now that the previous snapshot did not have. `null` = no snapshot. */
export function diffFiles(previous: string[] | null, current: string[]): string[] | null {
  if (!previous) return null;
  const had = new Set(previous);
  return current.filter((f) => !had.has(f));
}

// ---------------------------------------------------------------------------
// Markers and issue bodies
// ---------------------------------------------------------------------------

export const revisionMarker = (repo: string, sha: string) => `model-drift:${repo}@${sha}`;
/**
 * What a revision issue is deduped on: the upstream content of the deployed files when they are listed (so
 * later README commits do not re-file the same weights), otherwise the commit. A digest, because GitHub's
 * issue search answers 422 to a query over 256 characters and one watched repo has 33 files.
 */
export function driftKey(watched: WatchedRepo, info: HfModelInfo): string {
  if (!watched.deployedFiles?.length) return info.sha;
  const content = watched.deployedFiles.map((f) => `${f.path}=${info.hashes?.[f.path] ?? "gone"}`).join("\n");
  return createHash("sha256").update(content).digest("hex");
}
export const coverageMarker = (name: string) => `model-drift-uncovered:${name}`;
export const familyMarker = (repo: string) => `model-drift-family:${repo}`;
/** Searched to find the previous snapshot of a repo (any revision). */
export const repoSearchMarker = (repo: string) => `model-drift:${repo}@`;

export function filesMarker(files: string[]): string {
  // `--` is illegal inside an HTML comment; file names never need it.
  return `<!-- model-drift-files:${JSON.stringify(files).replace(/--/g, "-\\u002d")} -->`;
}

export function parseFilesMarker(body: string): string[] | null {
  const m = body.match(/<!-- model-drift-files:(.*?) -->/s);
  if (!m) return null;
  try {
    const v = JSON.parse(m[1]);
    return Array.isArray(v) ? v.map(String) : null;
  } catch {
    return null;
  }
}

const PROBE_NOTE =
  "**Probe before deploy.** Do not swap this into a GPU_CRITICAL service directly. " +
  "Load it on GPU_BESTEFFORT first (quant, VRAM fit, tool-call/vision/embedding-dim behavior, latency), " +
  "then deploy. Update `deployedFiles` (or `pinnedRevision`) in `watchdog/src/config/model-watch.json` in trigger-dev-workflows once an upgrade lands.";

export type RevisionIssue = { title: string; body: string; marker: string };

export function buildRevisionIssue(args: {
  model: WatchedModel;
  watched: WatchedRepo;
  info: HfModelInfo;
  assessment: RepoAssessment;
  newFiles: string[] | null;
  interesting: string[];
  fallbackNote?: string;
}): RevisionIssue {
  const { model, watched, info, assessment, newFiles, interesting } = args;
  const marker = revisionMarker(watched.repo, driftKey(watched, info));
  const files = watched.deployedFiles?.map((f) => f.path) ?? model.pinnedFiles;
  const pinned = watched.deployedFiles?.length
    ? "pinned by file hash (below)"
    : watched.pinnedRevision
    ? `\`${watched.pinnedRevision}\``
    : model.pinnedFiles.length
      ? "no revision pinned (weights downloaded by file name)"
      : "no revision pinned (downloaded by repo name)";
  const lines = [
    `**Model:** ${model.name} (\`${model.id}\`)`,
    `**Watched repo:** [${watched.repo}](https://huggingface.co/${watched.repo}) - ${watched.role}`,
    `**Deployed in:** ${model.deployedIn}`,
    `**Current pinned revision:** ${pinned}`,
    `**Current pinned files:** ${files.length ? files.map((f) => `\`${f}\``).join(", ") : "n/a"}`,
    "",
    "### What is new",
    `- Upstream revision: \`${info.sha}\` (${assessment.reason})`,
    `- Last modified: ${info.lastModified}`,
  ];
  if (newFiles === null) {
    lines.push(`- No earlier snapshot to diff against; ${interesting.length} weight file(s) currently in the repo.`);
  } else if (newFiles.length) {
    lines.push(`- New files since the last snapshot (${newFiles.length}):`, ...newFiles.slice(0, 40).map((f) => `  - \`${f}\``));
  } else {
    lines.push("- No new files since the last snapshot (existing files were edited).");
  }
  lines.push(
    `- Link: https://huggingface.co/${watched.repo}/commits/main`,
    "",
    PROBE_NOTE,
    "",
    `<!-- ${marker} -->`,
    filesMarker(info.files)
  );
  if (args.fallbackNote) lines.push("", args.fallbackNote);
  return {
    title: `model-drift: ${model.name}: ${watched.repo} changed upstream (${short(info.sha)})`,
    body: lines.join("\n"),
    marker,
  };
}

export function buildFamilyIssue(args: {
  model: WatchedModel;
  family: FamilyWatch;
  hit: HfFamilyHit;
  fallbackNote?: string;
}): { title: string; body: string; marker: string } {
  const { model, family, hit } = args;
  const marker = familyMarker(hit.id);
  const lines = [
    `**Model:** ${model.name} (\`${model.id}\`)`,
    `**Deployed in:** ${model.deployedIn}`,
    `**Current pinned files:** ${model.pinnedFiles.length ? model.pinnedFiles.map((f) => `\`${f}\``).join(", ") : "n/a"}`,
    "",
    "### What is new",
    `- New family repo: [${hit.id}](https://huggingface.co/${hit.id}), created ${hit.createdAt}`,
    `- Found by searching author \`${family.author}\` for \`${family.search}\` (matched \`${family.pattern}\`).`,
    `- Link: https://huggingface.co/${hit.id}`,
    "",
    PROBE_NOTE,
    "",
    `<!-- ${marker} -->`,
  ];
  if (args.fallbackNote) lines.push("", args.fallbackNote);
  return {
    title: `model-drift: ${model.name}: new family repo ${hit.id}`,
    body: lines.join("\n"),
    marker,
  };
}

export function buildCoverageIssue(args: { name: string; path: string; fallbackNote?: string }): {
  title: string;
  body: string;
  marker: string;
} {
  const { name, path } = args;
  const marker = coverageMarker(name);
  const lines = [
    `\`${name}\` is served by \`${path}\`, but no entry in the model-drift manifest covers it, so nobody is told when its weights change upstream.`,
    "",
    "Edit `watchdog/src/config/model-watch.json` in trigger-dev-workflows: add the name to the entry's `servedAs` and list the files on the host in `deployedFiles`. " +
      "If this model replaced another one, replace that entry. If it is not a model, add it to `coverage.ignore`.",
    "",
    `<!-- ${marker} -->`,
  ];
  if (args.fallbackNote) lines.push("", args.fallbackNote);
  return { title: `model-drift: ${name} is served but not watched`, body: lines.join("\n"), marker };
}

// ---------------------------------------------------------------------------
// GitHub issue client
// ---------------------------------------------------------------------------

export type IssueRef = { number: number; html_url: string; body?: string };

export class GitHubAccessError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "GitHubAccessError";
    this.status = status;
  }
}

export type IssueClient = {
  repo: string;
  /** Throws GitHubAccessError when the token cannot see/write the repo. */
  probe(): Promise<void>;
  /** Open OR closed issue containing the hidden marker text. */
  findByMarker(marker: string): Promise<IssueRef | null>;
  /** Newest issue whose marker starts with `prefix` (for the previous snapshot). */
  findLatestByMarkerPrefix(prefix: string): Promise<IssueRef | null>;
  createIssue(title: string, body: string, labels: string[]): Promise<IssueRef>;
};

export function createIssueClient(ghToken: string, repo: string, fetchImpl: typeof fetch = fetch): IssueClient {
  const headers = {
    Authorization: `Bearer ${ghToken}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "trigger-dev-workflows-model-drift",
  };

  async function request(path: string, init?: RequestInit): Promise<Response> {
    const res = await fetchImpl(`${GITHUB_API}${path}`, {
      ...init,
      headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
    });
    if (res.status === 403 || res.status === 404) {
      throw new GitHubAccessError(`GitHub API ${path} -> ${res.status}`, res.status);
    }
    return res;
  }

  async function search(marker: string): Promise<IssueRef[]> {
    const q = `repo:${repo} type:issue in:body "${marker}"`;
    const res = await request(`/search/issues?q=${encodeURIComponent(q)}&sort=created&order=desc&per_page=10`);
    if (!res.ok) throw new Error(`GitHub issue search failed: ${res.status}`);
    return ((await res.json()) as { items: IssueRef[] }).items;
  }

  return {
    repo,
    async probe() {
      const res = await request(`/repos/${repo}`);
      if (!res.ok) throw new Error(`GitHub repo probe failed: ${res.status}`);
    },
    async findByMarker(marker) {
      // The search tokenizer is fuzzy; keep only true substring hits.
      return (await search(marker)).find((i) => i.body?.includes(`<!-- ${marker} -->`)) ?? null;
    },
    async findLatestByMarkerPrefix(prefix) {
      return (await search(prefix.replace(/@$/, ""))).find((i) => i.body?.includes(`<!-- ${prefix}`)) ?? null;
    },
    async createIssue(title, body, labels) {
      const attempt = (withLabels: boolean) =>
        request(`/repos/${repo}/issues`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(withLabels ? { title, body, labels } : { title, body }),
        });
      let res = await attempt(true);
      // A label problem must not lose the issue.
      if (!res.ok && res.status === 422) res = await attempt(false);
      if (!res.ok) throw new Error(`GitHub issue create failed: ${res.status}`);
      return (await res.json()) as IssueRef;
    },
  };
}

/** Reads one text file from a repo's default branch. */
export async function readRepoFile(ghToken: string, repo: string, path: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const res = await fetchImpl(`${GITHUB_API}/repos/${repo}/contents/${path}`, {
    headers: {
      Authorization: `Bearer ${ghToken}`,
      Accept: "application/vnd.github.raw+json",
      "User-Agent": "trigger-dev-workflows-model-drift",
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`GitHub contents ${repo}/${path} -> ${res.status}`);
  return res.text();
}

// ---------------------------------------------------------------------------
// Sweep
// ---------------------------------------------------------------------------

export type SweepFinding = {
  kind: "revision" | "family" | "coverage";
  modelId: string;
  repo: string;
  action: "filed" | "would-file" | "deduped";
  title: string;
  issueUrl?: string;
  body?: string;
};

export type SweepResult = {
  issueRepo: string;
  findings: SweepFinding[];
  errors: string[];
  /** Repos checked, for the "silence is meaningful" log line. */
  checked: number;
};

export async function runModelDriftSweep(deps: {
  manifest: ModelWatchManifest;
  hf: HfClient;
  primary: IssueClient;
  fallback?: IssueClient;
  /** Report what would be filed; never create. Dedupe searches still run. */
  dryRun?: boolean;
  /** Text of `manifest.coverage.path`. Required for the coverage check to run. */
  readServedConfig?: () => Promise<string>;
  /** Override the manifest baseline (dry runs, backfills). */
  watchSince?: string;
}): Promise<SweepResult> {
  const { manifest, hf, dryRun } = deps;
  const watchSince = deps.watchSince ?? manifest.watchSince;
  const findings: SweepFinding[] = [];
  const errors: string[] = [];
  let checked = 0;

  let issues = deps.primary;
  let fallbackNote: string | undefined;
  try {
    await issues.probe();
  } catch (err) {
    if (err instanceof GitHubAccessError && deps.fallback) {
      fallbackNote = `_Filed here because the token could not reach \`${deps.primary.repo}\` (${err.message}); move it there._`;
      issues = deps.fallback;
    } else {
      throw err;
    }
  }

  const file = async (kind: SweepFinding["kind"], modelId: string, repo: string, issue: { title: string; body: string; marker: string }) => {
    if (await issues.findByMarker(issue.marker)) {
      findings.push({ kind, modelId, repo, action: "deduped", title: issue.title });
      return;
    }
    if (dryRun) {
      findings.push({ kind, modelId, repo, action: "would-file", title: issue.title, body: issue.body });
      return;
    }
    const created = await issues.createIssue(issue.title, issue.body, manifest.issueLabels);
    findings.push({ kind, modelId, repo, action: "filed", title: issue.title, issueUrl: created.html_url });
  };

  const watchedIds = new Set(
    manifest.models.flatMap((m) => m.repos.map((r) => r.repo.toLowerCase()))
  );
  let familyBudget = manifest.maxNewFamilyIssuesPerRun;

  for (const model of manifest.models) {
    for (const watched of model.repos) {
      checked++;
      try {
        const info = await hf.model(watched.repo);
        const assessment = assessRepo(watched, info, watchSince);
        if (!assessment.changed) continue;
        const interesting = interestingFiles(info.files, manifest.filePattern);
        const marker = revisionMarker(watched.repo, driftKey(watched, info));
        let newFiles: string[] | null = null;
        // Only pay for the previous-snapshot lookup when we are about to file.
        if (!(await issues.findByMarker(marker))) {
          const prev = await issues.findLatestByMarkerPrefix(repoSearchMarker(watched.repo));
          newFiles = diffFiles(prev?.body ? parseFilesMarker(prev.body) : null, info.files);
        }
        await file(
          "revision",
          model.id,
          watched.repo,
          buildRevisionIssue({ model, watched, info, assessment, newFiles, interesting, fallbackNote })
        );
      } catch (err) {
        if (err instanceof GitHubAccessError) throw err;
        errors.push(`${model.id}/${watched.repo}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    for (const family of model.families) {
      try {
        const hits = newFamilyRepos(family, await hf.search(family.author, family.search), watchedIds, watchSince);
        for (const hit of hits) {
          if (familyBudget <= 0) break;
          const before = findings.length;
          await file("family", model.id, hit.id, buildFamilyIssue({ model, family, hit, fallbackNote }));
          // Only new filings spend budget; deduped repeats are free.
          if (findings[before]?.action !== "deduped") familyBudget--;
        }
      } catch (err) {
        if (err instanceof GitHubAccessError) throw err;
        errors.push(`${model.id}/family ${family.author}:${family.search}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (manifest.coverage && deps.readServedConfig) {
    const { path, ignore } = manifest.coverage;
    const covered = new Set([...ignore, ...manifest.models.flatMap((m) => m.servedAs ?? [])]);
    try {
      for (const name of servedModelNames(await deps.readServedConfig())) {
        if (!covered.has(name)) await file("coverage", name, name, buildCoverageIssue({ name, path, fallbackNote }));
      }
    } catch (err) {
      if (err instanceof GitHubAccessError) throw err;
      errors.push(`coverage ${path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { issueRepo: issues.repo, findings, errors, checked };
}

/**
 * Why the run should fail, or null. Any check that could not run counts: a check that errors every week in a
 * green run is a model nobody is watching.
 */
export function sweepFailure(result: { checked: number; errors: string[] }): string | null {
  if (!result.errors.length) return null;
  return `${result.errors.length} check(s) could not run (${result.checked} repos checked): ${result.errors.join("; ")}`;
}
