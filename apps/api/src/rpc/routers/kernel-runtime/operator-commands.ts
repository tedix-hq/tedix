import { firstNonSkillReferenceLine } from "@tedix/api-contract/utils/skill-reference";

/**
 * Operator verbs that exist as real commands elsewhere and must never be
 * interpreted as a Home objective. Each maps to the surface that runs it.
 */
const OPERATOR_SLASH_COMMANDS: Record<string, string> = {
	retry: "tedix retry <workItemId>",
	cancel: "tedix cancel <homeRunId>",
	approve: "tedix approve <homeRunId>",
	reject: "tedix reject <homeRunId>",
	steer: 'tedix steer <homeRunId> "<guidance>"',
	status: "tedix status",
};

/**
 * Detect a leading operator slash command in message content.
 *
 * Only the leading line is considered, and only a bare `/<verb>` token: prose
 * that merely opens with a path (`/Users/...`), a number (`/2026 targets`) or
 * an unknown verb is left alone so ordinary messages are never hijacked.
 *
 * Leading `/skill <slug>` reference lines are stepped over rather than read as
 * the leading token. The OS composer's skill picker writes its references above
 * the operator's own prose, so reading literally the first line would see a
 * reference, classify it as "not a command", and let a real `/retry <id>` on
 * the next line through unrefused — the exact hole this guard exists to close.
 * `firstNonSkillReferenceLine` is shared with the composer so both ends agree
 * on what a reference line is.
 */
export function detectOperatorSlashCommand(
	content: string,
): string | undefined {
	const firstLine = firstNonSkillReferenceLine(content);
	if (!firstLine.startsWith("/")) return undefined;
	const token = firstLine.slice(1).split(/\s/, 1)[0]?.toLowerCase() ?? "";
	if (!/^[a-z][a-z0-9-]*$/.test(token)) return undefined;
	return token in OPERATOR_SLASH_COMMANDS ? token : undefined;
}

/** Refusal text naming the surface that actually runs the command. */
export function operatorSlashCommandRefusal(command: string): string {
	const runWith = OPERATOR_SLASH_COMMANDS[command];
	return `"/${command}" is an operator command, not a message. It was NOT sent to Home, because routing it as a message would create a new work item from the command text instead of running it. Run \`${runWith}\` instead, or remove the leading "/" if you really meant to send this as a message.`;
}

/**
 * Hybrid soft-deadline response contract: `enqueueMessage` awaits the KernelDO turn up to this
 * deadline. Fast turns answer in-band exactly like before; slower turns return
 * an ack carrying the real run id (`task.id = homeRunId` for the MCP tasks
 * extension) while the DO keeps running the turn in its own execution context.
 * The budget covers the WHOLE handler, including admission and persistence
 * before the DO call. Starting a fresh 12s timer only after that work consumed
 * the common 15s caller budget and produced false outcome-unknown failures.
 *
 * 25s: a typical LLM-routed turn takes 13-23s, and a 10s deadline sent nearly
 * all of them down the queued-ack path, costing clients a poll cycle or more
 * before they could read an answer that was already there. Every caller that
 * waits on this route gives it more room: the MCP gateway floors
 * `kernelRuntime/enqueueMessage` at 60s (apps/mcp handler.ts), Tedix OS chat
 * clients use `OS_CHAT_MUTATION_TIMEOUT_MS` / `CAPN_CHAT_MUTATION_TIMEOUT_MS`
 * (45s), and the CLI waits its full poll timeout. Workers and Durable Object
 * calls have no wall-clock cap on an awaited fetch. Raise this only together
 * with those client timeouts.
 */
const KERNEL_TURN_SOFT_DEADLINE_MS = 25_000;

export let kernelTurnSoftDeadlineMs: number = KERNEL_TURN_SOFT_DEADLINE_MS;

/** Remaining in-band wait after charging all work already spent by the route. */
export function remainingKernelTurnBudgetMs(
	startedAtMs: number,
	nowMs: number,
	budgetMs: number = kernelTurnSoftDeadlineMs,
): number {
	return Math.max(0, budgetMs - Math.max(0, nowMs - startedAtMs));
}

export function setKernelTurnSoftDeadlineForTest(ms: number | null) {
	kernelTurnSoftDeadlineMs = ms ?? KERNEL_TURN_SOFT_DEADLINE_MS;
}
