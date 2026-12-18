import {
	WorkLeadTimeSchema,
	type WorkDashboardScope,
} from "@tedix/api-contract/schemas/os-work-dashboard";
import { GetAgentScorecardResultSchema } from "@tedix/api-contract/schemas/work-agent-metrics";
import { WorkEvidenceDispositionSchema } from "@tedix/api-contract/schemas/work-evidence";
import { WorkFactoryProjectionCursorSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import {
	ListWorkItemCommentsResultSchema,
	WORK_ITEM_COMMENT_PAGE_SIZE,
	WorkItemCommentCursorSchema,
	type WorkItemComment,
} from "@tedix/api-contract/schemas/work-item-comments";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { ZodType } from "zod";
import { stripControlChars } from "./terminal";
import type { WorkContext } from "./work";
import { isUuid, type BoardResult } from "./work-identity";
import { resolveWorkItemId } from "./work-item-id";
import { workLimit } from "./work-list-filters";
import { boardCall } from "./work-native";
import { itemsFromList } from "./work-list-rows";
import { fail, ok } from "./work-output";
import {
	renderWorkAttemptsTable,
	renderWorkComments,
	renderWorkEventsTable,
	renderWorkEvidenceTable,
} from "./work-render";

/** Bounded cursor ledgers use the exact native CLI projections. */
const LEDGER_DEFAULT_LIMIT = 25;

export function parseLedgerCursor(
	command: string,
	value: string | undefined,
	schema: ZodType<{
		at: string;
		id: string;
	}> = WorkFactoryProjectionCursorSchema,
) {
	if (value === undefined) return undefined;
	const text = value.trim();
	let cursor: unknown;
	if (text.startsWith("{")) {
		try {
			cursor = JSON.parse(text);
		} catch {
			// Report the same usage error as for an invalid cursor shape.
		}
	} else {
		const parts = text.split(",");
		if (parts.length === 2) {
			cursor = { at: parts[0]!.trim(), id: parts[1]!.trim() };
		}
	}
	const parsed = schema.safeParse(cursor);
	if (!parsed.success) {
		throw new Error(
			`work ${command} --cursor requires a nextCursor JSON object or <at>,<id>`,
		);
	}
	return parsed.data;
}

export function quoteArgument(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Read one compact native ledger and preserve its canonical continuation. */
export async function listLedgerPage(
	ctx: WorkContext,
	callable: string,
	args: Record<string, unknown>,
	rowsKey: string,
	nextKey: string,
): Promise<BoardResult> {
	const tools: Record<string, string> = {
		"work.list_work_item_attempts": "work.list_work_attempt_cli_rows",
		"work.list_work_evidence": "work.list_work_evidence_cli_rows",
		"work.list_work_item_events": "work.list_work_event_cli_rows",
	};
	const call = await boardCall(ctx, tools[callable]!, args);
	if (call.error) return call;
	if (!isRecord(call.value) || !Array.isArray(call.value[rowsKey]))
		return {
			value: undefined,
			error: { message: "Malformed native Work ledger projection" },
		};
	return {
		value: { data: call.value[rowsKey], next: call.value[nextKey] ?? null },
	};
}

/** `evidence` — read a Work Item's evidence ledger. */
export async function workEvidence(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work evidence requires a work item id");
	const requestedDisposition = ctx.work.disposition?.trim();
	let disposition: string | undefined;
	if (requestedDisposition) {
		const parsed =
			WorkEvidenceDispositionSchema.safeParse(requestedDisposition);
		if (!parsed.success) {
			throw new Error(
				`work evidence --disposition must be one of ${WorkEvidenceDispositionSchema.options.join("|")}`,
			);
		}
		disposition = parsed.data;
	}
	const cursor = parseLedgerCursor("evidence", ctx.work.cursor);
	const limit = workLimit(ctx, "evidence", LEDGER_DEFAULT_LIMIT);
	const resolvedId = await resolveWorkItemId(ctx, id);
	const call = await listLedgerPage(
		ctx,
		"work.list_work_evidence",
		{
			id: resolvedId,
			limit,
			...(ctx.work.claimKey ? { claimKey: ctx.work.claimKey } : {}),
			...(disposition ? { disposition } : {}),
			...(cursor ? { cursor } : {}),
		},
		"data",
		"nextCursor",
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not list evidence for ${resolvedId}: ${call.error.message}`,
		);
	}
	const rows = itemsFromList(call.value);
	const nextCursor = isRecord(call.value) ? (call.value.next ?? null) : null;
	return ok(ctx, { data: rows, nextCursor }, () => {
		console.log(renderWorkEvidenceTable(rows, ctx.color));
		if (nextCursor !== null) {
			const claim = ctx.work.claimKey
				? ` --claim-key ${quoteArgument(stripControlChars(ctx.work.claimKey))}`
				: "";
			const status = disposition ? ` --disposition ${disposition}` : "";
			console.log(
				`More: tedix work evidence ${resolvedId} --limit ${limit}${claim}${status} --cursor ${quoteArgument(JSON.stringify(nextCursor))}`,
			);
		}
	});
}

/** `attempts` — list a Work Item's attempt ledger (same ledger read path). */
export async function workAttempts(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work attempts requires a work item id");
	const cursor = parseLedgerCursor("attempts", ctx.work.cursor);
	const limit = workLimit(ctx, "attempts", LEDGER_DEFAULT_LIMIT);
	const resolvedId = await resolveWorkItemId(ctx, id);
	const call = await listLedgerPage(
		ctx,
		"work.list_work_item_attempts",
		{ id: resolvedId, limit, ...(cursor ? { cursor } : {}) },
		"data",
		"nextCursor",
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not list attempts for ${resolvedId}: ${call.error.message}`,
		);
	}
	const rows = itemsFromList(call.value);
	const nextCursor = isRecord(call.value) ? (call.value.next ?? null) : null;
	return ok(ctx, { data: rows, nextCursor }, () => {
		console.log(renderWorkAttemptsTable(rows, ctx.color));
		if (nextCursor !== null) {
			console.log(
				`More: tedix work attempts ${resolvedId} --limit ${limit} --cursor ${quoteArgument(JSON.stringify(nextCursor))}`,
			);
		}
	});
}

const workScorecardSchema = GetAgentScorecardResultSchema.pick({ daily: true });

export async function workScorecard(ctx: WorkContext): Promise<number> {
	const call = await boardCall(ctx, "work.get_agent_scorecard", {});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not read agent scorecard: ${call.error.message}`,
		);

	const result = workScorecardSchema.safeParse(call.value);
	if (!result.success || !result.data.daily) {
		const message = "The server did not return a 24-hour agent scorecard.";
		return fail(ctx, { message }, message);
	}
	const rows = result.data.daily;
	return ok(ctx, rows, () => {
		if (rows.length === 0) {
			console.log("No agent activity in the last 24 hours.");
			return;
		}
		const printable = rows.map((row) => ({
			...row,
			agent: stripControlChars(row.agent),
			model: row.model === null ? "—" : stripControlChars(row.model),
		}));
		const width = printable.reduce(
			(max, row) => Math.max(max, row.agent.length),
			5,
		);
		console.log(
			`${"AGENT".padEnd(width)}  ${"RUNS".padStart(6)}  FINISHED  FAILED  MODEL`,
		);
		for (const row of printable) {
			console.log(
				`${row.agent.padEnd(width)}  ${String(row.runs).padStart(6)}  ${String(row.finished).padStart(8)}  ${String(row.failed).padStart(6)}  ${row.model}`,
			);
		}
	});
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function formatLeadTime(ms: number | null): string {
	if (ms === null) return "no data";
	if (ms >= DAY_MS) {
		const days = Math.floor(ms / DAY_MS);
		const hours = Math.floor((ms % DAY_MS) / HOUR_MS);
		return hours ? `${days}d ${hours}h` : `${days}d`;
	}
	if (ms >= HOUR_MS) {
		const hours = Math.floor(ms / HOUR_MS);
		const minutes = Math.floor((ms % HOUR_MS) / MINUTE_MS);
		return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
	}
	if (ms >= MINUTE_MS) return `${Math.floor(ms / MINUTE_MS)}m`;
	return `${Math.round(ms / 1000)}s`;
}

function leadTimeScope(ctx: WorkContext): WorkDashboardScope {
	const uuid = (flag: string, value: string | undefined) => {
		const text = value?.trim();
		if (text === undefined) return undefined;
		if (!isUuid(text))
			throw new Error(`work lead-time ${flag} requires a canonical UUID`);
		return text;
	};
	const projectId = uuid("--project", ctx.work.project);
	const epicId = uuid("--epic", ctx.work.epic);
	const objectiveId = uuid("--objective", ctx.work.objective);
	if (objectiveId) {
		if (projectId || epicId)
			throw new Error(
				"work lead-time takes --objective alone, or --project with optional --epic",
			);
		return { kind: "goal", objectiveId };
	}
	if (epicId) {
		if (!projectId) throw new Error("work lead-time --epic requires --project");
		return { kind: "epic", projectId, epicId };
	}
	if (projectId) return { kind: "project", projectId };
	return { kind: "organization" };
}

/** `lead-time` — median Work lead time this week against last week. */
export async function workLeadTime(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (id)
		throw new Error(
			"Usage: tedix work lead-time [--project <id> [--epic <id>] | --objective <id>] [--json]",
		);
	const scope = leadTimeScope(ctx);
	const call = await boardCall(ctx, "work.get_lead_time", scope);
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not read Work lead time: ${call.error.message}`,
		);
	const result = WorkLeadTimeSchema.safeParse(call.value);
	if (!result.success) {
		const message = "The server did not return a Work lead time.";
		return fail(ctx, { message }, message);
	}
	const { thisWeekMs, lastWeekMs } = result.data;
	return ok(ctx, result.data, () => {
		console.log(`This week (last 7 days): ${formatLeadTime(thisWeekMs)}`);
		console.log(`Last week (previous 7 days): ${formatLeadTime(lastWeekMs)}`);
	});
}

/** `events` — list a Work Item's immutable event ledger. */
export async function workEvents(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work events requires a work item id");
	const limit = workLimit(ctx, "events", LEDGER_DEFAULT_LIMIT);
	const cursor = ctx.work.cursor?.trim();
	let afterSequence: number | undefined;
	if (cursor) {
		const parsed = Number(cursor);
		if (!Number.isSafeInteger(parsed) || parsed < 0)
			throw new Error(
				`work events --cursor requires a non-negative sequence number, got "${ctx.work.cursor}"`,
			);
		afterSequence = parsed;
	}
	const resolvedId = await resolveWorkItemId(ctx, id);
	const call = await listLedgerPage(
		ctx,
		"work.list_work_item_events",
		{
			id: resolvedId,
			limit,
			...(afterSequence !== undefined ? { afterSequence } : {}),
		},
		"events",
		"nextSequence",
	);
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not list events for ${resolvedId}: ${call.error.message}`,
		);
	}
	const rows = itemsFromList(call.value);
	const nextSequence = isRecord(call.value) ? (call.value.next ?? null) : null;
	return ok(ctx, { data: rows, nextSequence }, () => {
		console.log(renderWorkEventsTable(rows, ctx.color));
		if (nextSequence !== null) {
			console.log(
				`More: tedix work events ${resolvedId} --limit ${limit} --cursor ${nextSequence}`,
			);
		}
	});
}

/** `comments` — full Work Item comments, oldest first. */
export async function workComments(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work comments requires a work item id");
	let nextCursor =
		parseLedgerCursor(
			"comments",
			ctx.work.cursor,
			WorkItemCommentCursorSchema,
		) ?? null;
	const limit = workLimit(ctx, "comments", LEDGER_DEFAULT_LIMIT);
	const resolvedId = await resolveWorkItemId(ctx, id);
	const comments: WorkItemComment[] = [];
	let total = 0;
	do {
		const pageLimit = Math.min(
			limit - comments.length,
			WORK_ITEM_COMMENT_PAGE_SIZE,
		);
		const call = await boardCall(ctx, "work.list_work_item_comments", {
			id: resolvedId,
			order: "oldest",
			limit: pageLimit,
			...(nextCursor ? { cursor: nextCursor } : {}),
		});
		if (call.error) {
			return fail(
				ctx,
				call.error,
				`Could not list comments for ${resolvedId}: ${call.error.message}`,
			);
		}
		const page = ListWorkItemCommentsResultSchema.safeParse(call.value);
		if (
			!page.success ||
			page.data.commentCount === undefined ||
			page.data.comments.length > pageLimit ||
			(page.data.comments.length === 0 && page.data.commentsNextCursor)
		) {
			const message = "Malformed native Work comments page";
			return fail(
				ctx,
				{ message },
				`Could not list comments for ${resolvedId}: ${message}`,
			);
		}
		comments.push(...page.data.comments);
		total = page.data.commentCount;
		nextCursor = page.data.commentsNextCursor;
	} while (nextCursor && comments.length < limit);

	const rows = comments.map(
		({ id, authorType, authorId, createdAt, body }) => ({
			id,
			authorType,
			authorId,
			createdAt,
			body,
		}),
	);
	return ok(ctx, { data: rows, total, nextCursor }, () => {
		console.log(renderWorkComments(rows, ctx.color));
		if (nextCursor)
			console.log(
				`\nMore: tedix work comments ${resolvedId} --limit ${limit} --cursor ${quoteArgument(JSON.stringify(nextCursor))}`,
			);
	});
}
