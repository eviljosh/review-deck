export type LogSink = (chunk: string) => void;

export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh";

/**
 * Claude's effort dial (SDK `effort` query option), which guides adaptive-thinking
 * depth. Distinct from ReasoningEffort (Codex): it includes "max" and omits "minimal".
 */
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * Claude extended-thinking config (SDK `thinking` query option). "adaptive" lets
 * the model decide when/how much to think (the mode on Opus 4.6+); "enabled" pins
 * a fixed budget for older models. Supersedes the deprecated maxThinkingTokens.
 */
export type ThinkingConfig =
  | { type: "adaptive" }
  | { type: "enabled"; budgetTokens: number }
  | { type: "disabled" };

/**
 * Token use and estimated cost of one model within one agent run.
 * `costUsd` is null when the engine reports no price (Codex without a pricing row).
 * `inputTokens` excludes cache reads and writes, which are counted in their own fields.
 * `reasoningTokens` is already counted inside `outputTokens`.
 */
export interface ModelUsageRecord {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number | null;
}

/** Usage reported at the end of one agent run, split by model. */
export interface RunUsage {
  turns: number | null;
  models: ModelUsageRecord[];
}

export interface AgentRequest {
  system: string;
  prompt: string;
  workdir: string;
  /**
   * Extra READ-ONLY context roots outside workdir (the lineage-tip checkout).
   * A transport that cannot grant read-only access must ignore this rather than
   * approximate it: `codex exec --add-dir` grants *writable* access, so the
   * Codex engine deliberately drops it and relies on the prompt rule alone.
   */
  additionalDirs?: string[];
  model?: string;
  reasoningEffort?: ReasoningEffort;
  // Claude-only (SDK) extended-thinking controls; the Codex engine ignores these
  // and uses reasoningEffort instead.
  thinking?: ThinkingConfig;
  effort?: EffortLevel;
  maxTurns?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Receives the run's usage once the engine reports it, for successful and
   * failed runs alike. Not called when the run dies before any report (timeout, crash).
   * May be called more than once: `models` is the running total for this call, so a
   * later report supersedes an earlier one; `turns` counts only the turns since the last report.
   */
  onUsage?: (usage: RunUsage) => void;
}

export interface AgentResult {
  text: string;
  /**
   * Serialized `input` of every tool call the agent made, in call order.
   *
   * A reviewing agent sometimes routes its answer into a tool call instead of
   * its final message — the harness exposes a `ReportFindings` tool, and a
   * prompt that says "report findings as JSON" reads like an invitation to use
   * it. When that happens `text` holds only the prose preamble and the findings
   * are here instead, so JSON parsing has to consider both.
   */
  toolPayloads?: string[];
}

export interface LlmEngine {
  readonly name: string;
  run(req: AgentRequest, onLog: LogSink): Promise<AgentResult>;
}

// Minimal structural view of the SDK's message stream, so callers/tests never
// depend on the concrete SDK types.
export interface AgentMessage {
  type: string;
  message?: { content: Array<{ type: string; text?: string; name?: string; input?: unknown }> };
  subtype?: string;
  result?: string;
  is_error?: boolean;
  errors?: string[];
  num_turns?: number;
  total_cost_usd?: number;
  modelUsage?: Record<string, {
    inputTokens?: number;
    outputTokens?: number;
    thinkingTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
    costUSD?: number;
  }>;
}

/** Converts a Claude result message into per-model usage. */
export function claudeResultUsage(msg: AgentMessage): RunUsage {
  const models = Object.entries(msg.modelUsage ?? {}).map(([model, u]): ModelUsageRecord => ({
    model,
    inputTokens: u.inputTokens ?? 0,
    outputTokens: u.outputTokens ?? 0,
    cacheReadTokens: u.cacheReadInputTokens ?? 0,
    cacheWriteTokens: u.cacheCreationInputTokens ?? 0,
    reasoningTokens: u.thinkingTokens ?? 0,
    costUsd: u.costUSD ?? null,
  }));
  return { turns: msg.num_turns ?? null, models };
}

/** Token counts the Codex SDK reports for a completed turn. `input_tokens` includes cache reads and writes. */
export interface CodexUsage {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens?: number;
  output_tokens: number;
  reasoning_output_tokens?: number;
}

export type QueryFn = (args: {
  prompt: string;
  options: Record<string, unknown>;
}) => AsyncIterable<AgentMessage>;

export class AgentTimeoutError extends Error {
  constructor(message = "agent run timed out") {
    super(message);
    this.name = "AgentTimeoutError";
  }
}

export type CodexRunner = (input: {
  prompt: string;
  system: string;
  workdir: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  signal?: AbortSignal;
}) => Promise<{ text: string; usage?: CodexUsage | null }>;
