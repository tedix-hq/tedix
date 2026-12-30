import { and, asc, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { booleanValue, jsonRead, jsonWrite } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { prefixedColumns } from "../../utils/select";
import type { OsGadgetScopeParams } from "./gadgets";
import {
	osGadgetExecutions,
	osGadgetRevisions,
	osGadgets,
} from "../../schema-pg/tables/os-apps";
import { osWorkspaces } from "../../schema-pg/tables/workspaces";

/** Update one switch without overwriting a concurrent choice for another trigger. */
export async function setOsAppTriggerEnabled(
	db: DbQueryClient,
	params: OsGadgetScopeParams & {
		workspaceId: string;
		revisionId: string;
		triggerId: string;
		enabled: boolean;
		/** What the trigger does now (`appTriggerDefinition`); the choice lapses when it changes. */
		definition: string;
		cron?: string;
	},
) {
	const now = Date.now();
	const nextRunAt =
		params.enabled && params.cron
			? nextSkillScheduleFireAt(params.cron, now)
			: undefined;
	const choice = {
		enabled: params.enabled,
		definition: params.definition,
		nextRunAt,
	};
	const alreadyScheduled = and(
		matchingEnabledAppTrigger(osGadgets.triggerEnabled, params),
		isNotNull(
			jsonRead(osGadgets.triggerEnabled, [params.triggerId, "nextRunAt"]),
		),
	);
	const updated = jsonWrite(
		osGadgets.triggerEnabled,
		[params.triggerId],
		choice,
	);
	const [row] = await db
		.update(osGadgets)
		.set({
			triggerEnabled: nextRunAt
				? sql`CASE WHEN ${alreadyScheduled} THEN ${osGadgets.triggerEnabled} ELSE ${updated} END`
				: updated,
			updatedAt: new Date(now).toISOString(),
		})
		.where(
			and(
				eq(osGadgets.organizationId, params.organizationId),
				eq(osGadgets.workspaceId, params.workspaceId),
				eq(osGadgets.id, params.gadgetId),
				eq(osGadgets.currentRevisionId, params.revisionId),
				eq(osGadgets.status, "active"),
			),
		)
		.returning();
	return row;
}

function matchingEnabledAppTrigger(
	column: typeof osGadgets.triggerEnabled,
	params: { triggerId: string; definition: string },
) {
	return and(
		eq(jsonRead(column, [params.triggerId, "definition"]), params.definition),
		eq(
			jsonRead(column, [params.triggerId, "enabled"], "boolean"),
			booleanValue(true),
		),
	);
}

/** Update a schedule only if the revision, choice and previously read time still match. */
export async function setOsAppScheduleNextRun(
	db: DbQueryClient,
	params: OsGadgetScopeParams & {
		revisionId: string;
		triggerId: string;
		definition: string;
		expectedNextRunAt: string | undefined;
		nextRunAt: string;
	},
): Promise<boolean> {
	const path = [params.triggerId, "nextRunAt"];
	const current = jsonRead(osGadgets.triggerEnabled, path);
	const [row] = await db
		.update(osGadgets)
		.set({
			triggerEnabled: jsonWrite(
				osGadgets.triggerEnabled,
				path,
				params.nextRunAt,
			),
		})
		.where(
			and(
				eq(osGadgets.organizationId, params.organizationId),
				eq(osGadgets.id, params.gadgetId),
				eq(osGadgets.currentRevisionId, params.revisionId),
				eq(osGadgets.status, "active"),
				matchingEnabledAppTrigger(osGadgets.triggerEnabled, params),
				params.expectedNextRunAt === undefined
					? isNull(current)
					: eq(current, params.expectedNextRunAt),
			),
		)
		.returning({ id: osGadgets.id });
	return row !== undefined;
}

export async function lastOsAppTriggerRuns(
	db: DbQueryClient,
	params: OsGadgetScopeParams & {
		workspaceId?: string;
		runtimeEnvironment?: string;
	},
	limitPerTrigger = 1,
) {
	const triggerId = sql<string>`${osGadgetExecutions.policyDecision}::jsonb #>> '{trigger,id}'`;
	const triggerKind = sql<string>`${osGadgetExecutions.policyDecision}::jsonb #>> '{trigger,kind}'`;
	const ranked = db
		.select({
			id: osGadgetExecutions.id,
			triggerId: triggerId.as("trigger_id"),
			triggerKind: triggerKind.as("trigger_kind"),
			lastRunAt: sql<string>`${osGadgetExecutions.createdAt}`.as("last_run_at"),
			status: osGadgetExecutions.status,
			rank: sql<number>`row_number() over (
				partition by ${triggerId}, ${triggerKind}
				order by ${desc(osGadgetExecutions.createdAt)}, ${desc(osGadgetExecutions.id)}
			)`.as("result_rank"),
		})
		.from(osGadgetExecutions)
		.where(
			and(
				eq(osGadgetExecutions.organizationId, params.organizationId),
				eq(osGadgetExecutions.gadgetId, params.gadgetId),
				params.workspaceId
					? eq(osGadgetExecutions.workspaceId, params.workspaceId)
					: undefined,
				params.runtimeEnvironment
					? eq(osGadgetExecutions.runtimeEnvironment, params.runtimeEnvironment)
					: undefined,
				sql`${triggerId} IS NOT NULL`,
			),
		)
		.as("ranked_trigger_runs");
	return db
		.select({
			id: ranked.id,
			triggerId: ranked.triggerId,
			triggerKind: ranked.triggerKind,
			lastRunAt: ranked.lastRunAt,
			status: ranked.status,
		})
		.from(ranked)
		.where(sql`${ranked.rank} <= ${limitPerTrigger}`)
		.orderBy(asc(ranked.rank));
}

/**
 * Active runtime apps in active workspaces whose current revision declares
 * triggers, across organizations, oldest first. The trigger tick reads this
 * list and decides per trigger whether it is due.
 */
export async function listTriggeredRuntimeApps(
	db: DbQueryClient,
	params: { limit: number; organizationId?: string; offset?: number },
) {
	return db
		.select({
			gadget: prefixedColumns(osGadgets, "gadget"),
			revision: prefixedColumns(osGadgetRevisions, "revision"),
		})
		.from(osGadgets)
		.innerJoin(
			osWorkspaces,
			and(
				eq(osWorkspaces.id, osGadgets.workspaceId),
				eq(osWorkspaces.organizationId, osGadgets.organizationId),
			),
		)
		.innerJoin(
			osGadgetRevisions,
			and(
				eq(osGadgetRevisions.id, osGadgets.currentRevisionId),
				eq(osGadgetRevisions.organizationId, osGadgets.organizationId),
				// Keep the revision-id seek: an app's revision history is unbounded.
				sql`${osGadgetRevisions.gadgetId} = ${osGadgets.id}`,
			),
		)
		.where(
			and(
				eq(osGadgets.status, "active"),
				eq(osWorkspaces.status, "active"),
				eq(osGadgets.hasRuntimeTriggers, true),
				params.organizationId
					? eq(osGadgets.organizationId, params.organizationId)
					: undefined,
			),
		)
		.orderBy(asc(osGadgets.createdAt), asc(osGadgets.id))
		.limit(Math.min(Math.max(params.limit, 1), 500))
		.offset(params.offset ?? 0);
}
