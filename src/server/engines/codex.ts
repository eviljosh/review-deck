import {
  AgentTimeoutError,
  type AgentRequest,
  type AgentResult,
  type CodexRunner,
  type CodexUsage,
  type RunUsage,
  type LlmEngine,
  type LogSink,
} from "./types.ts";
import { withTimeout } from "./with-timeout.ts";

const DEFAULT_TIMEOUT_MS = 180_000;

// Model label for usage rows when the run inherits ~/.codex/config.toml.
export const CODEX_DEFAULT_MODEL_LABEL = "codex (config default)";

// Codex counts cache reads and writes inside input_tokens; split them out so
// inputTokens means uncached input for every engine.
function codexRunUsage(usage: CodexUsage, model: string | undefined): RunUsage {
  const cacheWriteTokens = usage.cache_write_input_tokens ?? 0;
  return {
    turns: 1,
    models: [{
      model: model ?? CODEX_DEFAULT_MODEL_LABEL,
      inputTokens: Math.max(0, usage.input_tokens - usage.cached_input_tokens - cacheWriteTokens),
      outputTokens: usage.output_tokens,
      cacheReadTokens: usage.cached_input_tokens,
      cacheWriteTokens,
      reasoningTokens: usage.reasoning_output_tokens ?? 0,
      costUsd: null,
    }],
  };
}

// Real adapter wrapping @openai/codex-sdk. The SDK shells out to its bundled
// `codex` CLI (not the one on PATH), which uses the user's login (~/.codex/auth.json)
// and inherits its default model/reasoning-effort from ~/.codex/config.toml when
// we don't override them. Offline tests inject a fake runner instead.
const realCodexRun: CodexRunner = async (input) => {
  // Lazy import so the offline test suite (which injects a fake) never loads the SDK.
  const { Codex } = await import("@openai/codex-sdk");
  const codex = new Codex();
  const thread = codex.startThread({
    workingDirectory: input.workdir,
    skipGitRepoCheck: true,
    // This is a reviewer: it must read the worktree but never modify it, and it
    // runs unattended in the server, so it can't block on an approval prompt.
    sandboxMode: "read-only",
    approvalPolicy: "never",
    ...(input.model ? { model: input.model } : {}),
    ...(input.reasoningEffort ? { modelReasoningEffort: input.reasoningEffort } : {}),
  });
  const turn = await thread.run(
    `${input.system}\n\n${input.prompt}`,
    input.signal ? { signal: input.signal } : undefined,
  );
  return { text: turn.finalResponse ?? "", usage: turn.usage };
};

export function makeCodexEngine(runImpl: CodexRunner = realCodexRun): LlmEngine {
  return {
    name: "codex",
    async run(req: AgentRequest, onLog: LogSink): Promise<AgentResult> {
      const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const work = async (): Promise<AgentResult> => {
        onLog("[codex] reviewing diff...\n");
        const { text, usage } = await runImpl({
          prompt: req.prompt,
          system: req.system,
          workdir: req.workdir,
          ...(req.model ? { model: req.model } : {}),
          ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
        });
        if (usage) req.onUsage?.(codexRunUsage(usage, req.model));
        onLog(text);
        return { text };
      };
      return withTimeout(work, timeoutMs, () => new AgentTimeoutError("codex run timed out"));
    },
  };
}
