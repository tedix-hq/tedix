import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { coreStore, jsonParameter } from "../core-store/dialect";
import type { DbClient } from "../client";
import {
	skillRuns as d1SkillRuns,
	skillUsageEvents as d1SkillUsageEvents,
} from "../schema/cognitive";
import { tediRuntimeEvents as d1TediRuntimeEvents } from "../schema/runtime-event-ledgers";

const MAX_INJECTIONS = 50;
const MAX_COMPLETIONS = 1_000;
const MAX_WORKFLOW_IDS = 200;
const MAX_SKILLS_PER_INJECTION = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SkillRetrievalUtilityRow {
	injectionEventId: string;
	turnRunId: string;
	conversationId: string | null;
	skillId: string;
	injectedAt: string;
	/** A completion and canonical run/usage agree on all identities. */
	status: "unknown" | "success" | "failure";
	skillRunId: string | null;
}

export interface SkillRetrievalUtilityResult {
	rows: SkillRetrievalUtilityRow[];
	truncated: boolean;
}

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function workflowRunIds(payload: unknown): string[] {
	const value = record(payload);
	if (!value) return [];
	const identity = record(value.resultIdentity);
	if (!identity) return [];
	const name = value.name;
	if (typeof name !== "string") return [];
	if (name.endsWith("run_skill_workflow")) {
		const direct = identity.runId;
		return typeof direct === "string" && UUID.test(direct) ? [direct] : [];
	}
	if (name !== "tedix_mcp_code" && name !== "code") return [];
	const runs = identity.skillWorkflowRuns;
	return Array.isArray(runs)
		? runs.filter((id): id is string => typeof id === "string" && UUID.test(id))
		: [];
}

/**
 * Tenant-scoped, bounded evidence join. Injection alone proves only prompt
 * placement. A retrieved skill counts as used only after an exact same-turn
 * tool completion identifies a workflow run, that canonical run pins the same
 * origin turn and skill, and its terminal usage ledger records an outcome.
 * Missing events remain unknown; timestamps constrain scans, never attribution.
 */
export async function listSkillRetrievalUtility(
	db: DbClient,
	input: {
		organizationId: string;
		from: string;
		to: string;
		limit?: number;
	} & (
		| { tediId: string; skillId?: never }
		| { skillId: string; tediId?: string }
	),
): Promise<SkillRetrievalUtilityResult> {
	const skillRuns = coreTable(db, d1SkillRuns);
	const skillUsageEvents = coreTable(db, d1SkillUsageEvents);
	const tediRuntimeEvents = coreTable(db, d1TediRuntimeEvents);
	const limit = Math.min(Math.max(input.limit ?? 20, 1), MAX_INJECTIONS);
	const postgres = coreStore(db) === "postgres";
	const payload = tediRuntimeEvents.payload;
	const matchesSkill = input.skillId
		? postgres
			? sql`${payload} @> ${jsonParameter(db, {
					source: "skill-retrieval",
					phase: "pre-turn-injection",
					skills: [{ skillId: input.skillId }],
				})}`
			: sql`json_extract(${payload}, '$.source') = 'skill-retrieval'
				and json_extract(${payload}, '$.phase') = 'pre-turn-injection'
				and exists (
					select 1 from json_each(${payload}, '$.skills') as choice
					where case when choice.type = 'object' then json_extract(choice.value, '$.skillId') end = ${input.skillId}
				)`
		: undefined;
	const injectionEvents = await db
		.select({
			id: tediRuntimeEvents.id,
			tediId: tediRuntimeEvents.tediId,
			runId: tediRuntimeEvents.runId,
			conversationId: tediRuntimeEvents.conversationId,
			payload: tediRuntimeEvents.payload,
			createdAt: tediRuntimeEvents.createdAt,
		})
		.from(tediRuntimeEvents)
		.where(
			and(
				eq(tediRuntimeEvents.organizationId, input.organizationId),
				input.tediId ? eq(tediRuntimeEvents.tediId, input.tediId) : undefined,
				eq(tediRuntimeEvents.kind, "context.injected"),
				gte(tediRuntimeEvents.createdAt, input.from),
				lte(tediRuntimeEvents.createdAt, input.to),
				matchesSkill,
			),
		)
		.orderBy(desc(tediRuntimeEvents.createdAt), desc(tediRuntimeEvents.id))
		.limit(limit + 1);
	let truncated = injectionEvents.length > limit;
	const rows: SkillRetrievalUtilityRow[] = [];
	const tediByInjection = new Map<string, string>();
	const turns = new Map<string, [string, string]>();
	for (const event of injectionEvents.slice(0, limit)) {
		const payload = record(event.payload);
		if (
			!event.runId ||
			payload?.source !== "skill-retrieval" ||
			payload.phase !== "pre-turn-injection" ||
			!Array.isArray(payload.skills)
		)
			continue;
		if (payload.skills.length > MAX_SKILLS_PER_INJECTION) truncated = true;
		const seen = new Set<string>();
		for (const value of payload.skills.slice(0, MAX_SKILLS_PER_INJECTION)) {
			const skillId = record(value)?.skillId;
			if (
				typeof skillId !== "string" ||
				!UUID.test(skillId) ||
				(input.skillId && skillId !== input.skillId) ||
				seen.has(skillId)
			)
				continue;
			seen.add(skillId);
			tediByInjection.set(event.id, event.tediId);
			const turn: [string, string] = [event.tediId, event.runId];
			turns.set(JSON.stringify(turn), turn);
			rows.push({
				injectionEventId: event.id,
				turnRunId: event.runId,
				conversationId: event.conversationId,
				skillId,
				injectedAt: event.createdAt,
				status: "unknown",
				skillRunId: null,
			});
		}
	}
	if (rows.length === 0) return { rows, truncated };
	const selectedTurns = jsonParameter(db, [...turns.values()]);
	// Start from the selected pairs so SQLite probes the tedi/run/kind
	// index rather than scanning tool completions in newest-first order.
	const completions = await db
		.select({
			tediId: tediRuntimeEvents.tediId,
			runId: tediRuntimeEvents.runId,
			payload: tediRuntimeEvents.payload,
		})
		.from(
			postgres
				? sql`jsonb_array_elements(${selectedTurns}) as selected_turn(value)`
				: sql`json_each(${selectedTurns}) as selected_turn`,
		)
		.crossJoin(tediRuntimeEvents)
		.where(
			and(
				eq(tediRuntimeEvents.organizationId, input.organizationId),
				eq(tediRuntimeEvents.kind, "tool.completed"),
				postgres
					? sql`${tediRuntimeEvents.tediId} = (selected_turn.value ->> 0)`
					: sql`${tediRuntimeEvents.tediId} = json_extract(selected_turn.value, '$[0]')`,
				postgres
					? sql`${tediRuntimeEvents.runId} = (selected_turn.value ->> 1)`
					: sql`${tediRuntimeEvents.runId} = json_extract(selected_turn.value, '$[1]')`,
			),
		)
		.orderBy(desc(tediRuntimeEvents.createdAt))
		.limit(MAX_COMPLETIONS + 1);
	if (completions.length > MAX_COMPLETIONS) truncated = true;
	const completionByTurn = new Map<string, Set<string>>();
	for (const event of completions.slice(0, MAX_COMPLETIONS)) {
		if (!event.runId) continue;
		const ids = workflowRunIds(event.payload);
		if (!ids.length) continue;
		const turn = JSON.stringify([event.tediId, event.runId]);
		const set = completionByTurn.get(turn) ?? new Set<string>();
		for (const id of ids) set.add(id);
		completionByTurn.set(turn, set);
	}
	const workflowIds = [
		...new Set([...completionByTurn.values()].flatMap((ids) => [...ids])),
	];
	if (workflowIds.length > MAX_WORKFLOW_IDS) truncated = true;
	const selectedIds = workflowIds.slice(0, MAX_WORKFLOW_IDS);
	if (!selectedIds.length) return { rows, truncated };
	const runs = [] as Array<{
		id: string;
		skillId: string;
		tediId: string;
		originTediRunId: string | null;
	}>;
	const usages = [] as Array<{
		runId: string;
		skillId: string;
		tediId: string | null;
		outcome: "success" | "failure";
	}>;
	for (let start = 0; start < selectedIds.length; start += 50) {
		const ids = selectedIds.slice(start, start + 50);
		const [runChunk, usageChunk] = await Promise.all([
			db
				.select({
					id: skillRuns.id,
					skillId: skillRuns.skillId,
					tediId: skillRuns.tediId,
					originTediRunId: skillRuns.originTediRunId,
				})
				.from(skillRuns)
				.where(
					and(
						eq(skillRuns.organizationId, input.organizationId),
						inArray(skillRuns.id, ids),
					),
				),
			db
				.select({
					runId: skillUsageEvents.runId,
					skillId: skillUsageEvents.skillId,
					tediId: skillUsageEvents.tediId,
					outcome: skillUsageEvents.outcome,
				})
				.from(skillUsageEvents)
				.where(
					and(
						eq(skillUsageEvents.organizationId, input.organizationId),
						eq(skillUsageEvents.source, "workflow_run"),
						inArray(skillUsageEvents.runId, ids),
					),
				),
		]);
		runs.push(...runChunk);
		usages.push(...usageChunk);
	}
	const usageByRun = new Map(
		usages.map((usage) => [
			JSON.stringify([usage.tediId, usage.runId, usage.skillId]),
			usage,
		]),
	);
	for (const row of rows) {
		const tediId = tediByInjection.get(row.injectionEventId);
		const completed = completionByTurn.get(
			JSON.stringify([tediId, row.turnRunId]),
		);
		const exact = runs.find(
			(run) =>
				run.tediId === tediId &&
				run.originTediRunId === row.turnRunId &&
				run.skillId === row.skillId &&
				completed?.has(run.id),
		);
		if (!exact) continue;
		const usage = usageByRun.get(
			JSON.stringify([tediId, exact.id, row.skillId]),
		);
		if (!usage) continue;
		row.status = usage.outcome;
		row.skillRunId = exact.id;
	}
	return { rows, truncated };
}
