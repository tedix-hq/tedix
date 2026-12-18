import { claimFiles, fileResourceKeys } from "./work-claim-files";
import { GetAttemptOutcomeSummaryResultSchema } from "@tedix/api-contract/schemas/work-agent-metrics";
import { WorkItemKindSchema } from "@tedix/api-contract/schemas/work-item-fields";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { stripControlChars } from "./terminal";
import { mutationCallable, withSession } from "./work-identity";
import { boardCall } from "./work-native";
import { fail, ok, itemsFromList } from "./work-render";
import {
	getWorkItem,
	relativeTimeToIso,
	renderWorkItemReadError,
} from "./work-queries";
import { resolveWorkItemId, projectArg, workLimit } from "./work-list-queries";
import { parseLedgerCursor, quoteArgument } from "./work-ledger-queries";
import { parseObjectArgument } from "./option-values";
import type { WorkContext } from "./work";
import { agentTraits } from "./agent-traits";

interface StructuredFactoryVerb {
	tool: string;
	namespace?: "projects" | "work" | "tedis" | "skills";
	write: boolean;
	pathField?: string;
	example?: string;
	defaultInput?: (ctx: WorkContext) => Record<string, unknown>;
	transform?: (
		input: Record<string, unknown>,
		ctx: WorkContext,
	) => Record<string, unknown>;
}

function cappedWorkLimit(
	ctx: WorkContext,
	verb: string,
	fallback: number,
	maximum: number,
): number {
	const limit = workLimit(ctx, verb, fallback);
	if (limit <= maximum) return limit;
	console.error(
		`work ${verb} returns at most ${maximum} rows; using --limit ${maximum} instead of ${limit}.`,
	);
	return maximum;
}

function localTediFilter(input: Record<string, unknown>) {
	const ids = Array.isArray(input.executor) ? input.executor : [input.executor];
	return ids.includes("tedi")
		? { ...input, executorType: "external_agent" }
		: input;
}

export const STRUCTURED_FACTORY_VERBS: Record<string, StructuredFactoryVerb> = {
	wait: {
		tool: "wait_work_item",
		write: false,
		pathField: "id",
		defaultInput: () => ({}),
	},
	edit: {
		tool: "update_work_item_specification",
		write: true,
		pathField: "id",
	},
	list: {
		tool: "list_work_items",
		write: false,
		transform: localTediFilter,
	},
	get: {
		tool: "get_work_items_by_id",
		write: false,
		pathField: "id",
		defaultInput: () => ({}),
	},
	attempts: {
		tool: "list_work_item_attempts",
		write: false,
		pathField: "id",
	},
	"attempts-projection": {
		tool: "list_work_attempt_cli_rows",
		write: false,
	},
	"readiness-projection": {
		tool: "list_work_queue_readiness",
		write: false,
		defaultInput: (ctx) => ({
			limit: cappedWorkLimit(ctx, "readiness-projection", 25, 50),
		}),
	},
	recovery: {
		tool: "list_recovery_projection",
		write: false,
		defaultInput: () => ({}),
		transform: (input, ctx) => ({
			...input,
			...projectArg(ctx.work.project),
			limit:
				ctx.work.limit === undefined
					? (input.limit ?? 50)
					: workLimit(ctx, "recovery", 50),
			...(ctx.work.cursor !== undefined
				? { cursor: parseLedgerCursor("recovery", ctx.work.cursor) }
				: {}),
		}),
	},
	events: {
		tool: "list_work_item_events",
		write: false,
		pathField: "id",
	},
	"agent-turn-triage": {
		tool: "triage_agent_turn",
		namespace: "tedis",
		write: false,
	},
	"choose-tool": {
		tool: "choose_work_tool",
		namespace: "tedis",
		write: false,
	},
	"agent-reply-label": {
		tool: "label_agent_reply",
		namespace: "tedis",
		write: false,
	},
	"agent-reply-draft-request": {
		tool: "request_agent_reply_draft",
		namespace: "tedis",
		write: true,
	},
	"agent-session-report": {
		tool: "report_work_agent_session_status",
		write: true,
	},
	"provider-credential": {
		tool: "issue_work_attempt_provider_credential",
		write: true,
		pathField: "id",
	},
	"runner-health-list": {
		tool: "list_dispatcher_health",
		namespace: "tedis",
		write: false,
	},
	"runner-policy-get": {
		tool: "get_runner_policy",
		namespace: "tedis",
		write: false,
		defaultInput: () => ({}),
	},
	"runner-policy-history": {
		tool: "list_runner_policy_revisions",
		namespace: "tedis",
		write: false,
		defaultInput: () => ({}),
	},
	"runner-policy-set": {
		tool: "set_runner_policy",
		namespace: "tedis",
		write: true,
		example: "tedix work runner-policy-set --input @runner-policy.json",
	},
	"runner-rules": {
		tool: "get_runner_rules",
		namespace: "tedis",
		write: false,
	},
	"runner-rules-skill": {
		tool: "get_skills_for_mcp",
		namespace: "skills",
		write: false,
	},
	"runner-health-record": {
		tool: "report_dispatcher_health",
		namespace: "tedis",
		write: true,
	},
	"epic-get": {
		tool: "get_work_case",
		write: false,
		pathField: "caseId",
		defaultInput: () => ({}),
	},
	"epic-create": { tool: "create_work_case", write: true },
	"epic-stage": { tool: "update_work_case", write: true, pathField: "caseId" },
	"epic-close": {
		tool: "update_work_case",
		write: true,
		pathField: "caseId",
		transform: (input) => ({ ...input, stage: "closed" }),
	},
	"epic-attach": {
		tool: "attach_work_case_item",
		write: true,
		pathField: "caseId",
	},
	"epic-detach": {
		tool: "detach_work_case_item",
		write: true,
		pathField: "caseId",
	},
	"approval-list": {
		tool: "list_work_approvals",
		write: false,
		defaultInput: (ctx) => ({ limit: workLimit(ctx, "approval-list", 50) }),
	},
	"approval-audit-list": {
		tool: "list_work_approval_audit",
		write: false,
		defaultInput: (ctx) => ({
			limit: workLimit(ctx, "approval-audit-list", 50),
		}),
	},
	"approval-propose": { tool: "propose_work_approval", write: true },
	"approval-decide": {
		tool: "decide_work_approval",
		write: true,
		pathField: "proposalId",
	},
	"interaction-list": {
		tool: "list_work_interaction_cli_rows",
		write: false,
		defaultInput: (ctx) => ({
			limit: cappedWorkLimit(ctx, "interaction-list", 5, 5),
		}),
	},
	"interaction-audit-list": {
		tool: "list_work_interaction_audit",
		write: false,
		defaultInput: (ctx) => ({
			limit: workLimit(ctx, "interaction-audit-list", 50),
		}),
	},
	"interaction-outbox-list": {
		tool: "list_work_interaction_outbox",
		write: false,
		defaultInput: (ctx) => ({
			limit: workLimit(ctx, "interaction-outbox-list", 50),
		}),
	},
	"interaction-get": {
		tool: "get_work_interaction",
		write: false,
		pathField: "requestId",
		defaultInput: () => ({}),
	},
	"interaction-create": {
		tool: "create_work_interaction",
		write: true,
		transform: (input, ctx) => withSession(ctx, input),
	},
	"interaction-respond": {
		tool: "respond_work_interaction",
		write: true,
		pathField: "requestId",
		// --no-deliver: response metadata.delivery="none" (a closure the
		// asking session need not see; never listed as undelivered).
		transform: (input, ctx) =>
			ctx.work.noDeliver
				? {
						...input,
						metadata: {
							...(isRecord(input.metadata) ? input.metadata : {}),
							delivery: "none",
						},
					}
				: input,
	},
	"interaction-cancel": {
		tool: "cancel_work_interaction",
		write: true,
		pathField: "requestId",
		transform: (input, ctx) => ({
			...input,
			confirmDestructive: true,
			reason:
				ctx.work.reason?.trim() || "User requested work interaction-cancel",
		}),
	},
	"interaction-undelivered": {
		tool: "list_undelivered_work_interaction_responses",
		write: false,
		defaultInput: (ctx) => ({
			limit: workLimit(ctx, "interaction-undelivered", 50),
		}),
	},
	"interaction-ack": { tool: "ack_work_interaction_delivery", write: true },
	"interaction-draft-delivered": {
		tool: "record_reply_draft_delivery",
		write: true,
		pathField: "requestId",
	},
	"admission-get": {
		tool: "get_work_admission_specification",
		write: false,
		pathField: "id",
		defaultInput: () => ({}),
	},
	"admission-replace": {
		tool: "replace_work_admission_specification",
		write: true,
		pathField: "id",
	},
	"attempt-grant": {
		tool: "grant_work_lane_attempt",
		write: true,
		pathField: "id",
	},
	"resource-list": {
		tool: "list_work_resource_pools",
		write: false,
		defaultInput: (ctx) => ({ limit: workLimit(ctx, "resource-list", 50) }),
	},
	"resource-put": { tool: "put_work_resource_pool", write: true },
	"budget-list": {
		tool: "list_work_budget_envelopes",
		write: false,
		defaultInput: (ctx) => ({ limit: workLimit(ctx, "budget-list", 50) }),
	},
	"budget-put": { tool: "put_work_budget_envelope", write: true },
	fleet: {
		tool: "get_work_fleet_control_tower",
		write: false,
		defaultInput: () => ({}),
	},
	clusters: {
		tool: "plan_work_execution_clusters",
		write: false,
		defaultInput: (ctx) => ({
			limit: workLimit(ctx, "clusters", 100),
			candidateLimit: 10,
			maxParallelism: 8,
		}),
	},
	scheduler: {
		tool: "list_ready_work",
		write: false,
		defaultInput: (ctx) => ({
			limit: workLimit(ctx, "scheduler", 20),
			candidateLimit: 200,
		}),
	},
};

function structuredFactoryInput(
	ctx: WorkContext,
	verb: string,
	spec: StructuredFactoryVerb,
	callable: string,
	pathId: string,
): Record<string, unknown> {
	const raw = ctx.work.input?.trim();
	if (!raw) {
		const defaults = spec.defaultInput?.(ctx);
		if (defaults) {
			const withPath =
				spec.pathField && pathId
					? { ...defaults, [spec.pathField]: pathId }
					: defaults;
			return spec.transform?.(withPath, ctx) ?? withPath;
		}
		throw new Error(
			`work ${verb} requires --input <json|@path>. ${spec.example ? `Example: ${spec.example}` : `Inspect the input with: tedix code 'async () => await discover.describe("${callable}")'`}`,
		);
	}
	const parsed = parseObjectArgument(raw, "--input");
	const input =
		spec.pathField && pathId ? { ...parsed, [spec.pathField]: pathId } : parsed;
	return spec.transform?.(input, ctx) ?? input;
}

export async function workStructuredFactory(
	ctx: WorkContext,
	verb: string,
	pathId: string,
): Promise<number> {
	const spec = STRUCTURED_FACTORY_VERBS[verb];
	if (!spec) throw new Error(`Unknown structured Work factory verb ${verb}`);
	const callable = `${spec.namespace ?? "work"}.${spec.tool}`;
	if (spec.write) mutationCallable(ctx.work.as?.trim(), callable);
	else if (ctx.work.as?.trim())
		throw new Error(
			`work ${verb} does not expose a tedi-scoped callable; remove --as and use the credential-scoped canonical read`,
		);
	if (ctx.work.executorTedi && verb !== "clusters")
		throw new Error("--executor-tedi is only valid with work clusters");
	let input = structuredFactoryInput(ctx, verb, spec, callable, pathId);
	if (spec.pathField === "id" && pathId)
		input = { ...input, id: await resolveWorkItemId(ctx, pathId) };
	if (verb === "clusters") {
		const embeddedExecutor = isRecord(input.executor)
			? input.executor
			: undefined;
		const embedded =
			typeof embeddedExecutor?.type === "string" &&
			agentTraits(embeddedExecutor.type).executorIdIsTedi &&
			typeof embeddedExecutor.id === "string"
				? embeddedExecutor.id
				: undefined;
		if (ctx.work.executorTedi && embedded && ctx.work.executorTedi !== embedded)
			throw new Error("--executor-tedi conflicts with executor.id in --input");
		const selected = ctx.work.executorTedi ?? embedded;
		if (ctx.authSource?.startsWith("stored-login") && !selected)
			throw new Error(
				"Operator cluster planning requires --executor-tedi <uuid>",
			);
		if (ctx.work.executorTedi)
			input = {
				...input,
				executor: { type: "tedi", id: ctx.work.executorTedi },
			};
	}
	const call = await boardCall(ctx, callable, input);
	if (call.error) {
		const message = `Could not run work ${verb}: ${call.error.message}`;
		if (verb === "get")
			return renderWorkItemReadError(ctx, input.id, call.error, message);
		return fail(ctx, call.error, message);
	}
	return ok(ctx, call.value, () => {
		console.log(JSON.stringify(call.value, null, 2));
		if (
			verb === "recovery" &&
			isRecord(call.value) &&
			call.value.hasMore === true &&
			call.value.nextCursor
		) {
			const cursor = call.value.nextCursor;
			const project = input.projectId ? ` --project ${input.projectId}` : "";
			const next = ctx.work.input?.trim()
				? ` --input ${quoteArgument(JSON.stringify({ ...input, cursor }))}`
				: `${project} --limit ${input.limit} --cursor ${quoteArgument(JSON.stringify(cursor))}`;
			console.log(`More: tedix work recovery${next}`);
		}
	});
}

export async function workClaimFiles(
	ctx: WorkContext,
	id: string,
	text: string,
): Promise<number> {
	if (!id || text)
		throw new Error(
			"work claim-files requires exactly one Work Item id; pass files with --path",
		);
	mutationCallable(ctx.work.as, "work.replace_work_admission_specification");
	if (ctx.work.input)
		throw new Error("work claim-files uses --repo-key and --path, not --input");
	const keys = fileResourceKeys(ctx.work.repoKey, ctx.work.paths);
	id = await resolveWorkItemId(ctx, id);
	const result = await claimFiles(id, keys, (tool, input) =>
		boardCall(ctx, tool, input),
	);
	if (result.error) return fail(ctx, result.error, result.error.message);
	return ok(ctx, result.value, () =>
		console.log(
			`${result.value.changed ? "Declared" : "Already declared"} ${keys.length} file requirement(s) for ${id}. Resources are reserved only at work start.`,
		),
	);
}

export async function workEpicChange(
	ctx: WorkContext,
	verb: "epic-reopen" | "epic-move",
	caseId: string,
): Promise<number> {
	if (!caseId) throw new Error(`work ${verb} requires an epic id`);
	const reopen = verb === "epic-reopen";
	const tool = reopen ? "work.reopen_epic" : "work.move_epic";
	mutationCallable(ctx.work.as?.trim(), tool);
	const extra = ctx.work.input
		? parseObjectArgument(ctx.work.input, "--input")
		: {};
	if (!reopen && !ctx.work.project?.trim())
		throw new Error("work epic-move requires --project <id>");
	const read = await boardCall(ctx, "work.get_work_case", {
		caseId,
		itemLimit: 1,
	});
	if (read.error)
		return fail(
			ctx,
			read.error,
			`Could not read epic ${caseId}: ${read.error.message}`,
		);
	const record = isRecord(read.value) ? read.value.workCase : undefined;
	if (!isRecord(record) || typeof record.version !== "number")
		throw new Error(`Epic ${caseId} returned no version`);
	const call = await boardCall(ctx, tool, {
		...extra,
		caseId,
		expectedVersion: record.version,
		...(reopen ? {} : { projectId: ctx.work.project?.trim() }),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not run work ${verb}: ${call.error.message}`,
		);
	return ok(ctx, call.value, () =>
		console.log(JSON.stringify(call.value, null, 2)),
	);
}

export async function workEpics(ctx: WorkContext): Promise<number> {
	if (ctx.work.as)
		throw new Error(
			"work epics uses the credential-scoped canonical read; remove --as",
		);
	const limit = ctx.work.limit ?? 50;
	const pageSize = 100;
	const extra = ctx.work.input
		? parseObjectArgument(ctx.work.input, "--input")
		: {};
	const paginate = !Object.hasOwn(extra, "limit") && limit > pageSize;
	const input = {
		limit: paginate ? pageSize : limit,
		...projectArg(ctx.work.project),
		...extra,
		...(!ctx.work.all
			? { stages: ["investigating", "planning", "executing", "monitoring"] }
			: {}),
	};
	const rows: (Record<string, unknown> & {
		finishedItemCount?: number;
		totalItemCount?: number;
		targetResolutionAt?: string | null;
	})[] = [];
	let pageInput: Record<string, unknown> = input;
	let nextCursor: unknown;
	while (true) {
		const call = await boardCall(ctx, "work.list_work_cases", pageInput);
		if (call.error) return fail(ctx, call.error, call.error.message);
		const page = itemsFromList(call.value);
		rows.push(...page);
		nextCursor = isRecord(call.value) ? call.value.nextCursor : null;
		if (!paginate || !nextCursor || page.length === 0 || rows.length >= limit)
			break;
		pageInput = {
			...input,
			cursor: nextCursor,
			limit: Math.min(pageSize, limit - rows.length),
		};
	}
	return ok(ctx, { data: rows, nextCursor }, () => {
		console.log("ID\tTITLE\tKIND\tSTAGE\tOPEN ITEMS\tPROGRESS\tTARGET DATE");
		for (const epic of rows) {
			const progress =
				typeof epic.finishedItemCount === "number" &&
				typeof epic.totalItemCount === "number"
					? `${epic.finishedItemCount}/${epic.totalItemCount}`
					: "—";
			console.log(
				`${epic.id}\t${epic.title}\t${epic.kind}\t${epic.stage}\t${epic.openItemCount}\t${progress}\t${epic.targetResolutionAt?.slice(0, 10) ?? "—"}`,
			);
		}
		if (nextCursor)
			console.log(
				`More epics: tedix work epics${ctx.work.all ? " --all" : ""}${ctx.work.project ? ` --project ${ctx.work.project}` : ""} --input '${JSON.stringify({ cursor: nextCursor })}'`,
			);
	});
}

const OUTCOMES_MAX_LIMIT = 1000;

const percent = (rate: number) => `${Math.round(rate * 100)}%`;

const dollars = (usd: number | null) =>
	usd === null ? "—" : `$${usd.toFixed(2)}`;

function minutesAndSeconds(ms: number | null): string {
	if (ms === null) return "—";
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** `outcomes` — finished Attempts per task kind, tool and model. */
export async function workOutcomes(
	ctx: WorkContext,
	positional: string,
): Promise<number> {
	if (positional || ctx.work.input !== undefined)
		throw new Error(
			"Usage: tedix work outcomes [--project <id>] [--kind <kind>] [--since <duration|iso>] [--until <duration|iso>] [--limit <n>] [--json]",
		);
	const kind = ctx.work.kind?.trim();
	if (kind !== undefined && !WorkItemKindSchema.safeParse(kind).success)
		throw new Error(
			`work outcomes --kind must be one of ${WorkItemKindSchema.options.join("|")}, got "${ctx.work.kind}"`,
		);
	const now = Date.now();
	const since =
		ctx.work.since === undefined
			? undefined
			: relativeTimeToIso(ctx.work.since, now, "--since", -1);
	const until =
		ctx.work.until === undefined
			? undefined
			: relativeTimeToIso(ctx.work.until, now, "--until", -1);
	if (since && until && Date.parse(since) >= Date.parse(until))
		throw new Error("work outcomes --since must be earlier than --until");
	const limit = ctx.work.limit;
	if (
		limit !== undefined &&
		(!Number.isInteger(limit) || limit < 1 || limit > OUTCOMES_MAX_LIMIT)
	)
		throw new Error(
			`work outcomes --limit requires an integer from 1 to ${OUTCOMES_MAX_LIMIT}`,
		);

	const call = await boardCall(ctx, "work.get_attempt_outcome_summary", {
		...projectArg(ctx.work.project),
		...(kind ? { workKind: kind } : {}),
		...(since ? { since } : {}),
		...(until ? { until } : {}),
		...(limit !== undefined ? { limit } : {}),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not read Attempt outcomes: ${call.error.message}`,
		);
	const parsed = GetAttemptOutcomeSummaryResultSchema.safeParse(call.value);
	if (!parsed.success) {
		const message = "The server did not return an Attempt outcome summary.";
		return fail(ctx, { message }, message);
	}
	const { rows } = parsed.data;
	return ok(ctx, { observedAt: parsed.data.observedAt, rows }, () => {
		if (rows.length === 0) {
			console.log("No finished Attempts in this window.");
			return;
		}
		const table = rows.map((row) => [
			row.workKind,
			stripControlChars(row.tool ?? "—"),
			stripControlChars(row.model ?? "—"),
			stripControlChars(row.effort ?? "—"),
			String(row.attempts),
			percent(row.successRate),
			percent(row.landedRate),
			percent(row.reworkRate),
			dollars(row.costUsd),
			dollars(row.costPerSuccessUsd),
			minutesAndSeconds(row.timePerSuccessMs),
		]);
		const header = [
			"KIND",
			"TOOL",
			"MODEL",
			"EFFORT",
			"ATTEMPTS",
			"SUCCESS",
			"LANDED",
			"REWORK",
			"COST",
			"COST/SUCCESS",
			"TIME/SUCCESS",
		];
		const widths = header.map((title, column) =>
			Math.max(title.length, ...table.map((row) => row[column]!.length)),
		);
		const line = (cells: string[]) =>
			cells
				.map((cell, column) =>
					column >= 4
						? cell.padStart(widths[column]!)
						: cell.padEnd(widths[column]!),
				)
				.join("  ")
				.trimEnd();
		console.log(line(header));
		for (const row of table) console.log(line(row));
	});
}
