import { announceCommittedSupervisorChange } from "../core-store/work-change";
import { jsonRead, jsonWrite } from "../core-store/pg-sql";
import {
	tediCallCosts as callCosts,
	tediRuntimeEvents,
} from "../schema-pg/tables/tedis";
import {
	workAgentSessions,
	projects,
	workAttempts,
	workItems,
} from "../schema-pg/tables/work";

/**
 * Local agent session status board persistence.
 *
 * Every read and write is scoped to one organization and one user: a session
 * row is visible only to the human who reported it.
 */

import {
	and,
	desc,
	eq,
	getColumns,
	gte,
	inArray,
	isNotNull,
	isNull,
	ne,
	or,
	sql,
} from "drizzle-orm";

import type { DbQueryClient } from "../query-client";
import {
	type LaneTelemetry,
	type WorkAgentSessionHarness,
	type WorkAgentSessionRow,
	type WorkAgentSessionState,
} from "../schema/work-agent-sessions";

/** Hard ceiling on rows the board returns for one user. */
export const WORK_AGENT_SESSION_LIST_LIMIT = 200;
/** Ended sessions older than this never reach the board. */
const WORK_AGENT_SESSION_ENDED_RETENTION_MS = 24 * 60 * 60 * 1000;

const lastSeenBucket = (at: string) => Math.floor(Date.parse(at) / 300_000);

export interface ReportWorkAgentSessionStatusParams {
	organizationId: string;
	userId: string;
	harness: WorkAgentSessionHarness;
	sessionKey: string;
	replacesSessionKey?: string;
	state: WorkAgentSessionState;
	summary: string;
	label: string;
	telemetry?: LaneTelemetry;
	/** Bound Work project; null keeps the stored binding. */
	projectId?: string | null;
	/** Selected Work Item; null keeps the stored selection. */
	workItemId?: string | null;
	/** Computer a person started the session on; absent keeps the stored one. */
	machineName?: string;
	/** ISO 8601 observation time. */
	now: string;
}

export interface ReportWorkAgentSessionStatusResult {
	row: WorkAgentSessionRow;
	/** True when the session is new or its stored state differs. */
	changed: boolean;
}

/**
 * Upsert one session's latest status. `state_since` moves only when the state
 * changes; the conflict update decides that from the stored row, so a
 * concurrent report cannot reset it. An empty label keeps the stored one, and
 * so does an absent project or Work Item; one outside the organization is
 * treated as absent.
 */
export async function reportWorkAgentSessionStatus(
	db: DbQueryClient,
	params: ReportWorkAgentSessionStatusParams,
): Promise<ReportWorkAgentSessionStatusResult> {
	const stored = workAgentSessions.telemetry;
	const incoming = sql`excluded.telemetry`;
	const heartbeatAt = (telemetry: typeof incoming | typeof stored) =>
		jsonRead(telemetry, ["heartbeatAt"]);
	const source = (telemetry: typeof incoming | typeof stored) =>
		jsonRead(telemetry, ["source"]);
	const storedBrief = jsonRead(stored, ["brief"], "json");
	// A hook report keeps the wrapper's brief and wrapper source.
	const wrapperTelemetry = sql`jsonb_set(jsonb_set(${incoming}, '{brief}', coalesce(${storedBrief}, 'null'::jsonb), true), '{source}', '"wrapper"'::jsonb, true)`;
	const identity = and(
		eq(workAgentSessions.organizationId, params.organizationId),
		eq(workAgentSessions.userId, params.userId),
		eq(workAgentSessions.harness, params.harness),
		eq(workAgentSessions.sessionKey, params.sessionKey),
	);
	const [existing] = await db
		.select({
			state: workAgentSessions.state,
			lastEventAt: workAgentSessions.lastEventAt,
		})
		.from(workAgentSessions)
		.where(identity)
		.limit(1);
	const [project] = params.projectId
		? await db
				.select({ id: projects.id })
				.from(projects)
				.where(
					and(
						eq(projects.orgId, params.organizationId),
						eq(projects.id, params.projectId),
					),
				)
				.limit(1)
		: [];
	const [workItem] = params.workItemId
		? await db
				.select({
					id: workItems.id,
					title: workItems.title,
					projectId: workItems.projectId,
				})
				.from(workItems)
				.where(
					and(
						eq(workItems.orgId, params.organizationId),
						eq(workItems.id, params.workItemId),
					),
				)
				.limit(1)
		: [];

	const [row] = await db
		.insert(workAgentSessions)
		.values({
			id: crypto.randomUUID(),
			organizationId: params.organizationId,
			userId: params.userId,
			harness: params.harness,
			sessionKey: params.sessionKey,
			label: params.label || workItem?.title.slice(0, 120) || "",
			telemetry: params.telemetry,
			projectId: workItem?.projectId ?? project?.id ?? null,
			workItemId: workItem?.id ?? null,
			machineName: params.machineName ?? null,
			state: params.state,
			summary: params.summary,
			stateSince: params.now,
			lastEventAt: params.now,
			createdAt: params.now,
			updatedAt: params.now,
		})
		.onConflictDoUpdate({
			target: [
				workAgentSessions.organizationId,
				workAgentSessions.userId,
				workAgentSessions.harness,
				workAgentSessions.sessionKey,
			],
			set: {
				telemetry: sql`CASE
 WHEN ${incoming} IS NULL THEN ${stored}
 WHEN ${heartbeatAt(stored)} > ${heartbeatAt(incoming)} THEN ${stored}
 WHEN ${source(stored)} = 'wrapper' AND ${source(incoming)} = 'hook' THEN ${wrapperTelemetry}
 ELSE ${incoming} END`,
				label: sql`CASE WHEN excluded.label = '' THEN ${workAgentSessions.label} ELSE excluded.label END`,
				projectId: sql`COALESCE(excluded.project_id, ${workAgentSessions.projectId})`,
				workItemId: sql`COALESCE(excluded.work_item_id, ${workAgentSessions.workItemId})`,
				machineName: sql`COALESCE(excluded.machine_name, ${workAgentSessions.machineName})`,
				stateSince: sql`CASE WHEN ${workAgentSessions.state} = excluded.state THEN ${workAgentSessions.stateSince} ELSE excluded.state_since END`,
				state: sql`excluded.state`,
				summary: sql`excluded.summary`,
				lastEventAt: sql`excluded.last_event_at`,
				updatedAt: sql`excluded.updated_at`,
			},
			setWhere: sql`${incoming} IS NULL OR ${stored} IS NULL OR ${heartbeatAt(stored)} <= ${heartbeatAt(incoming)}`,
		})
		.returning();
	const current = row ?? (await getWorkAgentSession(db, params));
	if (!current) {
		throw new Error("Work agent session upsert returned no row");
	}
	if (
		params.replacesSessionKey &&
		params.replacesSessionKey !== params.sessionKey
	) {
		await db
			.update(workAgentSessions)
			.set({ state: "ended", updatedAt: params.now })
			.where(
				and(
					eq(workAgentSessions.organizationId, params.organizationId),
					eq(workAgentSessions.userId, params.userId),
					eq(workAgentSessions.harness, params.harness),
					eq(workAgentSessions.sessionKey, params.replacesSessionKey),
				),
			);
	}
	const changed = existing?.state !== current.state;
	// A local report also refreshes the computer's last-seen time at the same
	// session state. A lane heartbeat that keeps the state announces once per
	// five minutes, so an open screen's last-seen times do not go stale.
	const aged =
		existing &&
		lastSeenBucket(existing.lastEventAt) !== lastSeenBucket(params.now);
	if (changed || aged || params.machineName)
		announceCommittedSupervisorChange(params.organizationId, "sessions");
	return { row: current, changed };
}

export interface ListWorkAgentSessionsParams {
	organizationId: string;
	userId: string;
	/** Include ended sessions reported within the last 24 hours. */
	includeEnded: boolean;
	/** True selects sessions with a computer, false excludes them. */
	discovered?: boolean;
	/** ISO 8601 observation time. */
	now: string;
}

/** The caller's own sessions, newest report first, bounded. */
export async function listWorkAgentSessions(
	db: DbQueryClient,
	params: ListWorkAgentSessionsParams,
): Promise<WorkProjectSessionReport[]> {
	return buildWorkAgentSessionsStatement(db, params);
}

export function buildWorkAgentSessionsStatement(
	db: DbQueryClient,
	params: ListWorkAgentSessionsParams,
) {
	const endedCutoff = new Date(
		Date.parse(params.now) - WORK_AGENT_SESSION_ENDED_RETENTION_MS,
	).toISOString();
	const notEnded = ne(workAgentSessions.state, "ended");
	const discoveryFilter =
		params.discovered === undefined
			? undefined
			: (params.discovered ? isNotNull : isNull)(workAgentSessions.machineName);
	return db
		.select({
			...getColumns(workAgentSessions),
			workItemTitle: workItems.title,
			workItemProjectId: sql<string | null>`${workItems.projectId}`.as(
				"work_item_project_id",
			),
		})
		.from(workAgentSessions)
		.leftJoin(
			workItems,
			and(
				eq(workItems.id, workAgentSessions.workItemId),
				eq(workItems.orgId, params.organizationId),
			),
		)
		.where(
			and(
				eq(workAgentSessions.organizationId, params.organizationId),
				eq(workAgentSessions.userId, params.userId),
				discoveryFilter,
				params.includeEnded
					? or(notEnded, gte(workAgentSessions.lastEventAt, endedCutoff))
					: notEnded,
			),
		)
		.orderBy(desc(workAgentSessions.lastEventAt))
		.limit(WORK_AGENT_SESSION_LIST_LIMIT);
}

/** Hard ceiling on session reports and Attempts read for one project. */
const WORK_PROJECT_CONTRIBUTOR_SOURCE_LIMIT = 500;
/** Session keys per `IN (...)` lookup, under D1's bound-parameter limit. */
const SESSION_KEY_CHUNK = 80;

export interface WorkProjectSessionReport extends WorkAgentSessionRow {
	workItemTitle: string | null;
	workItemProjectId?: string | null;
}

export interface WorkProjectAttemptSession {
	/** `<harness>:<host session id>`, as the Attempt stored it. */
	externalSessionKey: string;
	workItemId: string;
	workItemTitle: string;
	runtimeState: string;
	outcome: string | null;
	startedAt: string;
	heartbeatAt: string;
	expiresAt: string | null;
	finishedAt: string | null;
}

const sessionReportColumns = {
	id: workAgentSessions.id,
	organizationId: workAgentSessions.organizationId,
	userId: workAgentSessions.userId,
	harness: workAgentSessions.harness,
	sessionKey: workAgentSessions.sessionKey,
	label: workAgentSessions.label,
	telemetry: workAgentSessions.telemetry,
	projectId: workAgentSessions.projectId,
	workItemId: workAgentSessions.workItemId,
	machineName: workAgentSessions.machineName,
	state: workAgentSessions.state,
	// Project contributors are organization-visible; turn text stays owner-only.
	summary: sql<string>`''`.as("summary"),
	stateSince: workAgentSessions.stateSince,
	lastEventAt: workAgentSessions.lastEventAt,
	createdAt: workAgentSessions.createdAt,
	updatedAt: workAgentSessions.updatedAt,
	workItemTitle: workItems.title,
};

/**
 * Everything known about the sessions that worked on one project: external
 * Attempts on its Work Items, plus every session report that is bound to the
 * project or comes from a session holding one of those Attempts. Ended
 * sessions are included; the caller derives state and merges per session.
 */
export async function listWorkProjectContributorSources(
	db: DbQueryClient,
	params: { organizationId: string; projectId: string },
): Promise<{
	reports: WorkProjectSessionReport[];
	attempts: WorkProjectAttemptSession[];
}> {
	const attempts = await db
		.select({
			externalSessionKey: sql<string>`${workAttempts.externalSessionKey}`,
			workItemId: workAttempts.workItemId,
			workItemTitle: workItems.title,
			runtimeState: workAttempts.runtimeState,
			outcome: workAttempts.outcome,
			startedAt: workAttempts.startedAt,
			heartbeatAt: workAttempts.heartbeatAt,
			expiresAt: workAttempts.expiresAt,
			finishedAt: workAttempts.finishedAt,
		})
		.from(workAttempts)
		.innerJoin(
			workItems,
			and(
				eq(workItems.orgId, workAttempts.orgId),
				eq(workItems.id, workAttempts.workItemId),
			),
		)
		.where(
			and(
				eq(workAttempts.orgId, params.organizationId),
				eq(workItems.projectId, params.projectId),
				isNotNull(workAttempts.externalSessionKey),
			),
		)
		.orderBy(desc(workAttempts.heartbeatAt))
		.limit(WORK_PROJECT_CONTRIBUTOR_SOURCE_LIMIT);

	const reportQuery = (where: ReturnType<typeof and>) =>
		db
			.select(sessionReportColumns)
			.from(workAgentSessions)
			.leftJoin(
				workItems,
				and(
					eq(workItems.orgId, workAgentSessions.organizationId),
					eq(workItems.id, workAgentSessions.workItemId),
				),
			)
			.where(where)
			.orderBy(desc(workAgentSessions.lastEventAt))
			.limit(WORK_PROJECT_CONTRIBUTOR_SOURCE_LIMIT);

	const reports = await reportQuery(
		and(
			eq(workAgentSessions.organizationId, params.organizationId),
			eq(workAgentSessions.projectId, params.projectId),
		),
	);
	const known = new Set(reports.map((row) => row.id));
	const hostIds = [
		...new Set(
			attempts
				.flatMap((row) => [
					row.externalSessionKey,
					row.externalSessionKey.split(":").slice(1).join(":"),
				])
				.filter(Boolean),
		),
	];
	for (let index = 0; index < hostIds.length; index += SESSION_KEY_CHUNK) {
		const rows = await reportQuery(
			and(
				eq(workAgentSessions.organizationId, params.organizationId),
				inArray(
					workAgentSessions.sessionKey,
					hostIds.slice(index, index + SESSION_KEY_CHUNK),
				),
			),
		);
		for (const row of rows) {
			if (known.has(row.id)) continue;
			known.add(row.id);
			reports.push(row);
		}
	}
	return { reports, attempts };
}

/**
 * Attempts and sessions per Work-scoped event read. Each costs three bound
 * parameters in the session and event queries, which must stay under D1's
 * limit of 100.
 */
export const WORK_ITEM_LINKED_SESSION_LIMIT = 25;

/**
 * The newest session reports that held an external Attempt on one Work Item.
 * For a Check, the Work it checks counts too. A session that only selected the
 * Work, without an Attempt, is not linked.
 */
export async function listWorkItemLinkedSessions(
	db: DbQueryClient,
	params: { organizationId: string; workItemId: string },
): Promise<
	Array<{
		userId: string;
		harness: WorkAgentSessionHarness;
		sessionKey: string;
	}>
> {
	const [item] = await db
		.select({ reviewOfWorkItemId: workItems.reviewOfWorkItemId })
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, params.organizationId),
				eq(workItems.id, params.workItemId),
			),
		)
		.limit(1);
	if (!item) return [];
	const workItemIds = [params.workItemId];
	if (item.reviewOfWorkItemId) workItemIds.push(item.reviewOfWorkItemId);
	const attempts = await db
		.select({
			externalSessionKey: sql<string>`${workAttempts.externalSessionKey}`,
		})
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, params.organizationId),
				inArray(workAttempts.workItemId, workItemIds),
				isNotNull(workAttempts.externalSessionKey),
			),
		)
		.orderBy(desc(workAttempts.heartbeatAt))
		.limit(WORK_ITEM_LINKED_SESSION_LIMIT);
	// `<harness>:<host session id>` matches the report's harness and session
	// key, so each pair is an equality lookup on the org/harness/session index.
	const pairs = new Map<
		string,
		{ harness: WorkAgentSessionHarness; sessionKey: string }
	>();
	for (const { externalSessionKey } of attempts) {
		const split = externalSessionKey.indexOf(":");
		if (split <= 0 || split === externalSessionKey.length - 1) continue;
		pairs.set(externalSessionKey, {
			harness: externalSessionKey.slice(0, split) as WorkAgentSessionHarness,
			sessionKey: externalSessionKey.slice(split + 1),
		});
	}
	if (!pairs.size) return [];
	return db
		.select({
			userId: workAgentSessions.userId,
			harness: workAgentSessions.harness,
			sessionKey: workAgentSessions.sessionKey,
		})
		.from(workAgentSessions)
		.where(
			// The organization repeats in each term so SQLite plans one full
			// index lookup per pair instead of scanning the organization.
			or(
				...[...pairs.values()].map((pair) =>
					and(
						eq(workAgentSessions.organizationId, params.organizationId),
						eq(workAgentSessions.harness, pair.harness),
						eq(workAgentSessions.sessionKey, pair.sessionKey),
					),
				),
			),
		)
		.orderBy(desc(workAgentSessions.lastEventAt))
		.limit(WORK_ITEM_LINKED_SESSION_LIMIT);
}

/**
 * Store a finished turn's learned lesson, which is distilled after its report
 * returns. Only a row that still holds that turn and still awaits its lesson
 * changes, so a newer report is never overwritten.
 */
export async function recordWorkAgentSessionLesson(
	db: DbQueryClient,
	params: {
		organizationId: string;
		userId: string;
		harness: WorkAgentSessionHarness;
		sessionKey: string;
		finishedAt: string;
		lesson: string | null;
		lessonStatus: "extracted" | "unavailable";
	},
): Promise<void> {
	const telemetry = workAgentSessions.telemetry;
	await db
		.update(workAgentSessions)
		.set({
			telemetry: jsonWrite(
				jsonWrite(telemetry, ["lesson"], params.lesson),
				["lessonStatus"],
				params.lessonStatus,
			) as unknown as LaneTelemetry,
		})
		.where(
			and(
				eq(workAgentSessions.organizationId, params.organizationId),
				eq(workAgentSessions.userId, params.userId),
				eq(workAgentSessions.harness, params.harness),
				eq(workAgentSessions.sessionKey, params.sessionKey),
				sql`${jsonRead(telemetry, ["finishedAt"])} = ${params.finishedAt}`,
				sql`${jsonRead(telemetry, ["lessonStatus"])} = 'pending'`,
			),
		);
}

export async function getWorkAgentSession(
	db: DbQueryClient,
	input: {
		organizationId: string;
		userId: string;
		harness: WorkAgentSessionHarness;
		sessionKey: string;
	},
) {
	const [row] = await db
		.select()
		.from(workAgentSessions)
		.where(
			and(
				eq(workAgentSessions.organizationId, input.organizationId),
				eq(workAgentSessions.userId, input.userId),
				eq(workAgentSessions.harness, input.harness),
				eq(workAgentSessions.sessionKey, input.sessionKey),
			),
		)
		.limit(1);
	return row ?? null;
}

/** Organization-visible tedi Attempts; private host transcripts are not joined. */
export async function listTediLaneSources(
	db: DbQueryClient,
	organizationId: string,
	since: string,
) {
	const attempts = await db
		.select({
			id: workAttempts.id,
			workItemId: workAttempts.workItemId,
			projectId: workItems.projectId,
			title: workItems.title,
			brief: workItems.description,
			runId: workAttempts.runId,
			startedAt: workAttempts.startedAt,
			finishedAt: workAttempts.finishedAt,
			heartbeatAt: workAttempts.heartbeatAt,
			outcome: workAttempts.outcome,
			summary: workAttempts.summary,
		})
		.from(workAttempts)
		.innerJoin(
			workItems,
			and(
				eq(workItems.id, workAttempts.workItemId),
				eq(workItems.orgId, workAttempts.orgId),
			),
		)
		.where(
			and(
				eq(workAttempts.orgId, organizationId),
				eq(workAttempts.executorType, "tedi"),
				gte(workAttempts.startedAt, since),
			),
		)
		.orderBy(desc(workAttempts.startedAt))
		.limit(200);
	const runIds = attempts.flatMap((row) => (row.runId ? [row.runId] : []));
	const costs: Array<typeof callCosts.$inferSelect> = [];
	const events: Array<typeof tediRuntimeEvents.$inferSelect> = [];
	for (let i = 0; i < runIds.length; i += 50) {
		const ids = runIds.slice(i, i + 50);
		const [callRows, eventRows] = await Promise.all([
			db
				.select()
				.from(callCosts)
				.where(
					and(
						eq(callCosts.orgId, organizationId),
						inArray(callCosts.runId, ids),
					),
				)
				.limit(2000),
			db
				.select()
				.from(tediRuntimeEvents)
				.where(
					and(
						eq(tediRuntimeEvents.organizationId, organizationId),
						inArray(tediRuntimeEvents.runId, ids),
						eq(tediRuntimeEvents.kind, "tool.started"),
					),
				)
				.limit(2000),
		]);
		costs.push(...callRows);
		events.push(...eventRows);
	}
	return { attempts, costs, events };
}
