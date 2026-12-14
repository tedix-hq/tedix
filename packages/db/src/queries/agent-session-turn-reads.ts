import {
	and,
	asc,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNull,
	lt,
	lte,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { getLogStores } from "../client";
import { coreTable } from "../core-store/client";
import {
	anyIds,
	booleanValue,
	coreStore,
	insertionSequence,
	jsonRead,
} from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { chunkForBoundParams } from "../utils/batch";
import { mergeLogStoreRows } from "../utils/log-store";
import {
	AGENT_SESSION_EVENT_STATUS_VALUES,
	type AgentSessionEventKind,
	type AgentSessionEventRow,
	type AgentSessionEventStatus,
	agentSessionEvents as d1AgentSessionEvents,
	type AgentSessionRequestRow,
	type AgentSessionRequestStatus,
	agentSessionRequests as d1AgentSessionRequests,
} from "../schema/agent-session-requests";
import { archivedAgentSessionEvents } from "../schema/logs-db";
import {
	workAgentSessions as d1WorkAgentSessions,
	type WorkAgentSessionHarness,
} from "../schema/work-agent-sessions";
import { sessionAlias, unchanged } from "./agent-session-request-helpers";
import { WORK_ITEM_LINKED_SESSION_LIMIT } from "./work-agent-sessions";
import {
	type AgentSessionRequestOwner,
	hydrateAgentSessionEventBody,
} from "./agent-session-requests";

/** One of the caller's own rows, or undefined. */
export async function getAgentSessionRequest(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & { id: string },
): Promise<AgentSessionRequestRow | undefined> {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	const [row] = await db
		.select()
		.from(agentSessionRequests)
		.where(
			and(
				eq(agentSessionRequests.organizationId, params.organizationId),
				eq(agentSessionRequests.userId, params.userId),
				eq(agentSessionRequests.id, params.id),
			),
		)
		.limit(1);
	return row;
}

export interface AgentSessionRequestUpdate {
	text?: string;
	id: string;
	status: AgentSessionRequestStatus;
	evidence: string | null;
	turnsUnaddressed?: number;
	laneRunning?: boolean;
	lastReflectedAt?: string;
}

export async function getPreviousAgentSessionTurn(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & {
		harness: WorkAgentSessionHarness;
		sessionKey: string;
		before: string;
		kind?: AgentSessionEventKind;
	},
): Promise<string | null> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const [row] = await db
		.select({
			body: agentSessionEvents.body,
			bodyR2Key: agentSessionEvents.bodyR2Key,
		})
		.from(agentSessionEvents)
		.where(
			and(
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, params.kind ?? "turn"),
				lt(agentSessionEvents.sourceAt, params.before),
			),
		)
		.orderBy(
			desc(agentSessionEvents.sourceAt),
			desc(agentSessionEvents.sourceKey),
		)
		.limit(1);
	return row ? (await hydrateAgentSessionEventBody(row, params)).body : null;
}

/** Bounded prior responses for closure recovery; never reads ahead in a backfill. */
export async function listRecentAgentSessionTurns(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & {
		harness: WorkAgentSessionHarness;
		sessionKey: string;
		before: string;
	},
): Promise<
	Array<{
		id: string;
		body: string;
		activity: string | null;
		sourceAt: string;
		lessonReflection?: AgentSessionEventRow["lessonReflection"];
	}>
> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const rows = await db
		.select({
			id: agentSessionEvents.id,
			body: agentSessionEvents.body,
			bodyR2Key: agentSessionEvents.bodyR2Key,
			activity: agentSessionEvents.activity,
			sourceAt: agentSessionEvents.sourceAt,
			lessonReflection: agentSessionEvents.lessonReflection,
			status: agentSessionEvents.status,
		})
		.from(agentSessionEvents)
		.where(
			and(
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
				lt(agentSessionEvents.sourceAt, params.before),
			),
		)
		.orderBy(
			desc(agentSessionEvents.sourceAt),
			desc(agentSessionEvents.sourceKey),
		)
		.limit(3);
	return Promise.all(
		rows.reverse().map(async (row) => {
			const body = await hydrateAgentSessionEventBody(row, params);
			return {
				id: row.id,
				sourceAt: row.sourceAt,
				body: body.body,
				activity: body.activity,
				...(row.status === "processed" && body.lessonReflection
					? { lessonReflection: body.lessonReflection }
					: {}),
			};
		}),
	);
}

/**
 * Recover each row's original scope without borrowing a later prompt's goals.
 *
 * The prompt is the session's newest one at or before the request, the highest
 * `source_key` breaking a tie. Asked in one statement ("newest first by time
 * and key"), SQLite walked the owner's events of every session backwards from
 * the request and sorted them: 74k rows per call on 9 Nov 2026. The time is
 * found first, once per event status, because the per-session index
 * (`idx_agent_session_events_session_order`) holds the status before the
 * time; each seek stops at the first prompt it meets. The body is then read at
 * exactly that time. The index is named because, left to choose, SQLite takes
 * an owner-wide index on an unanalysed database.
 */
export async function getAgentSessionRequestPrompts(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & { ids: readonly string[] },
): Promise<Array<{ id: string; message: string | null }>> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	const result: Array<{ id: string; message: string | null }> = [];
	const earlier = sessionAlias(
		db,
		agentSessionEvents,
		"request_prompt_time_event",
	);
	const newestPromptAt = (status: AgentSessionEventStatus) =>
		sql`coalesce((${db
			.select({ sourceAt: sql<string>`${earlier.sourceAt}` })
			.from(
				coreStore(db) === "postgres"
					? earlier
					: sql`${agentSessionEvents} "request_prompt_time_event" INDEXED BY idx_agent_session_events_session_order`,
			)
			.where(
				and(
					eq(earlier.organizationId, agentSessionRequests.organizationId),
					eq(earlier.userId, agentSessionRequests.userId),
					eq(earlier.harness, agentSessionRequests.harness),
					eq(earlier.sessionKey, agentSessionRequests.sessionKey),
					eq(earlier.status, status),
					eq(earlier.kind, "prompt"),
					sql`${earlier.sourceAt} <= ${agentSessionRequests.sourceAt}`,
				),
			)
			.orderBy(desc(earlier.sourceAt))
			.limit(1)}), '')`;
	for (const ids of chunkForBoundParams(
		[...new Set(params.ids)],
		coreStore(db) === "postgres" ? Math.max(1, params.ids.length) : 50,
	)) {
		result.push(
			...(await db
				.select({
					id: sql<string>`${agentSessionRequests.id}`.as("request_id"),
					message: sql<string | null>`(${db
						.select({
							body:
								coreStore(db) === "postgres"
									? sql<string>`json_build_object('body', ${agentSessionEvents.body}, 'bodyR2Key', ${agentSessionEvents.bodyR2Key})::text`
									: sql<string>`json_object('body', ${agentSessionEvents.body}, 'bodyR2Key', ${agentSessionEvents.bodyR2Key})`,
						})
						.from(
							coreStore(db) === "postgres"
								? agentSessionEvents
								: sql`${agentSessionEvents} INDEXED BY idx_agent_session_events_session_order`,
						)
						.where(
							and(
								eq(
									agentSessionEvents.organizationId,
									agentSessionRequests.organizationId,
								),
								eq(agentSessionEvents.userId, agentSessionRequests.userId),
								eq(agentSessionEvents.harness, agentSessionRequests.harness),
								eq(
									agentSessionEvents.sessionKey,
									agentSessionRequests.sessionKey,
								),
								inArray(agentSessionEvents.status, [
									...AGENT_SESSION_EVENT_STATUS_VALUES,
								]),
								eq(agentSessionEvents.kind, "prompt"),
								// An empty string matches no event: `source_at` is never empty.
								sql`${agentSessionEvents.sourceAt} = ${coreStore(db) === "postgres" ? sql`greatest` : sql`max`}(${sql.join(
									AGENT_SESSION_EVENT_STATUS_VALUES.map(newestPromptAt),
									sql`, `,
								)})`,
							),
						)
						.orderBy(desc(agentSessionEvents.sourceKey))
						.limit(1)})`.as("message"),
				})
				// By id: with enough ids SQLite otherwise reads every request of
				// the owner through an owner index.
				.from(
					coreStore(db) === "postgres"
						? agentSessionRequests
						: sql`${agentSessionRequests} INDEXED BY sqlite_autoindex_agent_session_requests_1`,
				)
				.where(
					and(
						eq(agentSessionRequests.organizationId, params.organizationId),
						eq(agentSessionRequests.userId, params.userId),
						coreStore(db) === "postgres"
							? anyIds(db, agentSessionRequests.id, ids)
							: inArray(agentSessionRequests.id, ids),
					),
				)),
		);
	}
	return Promise.all(
		result.map(async (row) => {
			if (row.message === null) return row;
			const payload = JSON.parse(row.message) as {
				body: string;
				bodyR2Key: string | null;
			};
			return {
				id: row.id,
				message: (await hydrateAgentSessionEventBody(payload, params)).body,
			};
		}),
	);
}

/**
 * Apply status changes to the caller's own rows in one batch. A row whose
 * status changes gets a fresh `status_changed_at`. The counter resets unless
 * explicitly supplied; evidence and lane state persist unless updated.
 */
export async function updateAgentSessionRequests(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & {
		updates: readonly AgentSessionRequestUpdate[];
		now: string;
	},
): Promise<void> {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	if (!params.updates.length) return;
	const statements = params.updates.map((update) =>
		db
			.update(agentSessionRequests)
			.set({
				...(update.text !== undefined ? { text: update.text } : {}),
				statusChangedAt: sql`CASE WHEN ${agentSessionRequests.status} = ${update.status} THEN ${agentSessionRequests.statusChangedAt} ELSE ${params.now} END`,
				status: update.status,
				evidence: update.evidence
					? update.evidence
					: sql`${agentSessionRequests.evidence}`,
				turnsUnaddressed: update.turnsUnaddressed ?? 0,
				laneRunning:
					update.laneRunning ??
					(update.status === "done" || update.status === "cancelled"
						? false
						: sql`${agentSessionRequests.laneRunning}`),
				lastReflectedAt:
					update.lastReflectedAt ??
					sql`${agentSessionRequests.lastReflectedAt}`,
				updatedAt: params.now,
			})
			.where(
				and(
					eq(agentSessionRequests.organizationId, params.organizationId),
					eq(agentSessionRequests.userId, params.userId),
					eq(agentSessionRequests.id, update.id),
					sql`NOT EXISTS (SELECT 1 FROM work_interactions i WHERE i.org_id=${agentSessionRequests.organizationId} AND i.target_type='user' AND i.target_id=${agentSessionRequests.userId} AND i.status='open' AND (${jsonRead(db, sql`i.metadata`, ["laneHandoff", "requestId"])}=${agentSessionRequests.id} OR ${agentSessionRequests.evidence}='/work/interactions/' || i.id))`,
				),
			),
	);
	const [first, ...rest] = statements;
	await db.batch([first!, ...rest]);
}

function timelineFields(
	events: typeof d1AgentSessionEvents | typeof archivedAgentSessionEvents,
) {
	return {
		id: events.id,
		harness: events.harness,
		sessionKey: events.sessionKey,
		repository: events.repository,
		kind: events.kind,
		sourceAt: events.sourceAt,
		body: events.body,
		bodyR2Key: events.bodyR2Key,
		activity: events.activity,
	};
}

export class AgentSessionArchiveScopeError extends Error {
	constructor(readonly reason: "missing" | "not_ended") {
		super(
			reason === "missing"
				? "The reported session was not found"
				: "An ended session is required for this archive scope",
		);
	}
}

/** Copy one verified page of an ended session. The source rows stay in core. */
export async function copyCompletedAgentSessionEvents(
	core: DbQueryClient,
	logs: DbQueryClient,
	scope: Pick<AgentSessionRequestOwner, "organizationId" | "userId"> & {
		harness: WorkAgentSessionHarness;
		sessionKey: string;
		before: string;
		afterSequence?: number;
	},
) {
	const sessions = coreTable(core, d1WorkAgentSessions);
	const [session] = await core
		.select({ state: sessions.state })
		.from(sessions)
		.where(
			and(
				eq(sessions.organizationId, scope.organizationId),
				eq(sessions.userId, scope.userId),
				eq(sessions.harness, scope.harness),
				eq(sessions.sessionKey, scope.sessionKey),
			),
		)
		.limit(1);
	if (!session) throw new AgentSessionArchiveScopeError("missing");
	if (session.state !== "ended")
		throw new AgentSessionArchiveScopeError("not_ended");

	const events = coreTable(core, d1AgentSessionEvents);
	const sequence = insertionSequence(core, events);
	const rows = await core
		.select({
			...timelineFields(events),
			organizationId: events.organizationId,
			userId: events.userId,
			sequence,
		})
		.from(events)
		.where(
			and(
				eq(events.organizationId, scope.organizationId),
				eq(events.userId, scope.userId),
				eq(events.harness, scope.harness),
				eq(events.sessionKey, scope.sessionKey),
				eq(events.status, "processed"),
				lt(events.processedAt, scope.before),
				lt(events.sourceAt, scope.before),
				gt(sequence, scope.afterSequence ?? 0),
			),
		)
		.orderBy(asc(sequence))
		.limit(101);
	const page = rows.slice(0, 100);
	const archive = archivedAgentSessionEvents;
	for (const batch of chunkForBoundParams(page, 8)) {
		await logs.insert(archive).values(batch).onConflictDoNothing();
		const copied = await logs
			.select({
				...timelineFields(archive),
				organizationId: archive.organizationId,
				userId: archive.userId,
				sequence: archive.sequence,
			})
			.from(archive)
			.where(
				and(
					eq(archive.organizationId, scope.organizationId),
					eq(archive.userId, scope.userId),
					eq(archive.harness, scope.harness),
					eq(archive.sessionKey, scope.sessionKey),
					inArray(
						archive.id,
						batch.map(({ id }) => id),
					),
				),
			)
			.orderBy(asc(archive.sequence));
		if (JSON.stringify(copied) !== JSON.stringify(batch))
			throw new Error("Archived session events differ from the core page");
	}
	return {
		verifiedRows: page.length,
		nextAfterSequence: rows.length > page.length ? page.at(-1)!.sequence : null,
	};
}

/**
 * Whose events an activity read covers: one ledger owner, or an explicit list
 * of sessions (a Work-scoped read). An empty list matches nothing.
 */
export type AgentSessionActivityScope =
	| AgentSessionRequestOwner
	| (Omit<AgentSessionRequestOwner, "userId"> & {
			sessions: Array<{
				userId: string;
				harness: WorkAgentSessionHarness;
				sessionKey: string;
			}>;
	  });

/** Three bound parameters per session keep each activity read under D1's 100. */
function assertSessionScopeBound(sessions: readonly unknown[]) {
	if (sessions.length > WORK_ITEM_LINKED_SESSION_LIMIT)
		throw new Error(
			`A session-scoped activity read covers at most ${WORK_ITEM_LINKED_SESSION_LIMIT} sessions`,
		);
}

function activityScopeWhere(
	events: typeof d1AgentSessionEvents | typeof archivedAgentSessionEvents,
	scope: AgentSessionActivityScope,
) {
	if (!("sessions" in scope))
		return and(
			eq(events.organizationId, scope.organizationId),
			eq(events.userId, scope.userId),
		);
	if (!scope.sessions.length) return sql`1 = 0`;
	assertSessionScopeBound(scope.sessions);
	return and(
		eq(events.organizationId, scope.organizationId),
		or(
			...scope.sessions.map((session) =>
				and(
					eq(events.userId, session.userId),
					eq(events.harness, session.harness),
					eq(events.sessionKey, session.sessionKey),
				),
			),
		),
	);
}

/** Bounded newest-first activity for one ledger owner or listed sessions. */
export async function listAgentSessionActivity(
	db: DbQueryClient,
	input: AgentSessionActivityScope & {
		since: string;
		until: string;
		snapshotId: number;
		cursor?: { sourceAt: string; id: string; snapshotId: number };
		limit?: number;
	},
) {
	const limit = Math.min(100, Math.max(1, input.limit ?? 50));
	const read = (
		store: DbQueryClient,
		events: typeof d1AgentSessionEvents | typeof archivedAgentSessionEvents,
		sequence: SQLWrapper,
	) =>
		store
			.select({ ...timelineFields(events), userId: events.userId })
			.from(events)
			.where(
				and(
					activityScopeWhere(events, input),
					gt(events.sourceAt, input.since),
					lte(events.sourceAt, input.until),
					lte(sequence, input.snapshotId),
					input.cursor
						? or(
								lt(events.sourceAt, input.cursor.sourceAt),
								and(
									eq(events.sourceAt, input.cursor.sourceAt),
									lt(events.id, input.cursor.id),
								),
							)
						: undefined,
				),
			)
			.orderBy(desc(events.sourceAt), desc(events.id))
			.limit(limit + 1);
	const events = coreTable(db, d1AgentSessionEvents);
	const archive = archivedAgentSessionEvents;
	const partitions = getLogStores(db)?.partitions ?? [];
	const [main, ...archived] = await Promise.all([
		read(db, events, insertionSequence(db, events)),
		...partitions.map(({ db: logs }) => read(logs, archive, archive.sequence)),
	]);
	const data = archived.length
		? mergeLogStoreRows([main, ...archived], {
				// Canonical UTC timestamps and UUIDs use the same order as SQLite.
				compare: (a, b) => {
					if (a.sourceAt !== b.sourceAt)
						return a.sourceAt > b.sourceAt ? -1 : 1;
					if (a.id === b.id) return 0;
					return a.id > b.id ? -1 : 1;
				},
				limit: limit + 1,
			})
		: main;
	const hasMore = data.length > limit;
	const rows = hasMore ? data.slice(0, limit) : data;
	const last = rows.at(-1);
	return {
		data: await Promise.all(
			rows.map(({ userId, ...row }) =>
				hydrateAgentSessionEventBody(row, { ...input, userId }),
			),
		),
		nextCursor:
			hasMore && last
				? {
						sourceAt: last.sourceAt,
						id: last.id,
						snapshotId: input.snapshotId,
					}
				: null,
	};
}

/** UTC event and activity-digest counts for one scope across the full range. */
export async function listAgentSessionActivityCoverage(
	db: DbQueryClient,
	input: AgentSessionActivityScope & {
		since: string;
		until: string;
		snapshotId: number;
	},
) {
	const events = coreTable(db, d1AgentSessionEvents);
	const sourceDay = sql<string>`substr(${events.sourceAt}, 1, 10)`;
	return db
		.select({
			date: sourceDay.as("source_day"),
			eventCount: sql<number>`count(*)`.mapWith(Number).as("event_count"),
			activityDigestCount:
				sql<number>`sum(case when ${events.activity} is not null or ${events.hasActivity} = ${booleanValue(db, true)} then 1 else 0 end)`
					.mapWith(Number)
					.as("activity_digest_count"),
		})
		.from(events)
		.where(
			and(
				activityScopeWhere(events, input),
				gt(events.sourceAt, input.since),
				lte(events.sourceAt, input.until),
				lte(insertionSequence(db, events), input.snapshotId),
			),
		)
		.groupBy(sourceDay)
		.orderBy(asc(sourceDay));
}

/** Highest database insertion id currently visible to one scope. */
export async function getAgentSessionActivitySnapshot(
	db: DbQueryClient,
	scope: AgentSessionActivityScope,
) {
	const events = coreTable(db, d1AgentSessionEvents);
	// A watermark over the listed sessions' owners is still exact for them, and
	// each owner's max comes from an index, not an organization scan.
	let where = activityScopeWhere(events, scope);
	if ("sessions" in scope && scope.sessions.length) {
		assertSessionScopeBound(scope.sessions);
		const userIds = [...new Set(scope.sessions.map(({ userId }) => userId))];
		where = and(
			eq(events.organizationId, scope.organizationId),
			// bound-params: at most WORK_ITEM_LINKED_SESSION_LIMIT (25), checked above.
			inArray(events.userId, userIds),
		);
	}
	const [row] = await db
		.select({
			snapshotId:
				sql<number>`coalesce(max(${insertionSequence(db, events)}), 0)`.mapWith(
					Number,
				),
		})
		.from(events)
		.where(where);
	return row?.snapshotId ?? 0;
}

/** Archive old reflections, then backfill recent inline bodies; active/failed events stay untouched. */
export async function listAgentSessionBodiesForRetention(
	db: DbQueryClient,
	before: string,
	limit = 100,
) {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const pageSize = Math.min(100, Math.max(1, limit));
	const old = await db
		.select()
		.from(agentSessionEvents)
		.where(
			and(
				eq(agentSessionEvents.status, "processed"),
				isNull(agentSessionEvents.bodyArchivedAt),
				lt(agentSessionEvents.processedAt, before),
			),
		)
		.orderBy(agentSessionEvents.processedAt, agentSessionEvents.id)
		.limit(pageSize);
	if (old.length === pageSize) return old;
	const recent = await db
		.select()
		.from(agentSessionEvents)
		.where(
			and(
				eq(agentSessionEvents.status, "processed"),
				isNull(agentSessionEvents.bodyArchivedAt),
				isNull(agentSessionEvents.bodyR2Key),
				gte(agentSessionEvents.processedAt, before),
			),
		)
		.orderBy(agentSessionEvents.processedAt, agentSessionEvents.id)
		.limit(pageSize - old.length);
	return [...old, ...recent];
}

/** Publish the uploaded snapshot only if no processor/replay changed it meanwhile. */
export async function archiveAgentSessionEventBody(
	db: DbQueryClient,
	row: AgentSessionEventRow,
	key: string,
	now: string,
	archiveReflections = true,
) {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const rows = await db
		.update(agentSessionEvents)
		.set({
			bodyR2Key: key,
			body: "",
			activity: null,
			lessonReflection: archiveReflections ? null : row.lessonReflection,
			hasActivity: row.hasActivity || Boolean(row.activity),
			bodyArchivedAt: archiveReflections ? now : null,
		})
		.where(
			and(
				eq(agentSessionEvents.id, row.id),
				eq(agentSessionEvents.organizationId, row.organizationId),
				eq(agentSessionEvents.userId, row.userId),
				eq(agentSessionEvents.status, "processed"),
				isNull(agentSessionEvents.bodyArchivedAt),
				unchanged(db, agentSessionEvents.processedAt, row.processedAt),
				unchanged(db, agentSessionEvents.bodyR2Key, row.bodyR2Key),
				unchanged(
					db,
					agentSessionEvents.lessonReflection,
					row.lessonReflection,
				),
			),
		)
		.returning({ id: agentSessionEvents.id });
	return rows.length === 1;
}
