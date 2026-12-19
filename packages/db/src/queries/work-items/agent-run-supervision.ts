import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, gt, isNotNull, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	coreStore,
	jsonRead,
	jsonWrite,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { tedis as d1Tedis } from "../../schema/tedis";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { AGENT_RUN_SOURCE } from "./agent-run-sources";

export interface AgentRunSupervisor {
	workItemIds: string[];
	orgId: string;
	tediId: string;
	slug: string;
	runtimeOverrides: Record<string, JsonValue> | null;
}

/**
 * Active tedis with an accepted agent run started since `since`. Scheduled
 * dispatch restricts this read to the Work ids claimed from work_due.
 */
export async function listAgentRunSupervisors(
	db: DbQueryClient,
	params: { since: string; limit: number; dueIds?: string[] },
): Promise<AgentRunSupervisor[]> {
	const workItems = coreTable(db, d1WorkItems);
	const tedis = coreTable(db, d1Tedis);
	return db
		.select({
			workItemIds: sql<string>`${
				coreStore(db) === "postgres"
					? sql`jsonb_agg(${workItems.id})::text`
					: sql`json_group_array(${workItems.id})`
			}`
				.mapWith((value: string) => JSON.parse(value) as string[])
				.as("supervised_work_ids"),
			orgId: workItems.orgId,
			tediId: sql<string>`${tedis.id}`.as("supervisor_tedi_id"),
			slug: tedis.slug,
			runtimeOverrides: tedis.runtimeOverrides,
		})
		.from(workItems)
		.innerJoin(
			tedis,
			and(
				eq(tedis.id, workItems.stewardId),
				eq(tedis.organizationId, workItems.orgId),
				eq(tedis.status, "active"),
			),
		)
		.where(
			and(
				eq(workItems.disposition, "accepted"),
				eq(workItems.metadataSource, AGENT_RUN_SOURCE),
				gt(workItems.createdAt, params.since),
				// bound-params: internal selector from claimWorkDue, LIMIT 50.
				params.dueIds ? anyIds(db, workItems.id, params.dueIds) : undefined,
				eq(workItems.executorType, "external_agent"),
				eq(workItems.stewardType, "tedi"),
				isNotNull(workItems.sourceSessionKey),
			),
		)
		.groupBy(workItems.orgId, tedis.id)
		.orderBy(workItems.orgId, tedis.id)
		.limit(params.dueIds?.length ?? params.limit);
}

/** What the last supervision round saw of one run. */
export interface AgentRunSupervisionState {
	/** Rounds this run has caused; capped per run. */
	rounds: number;
	lastRoundAt: string;
	/** The run's fingerprint in the last round's digest. */
	seen: string;
}

const SUPERVISION_KEY = "agentRunSupervision";

export function agentRunSupervisionState(
	metadata: Record<string, JsonValue> | null | undefined,
): AgentRunSupervisionState | null {
	const stored = metadata?.[SUPERVISION_KEY];
	if (!stored || typeof stored !== "object" || Array.isArray(stored))
		return null;
	const { rounds, lastRoundAt, seen } = stored;
	return typeof rounds === "number" &&
		Number.isInteger(rounds) &&
		rounds >= 0 &&
		typeof lastRoundAt === "string" &&
		typeof seen === "string"
		? { rounds, lastRoundAt, seen }
		: null;
}

/**
 * Stores what a supervision round saw of one run. Writes only when the stored
 * round count is still `expectedRounds`, so two ticks that planned the same
 * round count it once. Returns whether this call wrote.
 */
export async function recordAgentRunSupervisionRound(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		expectedRounds: number;
		state: AgentRunSupervisionState;
	},
): Promise<boolean> {
	const workItems = coreTable(db, d1WorkItems);
	const rows = await db
		.update(workItems)
		.set({
			metadata: sql<
				Record<string, JsonValue>
			>`${jsonWrite(db, workItems.metadata, ["agentRunSupervision"], params.state)}`,
		})
		.where(
			and(
				eq(workItems.orgId, params.orgId),
				eq(workItems.id, params.workItemId),
				sql`COALESCE(${jsonRead(db, workItems.metadata, ["agentRunSupervision", "rounds"], "number")}, 0) = ${params.expectedRounds}`,
			),
		)
		.returning({ id: workItems.id });
	return rows.length === 1;
}

/**
 * Marks that the supervising tedi sent the person an update about this run.
 * Returns false, and writes nothing, when the last update is newer than
 * `notBefore`, so a tedi cannot message the person about one run in a loop.
 */
export async function claimAgentRunPersonUpdate(
	db: DbQueryClient,
	params: { orgId: string; workItemId: string; at: string; notBefore: string },
): Promise<boolean> {
	const workItems = coreTable(db, d1WorkItems);
	const rows = await db
		.update(workItems)
		.set({
			metadata: sql<
				Record<string, JsonValue>
			>`${jsonWrite(db, workItems.metadata, ["agentRunUpdateAt"], params.at)}`,
		})
		.where(
			and(
				eq(workItems.orgId, params.orgId),
				eq(workItems.id, params.workItemId),
				sql`COALESCE(${jsonRead(db, workItems.metadata, ["agentRunUpdateAt"])}, '') < ${params.notBefore}`,
			),
		)
		.returning({ id: workItems.id });
	return rows.length === 1;
}
