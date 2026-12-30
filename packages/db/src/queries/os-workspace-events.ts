import { and, asc, desc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import {
	announceCommittedSupervisorChange,
	announceCommittedWorkspaceChange,
	announceUnreadChange,
} from "../core-store/work-change";
import type { DbQueryClient } from "../query-client";
import { type OsWorkspaceEventRow } from "../schema/os-collaborators";
import {
	osWorkspaceEvents,
	osWorkspaces,
} from "../schema-pg/tables/workspaces";

export type OsWorkspaceEventKind = OsWorkspaceEventRow["kind"];

/** A reader that falls further behind than this refetches everything anyway. */
const EVENT_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Pruning rides one insert in this many, so no producer pays for it each time. */
const PRUNE_EVERY = 100;
const PRUNE_BATCH_SIZE = 500;

/** `created_at` text in the stored `datetime('now')` format. */
const storedTime = (ms: number) =>
	new Date(ms).toISOString().slice(0, 19).replace("T", " ");

/** The owner organization and workspace whose hints a reader may see. */
export interface OsWorkspaceEventScope {
	organizationId: string;
	workspaceId: string;
}

/**
 * Appends a change hint for a workspace and returns its cursor. The row
 * carries the workspace's owner organization, read from the workspace in the
 * same statement; a caller that names an owner must match it. Producers call
 * this after the change committed; a failed hint must never fail the change,
 * so the caller decides whether to await or swallow.
 */
export async function recordOsWorkspaceEvent(
	db: DbQueryClient,
	params: {
		workspaceId: string;
		organizationId?: string;
		kind: OsWorkspaceEventKind;
	},
): Promise<number> {
	const [row] = await db
		.insert(osWorkspaceEvents)
		.select(
			db
				.select({
					organizationId: osWorkspaces.organizationId,
					workspaceId: osWorkspaces.id,
					kind: sql<OsWorkspaceEventKind>`cast(${params.kind} as text)`.as(
						"kind",
					),
					createdAt: sql<string>`cast(${storedTime(Date.now())} as text)`.as(
						"created_at",
					),
				})
				.from(osWorkspaces)
				.where(
					and(
						eq(osWorkspaces.id, params.workspaceId),
						params.organizationId === undefined
							? undefined
							: eq(osWorkspaces.organizationId, params.organizationId),
					),
				),
		)
		.returning({
			cursor: osWorkspaceEvents.seq,
			organizationId: osWorkspaceEvents.organizationId,
		});
	if (!row) throw new Error("OS workspace event has no owning workspace");
	announceCommittedWorkspaceChange(params.workspaceId);
	if (params.kind === "access" && row.organizationId) {
		// A library reader may never have opened the workspace. Wake the
		// organization without sending the workspace id to its subscribers.
		announceCommittedSupervisorChange(row.organizationId, "access");
		announceUnreadChange(row.organizationId, {
			inWorkspaceId: params.workspaceId,
		});
	}
	if (row.cursor % PRUNE_EVERY === 0) {
		const expiredEvents = db
			.select({ seq: osWorkspaceEvents.seq })
			.from(osWorkspaceEvents)
			.where(
				lt(
					osWorkspaceEvents.createdAt,
					storedTime(Date.now() - EVENT_RETENTION_MS),
				),
			)
			.orderBy(asc(osWorkspaceEvents.createdAt), asc(osWorkspaceEvents.seq))
			.limit(PRUNE_BATCH_SIZE);
		await db
			.delete(osWorkspaceEvents)
			// bound-params: SQL subquery binds only the cutoff and limit.
			.where(inArray(osWorkspaceEvents.seq, expiredEvents));
	}
	return row.cursor;
}

/** The newest cursor of a workspace; 0 when nothing was ever recorded. */
export async function getLatestOsWorkspaceEventCursor(
	db: DbQueryClient,
	scope: OsWorkspaceEventScope,
): Promise<number> {
	const [row] = await db
		.select({ cursor: osWorkspaceEvents.seq })
		.from(osWorkspaceEvents)
		.where(
			and(
				eq(osWorkspaceEvents.organizationId, scope.organizationId),
				eq(osWorkspaceEvents.workspaceId, scope.workspaceId),
			),
		)
		.orderBy(desc(osWorkspaceEvents.seq))
		.limit(1);
	return row?.cursor ?? 0;
}

/** Events newer than `after`, oldest first. */
export async function listOsWorkspaceEventsAfter(
	db: DbQueryClient,
	params: OsWorkspaceEventScope & { after: number; limit: number },
): Promise<Array<{ cursor: number; kind: OsWorkspaceEventKind }>> {
	return db
		.select({ cursor: osWorkspaceEvents.seq, kind: osWorkspaceEvents.kind })
		.from(osWorkspaceEvents)
		.where(
			and(
				eq(osWorkspaceEvents.organizationId, params.organizationId),
				eq(osWorkspaceEvents.workspaceId, params.workspaceId),
				gt(osWorkspaceEvents.seq, params.after),
			),
		)
		.orderBy(asc(osWorkspaceEvents.seq))
		.limit(params.limit);
}

/**
 * Producer entry point for query owners. The change already committed, so a
 * failed hint is dropped: open screens recheck access on every heartbeat and
 * read everything again on reconnect, and a hint must never turn a good write
 * into an error.
 */
export async function announceOsWorkspaceChange(
	db: DbQueryClient,
	workspaceId: string | null | undefined,
	kind: OsWorkspaceEventKind,
): Promise<void> {
	if (!workspaceId) return;
	try {
		await recordOsWorkspaceEvent(db, { workspaceId, kind });
	} catch {
		// Intentionally dropped; see above.
	}
}
