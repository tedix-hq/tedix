import type { KernelRequestSnapshot } from "@tedix/api-contract/schemas/kernel-request";
import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { agentSessionRequests as d1AgentSessionRequests } from "../schema/agent-session-requests";
import type { WorkAgentSessionHarness } from "../schema/work-agent-sessions";
import {
	kernelRuntimeEvents as d1KernelRuntimeEvents,
	kernelRuntimeRuns as d1KernelRuntimeRuns,
} from "../schema/cognitive-runtime";
import type { DbQueryClient } from "../query-client";
import {
	anyIds,
	coreStore,
	jsonParameter,
	jsonRead,
	jsonType,
	jsonWrite,
} from "../core-store/dialect";
import { coreTable } from "../core-store/client";
import { mergeLogStoreRows, readLogStores } from "../utils/log-store";
import { prefixedColumns } from "../utils/select";
import {
	workAttempts as d1WorkAttempts,
	workItems as d1WorkItems,
} from "../schema/work-items";
import {
	kernelRequests as d1KernelRequests,
	kernelRequestEvents as d1KernelRequestEvents,
	type KernelRequestRow,
} from "../schema/kernel-requests";

export interface KernelRequestScope {
	organizationId: string;
	ownerUserId: string;
	id: string;
}
function scoped(db: DbQueryClient, s: KernelRequestScope) {
	const table = coreTable(db, d1KernelRequests);
	return and(
		eq(table.organizationId, s.organizationId),
		eq(table.ownerUserId, s.ownerUserId),
		eq(table.id, s.id),
	);
}

function requireNextAction(row: {
	snapshot: KernelRequestSnapshot;
	nextOwner: string;
	nextAction: string;
	nextDueAt?: string | null;
}) {
	const terminal =
		row.snapshot.state === "learned" || row.snapshot.state === "cancelled";
	if (
		!row.nextOwner.trim() ||
		!row.nextAction.trim() ||
		(!terminal &&
			(!row.nextDueAt || !Number.isFinite(Date.parse(row.nextDueAt))))
	)
		throw new Error(
			"Nonterminal requests require an owner, action and due time",
		);
}

export async function getKernelRequest(
	db: DbQueryClient,
	scope: KernelRequestScope,
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	return (
		await db.select().from(kernelRequests).where(scoped(db, scope)).limit(1)
	)[0];
}

/** Caller authorizes the source and supplies its durable id before recording intake. */
export async function receiveKernelRequest(
	db: DbQueryClient,
	row: typeof d1KernelRequests.$inferInsert,
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	const kernelRequestEvents = coreTable(db, d1KernelRequestEvents);
	requireNextAction(row);
	await db.batch([
		db.insert(kernelRequests).values(row).onConflictDoNothing(),
		db
			.insert(kernelRequestEvents)
			.select(
				db
					.select({
						id: kernelRequests.lastEventId,
						organizationId: kernelRequests.organizationId,
						ownerUserId: kernelRequests.ownerUserId,
						requestId: kernelRequests.id,
						version: kernelRequests.version,
						snapshot: kernelRequests.snapshot,
						createdAt: kernelRequests.updatedAt,
					})
					.from(kernelRequests)
					.where(
						and(
							scoped(db, row),
							eq(kernelRequests.lastEventId, row.lastEventId),
						),
					),
			)
			.onConflictDoNothing({
				target: [kernelRequestEvents.requestId, kernelRequestEvents.version],
			}),
	]);
	return (
		await db
			.select()
			.from(kernelRequests)
			.where(
				and(
					eq(kernelRequests.organizationId, row.organizationId),
					eq(kernelRequests.ownerUserId, row.ownerUserId),
					eq(kernelRequests.sourceKind, row.sourceKind),
					eq(kernelRequests.sourceId, row.sourceId),
				),
			)
			.limit(1)
	)[0];
}

export interface TransitionKernelRequestParams extends KernelRequestScope {
	expectedVersion: number;
	eventId: string;
	snapshot: KernelRequestSnapshot;
	nextOwner: string;
	nextAction: string;
	nextDueAt: string | null;
	now: string;
}

/** CAS and append are one atomic batch. Losing writers cannot append an event. */
export async function transitionKernelRequest(
	db: DbQueryClient,
	p: TransitionKernelRequestParams,
): Promise<KernelRequestRow | undefined> {
	const [updated] = await db.batch(
		buildKernelRequestTransitionStatements(db, p),
	);
	return updated[0];
}

/** Batch independent retry timers while retaining each request's CAS and history. */
export async function transitionKernelRequests(
	db: DbQueryClient,
	requests: TransitionKernelRequestParams[],
) {
	for (let offset = 0; offset < requests.length; offset += 20) {
		const statements = requests
			.slice(offset, offset + 20)
			.flatMap((p) => buildKernelRequestTransitionStatements(db, p));
		await db.batch([statements[0]!, ...statements.slice(1)]);
	}
}

export interface RearmKernelRequestParams extends KernelRequestScope {
	expectedVersion: number;
	/** The due time the caller observed; the re-arm applies only while it is unchanged. */
	expectedNextDueAt: string;
	nextDueAt: string;
	now: string;
}

/**
 * Push back the retry timer of requests whose source showed nothing new. The
 * snapshot, version and history stay as they are: a transition here would
 * append an event that repeats the previous one. `updated_at` still moves, so
 * the caller's backoff (next due minus updated) keeps growing. The WHERE
 * matches only the observed version and due time, so a concurrent transition
 * or re-arm wins and this one changes nothing.
 */
export async function rearmKernelRequestTimers(
	db: DbQueryClient,
	requests: RearmKernelRequestParams[],
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	for (let offset = 0; offset < requests.length; offset += 20) {
		const statements = requests.slice(offset, offset + 20).map((p) =>
			db
				.update(kernelRequests)
				.set({ nextDueAt: p.nextDueAt, updatedAt: p.now })
				.where(
					and(
						scoped(db, p),
						eq(kernelRequests.version, p.expectedVersion),
						eq(kernelRequests.nextDueAt, p.expectedNextDueAt),
					),
				),
		);
		await db.batch([statements[0]!, ...statements.slice(1)]);
	}
}

function buildKernelRequestTransitionStatements(
	db: DbQueryClient,
	p: TransitionKernelRequestParams,
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	const kernelRequestEvents = coreTable(db, d1KernelRequestEvents);
	requireNextAction(p);
	const version = p.expectedVersion + 1;
	return [
		db
			.update(kernelRequests)
			.set({
				version,
				snapshot: p.snapshot,
				nextOwner: p.nextOwner,
				nextAction: p.nextAction,
				nextDueAt: p.nextDueAt,
				lastEventId: p.eventId,
				updatedAt: p.now,
			})
			.where(and(scoped(db, p), eq(kernelRequests.version, p.expectedVersion)))
			.returning(),
		db
			.insert(kernelRequestEvents)
			.select(
				db
					.select({
						id: kernelRequests.lastEventId,
						organizationId: kernelRequests.organizationId,
						ownerUserId: kernelRequests.ownerUserId,
						requestId: kernelRequests.id,
						version: kernelRequests.version,
						snapshot: kernelRequests.snapshot,
						createdAt: kernelRequests.updatedAt,
					})
					.from(kernelRequests)
					.where(
						and(
							scoped(db, p),
							eq(kernelRequests.version, version),
							eq(kernelRequests.lastEventId, p.eventId),
						),
					),
			)
			.onConflictDoNothing({
				target: [kernelRequestEvents.requestId, kernelRequestEvents.version],
			}),
	] as const;
}

/** Internal org coordinator scan only. Source readers still enforce user/conversation ACLs. */
export async function listDueKernelRequests(
	db: DbQueryClient,
	p: { organizationId: string; now: string; limit: number },
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	return db
		.select()
		.from(kernelRequests)
		.where(
			and(
				eq(kernelRequests.organizationId, p.organizationId),
				lte(kernelRequests.nextDueAt, p.now),
			),
		)
		.orderBy(asc(kernelRequests.nextDueAt), asc(kernelRequests.id))
		.limit(Math.min(50, Math.max(1, p.limit)));
}

/** Read the same oldest-due page and its Home sources in one round trip. */
export async function listDueKernelRequestsWithHomeRuns(
	db: DbQueryClient,
	p: { organizationId: string; now: string; limit: number },
) {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItems = coreTable(db, d1WorkItems);
	const kernelRequests = coreTable(db, d1KernelRequests);
	const work = prefixedColumns(workItems, "home_work");
	const attempt = prefixedColumns(workAttempts, "home_attempt");
	const rows = await db
		.select({
			request: prefixedColumns(kernelRequests, "request"),
			homeRun: prefixedColumns(kernelRuntimeRuns, "home_run"),
			work: {
				id: work.id,
				version: work.version,
				title: work.title,
				description: work.description,
				acceptanceContract: work.acceptanceContract,
				requiredCapabilities: work.requiredCapabilities,
				requiredAuthorities: work.requiredAuthorities,
			},
			attempt: { id: attempt.id, outcome: attempt.outcome },
		})
		.from(kernelRequests)
		.leftJoin(
			kernelRuntimeRuns,
			and(
				eq(kernelRequests.sourceKind, "home"),
				eq(kernelRuntimeRuns.organizationId, kernelRequests.organizationId),
				eq(kernelRuntimeRuns.id, kernelRequests.sourceId),
			),
		)
		.leftJoin(
			workItems,
			and(
				eq(workItems.orgId, kernelRequests.organizationId),
				eq(
					workItems.id,
					sql`coalesce(${jsonRead(db, kernelRuntimeRuns.metadata, ["workItemId"])}, ${jsonRead(db, kernelRuntimeRuns.runtimeMetadata, ["workItemId"])})`,
				),
			),
		)
		.leftJoin(
			workAttempts,
			eq(
				workAttempts.id,
				db
					.select({ id: workAttempts.id })
					.from(workAttempts)
					.where(
						and(
							eq(workAttempts.orgId, kernelRequests.organizationId),
							eq(workAttempts.workItemId, workItems.id),
						),
					)
					.orderBy(desc(workAttempts.startedAt), desc(workAttempts.id))
					.limit(1),
			),
		)
		.where(
			and(
				eq(kernelRequests.organizationId, p.organizationId),
				lte(kernelRequests.nextDueAt, p.now),
			),
		)
		.orderBy(asc(kernelRequests.nextDueAt), asc(kernelRequests.id))
		.limit(Math.min(50, Math.max(1, p.limit)));
	return rows.map(({ request, homeRun, work, attempt }) => ({
		request,
		homeRun: homeRun?.id ? homeRun : null,
		work: work?.id ? work : null,
		attempt: attempt?.id ? attempt : null,
	}));
}

/** A request's history, oldest first; older events may be in the logs database. */
export async function listKernelRequestEvents(
	db: DbQueryClient,
	s: KernelRequestScope,
) {
	const read = (store: DbQueryClient) => {
		const kernelRequestEvents = coreTable(store, d1KernelRequestEvents);
		return store
			.select()
			.from(kernelRequestEvents)
			.where(
				and(
					eq(kernelRequestEvents.organizationId, s.organizationId),
					eq(kernelRequestEvents.ownerUserId, s.ownerUserId),
					eq(kernelRequestEvents.requestId, s.id),
				),
			)
			.orderBy(asc(kernelRequestEvents.version))
			.limit(100);
	};
	const pages = await readLogStores(db, read);
	if (!pages) return read(db);
	return mergeLogStoreRows(pages, {
		compare: (a, b) => a.version - b.version,
		limit: 100,
	});
}

/** Internal existing maintenance tick: discover bounded tenant coordinators with overdue state. */
export async function listDueKernelRequestOrganizations(
	db: DbQueryClient,
	now: string,
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	return (
		db
			.select({ organizationId: sql<string>`${kernelRequests.organizationId}` })
			// GROUP BY otherwise favors a full scan of the tenant-leading index.
			.from(
				coreStore(db) === "postgres"
					? kernelRequests
					: sql`${kernelRequests} INDEXED BY kernel_requests_global_due_idx`,
			)
			.where(lte(kernelRequests.nextDueAt, now))
			.groupBy(kernelRequests.organizationId)
			.orderBy(
				sql`min(${kernelRequests.nextDueAt})`,
				asc(kernelRequests.organizationId),
			)
			.limit(5)
	);
}

/** Advance only active repository timers after an authenticated observer event. */
export async function wakeRepositoryKernelRequests(
	db: DbQueryClient,
	p: {
		organizationId: string;
		targetIds: string[];
		workAttempts: boolean;
		now: string;
	},
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	// Only scheduling metadata changes: events are hints, never acceptance evidence.
	const statement = db
		.update(kernelRequests)
		.set({ nextDueAt: p.now })
		.where(
			and(
				eq(kernelRequests.organizationId, p.organizationId),
				sql`${kernelRequests.nextDueAt} > ${p.now}`,
				sql`(${p.workAttempts ? 1 : 0} = 1 and ${kernelRequests.sourceKind} = 'work_attempt' or ${
					coreStore(db) === "postgres"
						? sql`exists (select 1 from jsonb_array_elements(${jsonRead(db, kernelRequests.snapshot, ["checks"], "json")}) as c(value) where c.value->>'kind' = 'repository_delivery' and ${anyIds(db, sql`c.value->>'targetId'`, p.targetIds)})`
						: sql`exists (select 1 from json_each(${kernelRequests.snapshot}, '$.checks') as c where json_extract(c.value, '$.kind') = 'repository_delivery' and ${anyIds(db, sql`json_extract(c.value, '$.targetId')`, p.targetIds)})`
				})`,
			),
		);
	return db.run(statement.getSQL());
}

/** Atomically fence source publication against cancellation, rebriefing and successor Attempts. */
export async function publishKernelRequestReport(
	db: DbQueryClient,
	p: KernelRequestScope & {
		expectedVersion: number;
		acceptanceKey: string;
		attemptId: string;
		workItemId: string;
		intentId: string;
		conversationId: string;
		runId: string;
		messageId: string;
		payload: Record<string, JsonValue>;
		now: string;
	},
) {
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	const kernelRequests = coreTable(db, d1KernelRequests);
	await db
		.insert(kernelRuntimeEvents)
		.select(
			db
				.select({
					id: sql<string>`${p.intentId}`.as("id"),
					organizationId: kernelRequests.organizationId,
					kind: sql<"message.completed">`'message.completed'`.as("kind"),
					conversationId: sql<string>`${p.conversationId}`.as(
						"conversation_id",
					),
					runId: sql<string>`${p.runId}`.as("run_id"),
					messageId: sql<string>`${p.messageId}`.as("message_id"),
					payload: jsonParameter(db, p.payload).as("payload"),
					runtimeBackend: sql<"custom">`'custom'`.as("runtime_backend"),
					createdAt: sql<string>`${p.now}`.as("created_at"),
				})
				.from(kernelRequests)
				.where(
					and(
						scoped(db, p),
						eq(kernelRequests.version, p.expectedVersion),
						sql`${jsonRead(db, kernelRequests.snapshot, ["acceptanceKey"])} = ${p.acceptanceKey}`,
						sql`${jsonRead(db, kernelRequests.snapshot, ["delivery", "intentId"])} = ${p.intentId}`,
						sql`${jsonRead(db, kernelRequests.snapshot, ["delivery", "status"])} = 'pending'`,
						sql`EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id=${p.organizationId} AND m.descope_user_id=${p.ownerUserId} AND m.status='active')`,
						sql`(NOT EXISTS (SELECT 1 FROM kernel_conversation_grants g WHERE g.organization_id=${p.organizationId} AND g.conversation_id=${p.conversationId}) OR EXISTS (SELECT 1 FROM kernel_conversation_grants g WHERE g.organization_id=${p.organizationId} AND g.conversation_id=${p.conversationId} AND g.grantee_descope_user_id=${p.ownerUserId}))`,
						sql`EXISTS (SELECT 1 FROM work_items w WHERE w.org_id=${p.organizationId} AND w.id=${p.workItemId} AND w.disposition != 'cancelled')`,
						sql`EXISTS (SELECT 1 FROM work_attempts a WHERE a.org_id=${p.organizationId} AND a.work_item_id=${p.workItemId} AND a.id=${p.attemptId} AND a.outcome='succeeded' AND NOT EXISTS (SELECT 1 FROM work_attempts n WHERE n.org_id=a.org_id AND n.work_item_id=a.work_item_id AND n.attempt_number > a.attempt_number))`,
					),
				),
		)
		.onConflictDoNothing({ target: kernelRuntimeEvents.id });
	return (
		await db
			.select()
			.from(kernelRuntimeEvents)
			.where(
				and(
					eq(kernelRuntimeEvents.id, p.intentId),
					eq(kernelRuntimeEvents.organizationId, p.organizationId),
					eq(kernelRuntimeEvents.conversationId, p.conversationId),
					eq(kernelRuntimeEvents.runId, p.runId),
					sql`${jsonRead(db, kernelRuntimeEvents.payload, ["metadata", "requestId"])} = ${p.id}`,
				),
			)
			.limit(1)
	)[0];
}

/** Internal source adapter; public reads continue through the Home conversation ACL. */
export async function getHomeKernelRequest(
	db: DbQueryClient,
	organizationId: string,
	runId: string,
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	return (
		await db
			.select()
			.from(kernelRequests)
			.where(
				and(
					eq(kernelRequests.id, `home:${runId}`),
					eq(kernelRequests.organizationId, organizationId),
					eq(kernelRequests.sourceKind, "home"),
					eq(kernelRequests.sourceId, runId),
				),
			)
			.limit(1)
	)[0];
}

/** Field-only projection preserves concurrent run metadata and never changes execution settlement. */
export async function projectKernelRequestOnHomeRun(
	db: DbQueryClient,
	row: KernelRequestRow,
) {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	await db
		.update(kernelRuntimeRuns)
		.set({
			metadata: jsonWrite(
				db,
				jsonWrite(
					db,
					kernelRuntimeRuns.metadata,
					["kernelRequestAcceptance"],
					row.snapshot,
				),
				["kernelRequestId"],
				row.id,
			),
		})
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, row.organizationId),
				eq(kernelRuntimeRuns.id, row.sourceId),
			),
		);
}

/** Replay lookup after extraction: exact private session and source time, never an org-wide prompt scan. */
export async function listLocalRequestsForKernelCapture(
	db: DbQueryClient,
	p: {
		organizationId: string;
		userId: string;
		harness: WorkAgentSessionHarness;
		sessionKey: string;
		sourceAt: string;
	},
) {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	return db
		.select()
		.from(agentSessionRequests)
		.where(
			and(
				eq(agentSessionRequests.organizationId, p.organizationId),
				eq(agentSessionRequests.userId, p.userId),
				eq(agentSessionRequests.harness, p.harness),
				eq(agentSessionRequests.sessionKey, p.sessionKey),
				eq(agentSessionRequests.sourceAt, p.sourceAt),
			),
		)
		.orderBy(asc(agentSessionRequests.sourceKey))
		.limit(200);
}

/** Private ledger receipt; this does not assert that a local chat resumed or read a reply. */
export async function publishLocalKernelRequestReport(
	db: DbQueryClient,
	p: KernelRequestScope & {
		sourceId: string;
		expectedVersion: number;
		acceptanceKey: string;
		attemptId: string;
		workItemId: string;
		intentId: string;
		evidence: string;
		now: string;
	},
) {
	const agentSessionRequests = coreTable(db, d1AgentSessionRequests);
	const rows = await db
		.update(agentSessionRequests)
		.set({
			status: "done",
			evidence: p.evidence,
			statusChangedAt: p.now,
			updatedAt: p.now,
		})
		.where(
			and(
				eq(agentSessionRequests.organizationId, p.organizationId),
				eq(agentSessionRequests.userId, p.ownerUserId),
				eq(agentSessionRequests.id, p.sourceId),
				sql`${agentSessionRequests.status} != 'cancelled'`,
				sql`EXISTS (SELECT 1 FROM kernel_requests r WHERE r.organization_id=${p.organizationId} AND r.owner_user_id=${p.ownerUserId} AND r.id=${p.id} AND r.source_kind='agent_session_request' AND r.source_id=${p.sourceId} AND r.version=${p.expectedVersion} AND ${jsonRead(db, sql`r.snapshot`, ["acceptanceKey"])}=${p.acceptanceKey} AND ${jsonRead(db, sql`r.snapshot`, ["delivery", "intentId"])}=${p.intentId} AND ${jsonRead(db, sql`r.snapshot`, ["delivery", "status"])}='pending')`,
				sql`EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id=${p.organizationId} AND m.descope_user_id=${p.ownerUserId} AND m.status='active')`,
				sql`EXISTS (SELECT 1 FROM work_items w WHERE w.org_id=${p.organizationId} AND w.id=${p.workItemId} AND w.disposition != 'cancelled')`,
				sql`EXISTS (SELECT 1 FROM work_attempts a WHERE a.org_id=${p.organizationId} AND a.work_item_id=${p.workItemId} AND a.id=${p.attemptId} AND a.outcome='succeeded' AND NOT EXISTS (SELECT 1 FROM work_attempts n WHERE n.org_id=a.org_id AND n.work_item_id=a.work_item_id AND n.attempt_number > a.attempt_number))`,
			),
		)
		.returning();
	return rows[0];
}

/** How far back the tick looks for dispatcher settlements not yet tracked. */
export const DISPATCHER_ATTEMPT_CAPTURE_LOOKBACK_MS = 6 * 3_600_000;

/**
 * Lane-serve settlements stamp `dispatchVersion`; each terminal one enters the
 * tracker once. `since` bounds the scan on `idx_work_attempt_expiry` (a settled
 * Attempt keeps its last lease expiry).
 */
function uncapturedDispatcherAttempts(db: DbQueryClient, since: string) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	return and(
		inArray(workAttempts.runtimeState, ["finished", "failed", "expired"]),
		gte(workAttempts.expiresAt, since),
		sql`${jsonRead(db, workAttempts.metadata, ["dispatchVersion"])} IS NOT NULL`,
		sql`NOT EXISTS (SELECT 1 FROM kernel_requests r WHERE r.organization_id = ${workAttempts.orgId} AND r.owner_user_id = ${workAttempts.executorId} AND r.source_kind = 'work_attempt' AND r.source_id = ${workAttempts.id})`,
	);
}

export async function listUncapturedDispatcherAttempts(
	db: DbQueryClient,
	p: {
		organizationId: string;
		since: string;
		limit: number;
		workItemIds?: string[];
	},
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	if (p.workItemIds && p.workItemIds.length > 50)
		throw new Error("Dispatcher verification cohort is limited to 50 Work IDs");
	return db
		.select()
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, p.organizationId),
				p.workItemIds
					? // bound-params: cohort length is checked at this query boundary, maximum 50.
						inArray(workAttempts.workItemId, p.workItemIds)
					: undefined,
				uncapturedDispatcherAttempts(db, p.since),
			),
		)
		.orderBy(asc(workAttempts.expiresAt), asc(workAttempts.id))
		.limit(Math.min(20, Math.max(1, p.limit)));
}

/**
 * Internal maintenance tick: tenants with dispatcher settlements not yet
 * tracked whose active policy pack opts into delivery verification. Tenants
 * that never capture must not fill the bounded page and starve those that do.
 */
export async function listDispatcherAttemptCaptureOrganizations(
	db: DbQueryClient,
	since: string,
) {
	const workAttempts = coreTable(db, d1WorkAttempts);
	return db
		.select({ organizationId: workAttempts.orgId })
		.from(workAttempts)
		.where(
			and(
				uncapturedDispatcherAttempts(db, since),
				sql`(SELECT ${jsonRead(db, sql`p.definition`, ["kernelRequestCoordinator", "enabled"], "boolean")} = ${coreStore(db) === "postgres" ? sql`true` : sql`1`}
					AND ${jsonType(db, sql`p.definition`, ["kernelRequestCoordinator", "workAttemptDelivery"])} = 'object'
					FROM policy_packs p
					WHERE p.organization_id = ${workAttempts.orgId} AND p.status = 'active'
					ORDER BY p.version DESC LIMIT 1) = ${coreStore(db) === "postgres" ? sql`true` : sql`1`}`,
			),
		)
		.groupBy(workAttempts.orgId)
		.orderBy(asc(workAttempts.orgId))
		.limit(5);
}
