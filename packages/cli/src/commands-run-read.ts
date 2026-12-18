import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { CommandContext, CommandSpec } from "./command-types";
import { exitCodeForStatus, formatSendResult } from "./commands-run-result";
import { streamHomeRunEvents } from "./events";
import { emitEventNdjson, renderEventPretty } from "./format-events";
import { printReadPayload } from "./format-payloads";
import { printInspectBundle } from "./format-trace-inspect";
import { isSettledHomeStatus, summarizeHomePayload } from "./home-payload";
import { firstWord } from "./shared";

async function handleRun(args: string, ctx: CommandContext): Promise<number> {
	const [homeRunId] = firstWord(args);
	if (!homeRunId) throw new Error("run requires a homeRunId");
	const payload = await ctx.client.readHomeRunSummary(homeRunId);
	printRunPayload(await withRunReply(payload, ctx), ctx);
	// Reading a run keeps its read-success exit contract, regardless of run status.
	return 0;
}

const RUN_REPLY_PAGES = 5;

/**
 * A delegated run's reply is a transcript message, not a run field. Find the
 * run's output message (or its last assistant message) in its conversation
 * and add it as `assistantMessage`, which the run summary already prints.
 */
async function withRunReply(
	payload: unknown,
	ctx: CommandContext,
): Promise<unknown> {
	if (!isRecord(payload) || !isRecord(payload.run)) return payload;
	if (isRecord(payload.assistantMessage)) return payload;
	const run = payload.run;
	const conversationId = stringField(run.conversationId);
	const runId = stringField(run.id);
	if (
		!conversationId ||
		!runId ||
		!isSettledHomeStatus(stringField(run.status))
	)
		return payload;
	const outputId = stringField(run.outputMessageId);
	let cursor: string | undefined;
	let fallback: Record<string, unknown> | undefined;
	try {
		for (let page = 0; page < RUN_REPLY_PAGES; page++) {
			const result = await ctx.client.readHomeMessages({
				conversationId,
				...(cursor ? { cursor } : {}),
			});
			const messages =
				isRecord(result) && Array.isArray(result.messages)
					? result.messages.filter(isRecord)
					: [];
			const exact = messages.find((message) => message.id === outputId);
			fallback ??= messages
				.filter(
					(message) =>
						message.runId === runId &&
						message.role === "assistant" &&
						stringField(message.content),
				)
				.at(-1);
			const reply = exact ?? fallback;
			if (reply && (exact || !outputId))
				return { ...payload, assistantMessage: reply };
			cursor =
				isRecord(result) && typeof result.nextCursor === "string"
					? result.nextCursor
					: undefined;
			if (!cursor) break;
		}
	} catch {
		// The run itself was read; a missing transcript only loses the reply.
	}
	return fallback ? { ...payload, assistantMessage: fallback } : payload;
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function printRunPayload(payload: unknown, ctx: CommandContext): void {
	const summary = summarizeHomePayload(payload);
	if (ctx.json || !summary) {
		printReadPayload(payload, ctx.json, ctx.output);
		return;
	}
	const output = ctx.output ?? console;
	output.log(`Run ${summary.homeRunId}: ${summary.status ?? "unknown"}`);
	const result = formatSendResult(summary, { ...ctx, poll: false });
	for (const line of result.stdout) output.log(line);
	for (const line of result.stderr) output.error(line);
}

async function handleInspect(
	args: string,
	ctx: CommandContext,
): Promise<number> {
	const [homeRunId] = firstWord(args);
	if (!homeRunId) throw new Error("inspect requires a homeRunId");
	printInspectBundle(
		await ctx.ops.inspect(homeRunId),
		ctx.json,
		ctx.inspectView,
		ctx.output,
	);
	return 0;
}

async function handleChildEvidence(
	args: string,
	ctx: CommandContext,
): Promise<number> {
	const [delegatedTediId, rest] = firstWord(args);
	const [childRunId] = firstWord(rest);
	if (!delegatedTediId || !childRunId) {
		throw new Error("child-evidence requires a delegatedTediId and childRunId");
	}
	printReadPayload(
		await ctx.ops.childEvidence({ childRunId, delegatedTediId }),
		ctx.json,
		ctx.output,
	);
	return 0;
}

async function handleChildTree(
	args: string,
	ctx: CommandContext,
): Promise<number> {
	const conversationId = args.trim() || ctx.conversationId;
	printReadPayload(
		await ctx.ops.childTree(conversationId),
		ctx.json,
		ctx.output,
	);
	return 0;
}

async function handleRuns(args: string, ctx: CommandContext): Promise<number> {
	printReadPayload(
		await ctx.client.readHomeRunSet({
			conversationId: args.trim() || ctx.conversationId,
			limit: ctx.limit ?? 20,
		}),
		ctx.json,
		ctx.output,
	);
	return 0;
}

async function handleTraces(
	args: string,
	ctx: CommandContext,
): Promise<number> {
	const runId = args.trim();
	if (runId) {
		printReadPayload(
			await ctx.client.readHomeTrace(runId),
			ctx.json,
			ctx.output,
		);
		return 0;
	}
	printReadPayload(
		await ctx.client.listKernelTraceBundles({
			limit: ctx.limit ?? 20,
			...(ctx.harnessVersionId
				? { harnessVersionId: ctx.harnessVersionId }
				: {}),
		}),
		ctx.json,
		ctx.output,
	);
	return 0;
}

/**
 * Incrementally tail a Home run's offset-based kernel event stream.
 * `--no-follow` reads the current events once; otherwise it follows until the
 * run settles or the operator interrupts (Ctrl-C -> exit 130).
 */
async function handleTail(args: string, ctx: CommandContext): Promise<number> {
	const [homeRunId, rest] = firstWord(args);
	if (!homeRunId) throw new Error("tail requires a homeRunId");
	// Optional child scope: `tail <homeRunId> <delegatedTediId> <childRunId>`.
	const [delegatedTediId, childRest] = firstWord(rest);
	const [childRunId] = firstWord(childRest);
	const controller = new AbortController();
	const onSignal = () => controller.abort();
	process.on("SIGINT", onSignal);
	const stream = streamHomeRunEvents(
		ctx.client,
		{
			homeRunId,
			...(delegatedTediId && childRunId ? { childRunId, delegatedTediId } : {}),
			...(ctx.offset ? { offset: ctx.offset } : {}),
		},
		{
			live: ctx.follow,
			pollIntervalMs: ctx.pollIntervalMs,
			signal: controller.signal,
		},
	);
	try {
		for await (const event of stream) {
			if (ctx.json)
				emitEventNdjson(
					event,
					ctx.output ? (line) => ctx.output!.log(line) : undefined,
				);
			else (ctx.output ?? console).log(renderEventPretty(event, ctx.color));
		}
	} finally {
		process.off("SIGINT", onSignal);
	}
	if (controller.signal.aborted) return 130;
	return exitCodeForStatus(stream.status);
}

export const RUN_READ_COMMANDS: CommandSpec[] = [
	{
		argHint: "<homeRunId>",
		handler: handleRun,
		name: "run",
		summary: "Read one Home run",
	},
	{
		argHint: "<homeRunId>",
		handler: handleInspect,
		name: "inspect",
		summary: "Read a Home run plus traces, child tree, and child evidence",
	},
	{
		argHint: "<homeRunId>",
		handler: handleTail,
		name: "tail",
		summary: "Stream a Home run's events (--no-follow for a snapshot)",
	},
	{
		argHint: "<delegatedTediId> <childRunId>",
		handler: handleChildEvidence,
		name: "child-evidence",
		summary: "Read events and artifacts for one delegated child run",
	},
	{
		argHint: "[conversationId]",
		handler: handleChildTree,
		name: "child-tree",
		summary: "Inspect delegated child runs in a Home conversation",
	},
	{
		argHint: "[conversationId]",
		handler: handleRuns,
		name: "runs",
		summary: "Read the Home run set for a conversation",
	},
];

export const TRACES_COMMAND: CommandSpec = {
	argHint: "[homeRunId]",
	handler: handleTraces,
	name: "traces",
	summary: "Read a converged run trace or list trace bundles",
};
