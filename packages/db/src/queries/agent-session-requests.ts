/**
 * Request ledger persistence for local agent sessions.
 *
 * Every read and write is scoped to one organization and one user: a row is
 * visible only to the person whose message it came from.
 */

import {
	and,
	asc,
	desc,
	eq,
	exists,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	lte,
	notExists,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { getLogStores } from "../client";
import { coreTable } from "../core-store/client";
import {
	anyIds,
	booleanValue,
	coreStore,
	insertionSequence,
	jsonRead,
	jsonWrite,
	jsonParameter,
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
	type AgentSessionRequestKind,
	type AgentSessionRequestRow,
	type AgentSessionRequestStatus,
	agentSessionRequests as d1AgentSessionRequests,
} from "../schema/agent-session-requests";
import { archivedAgentSessionEvents } from "../schema/logs-db";
import {
	workAgentSessions as d1WorkAgentSessions,
	type WorkAgentSessionHarness,
} from "../schema/work-agent-sessions";

/** Hard ceiling on rows one read returns. */
export const AGENT_SESSION_REQUEST_LIST_LIMIT = 200;
/** Statuses that still need the agent or the person. */
export const AGENT_SESSION_REQUEST_ACTIVE_STATUSES = [
	"open",
	"in_progress",
	"waiting_on_user",
	"dropped_risk",
] as const satisfies readonly AgentSessionRequestStatus[];
/** Rows per multi-row INSERT, under D1's 100 bound parameters. */
const ROWS_PER_INSERT = 5;
function sessionAlias<T extends Parameters<typeof sqliteAlias>[0]>(
	db: object,
	table: T,
	name: string,
): T {
	return (
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)(table, name)
			: sqliteAlias(table, name)
	) as T;
}
function unchanged(db: object, column: SQLWrapper, value: unknown) {
	const bound =
		value !== null && typeof value === "object"
			? jsonParameter(db, value)
			: value;
	return coreStore(db) === "postgres"
		? sql`${column} IS NOT DISTINCT FROM ${bound}`
		: sql`${column} IS ${value !== null && typeof value === "object" ? JSON.stringify(value) : value}`;
}

export type AgentSessionEventBody = Pick<
	AgentSessionEventRow,
	"body" | "activity" | "lessonReflection"
>;

/** Application-owned private object storage; D1 retains ordering and ownership. */
export interface AgentSessionEventBodyStore {
	read(
		owner: { organizationId: string; userId: string },
		key: string,
	): Promise<AgentSessionEventBody>;
	write(
		owner: { organizationId: string; userId: string },
		body: AgentSessionEventBody,
	): Promise<string>;
}

export async function hydrateAgentSessionEventBody<
	T extends {
		body: string;
		activity?: string | null;
		lessonReflection?: AgentSessionEventRow["lessonReflection"];
		bodyR2Key: string | null;
	},
>(row: T, owner: AgentSessionRequestOwner): Promise<T> {
	if (!row.bodyR2Key) return row;
	if (!owner.eventBodies)
		throw new Error("Session event body store unavailable");
	const body = await owner.eventBodies.read(owner, row.bodyR2Key);
	return {
		...row,
		...body,
		lessonReflection:
			body.lessonReflection || row.lessonReflection
				? { ...body.lessonReflection, ...row.lessonReflection }
				: null,
	};
}

export interface AgentSessionRequestOwner {
	eventBodies?: AgentSessionEventBodyStore;
	organizationId: string;
	userId: string;
}

export interface RecordAgentSessionRequestsParams extends AgentSessionRequestOwner {
	harness: WorkAgentSessionHarness;
	sessionKey: string;
	repository: string | null;
	sourceAt: string;
	/** Stable per message; each request appends its index. */
	sourceKey: string;
	requests: ReadonlyArray<{
		kind: AgentSessionRequestKind;
		text: string;
		evidence?: string;
	}>;
	now: string;
}

/**
 * Record requests as open rows and agent asks as waiting on the user. A repeated message (same source
 * key) records nothing new. Returns the rows that were inserted.
 */
export async function recordAgentSessionRequests(
	db: DbQueryClient,
	params: RecordAgentSessionRequestsParams,
): Promise<AgentSessionRequestRow[]> {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	const rows = params.requests.map((request, index) => ({
		id: crypto.randomUUID(),
		organizationId: params.organizationId,
		userId: params.userId,
		harness: params.harness,
		sessionKey: params.sessionKey,
		repository: params.repository,
		kind: request.kind,
		text: request.text,
		status:
			request.kind === "ask" ? ("waiting_on_user" as const) : ("open" as const),
		evidence: request.evidence ?? null,
		turnsUnaddressed: 0,
		laneRunning: request.kind === "open_loop",
		sourceAt: params.sourceAt,
		sourceKey: `${params.sourceKey}:${index}`,
		statusChangedAt: params.now,
		createdAt: new Date(params.now).toISOString(),
		updatedAt: params.now,
	}));
	const inserted: AgentSessionRequestRow[] = [];
	// 17 bound parameters per row: five rows stay under D1's 100.
	for (const chunk of chunkForBoundParams(
		rows,
		coreStore(db) === "postgres" ? Math.max(1, rows.length) : ROWS_PER_INSERT,
	))
		inserted.push(
			...(await db
				.insert(agentSessionRequests)
				.values(chunk)
				.onConflictDoNothing({
					target: [
						agentSessionRequests.organizationId,
						agentSessionRequests.userId,
						agentSessionRequests.sourceKey,
					],
				})
				.returning()),
		);
	return inserted;
}

export interface ListAgentSessionRequestsParams extends AgentSessionRequestOwner {
	statuses?: readonly AgentSessionRequestStatus[];
	/** Only this session's rows (both fields required together). */
	harness?: WorkAgentSessionHarness;
	sessionKey?: string;
	limit?: number;
	changedSince?: string;
	/** Newest message first, so a bounded read keeps the latest rows. */
	newestFirst?: boolean;
}

/** The caller's own rows, oldest message first, bounded. */
export async function listAgentSessionRequests(
	db: DbQueryClient,
	params: ListAgentSessionRequestsParams,
): Promise<AgentSessionRequestRow[]> {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	return db
		.select()
		.from(agentSessionRequests)
		.where(
			and(
				eq(agentSessionRequests.organizationId, params.organizationId),
				eq(agentSessionRequests.userId, params.userId),
				params.changedSince
					? gte(agentSessionRequests.statusChangedAt, params.changedSince)
					: undefined,
				params.statuses?.length
					? // bound-params: at most the six ledger statuses
						inArray(agentSessionRequests.status, [...params.statuses])
					: undefined,
				params.harness && params.sessionKey
					? and(
							eq(agentSessionRequests.harness, params.harness),
							eq(agentSessionRequests.sessionKey, params.sessionKey),
						)
					: undefined,
			),
		)
		.orderBy(
			(params.newestFirst ? desc : asc)(agentSessionRequests.sourceAt),
			(params.newestFirst ? desc : asc)(agentSessionRequests.sourceKey),
		)
		.limit(
			Math.min(
				params.limit ?? AGENT_SESSION_REQUEST_LIST_LIMIT,
				AGENT_SESSION_REQUEST_LIST_LIMIT,
			),
		);
}

/** Current project of each listed row the caller owns, read by primary key. */
export async function listAgentSessionRequestProjects(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & { ids: readonly string[] },
): Promise<{ id: string; projectId: string | null }[]> {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	const rows: { id: string; projectId: string | null }[] = [];
	for (const ids of chunkForBoundParams(
		[...new Set(params.ids)],
		coreStore(db) === "postgres" ? Math.max(1, params.ids.length) : 90,
	)) {
		rows.push(
			...(await db
				.select({
					id: agentSessionRequests.id,
					projectId: agentSessionRequests.projectId,
				})
				.from(agentSessionRequests)
				.where(
					and(
						coreStore(db) === "postgres"
							? anyIds(db, agentSessionRequests.id, ids)
							: inArray(agentSessionRequests.id, ids),
						eq(agentSessionRequests.organizationId, params.organizationId),
						eq(agentSessionRequests.userId, params.userId),
					),
				)),
		);
	}
	return rows;
}

/** Most events one upload may carry. */
export const AGENT_SESSION_EVENT_BATCH_LIMIT = 20;
/** A processing lease older than this may be taken over. */
const EVENT_LEASE_MS = 2 * 60_000;
/** Attempts before an event is left as failed. */
export const AGENT_SESSION_EVENT_MAX_ATTEMPTS = 3;
/** A failed event rests this long before the schedule retries it. */
const FAILED_EVENT_RETRY_REST_MS = 60 * 60_000;
/** The schedule stops retrying a failed event this long after it happened. */
const FAILED_EVENT_RETRY_WINDOW_MS = 3 * 24 * 60 * 60_000;

export interface RecordAgentSessionEventsParams extends AgentSessionRequestOwner {
	events: ReadonlyArray<{
		harness: WorkAgentSessionHarness;
		sessionKey: string;
		repository: string | null;
		kind: AgentSessionEventKind;
		body: string;
		activity: string | null;
		sourceAt: string;
		sourceKey: string;
	}>;
	now: string;
}

/** Store uploaded events as pending; a re-upload is ignored. Returns inserts. */
export async function recordAgentSessionEvents(
	db: DbQueryClient,
	params: RecordAgentSessionEventsParams,
): Promise<number> {
	const events = coreTable(db, d1AgentSessionEvents);
	const rows = await Promise.all(
		params.events.map(async (event) => ({
			id: crypto.randomUUID(),
			organizationId: params.organizationId,
			userId: params.userId,
			...event,
			...(params.eventBodies
				? {
						bodyR2Key: await params.eventBodies.write(params, {
							body: event.body,
							activity: event.activity,
							lessonReflection: null,
						}),
						body: "",
						activity: null,
					}
				: {}),
			hasActivity: Boolean(event.activity),
			sourceAt: new Date(event.sourceAt).toISOString(),
			status: "pending" as const,
			attempts: 0,
			createdAt: new Date(params.now).toISOString(),
		})),
	);
	let inserted = 0;
	// At most 19 bound parameters per row: five rows stay under D1's 100.
	for (const chunk of chunkForBoundParams(
		rows,
		coreStore(db) === "postgres" ? Math.max(1, rows.length) : ROWS_PER_INSERT,
	)) {
		const result = await db
			.insert(events)
			.values(chunk)
			.onConflictDoNothing({
				target: [events.organizationId, events.userId, events.sourceKey],
			})
			.returning({ id: events.id });
		inserted += result.length;
	}
	return inserted;
}

interface AgentSessionLessonReflectionParams extends AgentSessionRequestOwner {
	harness: WorkAgentSessionHarness;
	sessionKey: string;
	id: string;
	inputKey: string;
}

type AgentSessionInferencePhase = "status" | "intake";

/** Receipt writes are serialized by the processor; CAS also protects replay/retention races. */
async function storeAgentSessionReflection(
	db: DbQueryClient,
	params: AgentSessionLessonReflectionParams,
	patch: Partial<NonNullable<AgentSessionEventRow["lessonReflection"]>>,
): Promise<void> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const scope = and(
		eq(agentSessionEvents.id, params.id),
		eq(agentSessionEvents.organizationId, params.organizationId),
		eq(agentSessionEvents.userId, params.userId),
		eq(agentSessionEvents.harness, params.harness),
		eq(agentSessionEvents.sessionKey, params.sessionKey),
		eq(agentSessionEvents.kind, "turn"),
	);
	const [row] = await db
		.select()
		.from(agentSessionEvents)
		.where(scope)
		.limit(1);
	if (!row) return;
	const body = await hydrateAgentSessionEventBody(row, params);
	const key = await params.eventBodies!.write(params, {
		body: body.body,
		activity: body.activity,
		lessonReflection: {
			inputKey: "",
			response: "",
			...body.lessonReflection,
			...patch,
		},
	});
	const saved = await db
		.update(agentSessionEvents)
		.set({
			bodyR2Key: key,
			body: "",
			activity: null,
			lessonReflection: null,
			hasActivity: row.hasActivity || Boolean(body.activity),
			bodyArchivedAt: null,
		})
		.where(
			and(
				scope,
				unchanged(db, agentSessionEvents.bodyR2Key, row.bodyR2Key),
				unchanged(
					db,
					agentSessionEvents.lessonReflection,
					row.lessonReflection,
				),
			),
		)
		.returning({ id: agentSessionEvents.id });
	if (!saved.length)
		throw new Error("Session reflection changed during body write");
}

export async function hasAgentSessionLessonCoverage(
	db: DbQueryClient,
	params: Omit<AgentSessionLessonReflectionParams, "id"> & { ids: string[] },
): Promise<boolean> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	if (!params.ids.length) return false;
	const rows = await db
		.select()
		.from(agentSessionEvents)
		.where(
			and(
				// bound-params: the reflection window contributes at most three IDs.
				inArray(agentSessionEvents.id, params.ids.slice(0, 3)),
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
			),
		)
		.limit(3);
	return (
		await Promise.all(
			rows.map((row) => hydrateAgentSessionEventBody(row, params)),
		)
	).some((row) => row.lessonReflection?.coverageInputKey === params.inputKey);
}

export async function recordAgentSessionLessonCoverage(
	db: DbQueryClient,
	params: AgentSessionLessonReflectionParams,
): Promise<void> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	if (params.eventBodies)
		return storeAgentSessionReflection(db, params, {
			coverageInputKey: params.inputKey,
		});
	await db
		.update(agentSessionEvents)
		.set({
			lessonReflection: jsonWrite(
				db,
				agentSessionEvents.lessonReflection,
				["coverageInputKey"],
				params.inputKey,
			),
		})
		.where(
			and(
				eq(agentSessionEvents.id, params.id),
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
			),
		);
}

export async function getAgentSessionLessonReflection(
	db: DbQueryClient,
	params: AgentSessionLessonReflectionParams,
): Promise<string | null> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const [stored] = await db
		.select()
		.from(agentSessionEvents)
		.where(
			and(
				eq(agentSessionEvents.id, params.id),
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
			),
		)
		.limit(1);
	const row = stored
		? await hydrateAgentSessionEventBody(stored, params)
		: undefined;
	return row?.lessonReflection?.inputKey === params.inputKey
		? row.lessonReflection.response
		: null;
}

export async function recordAgentSessionLessonReflection(
	db: DbQueryClient,
	params: AgentSessionLessonReflectionParams & { response: string },
): Promise<void> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	if (params.eventBodies)
		return storeAgentSessionReflection(db, params, {
			inputKey: params.inputKey,
			response: params.response,
		});
	await db
		.update(agentSessionEvents)
		.set({
			lessonReflection: jsonWrite(
				db,
				jsonWrite(
					db,
					agentSessionEvents.lessonReflection,
					["inputKey"],
					params.inputKey,
				),
				["response"],
				params.response,
			),
		})
		.where(
			and(
				eq(agentSessionEvents.id, params.id),
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
			),
		);
}

export async function getAgentSessionInferenceReflection(
	db: DbQueryClient,
	params: AgentSessionLessonReflectionParams & {
		phase: AgentSessionInferencePhase;
	},
): Promise<string | null> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const [stored] = await db
		.select()
		.from(agentSessionEvents)
		.where(
			and(
				eq(agentSessionEvents.id, params.id),
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
			),
		)
		.limit(1);
	const row = stored
		? await hydrateAgentSessionEventBody(stored, params)
		: undefined;
	const reflection = row?.lessonReflection?.[params.phase];
	return reflection?.inputKey === params.inputKey ? reflection.response : null;
}

export async function recordAgentSessionInferenceReflection(
	db: DbQueryClient,
	params: AgentSessionLessonReflectionParams & {
		phase: AgentSessionInferencePhase;
		response: string;
	},
): Promise<void> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	if (params.eventBodies)
		return storeAgentSessionReflection(db, params, {
			[params.phase]: { inputKey: params.inputKey, response: params.response },
		});
	const receipt = {
		inputKey: params.inputKey,
		response: params.response,
	};
	await db
		.update(agentSessionEvents)
		.set({
			lessonReflection: jsonWrite(
				db,
				agentSessionEvents.lessonReflection,
				[params.phase],
				receipt,
			),
		})
		.where(
			and(
				eq(agentSessionEvents.id, params.id),
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.harness, params.harness),
				eq(agentSessionEvents.sessionKey, params.sessionKey),
				eq(agentSessionEvents.kind, "turn"),
			),
		);
}

/**
 * Retries never rewind a session past later completed or leased work.
 *
 * Only a claim sets claimed_at, only on a pending row, and every settle
 * clears it, so "leased" means pending with claimed_at. Naming both statuses
 * and the source_at lower bound lets the per-session index seek instead of
 * reading the whole session for every failed candidate (about 90k rows a call
 * in production on 21 Nov 2026).
 */
function noLaterSettledEvent(db: DbQueryClient) {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const later = sessionAlias(db, agentSessionEvents, "later_session_event");
	return notExists(
		db
			.select({ id: later.id })
			.from(later)
			.where(
				and(
					eq(later.organizationId, agentSessionEvents.organizationId),
					eq(later.userId, agentSessionEvents.userId),
					eq(later.harness, agentSessionEvents.harness),
					eq(later.sessionKey, agentSessionEvents.sessionKey),
					inArray(later.status, ["processed", "pending"]),
					gte(later.sourceAt, agentSessionEvents.sourceAt),
					or(eq(later.status, "processed"), isNotNull(later.claimedAt)),
					or(
						gt(later.sourceAt, agentSessionEvents.sourceAt),
						gt(later.id, agentSessionEvents.id),
					),
				),
			),
	);
}

/**
 * A failed event the schedule may retry: its last attempt (kept in
 * processed_at) has rested, and it is recent enough to bound the retries.
 */
function failedEventDueForRetry(db: DbQueryClient, now: string) {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const at = Date.parse(now);
	return and(
		eq(agentSessionEvents.status, "failed"),
		gte(
			agentSessionEvents.sourceAt,
			new Date(at - FAILED_EVENT_RETRY_WINDOW_MS).toISOString(),
		),
		or(
			isNull(agentSessionEvents.processedAt),
			lte(
				agentSessionEvents.processedAt,
				new Date(at - FAILED_EVENT_RETRY_REST_MS).toISOString(),
			),
		),
		noLaterSettledEvent(db),
	);
}

/**
 * Give the owner's failed events one more attempt each, without a client
 * flag. With `session` (a new upload arrived there): every failed event of
 * that session, so it runs before the new one. Otherwise: recent failed
 * events whose last attempt has rested. Returns events made pending.
 */
export async function requeueFailedAgentSessionEvents(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & {
		now: string;
		session?: { harness: WorkAgentSessionHarness; sessionKey: string };
	},
): Promise<number> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const rows = await db
		.update(agentSessionEvents)
		.set({ status: "pending", claimedAt: null })
		.where(
			and(
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				params.session
					? and(
							eq(agentSessionEvents.harness, params.session.harness),
							eq(agentSessionEvents.sessionKey, params.session.sessionKey),
							eq(agentSessionEvents.status, "failed"),
							noLaterSettledEvent(db),
						)
					: failedEventDueForRetry(db, params.now),
			),
		)
		.returning({ id: agentSessionEvents.id });
	return rows.length;
}

/** Stored events that are not in the ledger yet: pending or failed. */
export async function countUnprocessedAgentSessionEvents(
	db: DbQueryClient,
	params: AgentSessionRequestOwner,
): Promise<number> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const [row] = await db
		.select({ count: sql<number>`count(*)`.mapWith(Number) })
		.from(agentSessionEvents)
		.where(
			and(
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				inArray(agentSessionEvents.status, ["pending", "failed"]),
			),
		);
	return row?.count ?? 0;
}

export async function retryFailedAgentSessionEvents(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & { sourceKeys: readonly string[] },
): Promise<number> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	let retried = 0;
	for (const keys of chunkForBoundParams(
		[...params.sourceKeys],
		coreStore(db) === "postgres"
			? Math.max(1, params.sourceKeys.length)
			: AGENT_SESSION_EVENT_BATCH_LIMIT,
	)) {
		const rows = await db
			.update(agentSessionEvents)
			.set({
				status: "pending",
				bodyArchivedAt: null,
				attempts: 0,
				claimedAt: null,
				processedAt: null,
			})
			.where(
				and(
					eq(agentSessionEvents.organizationId, params.organizationId),
					eq(agentSessionEvents.userId, params.userId),
					anyIds(db, agentSessionEvents.sourceKey, keys),
					eq(agentSessionEvents.status, "failed"),
					noLaterSettledEvent(db),
				),
			)
			.returning({ id: agentSessionEvents.id });
		retried += rows.length;
	}
	return retried;
}

export interface RebuildFailedAgentSessionParams extends AgentSessionRequestOwner {
	harness: WorkAgentSessionHarness;
	sessionKey: string;
	expectedEvents: number;
	expectedRequests: number;
}

/** Atomically discard a failed session's derived rows and replay its immutable events. */
export async function rebuildFailedAgentSession(
	db: DbQueryClient,
	params: RebuildFailedAgentSessionParams,
): Promise<number> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	const events = sessionAlias(db, agentSessionEvents, "rebuild_event");
	const requests = sessionAlias(db, agentSessionRequests, "rebuild_request");
	const eventScope = and(
		eq(events.organizationId, params.organizationId),
		eq(events.userId, params.userId),
		eq(events.harness, params.harness),
		eq(events.sessionKey, params.sessionKey),
	);
	const requestScope = and(
		eq(requests.organizationId, params.organizationId),
		eq(requests.userId, params.userId),
		eq(requests.harness, params.harness),
		eq(requests.sessionKey, params.sessionKey),
	);
	const ready = and(
		sql`(${db
			.select({ count: sql<number>`count(*)` })
			.from(events)
			.where(eventScope)}) = ${params.expectedEvents}`,
		exists(
			db
				.select({ id: events.id })
				.from(events)
				.where(and(eventScope, eq(events.status, "failed"))),
		),
		notExists(
			db
				.select({ id: events.id })
				.from(events)
				.where(and(eventScope, isNotNull(events.claimedAt))),
		),
	);
	if (coreStore(db) === "postgres") {
		const requestOwner = and(
			eq(agentSessionRequests.organizationId, params.organizationId),
			eq(agentSessionRequests.userId, params.userId),
			eq(agentSessionRequests.harness, params.harness),
			eq(agentSessionRequests.sessionKey, params.sessionKey),
		);
		const eventOwner = and(
			eq(agentSessionEvents.organizationId, params.organizationId),
			eq(agentSessionEvents.userId, params.userId),
			eq(agentSessionEvents.harness, params.harness),
			eq(agentSessionEvents.sessionKey, params.sessionKey),
		);
		const requestCount = db
			.select({ count: sql<number>`count(*)` })
			.from(requests)
			.where(requestScope);
		// Consume the DELETE receipt in the same statement; Postgres has no changes().
		const removed = db.$with("removed", { id: agentSessionRequests.id }).as(
			db
				.delete(agentSessionRequests)
				.where(
					and(
						requestOwner,
						ready,
						sql`(${requestCount}) = ${params.expectedRequests}`,
					),
				)
				.returning({ id: agentSessionRequests.id })
				.getSQL(),
		);
		const removedCount = db
			.select({ count: sql<number>`count(*)` })
			.from(removed);
		const reset = db.$with("reset", { id: agentSessionEvents.id }).as(
			db
				.update(agentSessionEvents)
				.set({
					status: "pending",
					bodyArchivedAt: null,
					attempts: 0,
					claimedAt: null,
					processedAt: null,
				})
				.where(
					and(
						eventOwner,
						ready,
						sql`(${requestCount}) = ${params.expectedRequests}`,
						sql`(${removedCount}) = ${params.expectedRequests}`,
					),
				)
				.returning({ id: agentSessionEvents.id })
				.getSQL(),
		);
		const [result] = await db
			.with(removed, reset)
			.select({
				count:
					sql<number>`CASE WHEN (${removedCount}) = ${params.expectedRequests} AND count(*) = ${params.expectedEvents} THEN count(*) ELSE 0 END`.mapWith(
						Number,
					),
			})
			.from(reset);
		return Number(result?.count ?? 0);
	}
	const [removed, reset] = await db.batch([
		db
			.delete(agentSessionRequests)
			.where(
				and(
					eq(agentSessionRequests.organizationId, params.organizationId),
					eq(agentSessionRequests.userId, params.userId),
					eq(agentSessionRequests.harness, params.harness),
					eq(agentSessionRequests.sessionKey, params.sessionKey),
					ready,
					sql`(${db
						.select({ count: sql<number>`count(*)` })
						.from(requests)
						.where(requestScope)}) = ${params.expectedRequests}`,
				),
			)
			.returning({ id: agentSessionRequests.id }),
		db
			.update(agentSessionEvents)
			.set({
				status: "pending",
				bodyArchivedAt: null,
				attempts: 0,
				claimedAt: null,
				processedAt: null,
			})
			.where(
				and(
					eq(agentSessionEvents.organizationId, params.organizationId),
					eq(agentSessionEvents.userId, params.userId),
					eq(agentSessionEvents.harness, params.harness),
					eq(agentSessionEvents.sessionKey, params.sessionKey),
					ready,
					// changes() is the immediately preceding DELETE within the atomic D1 batch.
					sql`changes() = ${params.expectedRequests}`,
					notExists(
						db.select({ id: requests.id }).from(requests).where(requestScope),
					),
				),
			)
			.returning({ id: agentSessionEvents.id }),
	]);
	return removed.length === params.expectedRequests &&
		reset.length === params.expectedEvents
		? reset.length
		: 0;
}

/** Pending retries and leases preserve order; terminal failures do not block the session. */
function noEarlierPendingEvent(db: DbQueryClient) {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const earlier = sessionAlias(db, agentSessionEvents, "earlier_session_event");
	return notExists(
		db
			.select({ id: earlier.id })
			.from(earlier)
			.where(
				and(
					eq(earlier.organizationId, agentSessionEvents.organizationId),
					eq(earlier.userId, agentSessionEvents.userId),
					eq(earlier.harness, agentSessionEvents.harness),
					eq(earlier.sessionKey, agentSessionEvents.sessionKey),
					eq(earlier.status, "pending"),
					lte(earlier.sourceAt, agentSessionEvents.sourceAt),
					or(
						lt(earlier.sourceAt, agentSessionEvents.sourceAt),
						and(
							eq(earlier.sourceAt, agentSessionEvents.sourceAt),
							lt(earlier.id, agentSessionEvents.id),
						),
					),
				),
			),
	);
}

/** Recovery sweeps seek distinct owners instead of scanning their event history. */
export async function listPendingAgentSessionEventOwners(
	db: DbQueryClient,
	now: string,
) {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const stale = new Date(Date.parse(now) - EVENT_LEASE_MS).toISOString();
	if (coreStore(db) === "postgres")
		return db
			.selectDistinct({
				organizationId: agentSessionEvents.organizationId,
				userId: agentSessionEvents.userId,
			})
			.from(agentSessionEvents)
			.where(
				or(
					and(
						eq(agentSessionEvents.status, "pending"),
						or(
							isNull(agentSessionEvents.claimedAt),
							lt(agentSessionEvents.claimedAt, stale),
						),
					),
					failedEventDueForRetry(db, now),
				),
			)
			.orderBy(agentSessionEvents.organizationId, agentSessionEvents.userId)
			.limit(100);

	const first = db
		.select({
			organizationId: agentSessionEvents.organizationId,
			userId: agentSessionEvents.userId,
		})
		.from(agentSessionEvents)
		.orderBy(agentSessionEvents.organizationId, agentSessionEvents.userId)
		.limit(1)
		.as("first_owner");
	const next = sessionAlias(db, agentSessionEvents, "next_owner");
	const successor = db
		.select({ id: agentSessionEvents.id })
		.from(agentSessionEvents)
		.where(
			and(
				eq(agentSessionEvents.organizationId, sql`owners.organization_id`),
				gt(agentSessionEvents.userId, sql`owners.user_id`),
			),
		)
		.orderBy(agentSessionEvents.userId)
		.limit(1);
	const nextOrganization = db
		.select({ id: agentSessionEvents.id })
		.from(agentSessionEvents)
		.where(gt(agentSessionEvents.organizationId, sql`owners.organization_id`))
		.orderBy(agentSessionEvents.organizationId, agentSessionEvents.userId)
		.limit(1);
	// SQLite permits self-referencing WITH without the optional RECURSIVE keyword.
	const owners = db.$with("owners").as(
		db
			.select({ organizationId: first.organizationId, userId: first.userId })
			.from(first)
			.unionAll(
				db
					.select({ organizationId: next.organizationId, userId: next.userId })
					.from(sql`owners`)
					.innerJoin(
						next,
						eq(next.id, sql`coalesce((${successor}), (${nextOrganization}))`),
					),
			),
	);
	return db
		.with(owners)
		.select({ organizationId: owners.organizationId, userId: owners.userId })
		.from(owners)
		.where(
			or(
				exists(
					db
						.select({ id: agentSessionEvents.id })
						.from(agentSessionEvents)
						.where(
							and(
								eq(agentSessionEvents.organizationId, owners.organizationId),
								eq(agentSessionEvents.userId, owners.userId),
								eq(agentSessionEvents.status, "pending"),
								or(
									isNull(agentSessionEvents.claimedAt),
									lt(agentSessionEvents.claimedAt, stale),
								),
							),
						)
						.limit(1),
				),
				exists(
					db
						.select({ id: agentSessionEvents.id })
						.from(agentSessionEvents)
						.where(
							and(
								eq(agentSessionEvents.organizationId, owners.organizationId),
								eq(agentSessionEvents.userId, owners.userId),
								failedEventDueForRetry(db, now),
							),
						)
						.limit(1),
				),
			),
		)
		.limit(100);
}

/** The caller's first pending event per session, including stale leases. */
export async function listPendingAgentSessionEvents(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & { limit: number; now: string },
): Promise<AgentSessionEventRow[]> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const stale = new Date(Date.parse(params.now) - EVENT_LEASE_MS).toISOString();
	const owner = and(
		eq(agentSessionEvents.organizationId, params.organizationId),
		eq(agentSessionEvents.userId, params.userId),
	);
	const pendingOwner = and(owner, eq(agentSessionEvents.status, "pending"));
	if (coreStore(db) === "postgres")
		return db
			.select()
			.from(agentSessionEvents)
			.where(
				and(
					pendingOwner,
					noEarlierPendingEvent(db),
					or(
						isNull(agentSessionEvents.claimedAt),
						lt(agentSessionEvents.claimedAt, stale),
					),
				),
			)
			.orderBy(asc(agentSessionEvents.sourceAt), asc(agentSessionEvents.id))
			.limit(params.limit);

	const first = db
		.select({
			harness: agentSessionEvents.harness,
			sessionKey: agentSessionEvents.sessionKey,
		})
		.from(agentSessionEvents)
		.where(pendingOwner)
		.orderBy(agentSessionEvents.harness, agentSessionEvents.sessionKey)
		.limit(1)
		.as("first_session");
	const next = sessionAlias(db, agentSessionEvents, "next_session");
	const successor = db
		.select({ id: agentSessionEvents.id })
		.from(agentSessionEvents)
		.where(
			and(
				pendingOwner,
				eq(agentSessionEvents.harness, sql`sessions.harness`),
				gt(agentSessionEvents.sessionKey, sql`sessions.session_key`),
			),
		)
		.orderBy(agentSessionEvents.sessionKey)
		.limit(1);
	// SQLite only bounds the first column of a correlated tuple range.
	// Split the seek so same-harness history is skipped by session_key too.
	const nextHarness = db
		.select({ id: agentSessionEvents.id })
		.from(agentSessionEvents)
		.where(
			and(pendingOwner, gt(agentSessionEvents.harness, sql`sessions.harness`)),
		)
		.orderBy(agentSessionEvents.harness, agentSessionEvents.sessionKey)
		.limit(1);
	// Seek past each session's entire history, then inspect only its pending head.
	const sessions = db.$with("sessions").as(
		db
			.select({ harness: first.harness, sessionKey: first.sessionKey })
			.from(first)
			.unionAll(
				db
					.select({ harness: next.harness, sessionKey: next.sessionKey })
					.from(sql`sessions`)
					.innerJoin(
						next,
						eq(next.id, sql`coalesce((${successor}), (${nextHarness}))`),
					),
			),
	);
	const head = db
		.select({ rowid: insertionSequence(db, agentSessionEvents) })
		.from(agentSessionEvents)
		.where(
			and(
				owner,
				eq(agentSessionEvents.harness, sessions.harness),
				eq(agentSessionEvents.sessionKey, sessions.sessionKey),
				eq(agentSessionEvents.status, "pending"),
			),
		)
		.orderBy(agentSessionEvents.sourceAt, agentSessionEvents.id)
		.limit(1);
	const heads = db
		.with(sessions)
		.select({ rowid: sql<number>`(${head})` })
		.from(sessions);
	return db
		.select()
		.from(agentSessionEvents)
		.where(
			and(
				// bound-params: heads is a SQL subquery with fixed owner bindings, not a parameter list.
				inArray(insertionSequence(db, agentSessionEvents), heads),
				noEarlierPendingEvent(db),
				or(
					isNull(agentSessionEvents.claimedAt),
					lt(agentSessionEvents.claimedAt, stale),
				),
			),
		)
		.orderBy(asc(agentSessionEvents.sourceAt), asc(agentSessionEvents.id))
		.limit(params.limit);
}

/** Take the processing lease of one event; false when another holds it. */
export async function claimAgentSessionEvent(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & { id: string; now: string },
): Promise<boolean> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	const stale = new Date(Date.parse(params.now) - EVENT_LEASE_MS).toISOString();
	const target = db
		.select({ rowid: insertionSequence(db, agentSessionEvents) })
		.from(agentSessionEvents)
		.where(eq(agentSessionEvents.id, params.id))
		.limit(1);
	const rows = await db
		.update(agentSessionEvents)
		.set({
			claimedAt: params.now,
			attempts: sql`${agentSessionEvents.attempts} + 1`,
		})
		.where(
			and(
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				sql`${insertionSequence(db, agentSessionEvents)} = (${target})`,
				eq(agentSessionEvents.status, "pending"),
				noEarlierPendingEvent(db),
				or(
					isNull(agentSessionEvents.claimedAt),
					lt(agentSessionEvents.claimedAt, stale),
				),
			),
		)
		.returning({ id: agentSessionEvents.id });
	return rows.length === 1;
}

/**
 * Settle a claimed event: processed, or back to pending for another attempt
 * (failed once attempts are used up).
 */
export async function settleAgentSessionEvent(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & {
		id: string;
		processed: boolean;
		now: string;
	},
): Promise<void> {
	const agentSessionEvents = coreTable(db, d1AgentSessionEvents);
	await db
		.update(agentSessionEvents)
		.set(
			params.processed
				? { status: "processed", processedAt: params.now, claimedAt: null }
				: {
						status: sql`CASE WHEN ${agentSessionEvents.attempts} >= ${AGENT_SESSION_EVENT_MAX_ATTEMPTS} THEN 'failed' ELSE 'pending' END`,
						// A failed event keeps when it last failed, to space its retries.
						processedAt: sql`CASE WHEN ${agentSessionEvents.attempts} >= ${AGENT_SESSION_EVENT_MAX_ATTEMPTS} THEN ${params.now} ELSE NULL END`,
						claimedAt: null,
					},
		)
		.where(
			and(
				eq(agentSessionEvents.organizationId, params.organizationId),
				eq(agentSessionEvents.userId, params.userId),
				eq(agentSessionEvents.id, params.id),
			),
		);
}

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

/** Bounded newest-first activity for exactly one ledger owner and tenant. */
export async function listAgentSessionActivity(
	db: DbQueryClient,
	input: AgentSessionRequestOwner & {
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
			.select(timelineFields(events))
			.from(events)
			.where(
				and(
					eq(events.organizationId, input.organizationId),
					eq(events.userId, input.userId),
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
			rows.map((row) => hydrateAgentSessionEventBody(row, input)),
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

/** UTC event and activity-digest counts for one owner across the full range. */
export async function listAgentSessionActivityCoverage(
	db: DbQueryClient,
	input: AgentSessionRequestOwner & {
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
				eq(events.organizationId, input.organizationId),
				eq(events.userId, input.userId),
				gt(events.sourceAt, input.since),
				lte(events.sourceAt, input.until),
				lte(insertionSequence(db, events), input.snapshotId),
			),
		)
		.groupBy(sourceDay)
		.orderBy(asc(sourceDay));
}

/** Highest database insertion id currently visible to one owner. */
export async function getAgentSessionActivitySnapshot(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner,
) {
	const events = coreTable(db, d1AgentSessionEvents);
	const [row] = await db
		.select({
			snapshotId:
				sql<number>`coalesce(max(${insertionSequence(db, events)}), 0)`.mapWith(
					Number,
				),
		})
		.from(events)
		.where(
			and(
				eq(events.organizationId, owner.organizationId),
				eq(events.userId, owner.userId),
			),
		);
	return row?.snapshotId ?? 0;
}

/** File a private request without changing its status or completion evidence. */
export async function fileAgentSessionRequest(
	db: DbQueryClient,
	params: AgentSessionRequestOwner & {
		id: string;
		projectId: string | null;
		now: string;
		onlyIfUnfiled?: boolean;
	},
): Promise<AgentSessionRequestRow | null> {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	const [row] = await db
		.update(agentSessionRequests)
		.set({ projectId: params.projectId, updatedAt: params.now })
		.where(
			and(
				eq(agentSessionRequests.organizationId, params.organizationId),
				eq(agentSessionRequests.userId, params.userId),
				eq(agentSessionRequests.id, params.id),
				params.onlyIfUnfiled
					? isNull(agentSessionRequests.projectId)
					: undefined,
			),
		)
		.returning();
	return row ?? null;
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
