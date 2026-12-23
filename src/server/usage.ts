import type Database from "better-sqlite3";
import type { LlmEngine, RunUsage } from "./engines/types.ts";
import { DEFAULT_MODEL_PRICING, type ModelRates } from "./review-config.ts";
import { recordRunUsage, type RunUsageRow } from "./db.ts";

/** Fills a null cost from saved rates, else the default rates, when the model has a row; leaves engine estimates alone. */
export function priceUsage(usage: RunUsage, pricing: Record<string, ModelRates> | undefined): RunUsage {
  return {
    ...usage,
    models: usage.models.map((m) => {
      const rates = pricing?.[m.model] ?? DEFAULT_MODEL_PRICING[m.model];
      if (m.costUsd !== null || !rates) return m;
      const cost = (m.inputTokens * rates.input
        + m.cacheReadTokens * rates.cachedInput
        + m.cacheWriteTokens * (rates.cacheWrite ?? rates.input)
        + m.outputTokens * rates.output) / 1_000_000;
      return { ...m, costUsd: cost };
    }),
  };
}

/** True when a report carries any tokens or cost; crash results can arrive empty or zeroed. */
function hasUsage(usage: RunUsage): boolean {
  return usage.models.some((m) =>
    m.inputTokens + m.outputTokens + m.cacheReadTokens + m.cacheWriteTokens > 0 || (m.costUsd ?? 0) > 0);
}

/**
 * Returns an engine that records each call's usage against one run before
 * passing it on. Wrap an engine per run so each lane's spend lands on its own row.
 *
 * Every call starts as an unpriced, zero-token row, so one that never reports
 * (timeout, crash) still marks its totals incomplete. Reports replace that row.
 * `onRecorded` fires after each saved row, including reports that arrive after a timeout.
 */
export function meterEngine(
  engine: LlmEngine,
  db: Database.Database,
  runId: number,
  pricing: Record<string, ModelRates> | undefined,
  onRecorded?: () => void,
): LlmEngine {
  return {
    name: engine.name,
    run: (req, onLog) => {
      let rowIds: number[] = [];
      let turns: number | null = null;
      const record = (usage: RunUsage) => {
        try {
          rowIds = recordRunUsage(db, runId, engine.name, usage, rowIds);
          onRecorded?.();
        } catch (err) {
          console.error(`usage: failed to record run ${runId}`, err);
        }
      };
      record({ turns: null, models: [{
        model: req.model ?? `${engine.name} (config default)`,
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: null,
      }] });
      return engine.run({
        ...req,
        onUsage: (usage) => {
          if (usage.turns !== null) turns = (turns ?? 0) + usage.turns;
          if (hasUsage(usage)) record(priceUsage({ ...usage, turns }, pricing));
          req.onUsage?.(usage);
        },
      }, onLog);
    },
  };
}

export interface UsageTotals {
  runs: number;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  /** Sum of priced rows only. */
  costUsd: number;
  /** False when any agent call was unpriced or never reported usage, so costUsd understates the total. */
  costComplete: boolean;
}

export interface UsageSummary {
  totals: UsageTotals;
  byLane: Array<{ lane: string } & UsageTotals>;
  byModel: Array<{ engine: string; model: string } & UsageTotals>;
  byLaneModel: Array<{ lane: string; engine: string; model: string } & UsageTotals>;
}

type Acc = UsageTotals & { _runs?: Set<number | string> };

function emptyTotals(): UsageTotals {
  return { runs: 0, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, costComplete: true };
}

function add(t: Acc, r: RunUsageRow): void {
  (t._runs ??= new Set()).add(r.run_id ?? `${r.pr_url}|${r.stage}|${r.started_at}`);
  t.runs = t._runs.size;
  t.turns += r.turns ?? 0;
  t.inputTokens += r.input_tokens;
  t.outputTokens += r.output_tokens;
  t.cacheReadTokens += r.cache_read_tokens;
  t.cacheWriteTokens += r.cache_write_tokens;
  t.reasoningTokens += r.reasoning_tokens;
  if (r.cost_usd === null) t.costComplete = false;
  else t.costUsd += r.cost_usd;
}

function strip<T extends UsageTotals>(t: T): T {
  const { _runs: _ignored, ...rest } = t as T & { _runs?: Set<number | string> };
  return rest as T;
}

/**
 * Sums usage rows into totals by lane (the run's stage, e.g. "deep_review · claude/correctness"),
 * by model, and by lane and model. Groups are ordered by cost, highest first.
 */
export function summarizeUsage(rows: RunUsageRow[]): UsageSummary {
  const totals: Acc = emptyTotals();
  const lanes = new Map<string, { lane: string } & Acc>();
  const models = new Map<string, { engine: string; model: string } & Acc>();
  const pairs = new Map<string, { lane: string; engine: string; model: string } & Acc>();

  for (const r of rows) {
    add(totals, r);
    const lane = lanes.get(r.stage) ?? { lane: r.stage, ...emptyTotals() };
    lanes.set(r.stage, lane); add(lane, r);
    const mk = `${r.engine}|${r.model}`;
    const model = models.get(mk) ?? { engine: r.engine, model: r.model, ...emptyTotals() };
    models.set(mk, model); add(model, r);
    const pk = `${r.stage}|${mk}`;
    const pair = pairs.get(pk) ?? { lane: r.stage, engine: r.engine, model: r.model, ...emptyTotals() };
    pairs.set(pk, pair); add(pair, r);
  }

  const byCost = <T extends UsageTotals>(m: Map<string, T>): T[] =>
    [...m.values()].map(strip).sort((a, b) => b.costUsd - a.costUsd);
  return { totals: strip(totals), byLane: byCost(lanes), byModel: byCost(models), byLaneModel: byCost(pairs) };
}

export interface RunUsageDetail {
  runId: number | null;
  lane: string;
  status: string | null;
  startedAt: string;
  costUsd: number;
  costComplete: boolean;
  models: Array<Omit<RunUsageRow, "run_id" | "pr_id" | "pr_url" | "stage" | "status" | "started_at">>;
}

/** Groups usage rows into one entry per run, in start order, for a per-PR timeline. */
export function usageByRun(rows: RunUsageRow[]): RunUsageDetail[] {
  const runs = new Map<string, RunUsageDetail>();
  for (const r of rows) {
    const key = String(r.run_id ?? `${r.stage}|${r.started_at}`);
    const run = runs.get(key) ?? { runId: r.run_id, lane: r.stage, status: r.status, startedAt: r.started_at,
      costUsd: 0, costComplete: true, models: [] };
    runs.set(key, run);
    const { run_id: _a, pr_id: _b, pr_url: _c, stage: _d, status: _e, started_at: _f, ...model } = r;
    run.models.push(model);
    if (r.cost_usd === null) run.costComplete = false;
    else run.costUsd += r.cost_usd;
  }
  return [...runs.values()];
}

/** Converts an ISO timestamp to the UTC "YYYY-MM-DD HH:MM:SS.SSS" form runs are stored in; null if unparseable. */
export function toDbTime(iso: string | undefined): string | undefined | null {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().replace("T", " ").replace("Z", "");
}
