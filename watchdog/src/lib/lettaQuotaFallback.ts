/**
 * Out-of-credits fallback for every Letta agent: when Letta Cloud's own model
 * quota runs out, move each agent on a Letta-tier model onto the house model
 * (a BYOK provider, which Letta still forwards to when the quota is
 * exhausted), and move it back once the quota returns.
 *
 * Which agents: discovery, not a list. Each tick every agent is judged, so a
 * new bot is covered on creation. Agents in the exclude list (matched by id or
 * name) are never touched: the quota probe must stay on the Letta tier to
 * detect the quota, and paperclip-verify is pinned to the house model
 * (`gateway/qwen3.8-27b`, Jae 2026-10-23) so Paperclip's deploy smoke never
 * depends on the Letta quota; the watchdog must not move it.
 * Agents on per-inference handles (`openai/*`, `anthropic/*`) draw on credits,
 * not the tier quota, and are left alone.
 *
 * Detection: `GET /v1/organizations/self/quotas` costs no inference and names
 * the window end. A quota rejection happens before Letta creates a run, so it
 * never appears in the runs API, and letta-channels only reports it as a
 * "Turn failed:" Slack message. Only if the quotas call fails does the task
 * ping a tiny probe agent on a Letta-tier model and read the rejection from
 * that response.
 *
 * State lives on each agent, so the task is stateless:
 * `metadata.auto_fallback = { previous, switched_at, resets_at }` marks a
 * switch and holds the model to restore. It is the same record the Paperclip
 * adapter writes (infra-bonker `letta-cloud/quota-fallback.ts`), so either
 * writer may revert a switch the other made. A house-model switch made by hand
 * has no record and is never reverted. (Agent `tags` would be the natural
 * marker, but Letta Cloud silently drops `tags` from an agent PATCH; checked
 * 2026-10-01.)
 *
 * Pinned conversations (DAT-1691): a conversation with its own `model` (every
 * Slack thread is minted with `letta/auto`) overrides the agent's model, so the
 * agent PATCH alone leaves it on the exhausted quota (probed 2026-10-26). On
 * switch, and on every tick while held, each conversation pinned to a `letta/*`
 * model is moved to the house model and its old model kept in
 * `auto_fallback.conversations` for the revert. Conversations with no pin
 * follow the agent and are left alone.
 *
 * Context fit: the house model runs a 98,304-token context (infra-cubby#245),
 * capped at 90,000 here. An agent whose current prompt plus a full reply
 * cannot fit is skipped with a log line; nothing is ever truncated.
 *
 * Slot contention: the house model has one llama.cpp slot, shared with mdrag.
 * Many agents on it at once queue behind each other, and a cold prefill of
 * Alix's ~63k-token prompt takes ~80 s. That is acceptable for a fallback.
 * Sleeptime agents are included; exclude them if their background work starves
 * the slot.
 *
 * Retired house handles (`isRetiredHouse`) answer 404, so an agent or a
 * conversation on one is moved to the current house model whatever the quota
 * state. With no record there is nothing to restore, so none is written.
 *
 * Out of scope: `executive-assistant/lib/letta-fallback.ts` sends a
 * per-request `letta/auto-fast` override, which bypasses the agent's model and
 * so still hits the quota.
 */

export type ModelConfig = { model: string; context_window_limit: number; max_tokens: number };

// llama-chat-swap on cubby runs --ctx-size 98304 (infra-cubby#245); leave headroom for the turn.
export const HOUSE: ModelConfig = { model: "gateway/house", context_window_limit: 90000, max_tokens: 4096 };

// Former house handles the gateway no longer serves: the list of handles to move off. An entry can
// go once no agent or conversation is on it.
const RETIRED_HOUSE_HANDLES: ReadonlySet<string> = new Set(["gateway/qwen3.8-27b"]);

export function isRetiredHouse(handle: string): boolean {
  return RETIRED_HOUSE_HANDLES.has(handle);
}

export type FallbackRecord = {
  previous: ModelConfig;
  switched_at: string;
  resets_at?: string;
  /** Conversation id -> the model it was pinned to before we moved it to the house model. */
  conversations?: Record<string, string>;
};

/** A conversation's own model pin; `null` means it inherits the agent's model. */
export type ConversationState = { id: string; model: string | null };

export type ProbeResult = "ok" | "exhausted" | "unknown";

export type AgentState = {
  id: string;
  name: string;
  model: string;
  metadata: Record<string, unknown> | null;
  /** The agent's current llm_config, saved as `previous` when switching. */
  contextWindow?: number;
  maxTokens?: number;
};

type QuotaBucket = { bucket?: string; dailyBucket?: string };
export type Quotas = Record<string, unknown> & { quotaWindowEnd?: string; dailyQuotaWindowEnd?: string };

export type TierState = { state: "ok" | "exhausted" | "unknown"; until?: string };
export type TierStates = Record<string, TierState>;

export type Action =
  | { kind: "noop"; reason: string }
  | { kind: "skip"; reason: string }
  | { kind: "switch"; record: FallbackRecord }
  | { kind: "hold"; record: FallbackRecord }
  | { kind: "revert"; to: ModelConfig }
  | { kind: "move" };

export type Summary = {
  agent: string;
  action: "noop" | "skip" | "switch" | "hold" | "revert" | "move" | "error";
  reason: string;
};

export type LettaApi = {
  listAgents(): Promise<AgentState[]>;
  getQuotas(): Promise<Quotas>;
  /** Ping the probe agent; only used when getQuotas fails. */
  probe(): Promise<ProbeResult>;
  /** Estimated tokens the agent's current prompt occupies; may reject when it cannot be sized. */
  promptTokens(agentId: string): Promise<number | null>;
  patchAgent(agentId: string, body: Record<string, unknown>): Promise<void>;
  listConversations(agentId: string): Promise<ConversationState[]>;
  patchConversation(conversationId: string, model: string): Promise<void>;
};

const QUOTA_PATTERN = /inferences for this day|insufficient credits|quota (has been )?exceeded|quota resets in/i;

// With no window end to wait for, wait at least this long before trying the
// Letta model again.
const MIN_FALLBACK_MS = 60 * 60 * 1000;

/** Classify the probe's HTTP response. Only a recognisable quota message counts as exhausted. */
export function classifyProbe(status: number, body: string): ProbeResult {
  if (QUOTA_PATTERN.test(body)) return "exhausted";
  if (status >= 200 && status < 300) return "ok";
  return "unknown";
}

/** Pull the "Quota resets in ..." phrase out of a rejection, for logs. */
export function quotaResetHint(body: string): string | null {
  const m = body.match(/quota resets in[^.\n"]*/i);
  return m ? m[0] : null;
}

/** The quotas bucket a model draws on. Only Letta's own handles have one. */
export function tierFor(model: string): string | null {
  return model.startsWith("letta/") ? "lettaTier" : null;
}

const TIERS = ["lettaTier"];

/** Read each known tier's state out of a quotas response. */
export function tierStates(q: Quotas): TierStates {
  const out: TierStates = {};
  for (const tier of TIERS) {
    const b = q[tier] as QuotaBucket | undefined;
    if (!b) out[tier] = { state: "unknown" };
    else if (b.dailyBucket === "empty") out[tier] = { state: "exhausted", until: q.dailyQuotaWindowEnd };
    else if (b.bucket === "empty") out[tier] = { state: "exhausted", until: q.quotaWindowEnd };
    else out[tier] = { state: "ok" };
  }
  return out;
}

export function tierStatesFromProbe(probe: ProbeResult): TierStates {
  return Object.fromEntries(TIERS.map((t) => [t, { state: probe }]));
}

export function readFallback(metadata: AgentState["metadata"]): FallbackRecord | null {
  const fb = (metadata?.auto_fallback ?? null) as Partial<FallbackRecord> | null;
  const p = fb?.previous;
  if (!p?.model || !p.context_window_limit || !p.max_tokens) return null;
  return {
    previous: p as ModelConfig,
    switched_at: fb!.switched_at ?? "",
    resets_at: fb!.resets_at,
    ...(fb!.conversations ? { conversations: fb!.conversations } : {}),
  };
}

/** The later of two ISO timestamps, so a window end never moves earlier. */
function later(a: string | undefined, b: string | undefined): string | undefined {
  if (!a || !b) return a ?? b;
  return new Date(b) > new Date(a) ? b : a;
}

/** Equality of two records read by readFallback: ignores the key order of `previous` and `conversations`, and absent-vs-undefined keys. */
function sameRecord(a: FallbackRecord, b: FallbackRecord | null): boolean {
  const norm = (r: FallbackRecord) => JSON.stringify({ ...r, previous: Object.entries(r.previous).sort(), conversations: Object.entries(r.conversations ?? {}).sort() });
  return b !== null && norm(a) === norm(b);
}

function isExcluded(agent: AgentState, exclude: string[]): boolean {
  return exclude.includes(agent.id) || exclude.includes(agent.name);
}

/** Why an agent's prompt cannot go on the house model, or null when it fits. */
async function houseFitProblem(house: ModelConfig, promptTokens: () => Promise<number | null>): Promise<string | null> {
  const tokens = await promptTokens();
  if (tokens === null) return "prompt size unknown";
  if (tokens + house.max_tokens > house.context_window_limit) {
    return `prompt ${tokens} tokens + reply ${house.max_tokens} does not fit house context ${house.context_window_limit}`;
  }
  return null;
}

export type DecideCtx = {
  exclude: string[];
  promptTokens: () => Promise<number | null>;
  now: Date;
};

export async function decide(
  agent: AgentState,
  tiers: TierStates,
  house: ModelConfig,
  ctx: DecideCtx,
): Promise<Action> {
  if (isExcluded(agent, ctx.exclude)) {
    return { kind: "noop", reason: "excluded" };
  }
  const rec = readFallback(agent.metadata);

  // A recorded switch still on a retired house handle answers 404, so where it cannot revert yet it
  // is held (which moves it) rather than left to wait.
  const stale = rec !== null && isRetiredHouse(agent.model);
  if (agent.model === house.model || stale) {
    if (!rec) return { kind: "noop", reason: "on house model by hand; leaving it" };
    const tier = tierFor(rec.previous.model);
    const state = tier ? tiers[tier]?.state ?? "unknown" : "ok";
    if (state === "unknown") return stale ? { kind: "hold", record: rec } : { kind: "noop", reason: "quota state unknown" };
    if (state === "exhausted") {
      // Keep resets_at current while held: letta-channels shows it as "backup model until ...",
      // and a record from an old window would show a past time forever. Only a real window end
      // is used: an invented one (the probe path has none) would also hold back the revert below.
      // switched_at stays: it names the fallback episode, and infra-bonker's banner keys on it.
      const resets_at = later(rec.resets_at, tier ? tiers[tier]?.until : undefined);
      return { kind: "hold", record: resets_at === rec.resets_at ? rec : { ...rec, resets_at } };
    }
    if (rec.resets_at && ctx.now < new Date(rec.resets_at)) {
      return stale ? { kind: "hold", record: rec } : { kind: "noop", reason: `waiting for quota window end ${rec.resets_at}` };
    }
    // A record can name a retired handle (another writer may save whatever the agent was on).
    return { kind: "revert", to: isRetiredHouse(rec.previous.model) ? house : rec.previous };
  }

  if (isRetiredHouse(agent.model)) {
    const problem = await houseFitProblem(house, ctx.promptTokens);
    return problem ? { kind: "skip", reason: problem } : { kind: "move" };
  }

  const tier = tierFor(agent.model);
  if (!tier) return { kind: "noop", reason: "per-inference handle; not on the tier quota" };
  const t = tiers[tier] ?? { state: "unknown" as const };
  if (t.state === "unknown") return { kind: "noop", reason: "quota state unknown" };
  if (t.state === "ok") return { kind: "noop", reason: "quota ok, on Letta model" };

  if (!agent.contextWindow || !agent.maxTokens) {
    return { kind: "skip", reason: "current model config incomplete; a switch could not be reverted" };
  }
  const problem = await houseFitProblem(house, ctx.promptTokens);
  if (problem) return { kind: "skip", reason: problem };
  return {
    kind: "switch",
    record: {
      previous: { model: agent.model, context_window_limit: agent.contextWindow, max_tokens: agent.maxTokens },
      switched_at: ctx.now.toISOString(),
      resets_at: t.until ?? new Date(ctx.now.getTime() + MIN_FALLBACK_MS).toISOString(),
    },
  };
}

/**
 * Letta Cloud has no /agents/{id}/context (404), so the prompt is sized from
 * the agent's compiled system message. Calibration, measured 2026-10-01:
 * 208k chars = 63.7k tokens (about 3.27 chars/token). Dividing by 3.0 over-
 * estimates on purpose: a wrong "fits" would switch an agent onto a model it
 * cannot hold, a wrong "too big" only skips.
 */
export function estimatePromptTokens(chars: number): number {
  return Math.ceil(chars / 3.0);
}

export type RunDeps = {
  house: ModelConfig;
  exclude: string[];
  now?: Date;
  log?: (msg: string, data?: Record<string, unknown>) => void;
};

/** Judge every agent; one agent's failure is logged and never stops the others. */
export async function runFallback(api: LettaApi, deps: RunDeps): Promise<Summary[]> {
  const now = deps.now ?? new Date();
  const log = deps.log ?? (() => {});

  let tiers: TierStates;
  try {
    tiers = tierStates(await api.getQuotas());
  } catch (e) {
    log("quotas call failed; falling back to ping probe", { error: String(e) });
    tiers = tierStatesFromProbe(await api.probe().catch(() => "unknown" as const));
  }

  const out: Summary[] = [];
  for (const agent of await api.listAgents()) {
    const label = agent.name || agent.id;
    try {
      // Letta Cloud cannot always size a prompt; unknown means skip, never error.
      const promptTokens = () =>
        api.promptTokens(agent.id).catch((e) => {
          log(`${label} prompt size lookup failed`, { error: String(e) });
          return null;
        });
      const action = await decide(agent, tiers, deps.house, { exclude: deps.exclude, promptTokens, now });
      const metadata = { ...(agent.metadata ?? {}) };
      if (action.kind === "switch" || action.kind === "hold") {
        // A conversation pinned to its own model ignores the agent's, so move those too.
        const listed = await api.listConversations(agent.id);
        const pinned = listed.filter((c) => c.model?.startsWith("letta/"));
        // Conversations on a retired house handle are re-pointed but never recorded: there is
        // nothing to restore them to beyond what the record already holds.
        const retired = listed.filter((c) => c.model && isRetiredHouse(c.model));
        const moving = [...pinned, ...retired];
        const offRetired = action.kind === "hold" && isRetiredHouse(agent.model);
        const setModel = action.kind === "switch" || offRetired;
        const conversations = { ...action.record.conversations, ...Object.fromEntries(pinned.map((c) => [c.id, c.model as string])) };
        const record: FallbackRecord = { ...action.record, ...(Object.keys(conversations).length ? { conversations } : {}) };
        const stored = readFallback(agent.metadata);
        // Changing the agent's model always writes; otherwise a hold writes only what changed.
        const write = setModel || !sameRecord(record, stored);
        if (!write && !moving.length) {
          out.push({ agent: label, action: "noop", reason: "already on house model" });
        } else {
          if (write) {
            // Record first: if a conversation PATCH fails, the revert still knows what to restore.
            metadata.auto_fallback = record;
            await api.patchAgent(agent.id, setModel ? { ...deps.house, metadata } : { metadata });
          }
          const failed: string[] = [];
          for (const c of moving) {
            await api.patchConversation(c.id, deps.house.model).catch((e) => {
              failed.push(c.id);
              log(`${label} conversation ${c.id} not moved`, { error: String(e) });
            });
          }
          const moved = `${moving.length - failed.length} conversation(s) moved`;
          const notes =
            action.kind === "switch"
              ? [`${action.record.previous.model} -> ${deps.house.model} until ${action.record.resets_at}`, moved]
              : [
                  ...(offRetired ? [`${agent.model} -> ${deps.house.model}`] : []),
                  ...(record.resets_at !== stored?.resets_at ? [`resets_at refreshed to ${record.resets_at}`] : []),
                  ...(moving.length ? [moved] : []),
                ];
          out.push(
            failed.length
              ? { agent: label, action: "error", reason: `${moved}; failed: ${failed.join(", ")}` }
              : { agent: label, action: action.kind, reason: notes.join("; ") },
          );
        }
      } else if (action.kind === "revert") {
        const rec = readFallback(agent.metadata);
        for (const [id, model] of Object.entries(rec?.conversations ?? {})) {
          await api.patchConversation(id, model).catch((e) => log(`${label} conversation ${id} not restored`, { error: String(e) }));
        }
        delete metadata.auto_fallback;
        await api.patchAgent(agent.id, { ...action.to, metadata });
        out.push({ agent: label, action: "revert", reason: `${agent.model} -> ${action.to.model}` });
      } else if (action.kind === "move") {
        // No record: there is no earlier model to restore.
        await api.patchAgent(agent.id, { ...deps.house });
        out.push({ agent: label, action: "move", reason: `${agent.model} -> ${deps.house.model}` });
      } else {
        out.push({ agent: label, action: action.kind, reason: action.reason });
      }

      // switch and hold already moved retired conversations; every other agent is checked here.
      if (action.kind !== "switch" && action.kind !== "hold" && !isExcluded(agent, deps.exclude)) {
        // A revert has just restored the recorded ones, so leave those be.
        const restored = action.kind === "revert" ? readFallback(agent.metadata)?.conversations : undefined;
        const retired = (await api.listConversations(agent.id)).filter(
          (c) => c.model && isRetiredHouse(c.model) && !restored?.[c.id],
        );
        if (retired.length) {
          const summary = out[out.length - 1];
          const problem = await houseFitProblem(deps.house, promptTokens);
          if (problem) {
            if (summary.action === "noop") out[out.length - 1] = { agent: label, action: "skip", reason: problem };
            else if (summary.action !== "skip") summary.reason += `; retired conversation(s) not moved: ${problem}`;
          } else {
            const failed: string[] = [];
            for (const c of retired) {
              await api.patchConversation(c.id, deps.house.model).catch((e) => {
                failed.push(c.id);
                log(`${label} conversation ${c.id} not moved`, { error: String(e) });
              });
            }
            const moved = `${retired.length - failed.length} conversation(s) moved`;
            out[out.length - 1] = {
              agent: label,
              action: failed.length ? "error" : summary.action === "noop" ? "move" : summary.action,
              reason: [
                ...(summary.action === "noop" ? [] : [summary.reason]),
                moved,
                ...(failed.length ? [`failed: ${failed.join(", ")}`] : []),
              ].join("; "),
            };
          }
        }
      }
    } catch (e) {
      out.push({ agent: label, action: "error", reason: String(e instanceof Error ? e.message : e) });
    }
    const s = out[out.length - 1];
    if (s.action !== "noop") log(`${label} ${s.action}`, { reason: s.reason });
  }
  return out;
}
