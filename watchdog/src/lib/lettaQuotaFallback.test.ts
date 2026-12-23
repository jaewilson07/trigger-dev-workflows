import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyProbe,
  decide,
  estimatePromptTokens,
  HOUSE,
  quotaResetHint,
  readFallback,
  runFallback,
  tierStates,
} from "./lettaQuotaFallback.js";
import type { AgentState, ConversationState, LettaApi, ModelConfig, Quotas } from "./lettaQuotaFallback.js";

const LETTA: ModelConfig = { model: "letta/auto-chat", context_window_limit: 128000, max_tokens: 8192 };
const EXCLUDE = ["letta-quota-probe", "paperclip-verify"];
const NOW = new Date("2026-10-20T12:00:00Z");
const RESET = "2026-10-21T00:00:00.000Z";
// The text letta-channels relayed to Slack on 2026-09-30.
const QUOTA_BODY =
  "You've used all of your Letta tier model inferences for this day (30,000 per day). Quota resets in 5h 43m. Insufficient credits ($-1.473)";

const EMPTY: Quotas = { lettaTier: { bucket: "empty", dailyBucket: "empty" }, dailyQuotaWindowEnd: RESET };
const FULL: Quotas = { lettaTier: { bucket: "full", dailyBucket: "full" }, dailyQuotaWindowEnd: RESET };

const agent = (id: string, model: string, over: Partial<AgentState> = {}): AgentState => ({
  id,
  name: id,
  model,
  metadata: null,
  contextWindow: LETTA.context_window_limit,
  maxTokens: LETTA.max_tokens,
  ...over,
});
const record = (over: Record<string, unknown> = {}) => ({
  auto_fallback: { previous: LETTA, switched_at: "2026-10-20T01:00:00.000Z", resets_at: RESET, ...over },
});
const run = (a: AgentState, quotas: Quotas, tokens: number | null = 20000, now = NOW) =>
  decide(a, tierStates(quotas), HOUSE, { exclude: EXCLUDE, promptTokens: async () => tokens, now });

test("classifyProbe: quota text is exhausted whatever the status", () => {
  assert.equal(classifyProbe(402, QUOTA_BODY), "exhausted");
  assert.equal(classifyProbe(200, `{"error":"${QUOTA_BODY}"}`), "exhausted");
});

test("classifyProbe: other failures are inconclusive, not exhausted", () => {
  assert.equal(classifyProbe(200, '{"messages":[]}'), "ok");
  assert.equal(classifyProbe(500, "internal error"), "unknown");
});

test("quotaResetHint extracts the reset phrase", () => {
  assert.equal(quotaResetHint(QUOTA_BODY), "Quota resets in 5h 43m");
  assert.equal(quotaResetHint("nothing here"), null);
});

test("decide: exhausted on a Letta model switches and records previous/switched_at/resets_at", async () => {
  const a = agent("emma", LETTA.model, { metadata: { keep: 1 } });
  const act = await run(a, EMPTY);
  assert.equal(act.kind, "switch");
  if (act.kind !== "switch") return;
  assert.deepEqual(act.record, { previous: LETTA, switched_at: NOW.toISOString(), resets_at: RESET });
});

test("decide: exhausted tier with no window end falls back to one hour", async () => {
  const act = await run(agent("emma", LETTA.model), { lettaTier: { bucket: "empty" } });
  assert.equal(act.kind === "switch" && act.record.resets_at, "2026-10-20T13:00:00.000Z");
});

test("decide: quota ok with a record reverts to the recorded model", async () => {
  const act = await run(agent("emma", HOUSE.model, { metadata: record() }), FULL, 20000, new Date("2026-10-21T00:05:00Z"));
  assert.deepEqual(act, { kind: "revert", to: LETTA });
});

test("decide: a record written by the Paperclip adapter is reverted", async () => {
  // Same shape quota-fallback.ts in infra-bonker writes.
  const adapterRecord = {
    auto_fallback: {
      previous: { model: "letta/auto", context_window_limit: 128000, max_tokens: 8192 },
      switched_at: "2026-10-19T20:00:00.000Z",
      resets_at: "2026-10-20T00:00:00.000Z",
    },
  };
  const act = await run(agent("rizz", HOUSE.model, { metadata: adapterRecord }), FULL);
  assert.deepEqual(act, { kind: "revert", to: adapterRecord.auto_fallback.previous });
});

test("decide: a record without resets_at (older watchdog writes) still reverts once quota is back", async () => {
  const act = await run(agent("alix", HOUSE.model, { metadata: record({ resets_at: undefined }) }), FULL);
  assert.equal(act.kind, "revert");
});

test("decide: no revert before resets_at even if the bucket looks full", async () => {
  assert.equal((await run(agent("emma", HOUSE.model, { metadata: record() }), FULL)).kind, "noop");
});

test("decide: no revert while the tier is still empty (holds the switch)", async () => {
  const past = new Date("2026-10-21T00:05:00Z");
  assert.equal((await run(agent("emma", HOUSE.model, { metadata: record() }), EMPTY, 1, past)).kind, "hold");
});

test("decide: a hold refreshes a stale resets_at to the tier's window end, keeping switched_at and previous", async () => {
  const act = await run(agent("emma", HOUSE.model, { metadata: record({ resets_at: "2026-10-07T00:00:00.000Z" }) }), EMPTY);
  assert.deepEqual(act, {
    kind: "hold",
    record: { previous: LETTA, switched_at: "2026-10-20T01:00:00.000Z", resets_at: RESET },
  });
});

test("decide: a hold never moves resets_at earlier", async () => {
  const later = "2026-10-22T00:00:00.000Z";
  const act = await run(agent("emma", HOUSE.model, { metadata: record({ resets_at: later }) }), EMPTY);
  assert.equal(act.kind === "hold" && act.record.resets_at, later);
});

test("decide: a hold with no window end keeps a past resets_at rather than invent one that would delay the revert", async () => {
  const past = "2026-10-07T00:00:00.000Z";
  const act = await run(agent("emma", HOUSE.model, { metadata: record({ resets_at: past }) }), {
    lettaTier: { bucket: "empty" },
  });
  assert.equal(act.kind === "hold" && act.record.resets_at, past);
});

test("decide: a hold with no window end leaves a future resets_at alone", async () => {
  const act = await run(agent("emma", HOUSE.model, { metadata: record() }), { lettaTier: { bucket: "empty" } });
  assert.equal(act.kind === "hold" && act.record.resets_at, RESET);
});

test("decide: quota ok without a record (hand switch) is left alone", async () => {
  const act = await run(agent("idris", HOUSE.model), FULL);
  assert.equal(act.kind, "noop");
});

test("decide: exhausted while already on house holds a recorded switch and ignores a hand switch", async () => {
  assert.equal((await run(agent("emma", HOUSE.model, { metadata: record() }), EMPTY)).kind, "hold");
  assert.equal((await run(agent("idris", HOUSE.model), EMPTY)).kind, "noop");
});

test("decide: quota ok on a Letta model does nothing", async () => {
  assert.equal((await run(agent("emma", LETTA.model), FULL)).kind, "noop");
});

test("decide: excluded by name or id is never touched, even when exhausted", async () => {
  assert.equal((await run(agent("p1", LETTA.model, { name: "letta-quota-probe" }), EMPTY)).kind, "noop");
  assert.equal((await run(agent("p2", LETTA.model, { name: "paperclip-verify" }), EMPTY)).kind, "noop");
  assert.equal((await run(agent("paperclip-verify", LETTA.model, { name: "x" }), EMPTY)).kind, "noop");
});

test("decide: an excluded agent on the house model with a record is not reverted", async () => {
  const a = agent("p", HOUSE.model, { name: "paperclip-verify", metadata: record() });
  assert.equal((await run(a, FULL, 1, new Date("2026-10-21T00:05:00Z"))).kind, "noop");
});

test("decide: a prompt that cannot fit the house context is skipped, never truncated", async () => {
  const act = await run(agent("big", LETTA.model), EMPTY, 88000);
  assert.equal(act.kind, "skip");
});

test("decide: a prompt that fits with room for the reply switches", async () => {
  assert.equal((await run(agent("alix", LETTA.model), EMPTY, 63000)).kind, "switch");
});

test("decide: unknown prompt size is skipped rather than guessed", async () => {
  assert.equal((await run(agent("x", LETTA.model), EMPTY, null)).kind, "skip");
});

test("decide: per-inference handles draw on credits, not the tier, and are left alone", async () => {
  for (const m of ["openai/gpt-5", "anthropic/claude-sonnet-5-5"]) {
    assert.equal((await run(agent("job-scorer", m), EMPTY)).kind, "noop");
  }
});

test("decide: an incomplete previous-model config is not switched", async () => {
  const act = await run(agent("x", LETTA.model, { contextWindow: undefined }), EMPTY);
  assert.equal(act.kind, "skip");
});

test("decide: an incomplete record does nothing rather than guess", async () => {
  const partial = { auto_fallback: { previous: { model: "letta/auto-chat" } } };
  assert.equal((await run(agent("x", HOUSE.model, { metadata: partial }), FULL)).kind, "noop");
  assert.equal(readFallback(partial), null);
});

test("decide: unknown quota state never switches or reverts", async () => {
  const unknown: Quotas = { agents: 6 };
  assert.equal((await run(agent("a", LETTA.model), unknown)).kind, "noop");
  assert.equal((await run(agent("b", HOUSE.model, { metadata: record() }), unknown, 1, new Date("2027-01-01"))).kind, "noop");
});

function fakeApi(agents: AgentState[], over: Partial<LettaApi> = {}) {
  const patches: { id: string; body: Record<string, unknown> }[] = [];
  const api: LettaApi = {
    listAgents: async () => agents,
    getQuotas: async () => EMPTY,
    probe: async () => "unknown",
    promptTokens: async () => 20000,
    patchAgent: async (id, body) => {
      patches.push({ id, body });
    },
    listConversations: async () => [],
    patchConversation: async () => {},
    ...over,
  };
  return { api, patches };
}
const deps = { house: HOUSE, exclude: EXCLUDE, now: NOW, log: () => {} };

test("runFallback: one agent's failed PATCH does not stop the others", async () => {
  const { api, patches } = fakeApi([agent("a", LETTA.model), agent("b", LETTA.model), agent("c", LETTA.model)], {
    patchAgent: async (id, body) => {
      if (id === "b") throw new Error("Letta PATCH failed: 500");
      patches.push({ id, body });
    },
  });
  const out = await runFallback(api, deps);
  assert.deepEqual(out.map((s) => [s.agent, s.action]), [["a", "switch"], ["b", "error"], ["c", "switch"]]);
  assert.match(out[1].reason, /500/);
  assert.deepEqual(patches.map((p) => p.id), ["a", "c"]);
});

test("runFallback: the switch PATCH carries house config and merges the record into existing metadata", async () => {
  const { api, patches } = fakeApi([agent("a", LETTA.model, { metadata: { owner: "emma" } })]);
  await runFallback(api, deps);
  assert.deepEqual(patches[0].body, {
    ...HOUSE,
    metadata: { owner: "emma", auto_fallback: { previous: LETTA, switched_at: NOW.toISOString(), resets_at: RESET } },
  });
});

test("runFallback: the revert PATCH restores the model and drops only the record", async () => {
  const later = new Date("2026-10-21T00:05:00Z");
  const { api, patches } = fakeApi([agent("a", HOUSE.model, { metadata: { owner: "emma", ...record() } })], {
    getQuotas: async () => FULL,
  });
  const out = await runFallback(api, { ...deps, now: later });
  assert.equal(out[0].action, "revert");
  assert.deepEqual(patches[0].body, { ...LETTA, metadata: { owner: "emma" } });
});

test("runFallback: on the probe path a hold invents no window end, so recovery reverts on the next tick", async () => {
  let probe: "exhausted" | "ok" = "exhausted";
  let current = agent("a", HOUSE.model, { metadata: record({ resets_at: "2026-10-07T00:00:00.000Z" }) });
  const { api, patches } = fakeApi([], {
    listAgents: async () => [current],
    getQuotas: async () => {
      throw new Error("quotas 503");
    },
    probe: async () => probe,
    patchAgent: async (id, body) => {
      patches.push({ id, body });
      current = { ...current, ...(body as Partial<AgentState>) };
    },
  });
  const held = await runFallback(api, { ...deps, now: new Date("2026-10-20T12:00:00Z") });
  assert.equal(held[0].action, "noop");
  probe = "ok";
  const back = await runFallback(api, { ...deps, now: new Date("2026-10-20T12:05:00Z") });
  assert.equal(back[0].action, "revert");
});

test("runFallback: a failing quotas call falls back to the ping probe", async () => {
  const { api, patches } = fakeApi([agent("a", LETTA.model)], {
    getQuotas: async () => {
      throw new Error("quotas 503");
    },
    probe: async () => "exhausted",
  });
  const out = await runFallback(api, deps);
  assert.equal(out[0].action, "switch");
  assert.equal(patches.length, 1);
});

test("runFallback: quotas and ping both failing changes nothing", async () => {
  const { api, patches } = fakeApi([agent("a", LETTA.model)], {
    getQuotas: async () => {
      throw new Error("quotas 503");
    },
    probe: async () => "unknown",
  });
  const out = await runFallback(api, deps);
  assert.equal(out[0].action, "noop");
  assert.equal(patches.length, 0);
});

test("runFallback: an unavailable prompt-size lookup is a skip, not an error, and the others still switch", async () => {
  const { api } = fakeApi([agent("a", LETTA.model), agent("b", LETTA.model)], {
    promptTokens: async (id) => {
      if (id === "a") throw new Error("context 500");
      return 1000;
    },
  });
  const out = await runFallback(api, deps);
  assert.deepEqual(out.map((s) => s.action), ["skip", "switch"]);
  assert.match(out[0].reason, /prompt size unknown/);
});

test("estimatePromptTokens: ceil(chars / 3.0), deliberately above the measured 208k chars = 63.7k tokens", () => {
  assert.equal(estimatePromptTokens(0), 0);
  assert.equal(estimatePromptTokens(10), 4);
  assert.equal(estimatePromptTokens(208_000), 69_334);
});

// DAT-1691: a conversation pinned to its own model overrides the agent's model
// (probed on Letta Cloud 2026-10-26), so the agent PATCH alone left Slack and
// voice conversations on the exhausted `letta/auto`.
function convApi(convs: Record<string, ConversationState[]>) {
  const convPatches: { id: string; model: string }[] = [];
  const over: Partial<LettaApi> = {
    listConversations: async (agentId) => convs[agentId] ?? [],
    patchConversation: async (id, model) => {
      convPatches.push({ id, model });
    },
  };
  return { over, convPatches };
}

test("runFallback: switching an agent also moves its Letta-pinned conversations to the house model", async () => {
  const { over, convPatches } = convApi({
    a: [
      { id: "c1", model: "letta/auto" },
      { id: "c2", model: null },
      { id: "c3", model: HOUSE.model },
      { id: "c4", model: "anthropic/claude-sonnet" },
    ],
  });
  const { api, patches } = fakeApi([agent("a", LETTA.model)], over);
  await runFallback(api, deps);
  assert.deepEqual(convPatches, [{ id: "c1", model: HOUSE.model }]);
  const rec = readFallback(patches[0].body.metadata as Record<string, unknown>);
  assert.deepEqual(rec?.conversations, { c1: "letta/auto" });
});

test("runFallback: a conversation pinned after the switch is caught on a later tick", async () => {
  const { over, convPatches } = convApi({ a: [{ id: "new", model: "letta/auto" }] });
  const { api, patches } = fakeApi([agent("a", HOUSE.model, { metadata: record({ conversations: { old: "letta/auto" } }) })], over);
  const out = await runFallback(api, deps);
  assert.deepEqual(convPatches, [{ id: "new", model: HOUSE.model }]);
  const rec = readFallback(patches[0].body.metadata as Record<string, unknown>);
  assert.deepEqual(rec?.conversations, { old: "letta/auto", new: "letta/auto" });
  // The agent was already switched; moving a conversation is part of holding.
  assert.equal(out[0].action, "hold");
  assert.match(out[0].reason, /1 conversation\(s\) moved/);
});

test("runFallback: a pinned hold that also refreshes resets_at reports hold with both, and keeps switched_at", async () => {
  const { over, convPatches } = convApi({ a: [{ id: "new", model: "letta/auto" }] });
  const stale = record({ resets_at: "2026-10-07T00:00:00.000Z" });
  const { api, patches } = fakeApi([agent("a", HOUSE.model, { metadata: stale })], over);
  const out = await runFallback(api, deps);
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0].body, {
    metadata: {
      auto_fallback: { previous: LETTA, switched_at: "2026-10-20T01:00:00.000Z", resets_at: RESET, conversations: { new: "letta/auto" } },
    },
  });
  assert.deepEqual(convPatches, [{ id: "new", model: HOUSE.model }]);
  assert.equal(out[0].action, "hold");
  assert.match(out[0].reason, new RegExp(`resets_at refreshed to ${RESET}`));
  assert.match(out[0].reason, /1 conversation\(s\) moved/);
});

test("runFallback: a hold whose pinned conversation is already recorded PATCHes the conversation but not the agent", async () => {
  const { over, convPatches } = convApi({ a: [{ id: "c", model: "letta/auto" }] });
  const { api, patches } = fakeApi([agent("a", HOUSE.model, { metadata: record({ conversations: { c: "letta/auto" } }) })], over);
  const out = await runFallback(api, deps);
  assert.equal(patches.length, 0);
  assert.deepEqual(convPatches, [{ id: "c", model: HOUSE.model }]);
  assert.equal(out[0].action, "hold");
});

test("runFallback: a held conversation PATCH that fails reports error after the record is written", async () => {
  const order: string[] = [];
  const { api } = fakeApi([agent("a", HOUSE.model, { metadata: record() })], {
    listConversations: async () => [{ id: "c", model: "letta/auto" }],
    patchAgent: async () => {
      order.push("agent");
    },
    patchConversation: async () => {
      order.push("conv");
      throw new Error("boom");
    },
  });
  const out = await runFallback(api, deps);
  assert.deepEqual(order, ["agent", "conv"]);
  assert.equal(out[0].action, "error");
  assert.match(out[0].reason, /failed: c/);
});

test("runFallback: nothing pinned on a held agent means no PATCH at all", async () => {
  const { over, convPatches } = convApi({ a: [{ id: "c", model: null }] });
  const { api, patches } = fakeApi([agent("a", HOUSE.model, { metadata: record() })], over);
  const out = await runFallback(api, deps);
  assert.equal(out[0].action, "noop");
  assert.equal(patches.length + convPatches.length, 0);
});

test("runFallback: a held agent with nothing pinned still writes a refreshed resets_at", async () => {
  const { over, convPatches } = convApi({});
  const stale = record({ resets_at: "2026-10-07T00:00:00.000Z" });
  const { api, patches } = fakeApi([agent("a", HOUSE.model, { metadata: { owner: "emma", ...stale } })], over);
  const out = await runFallback(api, deps);
  assert.equal(convPatches.length, 0);
  assert.deepEqual(patches, [
    {
      id: "a",
      body: { metadata: { owner: "emma", auto_fallback: { previous: LETTA, switched_at: "2026-10-20T01:00:00.000Z", resets_at: RESET } } },
    },
  ]);
  assert.equal(out[0].action, "hold");
  assert.match(out[0].reason, new RegExp(RESET));
});

test("runFallback: revert restores the recorded conversation models and drops the record", async () => {
  const later = new Date("2026-10-21T00:05:00Z");
  const { over, convPatches } = convApi({});
  const { api, patches } = fakeApi([agent("a", HOUSE.model, { metadata: record({ conversations: { c1: "letta/auto" } }) })], {
    ...over,
    getQuotas: async () => FULL,
  });
  const out = await runFallback(api, { ...deps, now: later });
  assert.equal(out[0].action, "revert");
  assert.deepEqual(convPatches, [{ id: "c1", model: "letta/auto" }]);
  assert.deepEqual(patches[0].body, { ...LETTA, metadata: {} });
});

test("runFallback: a failing conversation restore does not block the agent revert", async () => {
  const later = new Date("2026-10-21T00:05:00Z");
  const { api, patches } = fakeApi([agent("a", HOUSE.model, { metadata: record({ conversations: { gone: "letta/auto" } }) })], {
    getQuotas: async () => FULL,
    patchConversation: async () => {
      throw new Error("404");
    },
  });
  const out = await runFallback(api, { ...deps, now: later });
  assert.equal(out[0].action, "revert");
  assert.equal(patches.length, 1);
});

test("runFallback: excluded and skipped agents' conversations are never touched", async () => {
  const { over, convPatches } = convApi({ "letta-quota-probe": [{ id: "p", model: "letta/auto" }], big: [{ id: "b", model: "letta/auto" }] });
  const { api } = fakeApi([agent("letta-quota-probe", LETTA.model), agent("big", LETTA.model)], {
    ...over,
    promptTokens: async () => 95000,
  });
  await runFallback(api, deps);
  assert.deepEqual(convPatches, []);
});

test("HOUSE is the gateway's `house` handle", () => {
  assert.equal(HOUSE.model, "gateway/house");
});

// The gateway retired this house handle while agents could still sit on it; it now answers 404.
const RETIRED = "gateway/qwen3.8-27b";
// A live gateway handle that is not the house model.
const SONNET = "gateway/sonnet";

test("decide: a recorded switch left on a retired house handle reverts once quota is back", async () => {
  const act = await run(agent("emma", RETIRED, { metadata: record() }), FULL, 20000, new Date("2026-10-21T00:05:00Z"));
  assert.deepEqual(act, { kind: "revert", to: LETTA });
});

test("decide: a recorded switch on a retired house handle is held, never a noop, while it cannot revert", async () => {
  const a = agent("emma", RETIRED, { metadata: record() });
  assert.equal((await run(a, EMPTY)).kind, "hold");
  assert.equal((await run(a, FULL)).kind, "hold"); // before resets_at
  assert.equal((await run(a, {})).kind, "hold"); // quota state unknown
});

test("decide: a hand switch off the gateway is left alone", async () => {
  assert.equal((await run(agent("emma", "anthropic/claude", { metadata: record() }), FULL)).kind, "noop");
});

test("runFallback: a hold moves an agent and its recorded conversation off a retired handle, keeping the originals", async () => {
  const metadata = record({ conversations: { c: "letta/auto" } });
  const convPatches: { id: string; model: string }[] = [];
  const { api, patches } = fakeApi([agent("a", RETIRED, { metadata })], {
    listConversations: async () => [
      { id: "c", model: RETIRED },
      { id: "hand", model: RETIRED }, // not in the record: moved too, but nothing to restore
    ],
    patchConversation: async (id, model) => {
      convPatches.push({ id, model });
    },
  });
  const out = await runFallback(api, deps);
  assert.deepEqual(patches, [{ id: "a", body: { ...HOUSE, metadata } }]);
  assert.deepEqual(convPatches, [{ id: "c", model: HOUSE.model }, { id: "hand", model: HOUSE.model }]);
  assert.equal(out[0].action, "hold");
});

test("runFallback: a revert from a retired handle restores the agent and its conversations", async () => {
  const convPatches: { id: string; model: string }[] = [];
  const { api, patches } = fakeApi([agent("a", RETIRED, { metadata: record({ conversations: { c: "letta/auto" } }) })], {
    getQuotas: async () => FULL,
    patchConversation: async (id, model) => {
      convPatches.push({ id, model });
    },
  });
  const out = await runFallback(api, { ...deps, now: new Date("2026-10-21T00:05:00Z") });
  assert.deepEqual(patches, [{ id: "a", body: { ...LETTA, metadata: {} } }]);
  assert.deepEqual(convPatches, [{ id: "c", model: "letta/auto" }]);
  assert.equal(out[0].reason, `${RETIRED} -> ${LETTA.model}`);
});

const PAST_RESET = new Date("2026-10-21T00:05:00Z");
const UNKNOWN: Quotas = {};

const sweepApi = (agents: AgentState[], conversations: ConversationState[], over: Partial<LettaApi> = {}) => {
  const convPatches: { id: string; model: string }[] = [];
  const fake = fakeApi(agents, {
    listConversations: async () => conversations,
    patchConversation: async (id, model) => {
      convPatches.push({ id, model });
    },
    ...over,
  });
  return { ...fake, convPatches };
};

test("runFallback: an agent hand-moved to gateway/sonnet, and its recorded conversation on it, are left alone", async () => {
  for (const [quotas, now] of [[EMPTY, NOW], [UNKNOWN, NOW], [FULL, PAST_RESET]] as const) {
    const metadata = record({ conversations: { c: "letta/auto" } });
    const { api, patches, convPatches } = sweepApi([agent("a", SONNET, { metadata })], [{ id: "c", model: SONNET }], {
      getQuotas: async () => quotas,
    });
    const out = await runFallback(api, { ...deps, now });
    assert.deepEqual(patches, []);
    assert.deepEqual(convPatches, []);
    assert.equal(out[0].action, "noop");
  }
});

test("runFallback: a hold leaves a recorded conversation pinned to gateway/sonnet alone", async () => {
  const metadata = record({ conversations: { c: "letta/auto" } });
  const { api, convPatches } = sweepApi([agent("a", HOUSE.model, { metadata })], [{ id: "c", model: SONNET }]);
  await runFallback(api, deps);
  assert.deepEqual(convPatches, []);
});

test("runFallback: an agent and a conversation on the retired handle with no record move to house, recording nothing", async () => {
  for (const quotas of [EMPTY, UNKNOWN, FULL]) {
    const { api, patches, convPatches } = sweepApi(
      [agent("a", RETIRED, { metadata: { owner: "emma" } })],
      [{ id: "c", model: RETIRED }, { id: "s", model: SONNET }],
      { getQuotas: async () => quotas },
    );
    const out = await runFallback(api, deps);
    assert.deepEqual(patches, [{ id: "a", body: { ...HOUSE } }]);
    assert.deepEqual(convPatches, [{ id: "c", model: HOUSE.model }]);
    assert.equal(out[0].action, "move");
  }
});

test("runFallback: a retired conversation moves even when its agent needs no change", async () => {
  for (const model of [HOUSE.model, SONNET, LETTA.model]) {
    const { api, patches, convPatches } = sweepApi([agent("a", model)], [{ id: "c", model: RETIRED }], { getQuotas: async () => FULL });
    const out = await runFallback(api, deps);
    assert.deepEqual(patches, []);
    assert.deepEqual(convPatches, [{ id: "c", model: HOUSE.model }]);
    assert.equal(out[0].action, "move");
  }
});

test("runFallback: a retired agent or conversation whose prompt does not fit house is skipped and logged", async () => {
  const logged: string[] = [];
  for (const model of [RETIRED, SONNET]) {
    const { api, patches, convPatches } = sweepApi([agent(model, model)], [{ id: "c", model: RETIRED }], {
      promptTokens: async () => 100000,
    });
    const out = await runFallback(api, { ...deps, log: (msg) => logged.push(msg) });
    assert.deepEqual(patches, []);
    assert.deepEqual(convPatches, []);
    assert.equal(out[0].action, "skip");
    assert.match(out[0].reason, /does not fit house context/);
  }
  assert.deepEqual(logged, [`${RETIRED} skip`, `${SONNET} skip`]);
});

test("runFallback: an excluded agent's retired conversation is not touched", async () => {
  const { api, patches, convPatches } = sweepApi([agent("paperclip-verify", RETIRED)], [{ id: "c", model: RETIRED }]);
  await runFallback(api, deps);
  assert.deepEqual(patches, []);
  assert.deepEqual(convPatches, []);
});

test("runFallback: a revert moves an unrecorded retired conversation and does not overwrite a restored one", async () => {
  const metadata = record({ conversations: { c: "letta/auto" } });
  const { api, convPatches } = sweepApi(
    [agent("a", HOUSE.model, { metadata })],
    [{ id: "c", model: RETIRED }, { id: "hand", model: RETIRED }],
    { getQuotas: async () => FULL },
  );
  const out = await runFallback(api, { ...deps, now: PAST_RESET });
  assert.deepEqual(convPatches, [{ id: "c", model: "letta/auto" }, { id: "hand", model: HOUSE.model }]);
  assert.equal(out[0].action, "revert");
});

test("runFallback: a record naming the retired handle as previous is never restored to it", async () => {
  const metadata = record({ previous: { ...HOUSE, model: RETIRED }, conversations: { c: "letta/auto" } });
  const { api, patches, convPatches } = sweepApi([agent("a", HOUSE.model, { metadata })], [], { getQuotas: async () => FULL });
  await runFallback(api, { ...deps, now: PAST_RESET });
  assert.deepEqual(patches, [{ id: "a", body: { ...HOUSE, metadata: {} } }]);
  assert.deepEqual(convPatches, [{ id: "c", model: "letta/auto" }]);
});
