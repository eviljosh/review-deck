import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout } from "node:timers/promises";
import { openDb, deletePr, insertPr, listRunUsage, startRun } from "../src/server/db.ts";
import type { Exec } from "../src/server/exec.ts";
import type { AgentMessage, LlmEngine, QueryFn, RunUsage } from "../src/server/engines/types.ts";
import type { WsMessage } from "../src/shared/types.ts";
import { WsHub } from "../src/server/ws.ts";
import { buildApp } from "../src/server/app.ts";
import { DEFAULT_REVIEW_CONFIG, saveReviewConfig, type ReviewConfig } from "../src/server/review-config.ts";
import { meterEngine, priceUsage, summarizeUsage } from "../src/server/usage.ts";
import { makeClaudeEngine } from "../src/server/engines/claude.ts";
import { makeCodexEngine, CODEX_DEFAULT_MODEL_LABEL } from "../src/server/engines/codex.ts";

const triageJson = JSON.stringify({ summary: "s", danger: { level: "low", reasons: [], flags: [] } });
const planJson = JSON.stringify({ cohorts: [{ label: "All", why: "", files: [{ path: "x", class: "substantive", role: "r" }] }] });
const findingsJson = JSON.stringify({ findings: [{ dimension: "correctness", severity: "moderate", file: "x", line: 1, side: "RIGHT", what: "w", why: "y", suggestedFix: "f" }] });
const finalJson = JSON.stringify({ findings: [{ dimension: "correctness", severity: "moderate", file: "x", line: 1, side: "RIGHT", what: "w", why: "y", suggestedFix: "f", sources: ["claude"], agreement: false }] });

const reply = (system: string) =>
  system.includes("triaging") ? triageJson : system.includes("finalizing") ? finalJson : system.includes("READING PLAN") ? planJson : findingsJson;

// Every Claude call costs $0.10 on sonnet plus $0.01 on a haiku helper; every Codex call reports 1M input tokens, unpriced.
const claudeUsage: RunUsage = { turns: 3, models: [
  { model: "claude-sonnet-5-5", inputTokens: 1000, outputTokens: 200, cacheReadTokens: 500, cacheWriteTokens: 100, reasoningTokens: 50, costUsd: 0.1 },
  { model: "claude-haiku-5-5", inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0.01 },
] };
const codexUsage = (model: string): RunUsage => ({ turns: 1, models: [
  { model, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: null },
] });

function deps(config: ReviewConfig, codexModel: string) {
  const exec: Exec = async (cmd, args) => cmd === "gh" && args[1] === "view"
    ? { stdout: JSON.stringify({ title: "T", author: { login: "u" }, additions: 1, deletions: 0, changedFiles: 1 }), stderr: "" }
    : { stdout: "diff --git a/x b/x\n+1", stderr: "" };
  const claude: LlmEngine = { name: "claude", run: async (req) => { req.onUsage?.(claudeUsage); return { text: reply(req.system) }; } };
  const codex: LlmEngine = { name: "codex", run: async (req) => { req.onUsage?.(codexUsage(codexModel)); return { text: reply(req.system) }; } };
  return { db: openDb(":memory:"), exec, claude, codex, config, dataDir: process.env.SCRATCH ?? "/tmp", hub: new WsHub() };
}

// The pipeline reads saved settings at launch, so pricing goes through the settings store.
async function reviewOnePr(config: ReviewConfig, codexModel = "gpt-6.1-sol") {
  const d = deps(config, codexModel);
  if (config.modelPricing) saveReviewConfig(d.db, { modelPricing: config.modelPricing });
  const app = buildApp(d);
  const received: WsMessage[] = [];
  d.hub.add({ send: (data: string) => received.push(JSON.parse(data) as WsMessage) });
  const post = await app.inject({ method: "POST", url: "/api/prs", payload: { urls: ["https://github.com/o/r/pull/5"] } });
  const id = post.json().created[0].id as number;
  for (let waited = 0; waited < 2000 && !received.some((m) => m.type === "findings_updated"); waited += 20) await setTimeout(20);
  return { d, app, id, received };
}

const priced = { ...DEFAULT_REVIEW_CONFIG, modelPricing: { "gpt-6.1-sol": { input: 3, cachedInput: 0.2, output: 8 } } };

for (const [name, config, codexModel, codexCost, complete] of [
  ["codex model with no rates", DEFAULT_REVIEW_CONFIG, "unlisted-model", 0, false],
  ["default codex rates", DEFAULT_REVIEW_CONFIG, "gpt-6.1-sol", 2, true],
  ["saved rates override the default", priced, "gpt-6.1-sol", 3, true],
  ["saved rates for one model keep defaults for others", priced, "gpt-6.3-astra", 8, true],
] as const) {
  test(`GET /api/prs/:id/usage splits spend by lane and model (${name})`, async () => {
    const { app, id } = await reviewOnePr(config, codexModel);
    const res = await app.inject({ method: "GET", url: `/api/prs/${id}/usage` });
    assert.equal(res.statusCode, 200);
    const body = res.json();

    // Six Claude lanes (triage, plan, three dimensions, synthesize) and one Codex lane.
    const claudeLanes = DEFAULT_REVIEW_CONFIG.dimensions.length + 3;
    const lanes = Object.fromEntries(body.byLane.map((l: { lane: string; costUsd: number }) => [l.lane, l.costUsd]));
    for (const lane of ["triage", "plan", "synthesize", "deep_review · claude/correctness"]) {
      assert.ok(Math.abs(lanes[lane] - 0.11) < 1e-9, `${lane} cost`);
    }
    assert.equal(lanes["deep_review · codex/full"], codexCost);
    assert.equal(lanes["deep_review"], undefined, "the deep_review wrapper is not double counted");

    // Per model, across lanes.
    const models = Object.fromEntries(body.byModel.map((m: { model: string; costUsd: number; runs: number }) => [m.model, m]));
    assert.equal(models["claude-sonnet-5-5"].runs, claudeLanes);
    assert.ok(Math.abs(models["claude-haiku-5-5"].costUsd - 0.01 * claudeLanes) < 1e-9);
    assert.equal(models[codexModel].costUsd, codexCost);

    assert.ok(Math.abs(body.totals.costUsd - (0.11 * claudeLanes + codexCost)) < 1e-9);
    assert.equal(body.totals.costComplete, complete);
    assert.equal(body.totals.turns, 3 * claudeLanes + 1, "turns are counted once per run, not per model");
    assert.equal(body.runs.length, claudeLanes + 1);
  });
}

test("GET /api/usage keeps spend after the PR is purged, and validates the window", async () => {
  const { d, app, id } = await reviewOnePr(DEFAULT_REVIEW_CONFIG);
  deletePr(d.db, id);
  const all = (await app.inject({ method: "GET", url: "/api/usage?since=2000-01-01T00:00:00Z" })).json();
  assert.equal(all.prs, 1);
  assert.ok(all.totals.costUsd > 0);
  const future = (await app.inject({ method: "GET", url: "/api/usage?since=2999-01-01T00:00:00Z" })).json();
  assert.equal(future.totals.runs, 0);
  const bad = await app.inject({ method: "GET", url: "/api/usage?since=yesterday-ish" });
  assert.equal(bad.statusCode, 400);
});

function fakeQuery(messages: AgentMessage[]): QueryFn {
  return async function* () { for (const m of messages) yield m; };
}

const modelUsage = { "claude-sonnet-5-5": { inputTokens: 10, outputTokens: 5, thinkingTokens: 2, cacheReadInputTokens: 7, cacheCreationInputTokens: 3, costUSD: 0.25 } };
for (const subtype of ["success", "error_max_turns"]) {
  test(`claude engine reports per-model usage on a ${subtype} result`, async () => {
    const seen: RunUsage[] = [];
    const engine = makeClaudeEngine(fakeQuery([{ type: "result", subtype, result: "ok", num_turns: 4, modelUsage }]));
    await engine.run({ system: "s", prompt: "p", workdir: "/wt", onUsage: (u) => seen.push(u) }, () => {}).catch(() => {});
    assert.deepEqual(seen, [{ turns: 4, models: [{ model: "claude-sonnet-5-5", inputTokens: 10, outputTokens: 5, cacheReadTokens: 7, cacheWriteTokens: 3, reasoningTokens: 2, costUsd: 0.25 }] }]);
  });
}

test("codex engine reports turn usage under the configured model, or the config-default label", async () => {
  const usage = { input_tokens: 100, cached_input_tokens: 40, cache_write_input_tokens: 25, output_tokens: 20, reasoning_output_tokens: 5 };
  const engine = makeCodexEngine(async () => ({ text: "ok", usage }));
  for (const [model, label] of [["gpt-6.1-sol", "gpt-6.1-sol"], [undefined, CODEX_DEFAULT_MODEL_LABEL]] as const) {
    const seen: RunUsage[] = [];
    await engine.run({ system: "s", prompt: "p", workdir: "/wt", ...(model ? { model } : {}), onUsage: (u) => seen.push(u) }, () => {});
    assert.deepEqual(seen[0].models[0], { model: label, inputTokens: 35, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 25, reasoningTokens: 5, costUsd: null });
  }
});

test("codex cache reads and writes are each priced once", async () => {
  const seen: RunUsage[] = [];
  const usage = { input_tokens: 1_000_000, cached_input_tokens: 400_000, cache_write_input_tokens: 500_000, output_tokens: 100_000 };
  await makeCodexEngine(async () => ({ text: "ok", usage }))
    .run({ system: "s", prompt: "p", workdir: "/wt", model: "m", onUsage: (u) => seen.push(u) }, () => {});
  const cost = (rates: { input: number; cachedInput: number; cacheWrite?: number; output: number }) =>
    priceUsage(seen[0], { m: rates }).models[0].costUsd!;
  // 0.1M fresh + 0.4M read + 0.5M written + 0.1M output.
  assert.ok(Math.abs(cost({ input: 2, cachedInput: 0.2, cacheWrite: 3, output: 8 }) - 2.58) < 1e-9);
  assert.ok(Math.abs(cost({ input: 2, cachedInput: 0.2, output: 8 }) - 2.08) < 1e-9, "writes default to the input rate");
});

function meteredRun(engine: LlmEngine, onRecorded?: () => void) {
  const db = openDb(":memory:");
  const pr = insertPr(db, { url: "https://github.com/o/r/pull/1", owner: "o", repo: "r", number: 1 });
  return { metered: meterEngine(engine, db, startRun(db, pr.id, "triage"), undefined, onRecorded), totals: () => summarizeUsage(listRunUsage(db, {})).totals };
}
const request = { system: "s", prompt: "p", workdir: "/wt" };
const resultMsg = (costUSD: number): AgentMessage =>
  ({ type: "result", subtype: "success", result: "ok", num_turns: 2, modelUsage: { m: { inputTokens: costUSD * 10, costUSD } } });

test("later results in one call replace the running total, and an empty crash result keeps it", async () => {
  const crash: AgentMessage = { type: "result", subtype: "error_during_execution", num_turns: 0, modelUsage: {} };
  const { metered, totals } = meteredRun(makeClaudeEngine(fakeQuery([resultMsg(1), resultMsg(1.5), crash])));
  await assert.rejects(metered.run(request, () => {}));
  const t = totals();
  assert.deepEqual([t.runs, t.costUsd, t.inputTokens, t.turns, t.costComplete], [1, 1.5, 15, 4, true]);
});

test("separate calls in one run add up", async () => {
  const { metered, totals } = meteredRun(makeClaudeEngine(fakeQuery([resultMsg(1)])));
  await metered.run(request, () => {});
  await metered.run(request, () => {});
  assert.deepEqual([totals().runs, totals().costUsd], [1, 2]);
});

test("a call that fails without reporting leaves the totals incomplete", async () => {
  const { metered, totals } = meteredRun(makeCodexEngine(async () => { throw new Error("turn failed"); }));
  await assert.rejects(metered.run(request, () => {}));
  assert.deepEqual([totals().runs, totals().costUsd, totals().costComplete], [1, 0, false]);
});

test("a timed-out call is incomplete until a late report replaces its row", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let recorded = 0;
  const { metered, totals } = meteredRun(makeClaudeEngine(async function* () { await gate; yield resultMsg(1); }), () => { recorded++; });
  await assert.rejects(metered.run({ ...request, timeoutMs: 10 }, () => {}));
  assert.deepEqual([totals().runs, totals().costUsd, totals().costComplete], [1, 0, false]);
  assert.equal(recorded, 1);
  release();
  await setTimeout(10);
  assert.deepEqual([totals().runs, totals().costUsd, totals().costComplete], [1, 1, true]);
  assert.equal(recorded, 2, "the late report also notifies");
});

test("GET /api/usage/prs gives each PR's total and GET /api/pricing overlays saved rates on the defaults", async () => {
  const { d, app, id } = await reviewOnePr(DEFAULT_REVIEW_CONFIG);
  const costs = (await app.inject({ method: "GET", url: "/api/usage/prs" })).json();
  const detail = (await app.inject({ method: "GET", url: `/api/prs/${id}/usage` })).json();
  assert.ok(Math.abs(costs[id].costUsd - detail.totals.costUsd) < 1e-9);
  assert.equal(costs[id].costComplete, detail.totals.costComplete);

  saveReviewConfig(d.db, { modelPricing: { "custom-model": { input: 1, cachedInput: 0.1, output: 2 } } });
  const pricing = (await app.inject({ method: "GET", url: "/api/pricing" })).json();
  assert.deepEqual(pricing["custom-model"], { input: 1, cachedInput: 0.1, output: 2 });
  assert.ok(pricing["gpt-6.1-sol"], "defaults stay visible");
});

test("every lane announces saved usage to connected clients", async () => {
  const { id, received } = await reviewOnePr(DEFAULT_REVIEW_CONFIG);
  const updates = received.filter((m) => m.type === "usage_updated");
  // Each lane saves a placeholder row and then its report: triage, plan, synthesize, codex and one per dimension.
  assert.equal(updates.length, 2 * (DEFAULT_REVIEW_CONFIG.dimensions.length + 4));
  assert.ok(updates.every((m) => m.prId === id));
});
