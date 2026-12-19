import { and, asc, desc, type SQL, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	kernelRuntimeEvents as d1KernelRuntimeEvents,
	tediRuntimeEvents as d1TediRuntimeEvents,
} from "../../schema/runtime-event-ledgers";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../../schema/kernel-runtime-runs";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";

export async function listHomeRunFinishedEvents(
	db: DbQueryClient,
	input: {
		organizationId: string;
		after?: { at: string; id: string } | null;
		conversationId?: string;
		ownerHostSessionId?: string;
		runId?: string;
		limit: number;
		head?: boolean;
	} & TenantScope,
) {
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const tediRuntimeEvents = coreTable(db, d1TediRuntimeEvents);
	const read = (column: SQL, path: string[]) => jsonRead(db, column, path);
	const directJoin = coreStore(db) === "postgres" ? sql`JOIN` : sql`CROSS JOIN`;
	const assignments =
		coreStore(db) === "postgres"
			? sql`LATERAL jsonb_array_elements(coalesce(p.metadata #> '{homePlan,assignments}', '[]'::jsonb))`
			: sql`json_each(p.metadata, '$.homePlan.assignments')`;
	input = { ...input, ...normalizeTenantScope(input) };
	// Group repeated ledger writes into one stable notice per run/status.
	// Child ACLs come from the parent conversation, including plan branches.
	// CROSS JOIN expands plan assignments before probing the child-run index;
	// an OR/EXISTS join instead compares every org event with every parent.
	// The run and conversation are grouping keys, so each branch applies them
	// before grouping. Filtering only the grouped feed built every finished run
	// of the organization first (10M rows and 42 s per run lookup, 2026-11-12).
	// CROSS JOIN reads parents before child events: the planner otherwise walks
	// every event of the organization to find one parent.
	const { runId, conversationId } = input;
	const none = sql``;
	const own = {
		run: runId ? sql`AND e.run_id = ${runId}` : none,
		conversation: conversationId
			? sql`AND e.conversation_id = ${conversationId}`
			: none,
	};
	const child = {
		direct: runId
			? sql`AND p.child_run_id = ${runId} AND e.run_id = ${runId}`
			: none,
		planned: runId
			? sql`AND ${read(sql`a.value`, ["childRunId"])} = ${runId} AND e.run_id = ${runId}`
			: none,
		conversation: conversationId
			? sql`AND p.conversation_id = ${conversationId}`
			: none,
	};
	const feed = sql`(
		SELECT min(event_id) AS id, min(created_at) AS at,
		       conversation_id, run_id, parent_run_id, status, owner_host_session_id
		FROM (
			SELECT e.id AS event_id, e.created_at, e.conversation_id, e.run_id,
			       NULL AS parent_run_id,
			       CASE
			         WHEN e.kind = 'run.failed' OR ${read(sql`e.payload`, ["status"])} = 'failed' THEN 'failed'
			         WHEN e.kind = 'approval.requested' OR ${read(sql`e.payload`, ["status"])} IN ('requires_approval', 'needs_delegation') THEN 'needs_input'
			         ELSE 'completed' END AS status,
			       ${read(sql`r.metadata`, ["ownerHostSessionId"])} AS owner_host_session_id
			FROM ${kernelRuntimeEvents} e
			LEFT JOIN ${kernelRuntimeRuns} r
			  ON r.organization_id = e.organization_id AND r.id = e.run_id
			WHERE e.organization_id = ${input.organizationId} AND e.run_id IS NOT NULL
			  AND e.kind IN ('run.completed', 'run.failed', 'approval.requested')
			  AND (e.kind != 'run.completed' OR coalesce(${read(sql`e.payload`, ["status"])}, 'completed') IN ('completed', 'failed', 'requires_approval', 'needs_delegation'))
			  ${own.run} ${own.conversation}
			UNION ALL
			SELECT e.id, e.created_at, p.conversation_id, e.run_id, p.id,
			       CASE e.kind WHEN 'run.completed' THEN 'completed'
			         WHEN 'run.failed' THEN 'failed' ELSE 'needs_input' END,
			       ${read(sql`p.metadata`, ["ownerHostSessionId"])}
			FROM ${kernelRuntimeRuns} p ${directJoin} ${tediRuntimeEvents} e
			  ON e.organization_id = p.organization_id
			    AND e.run_id = p.child_run_id AND e.tedi_id = p.delegated_tedi_id
			WHERE p.organization_id = ${input.organizationId} AND p.child_run_id IS NOT NULL
			  AND e.kind IN ('run.completed', 'run.failed', 'approval.requested')
			  ${child.direct} ${child.conversation}
			UNION ALL
			SELECT e.id, e.created_at, p.conversation_id, e.run_id, p.id,
			       CASE e.kind WHEN 'run.completed' THEN 'completed'
			         WHEN 'run.failed' THEN 'failed' ELSE 'needs_input' END,
			       ${read(sql`p.metadata`, ["ownerHostSessionId"])}
			FROM ${kernelRuntimeRuns} p
			CROSS JOIN ${assignments} a
			CROSS JOIN ${tediRuntimeEvents} e
			WHERE p.organization_id = ${input.organizationId}
			  AND e.organization_id = p.organization_id
			  AND e.run_id = ${read(sql`a.value`, ["childRunId"])}
			  AND e.tedi_id = ${read(sql`a.value`, ["ownerTediId"])}
			  AND e.kind IN ('run.completed', 'run.failed', 'approval.requested')
			  ${child.planned} ${child.conversation}
		) GROUP BY conversation_id, run_id, parent_run_id, status, owner_host_session_id
	) AS home_finished`;
	const order = input.head ? desc : asc;
	return db
		.select({
			id: sql<string>`home_finished.id`,
			at: sql<string>`home_finished.at`,
			conversationId: sql<string>`home_finished.conversation_id`,
			runId: sql<string>`home_finished.run_id`,
			parentRunId: sql<string | null>`home_finished.parent_run_id`,
			status: sql<"completed" | "failed" | "needs_input">`home_finished.status`,
		})
		.from(feed)
		.where(
			and(
				input.runId ? sql`home_finished.run_id = ${input.runId}` : undefined,
				input.conversationId
					? sql`home_finished.conversation_id = ${input.conversationId}`
					: undefined,
				input.ownerHostSessionId
					? sql`home_finished.owner_host_session_id = ${input.ownerHostSessionId}`
					: undefined,
				input.after
					? sql`(home_finished.at, home_finished.id) > (${input.after.at}, ${input.after.id})`
					: undefined,
			),
		)
		.orderBy(order(sql`home_finished.at`), order(sql`home_finished.id`))
		.limit(input.limit);
}
