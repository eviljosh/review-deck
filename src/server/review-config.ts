import type Database from "better-sqlite3";
import type { ReasoningEffort } from "./engines/types.ts";
import { getSetting, setSetting } from "./db.ts";

/** One Claude review dimension: a short key plus the guidance the reviewer gets. */
export interface DimensionDef {
  key: string;
  guidance: string;
}

/** One triage risk surface: a short key plus what it covers. */
export interface RiskFlagDef {
  key: string;
  description: string;
}

export interface ReviewConfig {
  engines: { claude: boolean; codex: boolean };
  dimensions: DimensionDef[];
  riskFlags: RiskFlagDef[];
  finalizerEngine: "claude" | "codex";
  /**
   * Extended-thinking effort for the (Claude) finalizer only. Synthesize is the
   * heaviest reasoning step — merge/dedupe/theme/impact-rank across every engine's
   * findings — so when not "off" it runs with adaptive thinking at this effort
   * level. "high" (default) matches the SDK's own default depth; bump to "xhigh"
   * or "max" for deeper synthesis at more latency/cost (both fall back to "high"
   * on models that don't support them). No effect when the finalizer is Codex
   * (Codex uses codexReasoningEffort).
   */
  finalizerEffort: "off" | "high" | "xhigh" | "max";
  maxConcurrentReviews: number;
  maxConcurrentPipelines: number;
  /** Claude model ID or alias passed to the agent SDK. */
  claudeModel: string;
  /**
   * Transport for Claude calls. "sdk" (default) runs through the bundled
   * Agent SDK; "cli" spawns the locally installed `claude` CLI (`claude -p`)
   * with settings isolation. The CLI path exists mainly for accounts whose
   * contractual terms (e.g. BAA/ZDR) cover CLI or API-key usage but not an
   * OAuth token through the SDK.
   */
  claudeTransport: "sdk" | "cli";
  /**
   * CLI-transport credentials. "env" follows normal precedence (API key →
   * OAuth token → stored login); "stored-login" scrubs credential env vars
   * from the spawned CLI so runs always use the machine's `claude /login`
   * session — a leftover token in .env can never silently take over.
   */
  claudeCliAuth: "env" | "stored-login";
  /**
   * Codex model + reasoning effort. Save null to inherit ~/.codex/config.toml;
   * omitted settings use the application defaults below.
   */
  codexModel?: string | null;
  codexReasoningEffort?: ReasoningEffort | null;
  /**
   * Per-engine-call timeout (ms). Deep-review calls can be slow — Codex on high
   * reasoning over a full diff, or a Claude dimension that explores the worktree
   * — and a too-short timeout silently drops that engine's findings. 10 min is a
   * generous default; raise it if you still see "[skip] … timed out".
   */
  engineTimeoutMs: number;
  /** Disclosure line prepended to every posted review. */
  robotMarker: string;
  /**
   * Feedback loop: record which findings you accept/reject at post time and
   * feed recent rejections back to the finalizer so similar findings get
   * deprioritized on later reviews of the same repo. Off by default — the
   * injected examples steer the model, so opt in deliberately.
   */
  feedbackLoop: boolean;
  /**
   * Give reviewing agents a second, read-only checkout at the tip of the PR's
   * branch lineage. A stacked PR's reviewers otherwise see only their own slice
   * and report the later slices' work as missing ("not tested", "dead code").
   * On by default; turn it off to skip the lineage lookup and the extra
   * checkout entirely (every downstream step no-ops on a null tip).
   */
  lineageTip: boolean;
  /**
   * Optional USD-per-million-token rates by model, used to price usage rows the
   * engine reports without a cost (Codex). Keys are the recorded model labels.
   * Claude rows keep the SDK's own estimate. A saved row replaces that model's
   * DEFAULT_MODEL_PRICING row; models in neither stay unpriced (null).
   */
  modelPricing?: Record<string, ModelRates>;
}

/** USD per million tokens. Reasoning tokens are priced as output (they are inside outputTokens). */
export interface ModelRates {
  input: number;
  cachedInput: number;
  cacheWrite?: number;
  output: number;
}

/**
 * OpenAI list prices as of 2026-12-23, used for models with no saved `modelPricing` row.
 * Applied when pricing a run, not merged into ReviewConfig: the settings UI saves the
 * whole config back, which would pin these rates in the database.
 * `cacheWrite` is the 30-minute rate; Codex does not report which cache lifetime it used.
 * Where no cached-input or write price is listed, the plain input rate applies.
 */
export const DEFAULT_MODEL_PRICING: Record<string, ModelRates> = {
  "gpt-6.3-astra": { input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 },
  "gpt-6.2-sol": { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  "gpt-6.1-terra": { input: 1, cachedInput: 0.05, cacheWrite: 1.25, output: 5 },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  "gpt-6.2-astra": { input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 },
  "gpt-6-astra": { input: 10, cachedInput: 1, cacheWrite: 12.5, output: 50 },
  "gpt-6.1-sol": { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  "gpt-6-sol": { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 },
  "gpt-5.6-sol": { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 30 },
  "gpt-5.6-terra": { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 12 },
  "gpt-5.6-luna": { input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 1.2 },
  "gpt-5.5": { input: 5, cachedInput: 0.5, output: 30 },
  "gpt-5.5-pro": { input: 30, cachedInput: 30, output: 180 },
  "gpt-5.4": { input: 2.5, cachedInput: 0.25, output: 15 },
};

export const DEFAULT_DIMENSIONS: DimensionDef[] = [
  { key: "correctness", guidance: "logic errors, edge cases, off-by-one, error/exception handling, concurrency, regressions" },
  { key: "intent", guidance: "does the code do what the PR description claims; flag described-but-missing or out-of-scope changes" },
  { key: "maintainability", guidance: "readability, naming, dead code, duplication, complexity, consistency with nearby code" },
  { key: "tests", guidance: "are changed behaviors covered by new/updated tests; untested edge cases (do NOT run tests)" },
  { key: "security", guidance: "injection, authz/authn gaps, secrets, unsafe deserialization, sensitive-data handling, destructive/irreversible ops" },
];

export const DEFAULT_RISK_FLAGS: RiskFlagDef[] = [
  { key: "db_migration", description: "schema/data migration, esp. breaking or irreversible" },
  { key: "api_contract", description: "public API or contract change" },
  { key: "auth_security", description: "authentication/authorization or security-sensitive code" },
  { key: "data_privacy", description: "handling of sensitive personal data" },
  { key: "infra", description: "infrastructure, config, or deployment changes" },
];

export const DEFAULT_REVIEW_CONFIG: ReviewConfig = {
  engines: { claude: true, codex: true },
  dimensions: DEFAULT_DIMENSIONS,
  riskFlags: DEFAULT_RISK_FLAGS,
  finalizerEngine: "claude",
  finalizerEffort: "high",
  // NOTE: 4×4 = up to 16 concurrent LLM calls at full saturation. If a burst of
  // PRs trips subscription rate limits, lower maxConcurrentPipelines (2–3).
  maxConcurrentReviews: 4,
  maxConcurrentPipelines: 4,
  claudeModel: "sonnet",
  claudeTransport: "sdk",
  claudeCliAuth: "env",
  codexModel: "gpt-6.2-sol",
  // Pin medium effort for faster review passes; bump to high for deeper analysis.
  codexReasoningEffort: "medium",
  engineTimeoutMs: 600_000,
  robotMarker:
    "🤖 The rest of this review is AI-generated — an automated review posted at the reviewer's request. It is not a human review.",
  feedbackLoop: false,
  lineageTip: true,
};

export const REVIEW_CONFIG_KEY = "review_config";

/**
 * Effective config: code defaults overlaid with whatever the user saved in the
 * settings table. Loaded fresh at each pipeline launch, so settings edits apply
 * without a restart (concurrency limits are the exception — read at boot).
 */
export function loadReviewConfig(db: Database.Database): ReviewConfig {
  const raw = getSetting(db, REVIEW_CONFIG_KEY);
  if (!raw) return DEFAULT_REVIEW_CONFIG;
  try {
    const stored = JSON.parse(raw) as Partial<ReviewConfig>;
    const merged = {
      ...DEFAULT_REVIEW_CONFIG,
      ...stored,
      engines: { ...DEFAULT_REVIEW_CONFIG.engines, ...(stored.engines ?? {}) },
    };
    // Enum fields: coerce anything unexpected back to the safe default.
    if (merged.claudeTransport !== "cli") merged.claudeTransport = "sdk";
    if (merged.claudeCliAuth !== "stored-login") merged.claudeCliAuth = "env";
    if (!["off", "high", "xhigh", "max"].includes(merged.finalizerEffort)) merged.finalizerEffort = "high";
    return merged;
  } catch {
    return DEFAULT_REVIEW_CONFIG;
  }
}

/** Persist a settings patch (merged over any previously saved patch). */
export function saveReviewConfig(db: Database.Database, patch: Partial<ReviewConfig>): ReviewConfig {
  const raw = getSetting(db, REVIEW_CONFIG_KEY);
  let stored: Partial<ReviewConfig> = {};
  if (raw) {
    try { stored = JSON.parse(raw) as Partial<ReviewConfig>; } catch { /* start fresh */ }
  }
  const next = { ...stored, ...patch };
  setSetting(db, REVIEW_CONFIG_KEY, JSON.stringify(next));
  return loadReviewConfig(db);
}

/** Parse a JSON-encoded per-repo DimensionDef[] override; null = inherit global. */
export function parseDimensions(json: string | null | undefined): DimensionDef[] | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as DimensionDef[];
    const valid = Array.isArray(parsed)
      ? parsed.filter((d) => d && typeof d.key === "string" && d.key.trim() && typeof d.guidance === "string")
      : [];
    return valid.length > 0 ? valid : null;
  } catch {
    return null;
  }
}

/** Parse a JSON-encoded per-repo RiskFlagDef[] override; null = inherit global. */
export function parseRiskFlags(json: string | null | undefined): RiskFlagDef[] | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as RiskFlagDef[];
    const valid = Array.isArray(parsed)
      ? parsed.filter((f) => f && typeof f.key === "string" && f.key.trim() && typeof f.description === "string")
      : [];
    return valid.length > 0 ? valid : null;
  } catch {
    return null;
  }
}

export interface EngineModelOptions {
  model?: string;
  reasoningEffort?: ReasoningEffort;
}

/**
 * Per-engine model + reasoning-effort to pass to an agent run, derived from
 * config. Claude gets an explicit model ID or alias; Codex gets whatever is configured
 * (or nothing, to inherit the CLI's ~/.codex/config.toml defaults).
 */
export function engineModelOptions(config: ReviewConfig, engineName: string): EngineModelOptions {
  if (engineName === "claude") return { model: config.claudeModel };
  if (engineName === "codex") {
    return {
      ...(config.codexModel ? { model: config.codexModel } : {}),
      ...(config.codexReasoningEffort ? { reasoningEffort: config.codexReasoningEffort } : {}),
    };
  }
  return {};
}
