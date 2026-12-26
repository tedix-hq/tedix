import { MemoryRevisionHistorySchema } from "@tedix/api-contract/schemas/memory-revision";
import { TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS } from "@tedix/api-contract/schemas/tedi-durable-code";
import { TediCoreMemorySchema } from "@tedix/api-contract/schemas/tedi-memory";
import { ListAgentRunsResultSchema } from "@tedix/api-contract/schemas/work-agent-runs";
/**
 * `tedix tedi <slug|id> …` verb: direct tedi ask + durable Code Mode
 * commands through the selected organization gateway.
 */

import type { CommandContext } from "./command-types";
import { reportSendResult } from "./commands-run-result";
import {
	innerFailureMessage,
	normalizeCodeResult,
	resolveCodeResult,
	truncationErrorMessage,
} from "./code-result";
import { printUnknownPayload } from "./format-payloads";
import { type AuthResolution, type CliOptions, firstWord } from "./shared";
import {
	readTediRoster,
	resolveDelegationTediId,
	showTediNotes,
	showTediSchedules,
	showTediStatus,
} from "./tedi-readers";
import { usageTable } from "./usage";

export function tediUsage(): string {
	return `Tedix tedi commands

  tedix tedi <slug|id> ask "<message>"  Send a task to a tedi
  tedix tedi <slug|id> status [--json]  Show state, model, what setup still needs and live runs
  tedix tedi list [--json]             Show tedi names, titles and states

Use the tedi name from the list (its slug) or its UUID. Commands use the
selected organization (--organization <slug|id>).

  tedix tedi <slug|id> runs [--json]   List recent agent runs (requires Work read)
  tedix tedi <slug|id> schedules [--json]  List schedules and next run times
  tedix tedi <slug|id> notes [<name>] [--json]  List notes or print one by name
  tedix tedi <slug|id> memory [--revisions] [--json]
    Read a tedi's core memory. Add --revisions to see the last 10 changes.
    Add --json to use the result in a script.
  tedix tedi <slug|id> export <path>    Create a full-history portable Git bundle
  tedix tedi <new-slug> import <path>   Restore a bundle into a paused tedi

Per-tedi durable Code Mode is not the org gateway's stateless Code Mode. Inside
the tedi runtime use its native mcp.* provider (for example mcp.search_tools()).
For the org-wide gateway use tedix code with discover.search() and exact
namespaced calls.

Read executions: Tedis read. Run code: Tedis write. Approve, reject, or roll
back: Tedis admin and a verified human operator. Machines cannot approve code.

Durable Code Mode lifecycle:
  tedix tedi <slug|id> code "<js>"     Run durable code on a tedi
  tedix tedi <slug|id> executions
  tedix tedi <slug|id> execution <executionId>
  tedix tedi <slug|id> approve-code <executionId>
  tedix tedi <slug|id> reject-code <executionId> <seq>
  tedix tedi <slug|id> rollback-code <executionId>
  tedix tedi <slug|id> recover-code <executionId>
`;
}

export async function runTediCommand(
	args: string | undefined,
	ctx: CommandContext,
	options: CliOptions,
	_auth: AuthResolution,
): Promise<number> {
	const [target, rest] = firstWord(args ?? "");
	const [subcommand, tail] = firstWord(rest);
	if (target === "list" && !subcommand) {
		const roster = await readTediRoster(ctx.client);
		if (options.json) {
			console.log(JSON.stringify(roster, null, 2));
		} else if (roster.length === 0) {
			console.log("No tedis in the selected organization.");
		} else {
			console.log(
				usageTable(
					["Name", "Title", "State"],
					roster.map(({ name, title, state }) => [name, title, state]),
				),
			);
		}
		return 0;
	}
	if (!target || !subcommand) {
		throw new Error(tediUsage());
	}
	if (subcommand === "memory") {
		if (tail.trim()) {
			throw new Error(
				"Usage: tedix tedi <slug|id> memory [--revisions] [--json]",
			);
		}
		const tediId = await resolveDelegationTediId(target, ctx.client);
		const input = JSON.stringify({ tediId });
		const source = options.tediMemoryRevisions
			? `async () => {
  const { revisions } = await tedis.list_tedi_memory_revisions(${input});
  return { revisions: revisions.slice(0, 10) };
}`
			: `async () => await tedis.read_core(${input})`;
		const result = await resolveCodeResult(
			(code) => ctx.client.runCode(code),
			await ctx.client.runCode(source),
		);
		if (result.failures) throw new Error(innerFailureMessage(result.failures));
		if (result.truncated) throw new Error(truncationErrorMessage(result));
		if (options.tediMemoryRevisions) {
			const history = MemoryRevisionHistorySchema.parse(result.value);
			if (options.json) {
				printUnknownPayload(history, true);
			} else if (history.revisions.length === 0) {
				console.log("No core memory revisions.");
			} else {
				for (const revision of history.revisions) {
					console.log(
						`Revision ${revision.revision}  ${revision.writtenAt}  ${revision.review}`,
					);
				}
			}
		} else {
			const memory = TediCoreMemorySchema.parse(result.value);
			if (options.json) {
				printUnknownPayload(memory, true);
			} else {
				const sections = memory.sections
					.filter(({ text }) => text.trim())
					.map(({ title, text }) => `${title}\n${text}`);
				console.log(sections.join("\n\n") || "Core memory is empty.");
			}
		}
		return 0;
	}
	if (subcommand === "notes") {
		return showTediNotes(target, tail, ctx.client, options.json);
	}
	if (subcommand === "status") {
		if (tail.trim()) {
			throw new Error("Usage: tedix tedi <slug|id> status [--json]");
		}
		return showTediStatus(target, ctx.client, options.json);
	}
	if (subcommand === "schedules") {
		if (tail.trim()) {
			throw new Error("Usage: tedix tedi <slug|id> schedules [--json]");
		}
		return showTediSchedules(target, ctx.client, options.json);
	}
	if (subcommand === "runs") {
		if (tail.trim()) {
			throw new Error("Usage: tedix tedi <slug|id> runs [--json]");
		}
		const tediId = await resolveDelegationTediId(target, ctx.client);
		const input = JSON.stringify({ tediId, state: "all" });
		const runCode = (source: string) => ctx.client.runCode(source);
		const result = await resolveCodeResult(
			runCode,
			await runCode(`async () => await work.list_agent_runs(${input})`),
		);
		if (result.failures) throw new Error(innerFailureMessage(result.failures));
		if (result.truncated) throw new Error(truncationErrorMessage(result));
		const listing = ListAgentRunsResultSchema.parse(result.value);
		if (options.json) {
			console.log(JSON.stringify(listing, null, 2));
		} else if (listing.runs.length === 0) {
			console.log(`No agent runs in the last ${listing.windowDays} days.`);
		} else {
			for (const run of listing.runs) {
				console.log(`${run.workItemId}  ${run.state}  ${run.title}`);
				if (run.lastStep) {
					console.log(`  Newest step: ${run.lastStep.text}`);
				}
				if (run.outcome) console.log(`  Outcome: ${run.outcome}`);
				if (run.reason) console.log(`  Reason: ${run.reason.detail}`);
			}
		}
		return 0;
	}
	if (subcommand === "export") {
		if (!tail.trim()) {
			throw new Error("Usage: tedix tedi <slug|id> export <output.bundle>");
		}
		const tediId = await resolveDelegationTediId(target, ctx.client);
		const [{ exportPortableTedi }, { gatewayPortableTediSource }] =
			await Promise.all([
				import("./portable-tedi"),
				import("./portable-tedi-gateway"),
			]);
		const result = await exportPortableTedi({
			tediId,
			outputPath: tail.trim(),
			source: gatewayPortableTediSource(ctx.client),
		});
		printUnknownPayload(result, options.json);
		return 0;
	}
	if (subcommand === "import") {
		if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(target)) {
			throw new Error(`Invalid destination tedi slug: ${target}`);
		}
		if (!tail.trim()) {
			throw new Error("Usage: tedix tedi <new-slug> import <input.bundle>");
		}
		const [{ importPortableTedi }, { gatewayPortableTediDestination }] =
			await Promise.all([
				import("./portable-tedi"),
				import("./portable-tedi-gateway"),
			]);
		const result = await importPortableTedi({
			bundlePath: tail.trim(),
			destinationSlug: target,
			destination: gatewayPortableTediDestination(ctx.client),
		});
		printUnknownPayload(result, options.json);
		return 0;
	}
	if (subcommand !== "ask") {
		const tools: Record<string, string> = {
			code: "run_tedi_durable_code",
			executions: "list_tedi_code_executions",
			execution: "get_tedi_code_execution",
			"approve-code": "approve_tedi_code_execution",
			"reject-code": "reject_tedi_code_execution",
			"rollback-code": "rollback_tedi_code_execution",
			"recover-code": "recover_tedi_code_execution",
		};
		const tool = tools[subcommand];
		if (!tool) throw new Error(`Unknown tedi subcommand: ${subcommand}`);
		const input: Record<string, unknown> = {};
		if (subcommand === "code") {
			if (!tail) throw new Error('Usage: tedix tedi <slug|id> code "<js>"');
			input.code = tail;
		} else if (subcommand === "executions") {
			input.limit = options.limit ?? 20;
		} else {
			const [executionId, remaining] = firstWord(tail);
			if (!executionId) throw new Error(`${subcommand} requires executionId`);
			input.executionId = executionId;
			if (subcommand === "recover-code" && remaining)
				throw new Error("recover-code accepts only executionId");
			if (subcommand === "reject-code") {
				const sequence = firstWord(remaining)[0];
				const seq = /^\d+$/.test(sequence) ? Number(sequence) : NaN;
				if (!Number.isSafeInteger(seq) || seq < 0) {
					throw new Error("reject-code requires a non-negative pending seq");
				}
				input.seq = seq;
			}
		}
		// The existing resource-bound gateway authenticates the whole call. A
		// Connect token must never be replayed against a different worker host.
		input.tediId = await resolveDelegationTediId(target, ctx.client);
		const source = `async () => await tedis.${tool}(${JSON.stringify(input)})`;
		const raw = ["code", "approve-code", "rollback-code"].includes(subcommand)
			? await ctx.client.callTool(
					"code",
					{ code: source },
					{
						retryable: false,
						signal: AbortSignal.timeout(TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS),
					},
				)
			: await ctx.client.runCode(source);
		const result = normalizeCodeResult(raw);
		if (result.truncated)
			throw new Error("Worker result was truncated; request fewer executions");
		printUnknownPayload(result.value, options.json);
		if (subcommand === "recover-code")
			return result.value &&
				typeof result.value === "object" &&
				"recovered" in result.value &&
				result.value.recovered === true
				? 0
				: 2;
		return result.value &&
			typeof result.value === "object" &&
			"status" in result.value &&
			result.value.status === "error"
			? 2
			: 0;
	}
	if (!tail) throw new Error('Usage: tedix tedi <slug|tedi-id> ask "message"');
	const previousDelegate = options.delegateToTediId;
	options.delegateToTediId = await resolveDelegationTediId(target, ctx.client);
	try {
		return reportSendResult(await ctx.ops.send(tail), ctx);
	} finally {
		options.delegateToTediId = previousDelegate;
	}
}

export function tedisUsage(): string {
	return `Tedix tedis commands

  tedix tedis sessions <slug|id> [--json]  List a tedi's session state

Requires Tedis read scope in the selected organization.
`;
}

export async function runTedisCommand(
	args: string | undefined,
	ctx: CommandContext,
	options: CliOptions,
): Promise<number> {
	const [subcommand, rest] = firstWord(args ?? "");
	const [target, extra] = firstWord(rest);
	if (subcommand !== "sessions" || !target || extra.trim()) {
		throw new Error(tedisUsage());
	}
	const tediId = await resolveDelegationTediId(target, ctx.client);
	const result = normalizeCodeResult(
		await ctx.client.runCode(
			`async () => {
  const input = ${JSON.stringify({ tediId })};
  try {
    return await tedis.list_tedi_session_states(input);
  } catch (error) {
    if (error?.message !== 'Tool "list_tedi_session_states" not found') throw error;
    return await tedis.list_session_states(input);
  }
}`,
		),
	);
	if (result.truncated) throw new Error("Result was truncated");
	printUnknownPayload(result.value, options.json);
	return 0;
}
