import { TediSetupSchema } from "@tedix/api-contract/contracts/tedis";
import { MemoryRevisionHistorySchema } from "@tedix/api-contract/schemas/memory-revision";
import {
	TediModelPolicyResponseSchema,
	TediRuntimeStatusSchema,
	TediScheduleListResponseSchema,
} from "@tedix/api-contract/schemas/tedi";
import { TEDI_DURABLE_CODE_GATEWAY_TIMEOUT_MS } from "@tedix/api-contract/schemas/tedi-durable-code";
import {
	TediCoreMemorySchema,
	TediMemoryNoteNameSchema,
	TediMemoryNoteSchema,
} from "@tedix/api-contract/schemas/tedi-memory";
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
import type { TedixHomeClient } from "./home-client";
import {
	type AuthResolution,
	type CliOptions,
	firstWord,
	looksLikeUuid,
} from "./shared";

export function tediUsage(): string {
	return `Tedix tedi commands

Use a worker slug or UUID in the selected organization:
  tedix tedi <slug|id> ask "<message>"  Route a durable Home delegation
  tedix tedi <slug|id> code "<js>"     Run durable code on that worker
  tedix tedi <slug|id> runs [--json]  List recent agent runs (requires Work read)
  tedix tedi <slug|id> status [--json]  Show state, model, setup items and live runs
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

All worker commands use the selected organization (--organization <slug|id>).
Read executions: Tedis read. Run code: Tedis write. Approve, reject, or roll
back: Tedis admin and a verified human operator. Machines cannot approve code.

Durable Code Mode lifecycle:
  tedix tedi <slug|id> executions
  tedix tedi <slug|id> execution <executionId>
  tedix tedi <slug|id> approve-code <executionId>
  tedix tedi <slug|id> reject-code <executionId> <seq>
  tedix tedi <slug|id> rollback-code <executionId>
  tedix tedi <slug|id> recover-code <executionId>
`;
}

async function resolveDelegationTediId(
	target: string,
	client: TedixHomeClient,
): Promise<string> {
	if (
		!looksLikeUuid(target) &&
		!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(target)
	) {
		throw new Error(`Invalid tedi slug: ${target}`);
	}
	const resolved = normalizeCodeResult(
		await client.runCode(
			looksLikeUuid(target)
				? `async () => (await tedis.get_tedi({ tediId: ${JSON.stringify(target)} })).id ?? null`
				: `async () => {
  const target = ${JSON.stringify(target)};
  let offset = 0;
  while (true) {
    const result = await tedis.list_tedis({ search: target, limit: 100, offset });
    if (!Array.isArray(result.data)) throw new Error("Could not load workers in the selected organization");
    const match = result.data.find(tedi => tedi.slug === target);
    if (match) return match.id;
    if (!result.pagination?.hasMore) return null;
    offset += 100;
  }
}`,
		),
	).value;
	if (typeof resolved !== "string" || !looksLikeUuid(resolved)) {
		throw new Error(`Tedi not found in the selected organization: ${target}`);
	}
	return resolved;
}

async function showTediNotes(
	target: string,
	name: string,
	client: TedixHomeClient,
	json: boolean,
): Promise<number> {
	if (name && !TediMemoryNoteNameSchema.safeParse(name).success) {
		throw new Error(
			"Use one note name of 1–48 lowercase letters, digits or hyphens, starting with a letter or digit.",
		);
	}
	const tediId = await resolveDelegationTediId(target, client);
	const call = name
		? `tedis.read_note(${JSON.stringify({ tediId, name })})`
		: `tedis.read_core(${JSON.stringify({ tediId, _fields: ["notes"] })})`;
	const runCode = (source: string) => client.runCode(source);
	const result = await resolveCodeResult(
		runCode,
		await runCode(`async () => await ${call}`),
	);
	if (result.failures) throw new Error(innerFailureMessage(result.failures));
	if (result.truncated) throw new Error(truncationErrorMessage(result));
	if (name) {
		const note = TediMemoryNoteSchema.safeParse(result.value);
		if (!note.success) throw new Error("Could not read tedi note");
		console.log(json ? JSON.stringify(note.data) : note.data.content);
	} else {
		const memory = TediCoreMemorySchema.pick({ notes: true })
			.required()
			.safeParse(result.value);
		if (!memory.success) throw new Error("Could not list tedi notes");
		const { notes } = memory.data;
		if (json) {
			console.log(JSON.stringify(notes));
		} else if (notes.length === 0) {
			console.log("No notes.");
		} else {
			for (const { name, description } of notes) {
				console.log(`${name}\t${description}`);
			}
		}
	}
	return 0;
}

const TediStatusSetupSchema = TediSetupSchema.pick({ items: true });

function sectionError(reason: unknown): string {
	const message = reason instanceof Error ? reason.message : String(reason);
	return message || "unavailable";
}

async function showTediStatus(
	target: string,
	client: TedixHomeClient,
	json: boolean,
): Promise<number> {
	const tediId = await resolveDelegationTediId(target, client);
	const id = JSON.stringify({ tediId });
	const runCode = (source: string) => client.runCode(source);
	const result = await resolveCodeResult(
		runCode,
		await runCode(`async () => {
  const read = async (call) => {
    try { return { ok: true, value: await call() }; }
    catch (error) { return { ok: false, error: error?.message ?? String(error) }; }
  };
  const status = await read(async () => {
    try { return await tedis.get_tedi_runtime_status(${id}); }
    catch (error) {
      if (!/not found/i.test(error?.message ?? "")) throw error;
      return await tedis.get_tedis_status(${id});
    }
  });
  const model = await read(() => tedis.get_model_policy(${id}));
  const setup = await read(() => tedis.get_setup(${id}));
  const runs = await read(() => work.list_agent_runs(${JSON.stringify({ tediId, state: "live" })}));
  return { status, model, setup, runs };
}`),
	);
	if (result.failures) throw new Error(innerFailureMessage(result.failures));
	if (result.truncated) throw new Error(truncationErrorMessage(result));
	const raw = result.value as Record<
		string,
		{ ok: boolean; value?: unknown; error?: string }
	>;
	const section = <T>(
		name: string,
		parse: (value: unknown) => T,
	): { value: T | null; error: string | null } => {
		const entry = raw?.[name];
		if (!entry?.ok) {
			return {
				value: null,
				error: sectionError(entry?.error ?? "unavailable"),
			};
		}
		try {
			return { value: parse(entry.value), error: null };
		} catch (error) {
			return {
				value: null,
				error: `unexpected response (${sectionError(error)})`,
			};
		}
	};
	const status = section("status", (v) => TediRuntimeStatusSchema.parse(v));
	const model = section("model", (v) => TediModelPolicyResponseSchema.parse(v));
	const setup = section("setup", (v) => TediStatusSetupSchema.parse(v));
	const runs = section("runs", (v) => ListAgentRunsResultSchema.parse(v));
	if (json) {
		console.log(
			JSON.stringify(
				{
					tedi: target,
					tediId,
					state: status.value?.runtimeStatus ?? null,
					status: status.value,
					model: model.value?.chatModelRef ?? null,
					modelPolicy: model.value,
					setup: setup.value?.items ?? null,
					liveRuns: runs.value?.runs ?? null,
					errors: Object.fromEntries(
						Object.entries({ status, model, setup, runs })
							.filter(([, v]) => v.error)
							.map(([k, v]) => [k, v.error]),
					),
				},
				null,
				2,
			),
		);
		return 0;
	}
	console.log(`Tedi ${target} (${tediId})`);
	console.log(
		status.value
			? `State: ${status.value.runtimeStatus}${
					status.value.lastSeenAt
						? ` (last seen ${status.value.lastSeenAt})`
						: ""
				}`
			: `State: unavailable (${status.error})`,
	);
	console.log(
		model.value
			? `Model: ${model.value.chatModelRef ?? "default"}`
			: `Model: unavailable (${model.error})`,
	);
	if (!setup.value) {
		console.log(`Setup: unavailable (${setup.error})`);
	} else {
		const items = setup.value.items;
		const open = items.filter((item) => item.state !== "ready").length;
		console.log(
			`Setup: ${items.length === 0 ? "no items" : `${items.length - open} of ${items.length} ready`}`,
		);
		for (const item of items) {
			console.log(`  [${item.state}] ${item.kind} ${item.label}`);
			if (item.state !== "ready") console.log(`    ${item.detail}`);
		}
	}
	if (!runs.value) {
		console.log(`Live runs: unavailable (${runs.error})`);
	} else if (runs.value.runs.length === 0) {
		console.log("Live runs: none");
	} else {
		console.log(`Live runs: ${runs.value.runs.length}`);
		for (const run of runs.value.runs) {
			console.log(`  ${run.workItemId}  ${run.state}  ${run.title}`);
			if (run.lastStep) console.log(`    Newest step: ${run.lastStep.text}`);
		}
	}
	return 0;
}

async function showTediSchedules(
	target: string,
	client: TedixHomeClient,
	json: boolean,
): Promise<number> {
	const tediId = await resolveDelegationTediId(target, client);
	const input = JSON.stringify({
		tediId,
		_fields: ["schedules", "skillSchedules", "warning"],
	});
	const runCode = (source: string) => client.runCode(source);
	const result = await resolveCodeResult(
		runCode,
		await runCode(`async () => await tedis.list_schedules(${input})`),
	);
	if (result.failures) throw new Error(innerFailureMessage(result.failures));
	if (result.truncated) throw new Error(truncationErrorMessage(result));
	const listing = TediScheduleListResponseSchema.parse(result.value);
	const schedules = [
		...listing.schedules.map((schedule) => ({
			id: schedule.id,
			name: schedule.name ?? schedule.callback,
			kind: schedule.kind,
			cron: schedule.expr,
			everyMs: schedule.everyMs,
			nextRunAt: schedule.nextRunAt,
			// The runtime list has no pause flag. A missing time is inconclusive.
			paused: schedule.nextRunAt === null ? null : false,
		})),
		...(listing.skillSchedules ?? []).map((schedule) => ({
			id: schedule.id,
			name: schedule.skillId,
			kind: "cron",
			cron: schedule.cron,
			everyMs: null,
			nextRunAt: schedule.enabled ? schedule.nextFireAt : null,
			paused: !schedule.enabled,
		})),
	];
	if (json) {
		console.log(
			JSON.stringify({ schedules, warning: listing.warning }, null, 2),
		);
		return 0;
	}
	if (listing.warning) console.error(`Warning: ${listing.warning}`);
	if (schedules.length === 0) {
		console.log(listing.warning ? "No schedules returned." : "No schedules.");
		return 0;
	}
	console.log("Schedule\tTiming\tNext run (UTC)\tStatus");
	for (const { name, kind, cron, everyMs, nextRunAt, paused } of schedules) {
		const timing =
			cron ?? (everyMs === null ? kind : `Every ${everyMs / 1000}s`);
		const status =
			paused === null ? "unknown" : paused ? "paused" : "scheduled";
		console.log(`${name}\t${timing}\t${nextRunAt ?? "—"}\t${status}`);
	}
	return 0;
}

export async function runTediCommand(
	args: string | undefined,
	ctx: CommandContext,
	options: CliOptions,
	_auth: AuthResolution,
): Promise<number> {
	const [target, rest] = firstWord(args ?? "");
	const [subcommand, tail] = firstWord(rest);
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
