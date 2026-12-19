import {
	and,
	eq,
	inArray,
	isNull,
	lt,
	ne,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type OsGadgetExecutionRow,
	osGadgetExecutions as d1OsGadgetExecutions,
} from "../../schema/os-gadget-executions";
import { osWorkspaces as d1OsWorkspaces } from "../../schema/os-workspaces";

/** Publish or clear against the exact receipt version which was archived. */
export async function cutOverOsGadgetExecutionOutput(
	db: DbQueryClient,
	row: OsGadgetExecutionRow & { output: string; completedAt: string },
	sha256: string,
	phase: "publish" | "clear" | "archiveDetached",
): Promise<boolean> {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
	const archiveDetached = phase === "archiveDetached";
	const attachableWorkspace = db
		.select({ id: osWorkspaces.id })
		.from(osWorkspaces)
		.where(
			and(
				eq(osWorkspaces.organizationId, row.organizationId),
				eq(osWorkspaces.id, row.workspaceId),
				or(
					ne(osWorkspaces.status, "archived"),
					ne(osWorkspaces.visibility, "private"),
				),
			),
		);
	const [updated] = await db
		.update(osGadgetExecutions)
		.set({
			workspaceOutputSha256: phase === "clear" ? undefined : sha256,
			output: phase === "publish" ? undefined : null,
		})
		.where(
			and(
				eq(osGadgetExecutions.organizationId, row.organizationId),
				eq(osGadgetExecutions.workspaceId, row.workspaceId),
				eq(osGadgetExecutions.gadgetId, row.gadgetId),
				eq(osGadgetExecutions.id, row.id),
				eq(osGadgetExecutions.status, "completed"),
				eq(osGadgetExecutions.completedAt, row.completedAt),
				eq(osGadgetExecutions.output, row.output),
				eq(osGadgetExecutions.executionEpoch, row.executionEpoch),
				isNull(osGadgetExecutions.runId),
				isNull(osGadgetExecutions.workflowInstanceId),
				phase === "publish"
					? isNull(osGadgetExecutions.workspaceOutputSha256)
					: or(
							eq(osGadgetExecutions.workspaceOutputSha256, sha256),
							archiveDetached
								? isNull(osGadgetExecutions.workspaceOutputSha256)
								: undefined,
						),
				archiveDetached
					? and(
							eq(
								osGadgetExecutions.runtimeEnvironment,
								row.runtimeEnvironment ?? "",
							),
							notExists(attachableWorkspace),
						)
					: undefined,
			),
		)
		.returning({ id: osGadgetExecutions.id });
	return updated !== undefined;
}

/** Keep receipt metadata in main; only immutable terminal bodies leave D1. */
export function listOsGadgetExecutionBodiesToOffload(
	db: DbQueryClient,
	cutoff: string,
) {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	return db
		.select()
		.from(osGadgetExecutions)
		.where(
			and(
				sql`${osGadgetExecutions.bodyR2Key} IS NULL AND (${osGadgetExecutions.input} IS NOT NULL OR ${osGadgetExecutions.output} IS NOT NULL) AND ${osGadgetExecutions.status} IN ('completed', 'failed', 'canceled', 'denied')`,
				lt(
					sql`coalesce(${osGadgetExecutions.completedAt}, ${osGadgetExecutions.createdAt})`,
					cutoff,
				),
			),
		)
		.orderBy(
			sql`coalesce(${osGadgetExecutions.completedAt}, ${osGadgetExecutions.createdAt})`,
		)
		.limit(20);
}

export async function offloadOsGadgetExecutionBody(
	db: DbQueryClient,
	row: OsGadgetExecutionRow,
	bodyR2Key: string,
	bodyBytes: number,
	cutoff: string,
): Promise<boolean> {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const output = sql`${osGadgetExecutions.output}::jsonb`;
	const traceMetadata =
		coreStore(db) === "postgres"
			? sql`CASE WHEN ${osGadgetExecutions.createdById} = 'workspace-app-host'
			AND pg_input_is_valid(${osGadgetExecutions.output}, 'jsonb')
			THEN jsonb_build_object('callId', ${output} -> 'callId', 'events',
				jsonb_build_array(jsonb_build_object(
					'live', CASE jsonb_typeof(${output} #> '{events,0,live}')
						WHEN 'boolean' THEN to_jsonb(CASE WHEN (${output} #>> '{events,0,live}')::boolean THEN 1 ELSE 0 END)
						ELSE ${output} #> '{events,0,live}' END,
					'sequence', ${output} #> '{events,0,sequence}')))::text ELSE NULL END`
			: sql`CASE WHEN ${osGadgetExecutions.createdById} = 'workspace-app-host' AND json_valid(${osGadgetExecutions.output}) THEN json_object('callId', json_extract(${osGadgetExecutions.output}, '$.callId'), 'events', json_array(json_object('live', json_extract(${osGadgetExecutions.output}, '$.events[0].live'), 'sequence', json_extract(${osGadgetExecutions.output}, '$.events[0].sequence')))) ELSE NULL END`;
	const same = (
		column: typeof osGadgetExecutions.output,
		value: string | null,
	) =>
		coreStore(db) === "postgres"
			? sql`${column} IS NOT DISTINCT FROM ${value}`
			: sql`${column} IS ${value}`;
	const updated = await db
		.update(osGadgetExecutions)
		.set({
			input: null,
			output: null,
			bodyR2Key,
			bodyBytes,
			traceMetadata,
		})
		.where(
			and(
				eq(osGadgetExecutions.organizationId, row.organizationId),
				eq(osGadgetExecutions.id, row.id),
				eq(osGadgetExecutions.status, row.status),
				inArray(osGadgetExecutions.status, [
					"completed",
					"failed",
					"canceled",
					"denied",
				]),
				lt(
					sql`coalesce(${osGadgetExecutions.completedAt}, ${osGadgetExecutions.createdAt})`,
					cutoff,
				),
				eq(osGadgetExecutions.executionEpoch, row.executionEpoch),
				isNull(osGadgetExecutions.bodyR2Key),
				same(osGadgetExecutions.input, row.input),
				same(osGadgetExecutions.output, row.output),
				same(osGadgetExecutions.completedAt, row.completedAt),
				same(
					osGadgetExecutions.workspaceOutputSha256,
					row.workspaceOutputSha256,
				),
			),
		)
		.returning({ id: osGadgetExecutions.id });
	return updated.length === 1;
}
