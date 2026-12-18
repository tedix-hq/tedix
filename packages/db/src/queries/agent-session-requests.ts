/**
 * Request ledger persistence for local agent sessions.
 *
 * Every read and write is scoped to one organization and one user: a row is
 * visible only to the person whose message it came from.
 */

import { and, asc, desc, eq, gte, inArray } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { chunkForBoundParams } from "../utils/batch";
import {
	type AgentSessionEventKind,
	type AgentSessionEventRow,
	agentSessionEvents as d1AgentSessionEvents,
	type AgentSessionRequestKind,
	type AgentSessionRequestRow,
	type AgentSessionRequestStatus,
	agentSessionRequests as d1AgentSessionRequests,
} from "../schema/agent-session-requests";
import { type WorkAgentSessionHarness } from "../schema/work-agent-sessions";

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
	if (!row.bodyR2Key)
		throw new Error("Session event body has no stored object");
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

export interface RecordAgentSessionEventsParams extends AgentSessionRequestOwner {
	eventBodies: AgentSessionEventBodyStore;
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
			bodyR2Key: await params.eventBodies.write(params, {
				body: event.body,
				activity: event.activity,
				lessonReflection: null,
			}),
			body: "",
			activity: null,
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
