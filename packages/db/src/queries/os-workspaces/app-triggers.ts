import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	coreStore,
	jsonRead,
	jsonWrite,
	sqliteIndexHint,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	osGadgetRevisions as d1OsGadgetRevisions,
	osGadgets as d1OsGadgets,
} from "../../schema/os-gadgets";
import { osGadgetExecutions as d1OsGadgetExecutions } from "../../schema/os-gadget-executions";
import { osWorkspaces as d1OsWorkspaces } from "../../schema/os-workspaces";
import { prefixedColumns } from "../../utils/select";
import type { OsGadgetScopeParams } from "./gadgets";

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
	const osGadgets = coreTable(db, d1OsGadgets);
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
		matchingEnabledAppTrigger(db, osGadgets.triggerEnabled, params),
		isNotNull(
			jsonRead(db, osGadgets.triggerEnabled, [params.triggerId, "nextRunAt"]),
		),
	);
	const updated = jsonWrite(
		db,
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
	db: DbQueryClient,
	column: typeof d1OsGadgets.triggerEnabled,
	params: { triggerId: string; definition: string },
) {
	return and(
		eq(
			jsonRead(db, column, [params.triggerId, "definition"]),
			params.definition,
		),
		eq(
			jsonRead(db, column, [params.triggerId, "enabled"], "boolean"),
			booleanValue(db, true),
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
	const osGadgets = coreTable(db, d1OsGadgets);
	const path = [params.triggerId, "nextRunAt"];
	const current = jsonRead(db, osGadgets.triggerEnabled, path);
	const [row] = await db
		.update(osGadgets)
		.set({
			triggerEnabled: jsonWrite(
				db,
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
				matchingEnabledAppTrigger(db, osGadgets.triggerEnabled, params),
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
	params: OsGadgetScopeParams,
) {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const triggerId =
		coreStore(db) === "postgres"
			? sql<string>`${osGadgetExecutions.policyDecision}::jsonb #>> '{trigger,id}'`
			: sql<string>`json_extract(${osGadgetExecutions.policyDecision}, '$.trigger.id')`;
	return db
		.select({
			triggerId,
			lastRunAt: sql<string>`max(${osGadgetExecutions.createdAt})`,
		})
		.from(osGadgetExecutions)
		.where(
			and(
				eq(osGadgetExecutions.organizationId, params.organizationId),
				eq(osGadgetExecutions.gadgetId, params.gadgetId),
				sql`${triggerId} IS NOT NULL`,
			),
		)
		.groupBy(triggerId);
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
	const osGadgets = coreTable(db, d1OsGadgets);
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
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
				sql`${sqliteIndexHint(db, osGadgetRevisions.gadgetId)} = ${osGadgets.id}`,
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
