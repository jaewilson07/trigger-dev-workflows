import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ExtractTickError,
  extractTickSchedule,
  runExtractTick,
  TICK_SECRET_KEY,
  TICK_SECRET_PATH,
  TICK_TIMEOUT_MS,
  SECRET_TIMEOUT_MS,
  TICK_TTL,
  TICK_URL,
  type TickDeps,
} from "./extractTickCore.js";
import { getTaskSourcePath } from "./taskSourceMap.js";

/** Short and word-like on purpose: no pattern in redactSecrets matches it, so only literal masking can. */
const SECRET = "tick-fixture-value";

type Call = { url: string; init: RequestInit };

function fake(answer: () => Response | Promise<Response>, overrides: Partial<TickDeps> = {}) {
  const calls: Call[] = [];
  const lookups: unknown[] = [];
  const deps: TickDeps = {
    getSecret: async (key, opts) => {
      lookups.push([key, opts]);
      return SECRET;
    },
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return answer();
    }) as unknown as typeof fetch,
    ...overrides,
  };
  return { deps, calls, lookups };
}

async function failure(deps: TickDeps): Promise<Error> {
  try {
    await runExtractTick(deps);
  } catch (error) {
    assert.ok(error instanceof Error);
    // Everything a run record could serialize, not only the message.
    const serialized = `${error.message}\n${error.stack}\n${JSON.stringify(error)}\n${String(error.cause)}`;
    assert.ok(!serialized.includes(SECRET), "the error must not hold the secret");
    return error;
  }
  assert.fail("expected the tick to fail");
}

test("202 with a count: one bearer POST with no body, returns the count", async () => {
  const { deps, calls, lookups } = fake(() => new Response('{"started": 3}', { status: 202 }));
  assert.deepEqual(await runExtractTick(deps), { started: 3 });
  assert.deepEqual(lookups, [[TICK_SECRET_KEY, { path: TICK_SECRET_PATH, recursive: false }]]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, TICK_URL);
  assert.equal(TICK_URL, "http://mdrag-extract:8080/tick");
  assert.equal(calls[0]!.init.method, "POST");
  assert.equal(calls[0]!.init.body, undefined);
  assert.equal(calls[0]!.init.redirect, "manual");
  assert.deepEqual(calls[0]!.init.headers, { Authorization: `Bearer ${SECRET}` });
  assert.ok(calls[0]!.init.signal instanceof AbortSignal);
});

test("202 with nothing due is a good answer", async () => {
  const { deps } = fake(() => new Response('{"started": 0}', { status: 202 }));
  assert.deepEqual(await runExtractTick(deps), { started: 0 });
});

for (const status of [200, 302, 401, 500]) {
  test(`${status}: fails naming the status, without retrying`, async () => {
    const { deps, calls } = fake(() => new Response('{"started": 1}', { status }));
    const error = await failure(deps);
    assert.ok(error instanceof ExtractTickError);
    assert.match(error.message, new RegExp(`HTTP ${status}`));
    assert.equal(calls.length, 1);
  });
}

test("the response body is reduced to a short piece with secrets masked", async () => {
  const token = "ghp_" + "a1B2".repeat(8);
  const body = `bad bearer ${SECRET} and ${token} ` + "filler ".repeat(200) + "END-OF-BODY";
  const { deps } = fake(() => new Response(body, { status: 401 }));
  const error = await failure(deps);
  assert.match(error.message, /bad bearer/);
  assert.ok(!error.message.includes(token));
  assert.ok(!error.message.includes("END-OF-BODY"));
  assert.ok(error.message.length < 400, `message is ${error.message.length} characters`);
});

test("a secret straddling the cut is not left in part", async () => {
  const { deps } = fake(() => new Response("x ".repeat(95) + SECRET, { status: 500 }));
  const error = await failure(deps);
  assert.match(error.message, /HTTP 500/);
  assert.ok(!error.message.includes(SECRET.slice(0, 8)));
});

test("unreachable: fails with the cause code and never the library's message", async () => {
  const { deps, calls } = fake(() => {
    // undici quotes a rejected header value in its message.
    throw new TypeError(`Bearer ${SECRET} is an invalid header value`, {
      cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
    });
  });
  const error = await failure(deps);
  assert.ok(error instanceof ExtractTickError);
  assert.match(error.message, /unreachable.*no HTTP status.*ECONNREFUSED/);
  assert.equal(calls.length, 1);
});

test("no answer inside the request deadline fails the tick", async () => {
  const { deps } = fake(() => new Response(), { timeoutMs: 20 });
  deps.fetch = ((_url: string, init: RequestInit) =>
    new Promise((_resolve, reject) => {
      const keepAlive = setTimeout(() => {}, 5_000);
      init.signal!.addEventListener("abort", () => {
        clearTimeout(keepAlive);
        reject(init.signal!.reason);
      });
    })) as unknown as typeof fetch;
  assert.match((await failure(deps)).message, /unreachable.*TimeoutError/);
});

for (const [name, body] of [
  ["not JSON", "<html>oops</html>"],
  ["no count", "{}"],
  ["a count that is not a number", '{"started": "3"}'],
  ["null", "null"],
  ["empty", ""],
] as const) {
  test(`unreadable 202 answer (${name}) fails`, async () => {
    const { deps } = fake(() => new Response(body, { status: 202 }));
    const error = await failure(deps);
    assert.ok(error instanceof ExtractTickError);
    assert.match(error.message, /HTTP 202.*unreadable/);
  });
}

test("a body that cannot be read still names the status", async () => {
  const broken = new ReadableStream({ start: (c) => c.error(new Error(`lost ${SECRET}`)) });
  const { deps } = fake(() => new Response(broken, { status: 502 }));
  assert.match((await failure(deps)).message, /HTTP 502/);
});

test("missing secret: the lookup's error stands and nothing is sent", async () => {
  const { deps, calls } = fake(() => new Response(), {
    getSecret: async () => {
      throw new Error(`Secret ${TICK_SECRET_KEY} not found in Infisical ${TICK_SECRET_PATH}`);
    },
  });
  await assert.rejects(runExtractTick(deps), /MDRAG_EXTRACT_TICK_SECRET not found/);
  assert.equal(calls.length, 0);
});

test("empty secret: fails and nothing is sent", async () => {
  const { deps, calls } = fake(() => new Response(), { getSecret: async () => "" });
  await assert.rejects(runExtractTick(deps), /MDRAG_EXTRACT_TICK_SECRET.*empty/);
  assert.equal(calls.length, 0);
});

test("a secret lookup that hangs fails the tick and nothing is sent", async () => {
  const keepAlive = setTimeout(() => {}, 5_000);
  const { deps, calls } = fake(() => new Response(), {
    getSecret: () => new Promise<string>(() => {}),
    secretTimeoutMs: 20,
  });
  await assert.rejects(runExtractTick(deps), /secret lookup.*did not answer/);
  clearTimeout(keepAlive);
  assert.equal(calls.length, 0);
});

test("switched off: no cron at all", () => {
  assert.deepEqual(extractTickSchedule(false), {});
});

test("switched on: every minute, production only", () => {
  assert.deepEqual(extractTickSchedule(true), {
    cron: { pattern: "* * * * *", environments: ["PRODUCTION"] },
  });
});

test("a tick's deadlines and its queue time fit inside the minute", () => {
  assert.ok(SECRET_TIMEOUT_MS + TICK_TIMEOUT_MS < 60_000);
  assert.match(TICK_TTL, /^\d+s$/);
  assert.ok(Number.parseInt(TICK_TTL, 10) < 60);
});

test("the task is indexed for failure issues", () => {
  assert.equal(
    getTaskSourcePath("watchdog", "mdrag-extract-tick"),
    "watchdog/src/trigger/mdragExtractTick.ts"
  );
});
