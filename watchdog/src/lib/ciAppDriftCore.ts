import { execFile } from "node:child_process";

/**
 * Pure core of the `ci-app-drift-report` task: validates config, runs the
 * drift script, and maps its exit code to an outcome. Kept free of
 * `@datacrew/trigger-shared` and `@trigger.dev/sdk` so plain `node --test`
 * can load it (see `watchdog/package.json`'s `test` script).
 *
 * The script's exit codes (from its own docstring): 0 no drift, 1 drift,
 * 2 nothing missing but something unknown (or an auth/issue-write error),
 * 3 refused to write the issue. Drift (1) is the report doing its job, so it
 * is a successful run; 2, 3 and anything else fail.
 *
 * The script's stdout and stderr name private repos, so nothing here ever
 * returns or logs them: failures carry the exit code only.
 */

export const CI_DRIFT_ISSUE_ENV = "CI_DRIFT_ISSUE";

export class CiDriftConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CiDriftConfigError";
  }
}

export class CiDriftScriptError extends Error {
  readonly exitCode: number | null;
  constructor(message: string, exitCode: number | null) {
    super(message);
    this.name = "CiDriftScriptError";
    this.exitCode = exitCode;
  }
}

export type CiDriftOutcome = { status: "clean" | "drift"; exitCode: 0 | 1 };

const ISSUE_REF = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*$/;

/** Reads the target issue (`OWNER/REPO#N`) from the environment; never from source. */
export function requireIssueRef(env: NodeJS.ProcessEnv): string {
  const value = env[CI_DRIFT_ISSUE_ENV]?.trim();
  if (!value) {
    throw new CiDriftConfigError(
      `Missing ${CI_DRIFT_ISSUE_ENV}: set it in this Trigger.dev project's environment variables as OWNER/REPO#N, then redeploy.`
    );
  }
  if (!ISSUE_REF.test(value)) {
    // The value is deliberately not echoed: it names a private repo.
    throw new CiDriftConfigError(`${CI_DRIFT_ISSUE_ENV} is not in OWNER/REPO#N form.`);
  }
  return value;
}

/** Replaces every occurrence of each secret with a placeholder. */
export function redactSecrets(text: string, secrets: string[]): string {
  return secrets.reduce(
    (acc, secret) => (secret ? acc.split(secret).join("***REDACTED***") : acc),
    text
  );
}

/** Error text safe to log: secrets redacted, first line only, bounded length. */
export function safeErrorMessage(error: unknown, secrets: string[]): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecrets(raw, secrets).split("\n")[0].slice(0, 300);
}

export type ExecResult = {
  /** null when the process was killed or never started. */
  exitCode: number | null;
  timedOut: boolean;
};

export type ExecFn = (
  file: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }
) => Promise<ExecResult>;

/** Runs a command and resolves with its exit code; output is discarded, never captured. */
export const defaultExec: ExecFn = (file, args, opts) =>
  new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 * 64 },
      (error) => {
        if (!error) {
          resolve({ exitCode: 0, timedOut: false });
          return;
        }
        const err = error as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
        resolve({
          exitCode: typeof err.code === "number" ? err.code : null,
          timedOut: Boolean(err.killed),
        });
      }
    );
    // Output is not needed and must not be kept: it names private repos.
    child.stdout?.resume();
    child.stderr?.resume();
  });

export const SCRIPT_RELATIVE_PATH = "scripts/infrastructure/ci_app_drift_report.py";
export const SCRIPT_TIMEOUT_MS = 20 * 60 * 1000;

export type RunDriftOptions = {
  repoDir: string;
  issueRef: string;
  token: string;
  /** Base env for the child (PATH etc.). The token is added here, never to argv. */
  baseEnv: NodeJS.ProcessEnv;
  exec?: ExecFn;
  timeoutMs?: number;
};

/**
 * Runs the drift script under `uv run --no-project` (stdlib only, so no
 * project sync) with the token in `GITHUB_TOKEN`, which the script reads
 * before it would ever try the `gh` binary.
 */
export async function runDriftScript(opts: RunDriftOptions): Promise<CiDriftOutcome> {
  const exec = opts.exec ?? defaultExec;
  const result = await exec(
    "uv",
    ["run", "--no-project", "python", SCRIPT_RELATIVE_PATH, "--issue", opts.issueRef],
    {
      cwd: opts.repoDir,
      env: { ...opts.baseEnv, GITHUB_TOKEN: opts.token, GH_TOKEN: "" },
      timeoutMs: opts.timeoutMs ?? SCRIPT_TIMEOUT_MS,
    }
  );
  if (result.timedOut) {
    throw new CiDriftScriptError("ci_app_drift_report timed out (output withheld)", result.exitCode);
  }
  if (result.exitCode === 0) return { status: "clean", exitCode: 0 };
  if (result.exitCode === 1) return { status: "drift", exitCode: 1 };
  const meaning =
    result.exitCode === 2
      ? "unknown state, auth failure or issue write error"
      : result.exitCode === 3
        ? "refused to write the issue"
        : "unexpected exit";
  throw new CiDriftScriptError(
    `ci_app_drift_report failed with exit code ${result.exitCode ?? "none"} (${meaning}; output withheld)`,
    result.exitCode
  );
}
