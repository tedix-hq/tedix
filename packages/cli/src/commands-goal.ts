import { isRecord } from "@tedix/api-contract/utils/is-record";
import { normalizeCodeResult } from "./code-result";
import type { CommandContext, CommandSpec } from "./command-types";
import type { TerminalOutput } from "./format";
import { printUnknownPayload } from "./format-payloads";
import { firstWord } from "./shared";

function inlineGoalParts(args: string): {
	condition: string;
	content: string;
} {
	const separator = args.indexOf("::");
	if (separator < 0) {
		throw new Error(
			"goal requires <condition> :: <prompt> in chat, or --condition <text> outside chat",
		);
	}
	return {
		condition: args.slice(0, separator).trim(),
		content: args.slice(separator + 2).trim(),
	};
}

function workflowIdFromPayload(payload: unknown): string | null {
	if (!isRecord(payload)) return null;
	if (typeof payload.workflowId === "string") return payload.workflowId;
	const data = isRecord(payload.data) ? payload.data : null;
	return data && typeof data.workflowId === "string" ? data.workflowId : null;
}

function printGoalStatusPayload(
	payload: unknown,
	json: boolean,
	sink: TerminalOutput = console,
): void {
	if (json || !isRecord(payload)) {
		printUnknownPayload(payload, json, sink);
		return;
	}
	const id = typeof payload.id === "string" ? payload.id : "(unknown)";
	const status =
		typeof payload.status === "string" ? payload.status : "unknown";
	sink.log(`Goal ${id} · ${status}`);
	const output = isRecord(payload.output) ? payload.output : null;
	if (!output) return;
	const met =
		output.met === true ? "met" : output.met === false ? "not met" : "";
	const stop = typeof output.stop === "string" ? output.stop : "";
	const turns = typeof output.turns === "number" ? output.turns : null;
	const totalCostUsd =
		typeof output.totalCostUsd === "number" ? output.totalCostUsd : null;
	sink.log(
		`  result: ${[
			met,
			stop,
			turns === null ? "" : `${turns} turn${turns === 1 ? "" : "s"}`,
			totalCostUsd === null ? "" : `$${totalCostUsd.toFixed(4)}`,
		]
			.filter(Boolean)
			.join(" · ")}`,
	);
	const evidence = Array.isArray(output.evidence) ? output.evidence : [];
	for (const value of evidence) {
		if (!isRecord(value)) continue;
		const turn = typeof value.turn === "number" ? `turn ${value.turn}` : "turn";
		const parts = [
			turn,
			typeof value.status === "string" ? value.status : "",
			typeof value.routeKind === "string" ? value.routeKind : "",
			typeof value.verdict === "string" ? value.verdict : "",
			typeof value.runId === "string" ? value.runId : "",
		].filter(Boolean);
		sink.log(`  ${parts.join(" · ")}`);
	}
}

/** Start the deployed, governed L2 goal loop through gateway-native Code Mode. */
async function handleGoal(args: string, ctx: CommandContext): Promise<number> {
	const inline = ctx.goalCondition ? null : inlineGoalParts(args);
	const condition = (ctx.goalCondition ?? inline?.condition ?? "").trim();
	const content = (inline?.content ?? args).trim();
	if (!condition || !content) {
		throw new Error("goal requires both a completion condition and a prompt");
	}
	const maxTurns = ctx.goalMaxTurns ?? 3;
	if (maxTurns < 1 || maxTurns > 8) {
		throw new Error("goal max turns must be between 1 and 8");
	}
	const budgetUsd = ctx.goalBudgetUsd ?? 0.25;
	const evaluator = ctx.goalEvaluator ?? "adversarial";
	if (evaluator === "work_items" && !ctx.goalObjectiveId) {
		throw new Error(
			"goal evaluator work_items requires --objective-id <objectiveId>",
		);
	}
	const input = {
		content,
		condition,
		maxTurns,
		budgetUsd,
		evaluator,
		...(ctx.goalObjectiveId ? { objectiveId: ctx.goalObjectiveId } : {}),
	};
	const result = await ctx.client.runCode(
		`async () => await kernel.start_goal_loop(${JSON.stringify(input)})`,
	);
	const value = normalizeCodeResult(result).value;
	if (ctx.json) {
		printUnknownPayload(value, true, ctx.output);
		return 0;
	}
	const workflowId = workflowIdFromPayload(value);
	if (!workflowId) {
		printUnknownPayload(value, false, ctx.output);
		return 0;
	}
	(ctx.output ?? console).log(`Goal loop started: ${workflowId}`);
	(ctx.output ?? console).log(
		"  it runs in a new chat of yours in Tedix OS, where you can continue it",
	);
	(ctx.output ?? console).log(`  inspect with: /goal-status ${workflowId}`);
	(ctx.output ?? console).log(
		`  ceilings: ${maxTurns} turn(s) · $${budgetUsd.toFixed(2)} · ${evaluator} evaluator`,
	);
	return 0;
}

/** Read one goal-loop Workflow without exposing the widget rendering envelope. */
async function handleGoalStatus(
	args: string,
	ctx: CommandContext,
): Promise<number> {
	const [workflowId] = firstWord(args);
	if (!workflowId) throw new Error("goal-status requires a workflowId");
	const result = await ctx.client.runCode(
		`async () => await skills.get_workflow_status({ workflowId: ${JSON.stringify(workflowId)} })`,
	);
	const value = normalizeCodeResult(result).value;
	const payload = isRecord(value) && value.data ? value.data : value;
	printGoalStatusPayload(payload, ctx.json, ctx.output);
	return 0;
}

export const GOAL_COMMANDS: CommandSpec[] = [
	{
		argHint: "<condition> :: <prompt>",
		handler: handleGoal,
		name: "goal",
		summary: "Start a bounded goal loop (defaults: 3 turns, $0.25)",
	},
	{
		argHint: "<workflowId>",
		handler: handleGoalStatus,
		name: "goal-status",
		summary: "Read a goal loop's status and terminal evidence",
	},
];
