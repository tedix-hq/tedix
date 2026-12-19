/**
 * Core-side workspace change ledger (`workspace_feed_ledger`).
 *
 * The core API still writes outputs today, so it is the "workspace object"
 * for those writes: it appends here, allocating the next per-workspace `seq`,
 * and sends the event through the queue. A workspace object with its own
 * SQLite uses `@tedix/workspace-feed/ledger` for its own change history.
 */

import type {
	WorkspaceChangeEvent,
	WorkspaceChangeInput,
} from "@tedix/api-contract/schemas/workspace-feed";
import { and, asc, eq, gte, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkspaceFeedLedgerRow,
	workspaceFeedLedger as d1WorkspaceFeedLedger,
} from "../../schema/workspace-feed";

const APPEND_ATTEMPTS = 64;

function toEvent(row: WorkspaceFeedLedgerRow): WorkspaceChangeEvent {
	return {
		workspaceId: row.workspaceId,
		organizationId: row.organizationId,
		kind: row.kind,
		id: row.entityId,
		revision: row.revision,
		actor: { kind: row.actorKind, id: row.actorId },
		changeRecordId: row.changeRecordId,
		at: row.at,
		seq: row.seq,
		summary: JSON.parse(row.summary) as WorkspaceChangeEvent["summary"],
	};
}

/**
 * Append one change and allocate its `seq`. D1 has no transactions, so the
 * next sequence is computed and inserted in one statement. A concurrent writer
 * that took the same number makes the insert a no-op (`ON CONFLICT DO
 * NOTHING`) instead of a unique-key error, and the append retries. Every
 * round commits at least one contender, so the attempt budget covers a burst
 * of that many concurrent appends to one workspace.
 */
export async function appendWorkspaceFeedLedger(
	db: DbQueryClient,
	input: WorkspaceChangeInput,
): Promise<WorkspaceChangeEvent> {
	const workspaceFeedLedger = coreTable(db, d1WorkspaceFeedLedger);
	const summary = input.summary ?? {};
	const nextSeq = sql`COALESCE(MAX(${workspaceFeedLedger.seq}), 0) + 1`;
	for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt += 1) {
		const [row] = (await db.all(sql`
			INSERT INTO ${workspaceFeedLedger} (
				id, organization_id, workspace_id, seq, kind, entity_id, revision,
				actor_kind, actor_id, change_record_id, summary, at
			)
			SELECT
				CAST(${input.workspaceId} AS TEXT) || ':' || CAST(${nextSeq} AS TEXT),
				CAST(${input.organizationId} AS TEXT), CAST(${input.workspaceId} AS TEXT),
				${nextSeq}, CAST(${input.kind} AS TEXT), CAST(${input.id} AS TEXT),
				CAST(${input.revision} AS INTEGER), CAST(${input.actor.kind} AS TEXT),
				CAST(${input.actor.id} AS TEXT), CAST(${input.changeRecordId} AS TEXT),
				CAST(${JSON.stringify(summary)} AS TEXT), CAST(${input.at} AS TEXT)
			FROM ${workspaceFeedLedger}
			WHERE ${workspaceFeedLedger.workspaceId} = ${input.workspaceId}
			ON CONFLICT DO NOTHING
			RETURNING seq
		`)) as Array<{ seq: number | string }>;
		if (row)
			return {
				workspaceId: input.workspaceId,
				organizationId: input.organizationId,
				kind: input.kind,
				id: input.id,
				revision: input.revision,
				actor: { kind: input.actor.kind, id: input.actor.id },
				changeRecordId: input.changeRecordId,
				at: input.at,
				seq: Number(row.seq),
				summary,
			};
	}
	throw new Error(
		`WORKSPACE_FEED_APPEND_CONFLICT: could not allocate a sequence for workspace ${input.workspaceId} after ${APPEND_ATTEMPTS} attempts`,
	);
}

export async function listWorkspaceFeedLedger(
	db: DbQueryClient,
	params: {
		organizationId: string;
		workspaceId: string;
		fromSeq: number;
		limit?: number;
	},
): Promise<WorkspaceChangeEvent[]> {
	const workspaceFeedLedger = coreTable(db, d1WorkspaceFeedLedger);
	const rows = await db
		.select()
		.from(workspaceFeedLedger)
		.where(
			and(
				eq(workspaceFeedLedger.organizationId, params.organizationId),
				eq(workspaceFeedLedger.workspaceId, params.workspaceId),
				gte(workspaceFeedLedger.seq, params.fromSeq),
			),
		)
		.orderBy(asc(workspaceFeedLedger.seq))
		.limit(Math.min(Math.max(params.limit ?? 500, 1), 5_000));
	return rows.map(toEvent);
}
