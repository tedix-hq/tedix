import { and, desc, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { announceOsWorkspaceChange } from "../os-workspace-events";
import { osGadgetExecutions } from "../../schema-pg/tables/os-apps";
import type {
	NewOsGadgetExecutionRow,
	OsGadgetExecutionRow,
} from "../../schema/os-gadget-executions";
import type { OsGadgetExecutionScopeParams } from "./execution-types";

export interface ListOsGadgetExecutionsOptions {
	status?: OsGadgetExecutionRow["status"];
	callId?: string;
	includeTraces?: boolean;
	/**
	 * Only calls of these app methods. A receipt older than a week keeps its
	 * input outside this table, so its method is unknown here: such app calls
	 * are included and the caller checks them once it has read the input.
	 */
	methods?: readonly string[];
	limit?: number;
	offset?: number;
}

export async function createOsGadgetExecution(
	db: DbQueryClient,
	execution: NewOsGadgetExecutionRow,
): Promise<OsGadgetExecutionRow> {
	const [row] = await db
		.insert(osGadgetExecutions)
		.values(execution)
		.returning();
	if (!row) {
		throw new Error("OS gadget execution insert returned no row");
	}
	await announceOsWorkspaceChange(db, row.workspaceId, "runs");
	return row;
}

/** Settle only a direct runtime call; skill-run receipts have their own lifecycle. */
export async function settleOsAppCallExecution(
	db: DbQueryClient,
	params: OsGadgetExecutionScopeParams & {
		status: "completed" | "failed";
		output?: string;
		error?: string;
	},
): Promise<OsGadgetExecutionRow | undefined> {
	const [row] = await db
		.update(osGadgetExecutions)
		.set({
			status: params.status,
			output: params.output ?? null,
			error: params.error ?? null,
			completedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(osGadgetExecutions.organizationId, params.organizationId),
				eq(osGadgetExecutions.id, params.executionId),
				eq(osGadgetExecutions.status, "running"),
				isNull(osGadgetExecutions.runId),
			),
		)
		.returning();
	if (row) await announceOsWorkspaceChange(db, row.workspaceId, "runs");
	return row;
}

export async function getOsGadgetExecution(
	db: DbQueryClient,
	params: OsGadgetExecutionScopeParams,
): Promise<OsGadgetExecutionRow | undefined> {
	const [row] = await db
		.select()
		.from(osGadgetExecutions)
		.where(
			and(
				eq(osGadgetExecutions.organizationId, params.organizationId),
				eq(osGadgetExecutions.id, params.executionId),
			),
		)
		.limit(1);
	return row;
}

export async function getOsGadgetExecutionByRunId(
	db: DbQueryClient,
	params: { organizationId: string; tediId?: string; runId: string },
): Promise<OsGadgetExecutionRow | undefined> {
	const rows = await db
		.select()
		.from(osGadgetExecutions)
		.where(
			and(
				eq(osGadgetExecutions.organizationId, params.organizationId),
				...(params.tediId
					? [eq(osGadgetExecutions.tediId, params.tediId)]
					: []),
				eq(osGadgetExecutions.runId, params.runId),
			),
		)
		.limit(2);
	return rows.length === 1 ? rows[0] : undefined;
}

export async function listOsGadgetExecutions(
	db: DbQueryClient,
	params: { organizationId: string; gadgetId: string },
	options: ListOsGadgetExecutionsOptions = {},
): Promise<OsGadgetExecutionRow[]> {
	const trace = sql`coalesce(${osGadgetExecutions.traceMetadata}, ${osGadgetExecutions.output})`;
	const pgTrace = sql`(${trace})::jsonb`;
	const finalTrace = sql`CASE jsonb_typeof(${pgTrace} #> '{events,0,live}')
			WHEN 'boolean' THEN NOT (${pgTrace} #>> '{events,0,live}')::boolean
			WHEN 'number' THEN (${pgTrace} #>> '{events,0,live}')::numeric = 0
			ELSE (${pgTrace} #> '{events,0,live}') IS NULL OR (${pgTrace} #> '{events,0,live}') = 'null'::jsonb END`;
	const sequence = sql`CASE WHEN jsonb_typeof(${pgTrace} #> '{events,0,sequence}') = 'number' THEN (${pgTrace} #>> '{events,0,sequence}')::numeric END`;
	const conditions = [
		eq(osGadgetExecutions.organizationId, params.organizationId),
		eq(osGadgetExecutions.gadgetId, params.gadgetId),
	];
	if (options.status) {
		conditions.push(eq(osGadgetExecutions.status, options.status));
	}
	if (options.callId) {
		conditions.push(sql`${pgTrace} ->> 'callId' = ${options.callId}`);
		conditions.push(eq(osGadgetExecutions.createdById, "workspace-app-host"));
	}
	if (options.includeTraces === false)
		conditions.push(ne(osGadgetExecutions.createdById, "workspace-app-host"));
	if (options.methods) {
		conditions.push(eq(osGadgetExecutions.grantedCapabilities, '["app.call"]'));
		conditions.push(
			or(
				and(
					isNotNull(osGadgetExecutions.bodyR2Key),
					isNull(osGadgetExecutions.input),
				),
				...options.methods.map(
					(method) =>
						sql`starts_with(${osGadgetExecutions.input}, ${`{"method":${JSON.stringify(method)},`})`,
				),
			)!,
		);
	}
	return (
		db
			.select()
			.from(osGadgetExecutions)
			.where(and(...conditions))
			.orderBy(
				...(options.callId
					? [desc(finalTrace), sql`${sequence} DESC NULLS LAST`]
					: []),
				desc(osGadgetExecutions.createdAt),
				desc(osGadgetExecutions.id),
			)
			// The API requests one extra row to report whether its 200-row page is full.
			.limit(Math.min(Math.max(options.limit ?? 50, 1), 201))
			.offset(options.offset ?? 0)
	);
}
