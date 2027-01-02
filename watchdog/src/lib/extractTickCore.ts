/**
 * The mdrag extraction service's minute tick (jaewilson07/trigger-dev-workflows#387,
 * design: jaewilson07/knowledge-extraction#13). The service decides what is due,
 * starts it in the background and answers at once, so this is one request and a
 * report of the answer. A failed tick is not retried: the next minute is the retry.
 *
 * Pure apart from the injected secret lookup and `fetch`.
 */

import { redactSecrets } from "./redactSecrets.js";

/**
 * OFF until the service is deployed (jaewilson07/infra-bonker#1549). While
 * false the task has no cron, so deploying this project starts nothing.
 * Turning it on is a one-line pull request: set this to `true`.
 */
export const EXTRACT_TICK_ENABLED: boolean = false;

export const TICK_URL = "http://mdrag-extract:8080/tick";
export const TICK_SECRET_KEY = "MDRAG_EXTRACT_TICK_SECRET";
export const TICK_SECRET_PATH = "/datacrew-space/mdrag-extract";

/** The two deadlines together stay under the minute, so a tick ends before the next is due. */
export const SECRET_TIMEOUT_MS = 15_000;
export const TICK_TIMEOUT_MS = 20_000;

/** A run still queued after this long is expired rather than run late. */
export const TICK_TTL = "55s";

const BODY_PIECE_CHARS = 200;

export class ExtractTickError extends Error {
  override name = "ExtractTickError";
}

export type TickDeps = {
  getSecret: (key: string, opts: { path: string; recursive: boolean }) => Promise<string>;
  fetch: typeof fetch;
  timeoutMs?: number;
  secretTimeoutMs?: number;
};

/** The schedule part of the task definition: no `cron` key at all while off. */
export function extractTickSchedule(enabled: boolean): {
  cron?: { pattern: string; environments: "PRODUCTION"[] };
} {
  return enabled ? { cron: { pattern: "* * * * *", environments: ["PRODUCTION"] } } : {};
}

/** The shared helper has no deadline of its own, and a hung lookup would hold the queue's only slot. */
async function lookUpSecret(deps: TickDeps): Promise<string> {
  const timeoutMs = deps.secretTimeoutMs ?? SECRET_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new ExtractTickError(`${TICK_SECRET_KEY} secret lookup did not answer in ${timeoutMs} ms`)),
      timeoutMs
    );
  });
  try {
    const secret = await Promise.race([
      deps.getSecret(TICK_SECRET_KEY, { path: TICK_SECRET_PATH, recursive: false }),
      deadline,
    ]);
    if (!secret) {
      throw new ExtractTickError(`${TICK_SECRET_KEY} in Infisical ${TICK_SECRET_PATH} is empty`);
    }
    return secret;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Only the error's code or name. Its message is left out because `fetch` quotes
 * a header value it rejects, and the header holds the secret.
 */
function failureKind(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : error.name;
}

/** A short piece of the response body, masked before it is cut so no half secret survives. */
function bodyPiece(body: string, secret: string): string {
  const masked = redactSecrets(body.split(secret).join("[REDACTED]"));
  return masked.replace(/\s+/g, " ").trim().slice(0, BODY_PIECE_CHARS);
}

function startedCount(body: string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const started = (parsed as { started?: unknown } | null)?.started;
  return typeof started === "number" ? started : null;
}

export async function runExtractTick(deps: TickDeps): Promise<{ started: number }> {
  const secret = await lookUpSecret(deps);

  let response: Response;
  try {
    response = await deps.fetch(TICK_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}` },
      redirect: "manual",
      signal: AbortSignal.timeout(deps.timeoutMs ?? TICK_TIMEOUT_MS),
    });
  } catch (error) {
    throw new ExtractTickError(`extraction tick unreachable (no HTTP status): ${failureKind(error)}`);
  }

  let body: string;
  try {
    body = await response.text();
  } catch (error) {
    throw new ExtractTickError(
      `extraction tick answered HTTP ${response.status} but its body could not be read: ${failureKind(error)}`
    );
  }

  if (response.status !== 202) {
    throw new ExtractTickError(`extraction tick failed with HTTP ${response.status}: ${bodyPiece(body, secret)}`);
  }
  const started = startedCount(body);
  if (started === null) {
    throw new ExtractTickError(
      `extraction tick answered HTTP 202 with an unreadable answer: ${bodyPiece(body, secret)}`
    );
  }
  return { started };
}
