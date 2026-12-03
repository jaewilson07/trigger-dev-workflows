import { schedules, logger, tags } from "@trigger.dev/sdk";
import { getSecret, cloneRepo } from "@datacrew/trigger-shared";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  requireIssueRef,
  runDriftScript,
  safeErrorMessage,
  type CiDriftOutcome,
} from "../lib/ciAppDriftCore.js";

/**
 * Weekly CI-app drift report: fetches `jaewilson07/infra-baseline`, runs its
 * `scripts/infrastructure/ci_app_drift_report.py`, which upserts ONE comment
 * on the issue named by the `CI_DRIFT_ISSUE` environment variable
 * (`OWNER/REPO#N`; kept out of source because this repo is public and the
 * issue is private).
 *
 * Thin on purpose: clone, `uv run`, map the exit code (see
 * `../lib/ciAppDriftCore.ts`). Exit 1 (drift found) is a successful run.
 *
 * Logging: only task-level facts and the exit code. The script's output names
 * private repos, so it is never captured or logged. The token comes from
 * Infisical at use (same as `crewRagDomoScrape.ts`) and goes to the child
 * only through `GITHUB_TOKEN`.
 *
 * Scheduling follows the Trigger.dev docs bundled with the installed SDK
 * (`node_modules/@trigger.dev/sdk/docs/tasks/scheduled.mdx`): a declarative
 * `cron` synced on deploy, `environments: ["PRODUCTION"]` keeps dev off.
 */

const INFRA_BASELINE_REPO = "https://github.com/jaewilson07/infra-baseline.git";

async function safeAddTags(values: string[]): Promise<void> {
  try {
    await tags.add(values);
  } catch (error) {
    console.warn(
      "Skipping Trigger.dev tags outside managed runtime:",
      error instanceof Error ? error.message : String(error)
    );
  }
}

async function runCiAppDriftReport(): Promise<CiDriftOutcome> {
  // Config first: a missing value should fail before any secret fetch or clone.
  const issueRef = requireIssueRef(process.env);
  await safeAddTags(["ci-app-drift", "github"]);
  logger.info("starting ci-app-drift-report");

  const token = await getSecret("JAEWILSON07_GH_PAT", { path: "/", recursive: false });
  const scratchRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ci-app-drift-"));
  const repoDir = path.join(scratchRoot, "infra-baseline");

  try {
    try {
      await cloneRepo(INFRA_BASELINE_REPO, repoDir, token);
    } catch (error) {
      throw new Error(`fetching infra-baseline failed: ${safeErrorMessage(error, [token])}`);
    }
    const outcome = await runDriftScript({ repoDir, issueRef, token, baseEnv: process.env });
    logger.info("completed ci-app-drift-report", { status: outcome.status, exitCode: outcome.exitCode });
    return outcome;
  } catch (error) {
    logger.error("failed ci-app-drift-report", { error: safeErrorMessage(error, [token]) });
    throw error;
  } finally {
    await fs.rm(scratchRoot, { recursive: true, force: true });
  }
}

export const ciAppDriftReport = schedules.task({
  id: "ci-app-drift-report",
  cron: { pattern: "0 14 * * 1", environments: ["PRODUCTION"] },
  // Script deadline is 20 min (SCRIPT_TIMEOUT_MS); the rest is clone headroom.
  maxDuration: 1800,
  retry: { maxAttempts: 2 },
  run: async () => runCiAppDriftReport(),
});
