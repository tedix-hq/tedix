/**
 * Apply workspace change events to the core projections.
 *
 * One call handles one workspace's events. They are sorted by `seq`, checked
 * against the workspace cursor, and the contiguous run that follows the
 * cursor is written in one `db.batch()` together with the cursor advance, so
 * a crash mid-way leaves either everything or nothing of that run applied.
 *
 * - `seq <= cursor` → `duplicate`: already applied, acknowledge.
 * - `seq == cursor + 1` → `applied`.
 * - anything later → `gap`: an earlier event has not arrived; the caller
 *   asks the queue to redeliver it later. `publishOutputProjection` and
 *   `publishWorkspaceAction` also apply every ledger entry past the cursor,
 *   which closes a hole that redelivery did not.
 */

import {
	announceCommittedSupervisorChange,
	announceRevisionChange,
	announceUnreadChange,
} from "../../core-store/work-change";
import type {
	WorkspaceChangeEvent,
	WorkspaceChangeSummary,
} from "@tedix/api-contract/schemas/workspace-feed";
import { and, eq, ne, notExists, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { announceOsWorkspaceChange } from "../os-workspace-events";
import { lockWorkspaceOutputProjection } from "./output-deletion-lock";
import {
	workspaceActivity,
	workspaceFeedCursors,
	workspaceOutputDeletions,
	workspaceOutputIndex,
} from "../../schema-pg/tables/workspaces";

export type WorkspaceChangeOutcome = "applied" | "duplicate" | "gap";

export interface ApplyWorkspaceChangeEventsResult {
	outcomes: Map<number, WorkspaceChangeOutcome>;
	applied: number;
	/** The cursor after this call. */
	lastSeq: number;
}

/** Longest title the activity row keeps. */
const TITLE_MAX = 300;
/** Longest search text the index row keeps, after lower-casing. */
const SEARCH_TEXT_MAX = 4_000;

function clip(value: string | undefined, max: number): string | null {
	if (!value) return null;
	return value.length > max ? value.slice(0, max) : value;
}

export function searchTextOf(summary: WorkspaceChangeSummary): string | null {
	if (!summary.excerpt) return null;
	return summary.excerpt.toLowerCase().slice(0, SEARCH_TEXT_MAX);
}

export async function getWorkspaceFeedCursor(
	db: DbQueryClient,
	scope: Pick<WorkspaceChangeEvent, "organizationId" | "workspaceId">,
): Promise<number> {
	const [row] = await db
		.select({
			organizationId: workspaceFeedCursors.organizationId,
			lastSeq: workspaceFeedCursors.lastSeq,
		})
		.from(workspaceFeedCursors)
		.where(eq(workspaceFeedCursors.workspaceId, scope.workspaceId))
		.limit(1);
	// A workspace has a single cursor. Treating a different owner as an empty
	// feed would let the caller apply events starting at sequence one.
	if (row && row.organizationId !== scope.organizationId) {
		throw new Error("WORKSPACE_FEED_OWNER_MISMATCH");
	}
	return row?.lastSeq ?? 0;
}

export async function applyWorkspaceChangeEvents(
	db: DbQueryClient,
	events: readonly WorkspaceChangeEvent[],
	options: {
		appliedAt?: string;
		outputBodySearch?: { seq: number; text: string };
	} = {},
): Promise<ApplyWorkspaceChangeEventsResult> {
	const outcomes = new Map<number, WorkspaceChangeOutcome>();
	const first = events[0];
	if (!first) return { outcomes, applied: 0, lastSeq: 0 };
	const workspaceId = first.workspaceId;
	for (const event of events) {
		if (
			event.workspaceId !== workspaceId ||
			event.organizationId !== first.organizationId
		) {
			throw new Error(
				"WORKSPACE_FEED_MIXED_BATCH: applyWorkspaceChangeEvents takes one workspace per call",
			);
		}
	}
	const appliedAt = options.appliedAt ?? new Date().toISOString();
	const sorted = [...events].sort((a, b) => a.seq - b.seq);
	let cursor = await getWorkspaceFeedCursor(db, first);
	let expected = cursor + 1;
	const run: WorkspaceChangeEvent[] = [];
	for (const event of sorted) {
		if (outcomes.has(event.seq)) continue;
		if (event.seq <= cursor) {
			outcomes.set(event.seq, "duplicate");
			continue;
		}
		if (event.seq === expected) {
			run.push(event);
			outcomes.set(event.seq, "applied");
			expected += 1;
			continue;
		}
		if (event.seq < expected) {
			// Same seq delivered twice inside one batch.
			outcomes.set(event.seq, "duplicate");
			continue;
		}
		outcomes.set(event.seq, "gap");
	}
	if (run.length === 0) return { outcomes, applied: 0, lastSeq: cursor };

	const statements = run.flatMap((event) =>
		projectionStatements(
			db,
			event,
			appliedAt,
			event.seq === options.outputBodySearch?.seq
				? options.outputBodySearch.text
				: undefined,
		),
	);
	const outputIds = run
		.filter(({ kind }) => kind === "output")
		.map(({ id }) => id);
	if (outputIds.length)
		statements.unshift(
			lockWorkspaceOutputProjection(db, first.organizationId, outputIds),
		);
	const last = run[run.length - 1]!;
	statements.push(
		db
			.insert(workspaceFeedCursors)
			.values({
				workspaceId,
				organizationId: last.organizationId,
				lastSeq: last.seq,
				appliedAt,
				lastEventAt: last.at,
			})
			.onConflictDoUpdate({
				target: workspaceFeedCursors.workspaceId,
				setWhere: eq(workspaceFeedCursors.organizationId, first.organizationId),
				set: { lastSeq: last.seq, appliedAt, lastEventAt: last.at },
			}),
	);
	await db.batch(statements as [BatchStatement, ...BatchStatement[]]);
	announceCommittedSupervisorChange(last.organizationId, "activity");
	// Only file and run rows can be unread; see `workspace-unread.ts`.
	if (run.some(({ kind }) => kind === "output" || kind === "run"))
		announceUnreadChange(last.organizationId, { inWorkspaceId: workspaceId });
	// Burst saves share an activity entry, but open readers still need the latest revision.
	if (outputIds.length) {
		announceRevisionChange(last.organizationId);
		await announceOsWorkspaceChange(db, workspaceId, "files");
	}
	cursor = last.seq;
	return { outcomes, applied: run.length, lastSeq: cursor };
}

type BatchStatement = Parameters<DbQueryClient["batch"]>[0][number];

function projectionStatements(
	db: DbQueryClient,
	event: WorkspaceChangeEvent,
	appliedAt: string,
	bodySearchText?: string,
): BatchStatement[] {
	const summary = event.summary;
	const statements: BatchStatement[] = [];
	if (event.kind !== "output" || !summary.continuesBurst) {
		const id = `${event.workspaceId}:${event.seq}`;
		const title = clip(summary.title, TITLE_MAX);
		statements.push(
			db
				.insert(workspaceActivity)
				.values({
					id,
					organizationId: event.organizationId,
					workspaceId: event.workspaceId,
					seq: event.seq,
					kind: event.kind,
					entityId: event.id,
					revision: event.revision,
					actorKind: event.actor.kind,
					actorId: event.actor.id,
					changeRecordId: event.changeRecordId,
					title,
					summary: clip(summary.description, 500),
					occurredAt: event.at,
					appliedAt,
				})
				.onConflictDoNothing({ target: workspaceActivity.id }),
		);
		// A file saved in the workspace's own store is published by that store
		// and by the API: the same save, title and moment is one activity line.
		// A rename, move or archive is published by both too: the store's plain
		// record and the API's described one ("Archived …") are one line, the
		// described one, whichever arrives first.
		if (event.kind === "output") {
			const sameChange = sql`earlier.organization_id = ${event.organizationId} AND earlier.workspace_id = ${event.workspaceId} AND earlier.seq < ${event.seq} AND earlier.kind = 'output' AND earlier.entity_id = ${event.id} AND earlier.revision = ${event.revision} AND earlier.change_record_id = ${event.changeRecordId} AND earlier.occurred_at = ${event.at}`;
			const described = clip(summary.description, 500) !== null;
			const sameTitle = sql`earlier.title IS NOT DISTINCT FROM ${title}`;
			const sameSummary = sql`earlier.summary IS NOT DISTINCT FROM ${clip(summary.description, 500)}`;
			statements.push(
				db
					.delete(workspaceActivity)
					.where(
						and(
							eq(workspaceActivity.organizationId, event.organizationId),
							eq(workspaceActivity.workspaceId, event.workspaceId),
							eq(workspaceActivity.id, id),
							described
								? sql`EXISTS (SELECT 1 FROM workspace_activity AS earlier WHERE ${sameChange} AND ${sameTitle} AND ${sameSummary})`
								: sql`EXISTS (SELECT 1 FROM workspace_activity AS earlier WHERE ${sameChange} AND (${sameTitle} OR earlier.summary IS NOT NULL))`,
						),
					),
			);
			if (described)
				statements.push(
					db
						.delete(workspaceActivity)
						.where(
							sql`${workspaceActivity.organizationId} = ${event.organizationId} AND ${workspaceActivity.workspaceId} = ${event.workspaceId} AND ${workspaceActivity.seq} < ${event.seq} AND ${workspaceActivity.kind} = 'output' AND ${workspaceActivity.entityId} = ${event.id} AND ${workspaceActivity.revision} = ${event.revision} AND ${workspaceActivity.changeRecordId} = ${event.changeRecordId} AND ${workspaceActivity.occurredAt} = ${event.at} AND ${workspaceActivity.summary} IS NULL`,
						),
				);
		}
	}
	if (event.kind === "output")
		statements.push(...outputStatements(db, event, bodySearchText));
	return statements;
}

function outputStatements(
	db: DbQueryClient,
	event: WorkspaceChangeEvent,
	bodySearchText?: string,
): BatchStatement[] {
	const summary = event.summary;
	const createdBy = summary.createdBy ?? event.actor;
	const searchText = searchTextOf(summary);
	const rowId = `${event.id}:${event.revision}`;
	const notDeleted = notExists(
		db
			.select({ id: workspaceOutputDeletions.outputId })
			.from(workspaceOutputDeletions)
			.where(
				and(
					eq(workspaceOutputDeletions.organizationId, event.organizationId),
					eq(workspaceOutputDeletions.outputId, event.id),
				),
			),
	);
	// Publication can arrive out of revision order even though feed sequence is contiguous.
	const isCurrent = sql<number>`CASE WHEN EXISTS (SELECT 1 FROM workspace_output_index WHERE organization_id = ${event.organizationId} AND output_id = ${event.id} AND is_current = 1 AND revision > ${event.revision}) THEN 0 ELSE 1 END`;
	const indexedBody =
		bodySearchText === undefined
			? undefined
			: sql<
					string | null
				>`CASE WHEN (${isCurrent}) = 1 THEN ${bodySearchText} END`;
	const statements: BatchStatement[] = [
		// Only one row per output serves the library and search.
		db
			.update(workspaceOutputIndex)
			.set({ isCurrent: 0, bodySearchText: null })
			.where(
				and(
					eq(workspaceOutputIndex.organizationId, event.organizationId),
					eq(workspaceOutputIndex.outputId, event.id),
					sql`${workspaceOutputIndex.revision} <= ${event.revision}`,
					ne(workspaceOutputIndex.id, rowId),
					notDeleted,
				),
			),
		db
			.insert(workspaceOutputIndex)
			.select(
				db
					.select({
						id: sql<string>`${rowId}::text`.as("id"),
						organizationId: sql<string>`${event.organizationId}::text`.as(
							"organizationId",
						),
						workspaceId: sql<string>`${event.workspaceId}::text`.as(
							"workspaceId",
						),
						outputId: sql<string>`${event.id}::text`.as("outputId"),
						revision: sql<number>`${event.revision}::bigint`.as("revision"),
						revisionId: sql<string>`${event.changeRecordId}::text`.as(
							"revisionId",
						),
						isCurrent: isCurrent.as("isCurrent"),
						outputKind:
							sql<string>`${summary.outputKind ?? "document"}::text`.as(
								"outputKind",
							),
						title: sql<string>`${summary.title ?? ""}::text`.as("title"),
						status: sql<string>`${summary.status ?? "active"}::text`.as(
							"status",
						),
						searchText: sql<string>`${searchText ?? ""}::text`.as("searchText"),
						bodySearchText: (indexedBody ?? sql<null>`NULL`).as(
							"bodySearchText",
						),
						note: sql<string>`${summary.note ?? null}::text`.as("note"),
						outputCreatedByKind: sql<string>`${createdBy.kind}::text`.as(
							"outputCreatedByKind",
						),
						outputCreatedById: sql<string>`${createdBy.id}::text`.as(
							"outputCreatedById",
						),
						outputCreatedAt:
							sql<string>`${summary.createdAt ?? event.at}::text`.as(
								"outputCreatedAt",
							),
						revisionCreatedByKind: sql<string>`${event.actor.kind}::text`.as(
							"revisionCreatedByKind",
						),
						revisionCreatedById: sql<string>`${event.actor.id}::text`.as(
							"revisionCreatedById",
						),
						revisionCreatedAt: sql<string>`${event.at}::text`.as(
							"revisionCreatedAt",
						),
						skillRunId: sql<string>`${summary.skillRunId ?? null}::text`.as(
							"skillRunId",
						),
						skillId: sql<string>`${summary.skillId ?? null}::text`.as(
							"skillId",
						),
						accessEnvelope:
							sql<string>`${summary.accessEnvelope ?? null}::text`.as(
								"accessEnvelope",
							),
						contentSha256:
							sql<string>`${summary.contentSha256 ?? null}::text`.as(
								"contentSha256",
							),
						contentBytes: sql<
							number | null
						>`${summary.contentBytes ?? null}::bigint`.as("contentBytes"),
						bodyR2Key: sql<string>`${summary.bodyR2Key ?? null}::text`.as(
							"bodyR2Key",
						),
						updatedAt: sql<string>`${event.at}::text`.as("updatedAt"),
					})
					.from(sql<string>`(SELECT 1) AS output_event`)
					.where(notDeleted),
			)
			.onConflictDoUpdate({
				target: workspaceOutputIndex.id,
				// A move changes workspace inside one organization.
				setWhere: eq(workspaceOutputIndex.organizationId, event.organizationId),
				// A metadata-only event (rename, archive, move) names the current
				// revision row and carries only what changed; keep the rest.
				set: {
					workspaceId: event.workspaceId,
					revisionId: event.changeRecordId,
					isCurrent,
					title: summary.title ?? sql`${workspaceOutputIndex.title}`,
					status: summary.status ?? sql`${workspaceOutputIndex.status}`,
					outputKind:
						summary.outputKind ?? sql`${workspaceOutputIndex.outputKind}`,
					searchText: searchText ?? sql`${workspaceOutputIndex.searchText}`,
					...(indexedBody === undefined
						? {}
						: {
								bodySearchText:
									bodySearchText === ""
										? sql`case when (${isCurrent}) = 1 then coalesce(${workspaceOutputIndex.bodySearchText}, '') end`
										: indexedBody,
							}),
					note:
						summary.note === undefined
							? sql`${workspaceOutputIndex.note}`
							: summary.note,
					updatedAt: event.at,
				},
			}),
	];
	return statements;
}
