import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CiDriftConfigError,
  CiDriftScriptError,
  redactSecrets,
  requireIssueRef,
  runDriftScript,
  safeErrorMessage,
} from "./ciAppDriftCore.js";
import type { ExecFn, ExecResult } from "./ciAppDriftCore.js";

const TOKEN = "ghp_secretTokenValue123";
const ISSUE = "example-owner/example-repo#7";

function run(result: ExecResult) {
  const calls: Parameters<ExecFn>[] = [];
  const exec: ExecFn = async (...args) => {
    calls.push(args);
    return result;
  };
  const promise = runDriftScript({ repoDir: "/tmp/x", issueRef: ISSUE, token: TOKEN, baseEnv: { PATH: "/bin" }, exec });
  return { promise, calls };
}

test("exit 2 fails with the exit code and no output", async () => {
  const { promise } = run({ exitCode: 2, timedOut: false });
  await assert.rejects(promise, (e: unknown) => {
    assert.ok(e instanceof CiDriftScriptError);
    assert.equal(e.exitCode, 2);
    assert.match(e.message, /exit code 2/);
    return true;
  });
});

test("exit 3 fails", async () => {
  await assert.rejects(run({ exitCode: 3, timedOut: false }).promise, /exit code 3/);
});

test("any other exit code or a killed process fails", async () => {
  await assert.rejects(run({ exitCode: 137, timedOut: false }).promise, /exit code 137/);
  await assert.rejects(run({ exitCode: null, timedOut: false }).promise, /exit code none/);
});

test("a timeout fails", async () => {
  await assert.rejects(run({ exitCode: null, timedOut: true }).promise, /timed out/);
});

test("exit 1 (drift found) is a successful run", async () => {
  assert.deepEqual(await run({ exitCode: 1, timedOut: false }).promise, { status: "drift", exitCode: 1 });
});

test("exit 0 is clean", async () => {
  assert.deepEqual(await run({ exitCode: 0, timedOut: false }).promise, { status: "clean", exitCode: 0 });
});

test("token goes through the environment only, never argv", async () => {
  const { promise, calls } = run({ exitCode: 0, timedOut: false });
  await promise;
  const [file, args, opts] = calls[0];
  assert.equal(file, "uv");
  assert.equal(opts.env.GITHUB_TOKEN, TOKEN);
  assert.equal(opts.env.GH_TOKEN, "");
  assert.ok(!args.some((a) => a.includes(TOKEN)));
  assert.deepEqual(args.slice(-2), ["--issue", ISSUE]);
  assert.ok(opts.timeoutMs > 0, "a deadline is set");
});

test("missing or blank issue config fails clearly", () => {
  assert.throws(() => requireIssueRef({}), (e: unknown) => e instanceof CiDriftConfigError && /Missing CI_DRIFT_ISSUE/.test(e.message));
  assert.throws(() => requireIssueRef({ CI_DRIFT_ISSUE: "  " }), /Missing CI_DRIFT_ISSUE/);
});

test("malformed issue config fails without echoing the value", () => {
  assert.throws(
    () => requireIssueRef({ CI_DRIFT_ISSUE: "secret-owner/secret-repo/7" }),
    (e: unknown) => e instanceof CiDriftConfigError && !/secret-owner/.test(e.message)
  );
});

test("well-formed issue config is returned trimmed", () => {
  assert.equal(requireIssueRef({ CI_DRIFT_ISSUE: ` ${ISSUE} ` }), ISSUE);
});

test("error text carries no token", () => {
  const err = new Error(`fatal: unable to access https://x-access-token:${TOKEN}@github.com/o/r.git\nmore`);
  const msg = safeErrorMessage(err, [TOKEN]);
  assert.ok(!msg.includes(TOKEN));
  assert.ok(!msg.includes("more"));
  assert.equal(redactSecrets(`a ${TOKEN} b ${TOKEN}`, [TOKEN]), "a ***REDACTED*** b ***REDACTED***");
});

test("failure messages contain neither token nor issue ref", async () => {
  try {
    await run({ exitCode: 3, timedOut: false }).promise;
    assert.fail("should have thrown");
  } catch (e) {
    const msg = (e as Error).message;
    assert.ok(!msg.includes(TOKEN) && !msg.includes(ISSUE));
  }
});
