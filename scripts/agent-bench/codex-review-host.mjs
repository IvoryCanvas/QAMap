// Native exec JSONL only; no rollout, auth file or credential copying.
export function codexArguments({ prompt, model, disableSkills = false, outputSchema, reasoningEffort }) {
  if (!model) throw new Error("Codex measurement requires an explicit --model");
  if (disableSkills) throw new Error("--disable-skills is not supported for Codex; do not claim an equivalent tool restriction");
  const args = ["exec", "--json", "--sandbox", "read-only", "--ephemeral", "--ignore-user-config",
    "-c", 'web_search="disabled"', "--model", model];
  if (outputSchema) args.push("--output-schema", outputSchema, "-c", 'approval_policy="never"');
  if (reasoningEffort) {
    if (!["low", "medium", "high", "xhigh"].includes(reasoningEffort)) throw new Error("Invalid Codex reasoning effort");
    args.push("-c", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
  }
  return [...args, prompt];
}

function ranBrief(command, expected) {
  if (!expected) return /\bqamap\s+qa\s+brief\s/.test(command ?? "") && /\s--no-report\b/.test(command ?? "");
  if (command === expected) return true;
  const wrapper = /^(?:\S*\/)?(?:bash|sh|zsh)\s+-l?c\s+(['"])(.*)\1$/.exec(command ?? "");
  return wrapper?.[2] === expected;
}

export function summarizeCodexRun(stdout, { requireQamapBrief = false, expectedBriefCommand, isQamapCommand } = {}) {
  const events = [], tools = [], commands = [], answers = [];
  let malformed = false;
  let qamapBriefObserved = false;
  let qamapCommandAttempts = 0;
  for (const line of stdout.split("\n").filter(line => line.trim())) {
    try {
      const event = JSON.parse(line);
      if (!event || typeof event !== "object" || Array.isArray(event)) malformed = true;
      else events.push(event);
    } catch { malformed = true; }
  }
  for (const event of events) {
    if (event.type !== "item.completed" || !event.item) continue;
    const item = event.item;
    if (item.type === "agent_message" && typeof item.text === "string") answers.push(item.text);
    if (["command_execution", "mcp_tool_call", "web_search", "file_change"].includes(item.type)) tools.push(item.type);
    if (item.type === "command_execution") {
      commands.push(item.command);
      const matches = ranBrief(item.command, expectedBriefCommand);
      // Count failed retries too. Only structured authoring pins a single invocation.
      if (expectedBriefCommand && (matches || isQamapCommand?.(item.command))) qamapCommandAttempts++;
      if (item.exit_code === 0 && matches
        && /^QAMap brief:/m.test(item.aggregated_output ?? "")) qamapBriefObserved = true;
    }
  }
  const receipts = events.filter(event => event.type === "turn.completed");
  const usage = receipts.length === 1 ? receipts[0].usage : null;
  const valid = !malformed && usage && ["input_tokens", "cached_input_tokens", "output_tokens"].every(field =>
    Number.isSafeInteger(usage[field]) && usage[field] >= 0)
    && usage.cached_input_tokens <= usage.input_tokens && Number.isSafeInteger(usage.input_tokens + usage.output_tokens)
    && (usage.total_tokens === undefined || usage.total_tokens === usage.input_tokens + usage.output_tokens);
  const failed = events.some(event => event.type === "turn.failed" || event.type === "error");
  const policyViolations = [...new Set(tools.filter(tool => ["mcp_tool_call", "web_search", "file_change"].includes(tool)))];
  if (requireQamapBrief && expectedBriefCommand && qamapCommandAttempts > 1) policyViolations.push("repeated-qamap-command");
  return {
    completed: !!valid && !failed && !!answers.at(-1)?.trim() && policyViolations.length === 0
      && (!requireQamapBrief || qamapBriefObserved),
    qamapBriefObserved,
    usage: { input: valid ? usage.input_tokens - usage.cached_input_tokens : null,
      cacheRead: valid ? usage.cached_input_tokens : null, cacheWrite: null, output: valid ? usage.output_tokens : null },
    // Cached input is a subset of input, not an additional token category.
    totalTokens: valid ? usage.input_tokens + usage.output_tokens : null,
    uncachedInputTokens: valid ? usage.input_tokens - usage.cached_input_tokens : null,
    costUsd: null, models: [], requests: null, turns: receipts.length, tools, commands,
    answer: answers.at(-1) ?? "", policyViolations,
    receiptScope: "CLI-reported-turn", modelIdentity: "requested-not-provider-reported",
  };
}
