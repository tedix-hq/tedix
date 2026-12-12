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

const APPEND_ATTEMPTS = 5;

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
 * next sequence is read, then inserted under the `(workspace_id, seq)`
 * unique index; a concurrent writer that took the same number makes the
 * insert fail and the append retries with a fresh read.
 */
export async function appendWorkspaceFeedLedger(
	db: DbQueryClient,
	input: WorkspaceChangeInput,
): Promise<WorkspaceChangeEvent> {
	const workspaceFeedLedger = coreTable(db, d1WorkspaceFeedLedger);
	let lastError: unknown;
	for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt += 1) {
		const seq = (await lastWorkspaceFeedLedgerSeq(db, input)) + 1;
		const summary = input.summary ?? {};
		try {
			const [row] = await db
				.insert(workspaceFeedLedger)
				.values({
					id: `${input.workspaceId}:${seq}`,
					organizationId: input.organizationId,
					workspaceId: input.workspaceId,
					seq,
					kind: input.kind,
					entityId: input.id,
					revision: input.revision,
					actorKind: input.actor.kind,
					actorId: input.actor.id,
					changeRecordId: input.changeRecordId,
					summary: JSON.stringify(summary),
					at: input.at,
				})
				.returning();
			if (row) return toEvent(row);
		} catch (error) {
			lastError = error;
		}
	}
	throw new Error(
		`WORKSPACE_FEED_APPEND_CONFLICT: could not allocate a sequence for workspace ${input.workspaceId}: ${
			lastError instanceof Error ? lastError.message : String(lastError)
		}`,
	);
}

async function lastWorkspaceFeedLedgerSeq(
	db: DbQueryClient,
	scope: Pick<WorkspaceChangeInput, "organizationId" | "workspaceId">,
): Promise<number> {
	const workspaceFeedLedger = coreTable(db, d1WorkspaceFeedLedger);
	const [row] = await db
		.select({
			lastSeq: sql<number>`COALESCE(MAX(${workspaceFeedLedger.seq}), 0)`,
		})
		.from(workspaceFeedLedger)
		.where(
			and(
				eq(workspaceFeedLedger.organizationId, scope.organizationId),
				eq(workspaceFeedLedger.workspaceId, scope.workspaceId),
			),
		);
	return Number(row?.lastSeq ?? 0);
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
