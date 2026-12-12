import { workRunBlockWait } from "./run-block";
import { workUndatedDeferralWait } from "./deferral";
import { workHasUnresolvedHumanInteraction } from "./human-wait";
import type { WorkProposalVerdict } from "@tedix/api-contract/schemas/work-proposal-triage";
import {
	WebsiteAuthorizationSchema,
	type WebsiteAuthorization,
} from "@tedix/api-contract/schemas/mcp-governance";
import {
	signOwnedChannelAuthorizationProof,
	OWNED_CHANNEL_AUTHORIZATION_PROOF_KEY,
} from "../mcp-governance";
import {
	acceptedWorkRiskLevel,
	workAcceptanceLabels,
} from "./acceptance-labels";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	containsText,
	coreStore,
	jsonRead,
	jsonParameter,
} from "../../core-store/dialect";
import { kernelRuntimeRuns } from "../../schema/cognitive-runtime";
import {
	laneDispatchHasNoSettledResult,
	laneRetryBackoff,
	workAttemptLimitAvailable,
} from "./attempt-limit";
import { dependencyBlocks, landedResultHolds } from "./dependency-readiness";
import { runtimeSubmissions } from "../../schema/runtime-submissions";
import { organizationMembers } from "../../schema/organization-members";
import { tedis } from "../../schema/tedis";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	containsCardSecret,
	CARD_SECRET_MESSAGE,
} from "@tedix/api-contract/utils/card-secrets";
import {
	type LaneDispatchPlan,
	type WorkItemReviewPolicy,
	type RuntimeAppProofTarget,
	type WorkExecutorReference,
	type WorkPlanningLabels,
	isLaneReadyExecutorReference,
	laneDispatchModelRequirement,
	workExecutorReference,
} from "@tedix/api-contract/schemas/work-items";
import { INTERNAL_WORK_PURPOSE_CONTEXTS } from "@tedix/api-contract/schemas/work-purpose-context";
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
	lte,
	lt,
	ne,
	notExists,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "../../query-client";
import { policyPacks } from "../../schema/control-plane";
import { projects } from "../../schema/projects";
import { workAdmissions, workCaseItems } from "../../schema/work-factory";
import { kernelRequests } from "../../schema/kernel-requests";
import {
	type WorkItem,
	type WorkItemDisposition,
	type WorkItemAcceptanceContract,
	type WorkItemAccountabilityPrincipalType,
	type WorkItemClass,
	type WorkItemKind,
	type WorkItemPriority,
	type WorkItemRiskLevel,
	workAttempts,
	workEvents,
	workItemComments,
	workItemOrgCounts,
	workItemRelations,
	workItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import { isRunStopHeld, selectedStoredColumns } from "./factory-state";
import { normalizeWorkItemRow } from "./normalization";
import {
	ownerWorkApprovalStatements,
	planningApprovalVersion,
} from "./planning-approval";
import {
	acceptanceRenewedPurposeExpiry,
	purposeBoundingParent,
} from "./purpose";
import { TaskContractTermsSchema } from "@tedix/api-contract/schemas/task-contract-terms";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	defaultWorkReviewPolicy,
	assertWorkReviewPolicyChange,
	normalizeWorkReviewPolicy,
	settlementVerification,
	workReviewPolicy,
} from "./hand-in";
import {
	buildInboxProjectStatements,
	getProjectByIdForOrganization,
} from "../projects";
import { resolveWorkItemSteward } from "./stewardship";
import { retireDecisionReviews } from "./decision-review-retirement";
import { buildRetireDecidedProposalDigestsStatement } from "./proposal-digests";
import {
	appendOpenShipAlert,
	shipRunRepository,
	shipStepScope,
} from "./ship-alerts";

export interface CreateWorkItemParams {
	id: string;
	orgId: string;
	/** Supplied by authenticated ingress, never from request metadata. */
	createdBy?: WorkActor;
	title: string;
	description?: string;
	workKind?: WorkItemKind;
	riskLevel?: WorkItemRiskLevel;
	reviewPolicy?: WorkItemReviewPolicy;
	approvalReviewerId?: string;
	requiredCapabilities?: string[];
	requiredAuthorities?: string[];
	accountableOwnerType?: WorkItemAccountabilityPrincipalType;
	accountableOwnerId?: string;
	stewardType?: WorkItemAccountabilityPrincipalType;
	stewardId?: string;
	priority?: WorkItemPriority;
	objectiveId?: string;
	workClass?: WorkItemClass;
	purposeExceptionExpiresAt?: string;
	projectId?: string;
	parentWorkItemId?: string;
	executorType?: "human" | "tedi" | "external_agent" | "team" | "organization";
	executorId?: string;
	dispatchState?: "held" | "ready";
	delegationDepth?: number;
	maxAttempts?: number;
	rootWorkItemId?: string;
	rootGoal?: string;
	budgetShareMicros?: number;
	sourceSessionKey?: string;
	sourceIntentId?: string;
	dueDate?: string;
	deadline?: string;
	startAt?: string;
	durationDays?: number;
	provenance?: Record<string, JsonValue>;
	metadata?: Record<string, JsonValue>;
	createdAt: string;
}

/** Ledger row for a changed Work executor; feeds the `work.item.assigned` event. */
export const WORK_ASSIGNED_EVENT_TYPE = "work.assigned";

/** Executor identifiers only; never the Work text or dispatch notes. */
export function workAssignmentPayload(
	to: { type: string; id: string },
	from?: { executorType: string | null; executorId: string | null } | null,
): Record<string, JsonValue> {
	return {
		executor: { type: to.type, id: to.id },
		previousExecutor:
			from?.executorType && from.executorId
				? { type: from.executorType, id: from.executorId }
				: null,
	};
}

export function lifecycleEventInsert(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		disposition: WorkItemDisposition;
		expectedVersion: number;
		specificationUpdateId?: string;
		proposalDecisionId?: string;
		requiresPreviousWrite?: boolean;
		eventId?: string;
		eventType: string;
		actor: WorkActor;
		occurredAt: string;
		payload?: Record<string, JsonValue>;
	},
) {
	const storeWorkEvents = coreTable(db, workEvents);
	const storeWorkItems = coreTable(db, workItems);
	const eventId = params.eventId ?? crypto.randomUUID();
	noteWorkItemChange(params.orgId, params.workItemId);
	return db.insert(storeWorkEvents).select(
		db
			.select({
				id: sql<string>`${eventId}`.as("id"),
				orgId: storeWorkItems.orgId,
				workItemId: storeWorkItems.id,
				attemptId: sql<null>`NULL`.as("attempt_id"),
				eventType: sql<string>`${params.eventType}`.as("event_type"),
				actorType: sql<typeof params.actor.type>`${params.actor.type}`.as(
					"actor_type",
				),
				actorId: sql<string>`${params.actor.id}`.as("actor_id"),
				actorSessionId: sql<
					string | null
				>`${params.actor.sessionId ?? null}`.as("actor_session_id"),
				payload: sql<Record<string, JsonValue>>`${jsonParameter(db, {
					...params.payload,
					...(params.actor.delegatedCompletion
						? {
								onBehalfOf: params.actor.delegatedCompletion.onBehalfOf,
								delegatedAttemptId: params.actor.delegatedCompletion.attemptId,
							}
						: {}),
					workItemVersion: params.expectedVersion,
				})}`.as("payload"),
				occurredAt: sql<string>`${params.occurredAt}`.as("occurred_at"),
			})
			.from(storeWorkItems)
			.where(
				and(
					eq(storeWorkItems.orgId, params.orgId),
					eq(storeWorkItems.id, params.workItemId),
					eq(storeWorkItems.disposition, params.disposition),
					eq(storeWorkItems.version, params.expectedVersion),
					params.requiresPreviousWrite ? sql`changes() = 1` : undefined,
					params.proposalDecisionId === undefined
						? undefined
						: sql`${jsonRead(db, storeWorkItems.metadata, ["proposalDecisionId"])} = ${params.proposalDecisionId}`,
					params.specificationUpdateId === undefined
						? undefined
						: sql`${jsonRead(db, storeWorkItems.metadata, ["specificationUpdateId"])}=${params.specificationUpdateId}`,
				),
			),
	);
}

function dispatchReceiptInsert(
	db: DbQueryClient,
	item: WorkItem,
	executor: string,
	at: string,
	receiptId: string,
) {
	const storeWorkItemComments = coreTable(db, workItemComments);
	const storeWorkItems = coreTable(db, workItems);
	return db.insert(storeWorkItemComments).select(
		db
			.select({
				id: sql<string>`${receiptId}`.as("id"),
				workItemId: storeWorkItems.id,
				orgId: storeWorkItems.orgId,
				authorType: sql<string>`'system'`.as("author_type"),
				authorId: sql<string>`'lane-dispatch'`.as("author_id"),
				body: sql<string>`${`Dispatched to ${executor} at ${at}`}`.as("body"),
				metadata: sql<Record<string, JsonValue>>`'{}'`.as("metadata"),
				createdAt: sql<string>`${at}`.as("created_at"),
			})
			.from(storeWorkItems)
			.where(
				and(
					eq(storeWorkItems.orgId, item.orgId),
					eq(storeWorkItems.id, item.id),
					eq(storeWorkItems.version, item.version + 1),
					eq(storeWorkItems.updatedAt, at),
					sql`${jsonRead(db, storeWorkItems.metadata, ["laneDispatchReceiptId"])} = ${receiptId}`,
				),
			),
	);
}

export async function createWorkItem(
	db: DbQueryClient,
	params: CreateWorkItemParams,
): Promise<WorkItem> {
	const storeWorkEvents = coreTable(db, workEvents);
	const storeWorkItems = coreTable(db, workItems);
	const stewardship = await resolveWorkItemSteward(db, params);
	const metadata = params.metadata;
	if (
		params.workKind === "incident" &&
		(metadata?.source === "cloud-ops-ship" ||
			metadata?.source === "cloud-ops-postdeploy-smoke") &&
		typeof metadata.failedJob === "string" &&
		typeof metadata.productSha === "string" &&
		typeof metadata.runUrl === "string"
	) {
		const repository = shipRunRepository(metadata.runUrl);
		if (repository) {
			const existing = await appendOpenShipAlert(db, {
				orgId: params.orgId,
				scope: and(
					shipStepScope(db, repository),
					sql`${jsonRead(db, storeWorkItems.metadata, ["failedJob"])} = ${metadata.failedJob}`,
				),
				sha: metadata.productSha,
				runUrl: metadata.runUrl,
				now: params.createdAt,
				metadata,
			});
			if (existing) return normalizeWorkItemRow(existing);
		}
	}
	const { createdBy, approvalReviewerId, ...values } = params;
	// Unspecified review keeps the normal escalation rules; only a human can opt out.
	const storedMetadata = { ...params.metadata };
	delete storedMetadata.reviewSkippedByUser;
	if (createdBy?.type === "user" && params.reviewPolicy === "none")
		storedMetadata.reviewSkippedByUser = true;
	const insert = db
		.insert(storeWorkItems)
		.values({
			...values,
			...stewardship,
			disposition: "proposed",
			workKind: params.workKind ?? "other",
			riskLevel: params.riskLevel ?? "medium",
			reviewPolicy:
				normalizeWorkReviewPolicy(params.reviewPolicy) ??
				defaultWorkReviewPolicy(params.riskLevel),
			reviewerId: approvalReviewerId,
			reviewerType: approvalReviewerId ? "user" : undefined,
			requiredCapabilities: params.requiredCapabilities ?? [],
			requiredAuthorities: params.requiredAuthorities ?? [],
			admissionSpecRevision: crypto.randomUUID(),
			priority: params.priority ?? "normal",
			provenance: params.provenance ?? {},
			metadata: storedMetadata,
		})
		.returning(selectedStoredColumns(db, workItems, workItemStoredColumns));
	const rows = createdBy
		? (
				await db.batch([
					insert,
					db.insert(storeWorkEvents).values({
						id: crypto.randomUUID(),
						orgId: params.orgId,
						workItemId: params.id,
						eventType: "work.created",
						actorType: createdBy.type,
						actorId: createdBy.id,
						actorSessionId: createdBy.sessionId,
						payload: {
							workItemVersion: 1,
							priority: { from: null, to: params.priority ?? "normal" },
							// Work created with an executor is also `work.item.assigned`.
							...(params.executorType && params.executorId
								? workAssignmentPayload({
										type: params.executorType,
										id: params.executorId,
									})
								: {}),
						},
						occurredAt: params.createdAt,
					}),
				])
			)[0]
		: await insert;
	const row = rows[0];
	if (!row) throw new Error("Work Item insert returned no row");
	if (createdBy) announceCommittedWorkItemChange(row.orgId, row.id);
	return normalizeWorkItemRow(row);
}

export async function getWorkItemById(
	db: DbQueryClient,
	workItemId: string,
	orgId?: string,
): Promise<WorkItem | null> {
	const storeWorkItems = coreTable(db, workItems);
	const row =
		(
			await db
				.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
				.from(storeWorkItems)
				.where(
					and(
						eq(storeWorkItems.id, workItemId),
						orgId ? eq(storeWorkItems.orgId, orgId) : undefined,
					),
				)
				.limit(1)
		)[0] ?? null;
	return row ? normalizeWorkItemRow(row) : null;
}

export async function getWorkItemsByIds(
	db: DbQueryClient,
	params: { orgId: string; ids: string[] },
): Promise<WorkItem[]> {
	const storeWorkItems = coreTable(db, workItems);
	if (!params.ids.length) return [];
	const rows = await db
		.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
		.from(storeWorkItems)
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				anyIds(db, storeWorkItems.id, params.ids),
			),
		);
	return rows.map(normalizeWorkItemRow);
}

/** Resolve the idempotency key used by Home and other durable producers. */
export async function getWorkItemBySourceIntentId(
	db: DbQueryClient,
	params: { orgId: string; sourceIntentId: string },
): Promise<WorkItem | null> {
	const storeWorkItems = coreTable(db, workItems);
	const row =
		(
			await db
				.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
				.from(storeWorkItems)
				.where(
					and(
						eq(storeWorkItems.orgId, params.orgId),
						eq(storeWorkItems.sourceIntentId, params.sourceIntentId),
					),
				)
				.limit(1)
		)[0] ?? null;
	return row ? normalizeWorkItemRow(row) : null;
}

export interface ListWorkItemsOptions {
	orgId: string;
	projectId?: string | null;
	parentWorkItemId?: string | null;
	disposition?: WorkItem["disposition"];
	workKind?: WorkItemKind;
	limit?: number;
}

export async function listWorkItems(
	db: DbQueryClient,
	options: ListWorkItemsOptions,
): Promise<WorkItem[]> {
	const storeWorkItems = coreTable(db, workItems);
	const rows = await db
		.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
		.from(storeWorkItems)
		.where(
			and(
				eq(storeWorkItems.orgId, options.orgId),
				options.projectId === undefined
					? undefined
					: options.projectId === null
						? isNull(storeWorkItems.projectId)
						: eq(storeWorkItems.projectId, options.projectId),
				options.parentWorkItemId === undefined
					? undefined
					: options.parentWorkItemId === null
						? isNull(storeWorkItems.parentWorkItemId)
						: eq(storeWorkItems.parentWorkItemId, options.parentWorkItemId),
				options.disposition
					? eq(storeWorkItems.disposition, options.disposition)
					: undefined,
				options.workKind
					? eq(storeWorkItems.workKind, options.workKind)
					: undefined,
			),
		)
		.orderBy(desc(storeWorkItems.createdAt))
		.limit(options.limit ?? 100);
	return rows.map(normalizeWorkItemRow);
}

/**
 * Exclusive upper bound for a BINARY-collation prefix scan: the prefix with its
 * final code unit incremented. `id >= prefix AND id < successor` is exactly
 * `id LIKE 'prefix%'` for a TEXT PRIMARY KEY, and — unlike LIKE — SQLite can
 * satisfy it from the primary-key index instead of scanning the whole org.
 */
function prefixUpperBound(prefix: string): string {
	const last = prefix.charCodeAt(prefix.length - 1);
	return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

const FULL_UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function normalizeWorkItemShortIds(
	shortIds: readonly string[],
): string[] {
	return [...new Set(shortIds.map((id) => id.toLowerCase()))]
		.filter((id) => /^[0-9a-f]{8}$/.test(id))
		.slice(0, 20);
}

export function buildWorkItemTitlesByShortIdsStatement(
	db: DbQueryClient,
	params: { orgId: string; shortIds: readonly string[] },
) {
	const storeWorkItems = coreTable(db, workItems);
	return db
		.select({ id: storeWorkItems.id, title: storeWorkItems.title })
		.from(storeWorkItems)
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				or(
					...params.shortIds.map((id) =>
						and(
							gte(storeWorkItems.id, id),
							lt(storeWorkItems.id, prefixUpperBound(id)),
						),
					),
				),
			),
		)
		.limit(params.shortIds.length * 2);
}

export function matchWorkItemTitlesByShortIds(
	shortIds: readonly string[],
	rows: ReadonlyArray<{ id: string; title: string }>,
): Array<{ shortId: string; title: string }> {
	return shortIds.flatMap((shortId) => {
		const [match, ...others] = rows.filter((row) => row.id.startsWith(shortId));
		return match && !others.length ? [{ shortId, title: match.title }] : [];
	});
}

/**
 * Titles for 8-character short ids quoted in text. A short id that matches
 * no Work Item, or more than one, is left out.
 */
export async function listWorkItemTitlesByShortIds(
	db: DbQueryClient,
	params: { orgId: string; shortIds: readonly string[] },
): Promise<Array<{ shortId: string; title: string }>> {
	const shortIds = normalizeWorkItemShortIds(params.shortIds);
	if (!shortIds.length) return [];
	const rows = await buildWorkItemTitlesByShortIdsStatement(db, {
		orgId: params.orgId,
		shortIds,
	});
	return matchWorkItemTitlesByShortIds(shortIds, rows);
}

export interface ListWorkItemsPageOptions {
	orgId: string;
	executor?: string | string[];
	executorType?: WorkExecutorReference["type"];
	dispatchReadyOnly?: boolean;
	/** The instant `dispatchReadyOnly` compares start dates with; defaults to now. */
	now?: string;
	projectId?: string | null;
	epicId?: string;
	parentWorkItemId?: string | null;
	disposition?: WorkItem["disposition"];
	/** Leave out rows with this disposition, e.g. proposals still in triage. */
	excludeDisposition?: WorkItem["disposition"];
	openOnly?: boolean;
	withoutWorkGroup?: boolean;
	goalId?: string;
	workKind?: WorkItemKind;
	objectiveId?: string;
	workClass?: WorkItemClass;
	/** Exact accountable owner identity, of any owner type. */
	accountableOwnerId?: string;
	/** true: only rows with an objective; false: only rows without one. */
	objectiveLinked?: boolean;
	/** Lowercase id fragment (6-36 chars of `[0-9a-f-]`), matched in SQL. */
	idPrefix?: string;
	/** Case-insensitive title substring; LIKE wildcards stay literal. */
	titleContains?: string;
	searchText?: string;
	/** Exactly this priority. */
	priority?: WorkItemPriority;
	/**
	 * Exclude records with metadata.agentSession or a metadata.purposeContext
	 * in `INTERNAL_WORK_PURPOSE_CONTEXTS` before pagination. This coarse prefilter
	 * is not authorization or a complete customer-visibility decision.
	 */
	customerVisiblePreFilter?: boolean;
	/** Critical or high priority, or own due date or deadline no later than this instant. */
	mattersThrough?: string;
	/** Only work marked as unfiled that still has no project. */
	needsProject?: boolean;
	/** Accepted Work handed in for this user's approval. */
	awaitingApprovalBy?: string;
	/** Keep rows whose last change (updated_at, else created_at) is at or after this instant. */
	changedSince?: string;
	/** Keep rows whose last change (updated_at, else created_at) is at or before this instant. */
	changedUntil?: string;
	openOrFinishedSince?: string;
	sortBy?: "completion";
	limit?: number;
	offset?: number;
}

export interface ListWorkItemsPageResult {
	data: WorkItem[];
	/** Exact `COUNT(*)` over the filtered set — never a window size. */
	total: number;
}

function titleSubstringFilter(
	db: DbQueryClient,
	titleContains: string | undefined,
) {
	const items = coreTable(db, workItems);
	if (!titleContains) return undefined;
	// MATCH phrases escape quotes, not LIKE wildcards, and have no D1 LIKE
	// length cap. Trigrams cannot find strings shorter than three code points.
	const indexed =
		[...titleContains].length >= 3 && !titleContains.includes("\0");
	return and(
		indexed && coreStore(db) === "d1"
			? sql`${items}.rowid IN (SELECT rowid FROM work_item_title_search WHERE work_item_title_search MATCH ${`"${titleContains.replaceAll('"', '""')}"`})`
			: undefined,
		// Keep SQLite's existing lower/instr semantics, including literal % and _.
		coreStore(db) === "d1"
			? containsText(db, sql`lower(${items.title})`, titleContains)
			: sql`translate(${items.title}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE ${`%${titleContains.replace(/[\\%_]/g, "\\$&")}%`} ESCAPE '\\'`,
	);
}

function workTextFilter(db: DbQueryClient, query: string | undefined) {
	if (query === undefined) return undefined;
	const words = query.match(/[\p{L}\p{N}]+/gu);
	if (!words) return sql`false`;
	const items = coreTable(db, workItems);
	if (coreStore(db) === "d1") {
		const terms = words.map((word) => `"${word}"`).join(" AND ");
		return sql`${items}.rowid IN (
			SELECT rowid FROM work_item_text_search
			WHERE work_item_text_search MATCH ${`title : (${terms}) OR description : (${terms})`}
		)`;
	}
	const terms = words.join(" & ");
	// Match the expressions in the Postgres text search indexes.
	return or(
		sql`to_tsvector('simple', regexp_replace(${items.title}, '[^[:alnum:]]+', ' ', 'g')) @@ to_tsquery('simple', ${terms})`,
		sql`to_tsvector('simple', regexp_replace(${items.description}, '[^[:alnum:]]+', ' ', 'g')) @@ to_tsquery('simple', ${terms})`,
	);
}

/**
 * One board page with EVERY filter applied in SQL and an exact count.
 *
 * The predecessor read a fixed 1,000-row window and then filtered and paged it
 * in memory, so `total` reported the window size, `idPrefix` could not see a row
 * older than the newest 1,000 of its disposition, and every count was a
 * count-within-the-window. It lied coherently, which is why two remediation
 * cohorts were sized 9x and 13x too small before anyone noticed. Nothing here
 * may reintroduce a prefetch: the ORDER BY carries `id` as a deterministic
 * tie-break so offset pages stay stable across equal `created_at` values.
 */
export async function listWorkItemsPage(
	db: DbQueryClient,
	options: ListWorkItemsPageOptions,
): Promise<ListWorkItemsPageResult> {
	const storeWorkItems = coreTable(db, workItems);
	const storeWorkItemOrgCounts = coreTable(db, workItemOrgCounts);
	const storeProjects = coreTable(db, projects);
	const relation = alias(coreTable(db, workItemRelations), "relation");
	const blocker = alias(storeWorkItems, "blocker");
	const liveAttempt = alias(coreTable(db, workAttempts), "live_attempt");
	const caseItems = coreTable(db, workCaseItems);
	const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
	const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
	const idPrefix = options.idPrefix?.trim().toLowerCase();
	const dispatchNow = options.now ?? new Date().toISOString();
	const titleContains = options.titleContains?.toLowerCase();
	const executors = Array.isArray(options.executor)
		? options.executor
		: options.executor
			? [options.executor]
			: undefined;
	if (executors && (executors.length < 1 || executors.length > 10))
		throw new Error("Executor filter requires between 1 and 10 values");
	// Accepted Work no one assigned is the default lane's: an any-local filter
	// lists it, so older backlog and every kind reaches a lane without a rewrite.
	const defaultLane =
		options.dispatchReadyOnly === true &&
		!options.executorType &&
		executors?.includes("any-local") === true;
	const executorLess = and(
		eq(storeWorkItems.disposition, "accepted"),
		isNull(storeWorkItems.executorType),
		isNull(storeWorkItems.executorId),
		isNull(storeWorkItems.dispatchState),
	);
	const filters = [
		options.epicId
			? exists(
					db
						.select({ one: sql`1` })
						.from(caseItems)
						.where(
							and(
								eq(caseItems.orgId, options.orgId),
								eq(caseItems.caseId, options.epicId),
								eq(caseItems.workItemId, storeWorkItems.id),
							),
						),
				)
			: undefined,
		options.projectId === undefined
			? undefined
			: options.projectId === null
				? isNull(storeWorkItems.projectId)
				: eq(storeWorkItems.projectId, options.projectId),
		options.parentWorkItemId === undefined
			? undefined
			: options.parentWorkItemId === null
				? isNull(storeWorkItems.parentWorkItemId)
				: eq(storeWorkItems.parentWorkItemId, options.parentWorkItemId),
		options.disposition
			? eq(storeWorkItems.disposition, options.disposition)
			: undefined,
		options.excludeDisposition
			? ne(storeWorkItems.disposition, options.excludeDisposition)
			: undefined,
		options.openOnly
			? inArray(storeWorkItems.disposition, ["proposed", "accepted"])
			: undefined,
		options.withoutWorkGroup
			? notExists(
					db
						.select({ one: sql`1` })
						.from(caseItems)
						.where(
							and(
								eq(caseItems.orgId, storeWorkItems.orgId),
								eq(caseItems.workItemId, storeWorkItems.id),
							),
						),
				)
			: undefined,
		options.goalId
			? or(
					eq(storeWorkItems.objectiveId, options.goalId),
					exists(
						db
							.select({ one: sql`1` })
							.from(storeProjects)
							.where(
								and(
									eq(storeProjects.orgId, storeWorkItems.orgId),
									eq(storeProjects.id, storeWorkItems.projectId),
									eq(storeProjects.objectiveId, options.goalId),
								),
							),
					),
				)
			: undefined,
		// One clause per executor, each on type and id, so a type filter keeps
		// the shape the dispatch index already serves.
		executors
			? or(
					defaultLane ? executorLess : undefined,
					...executors.map((executor) => {
						if (options.executorType)
							return and(
								eq(storeWorkItems.executorType, options.executorType),
								eq(storeWorkItems.executorId, executor),
							);
						const reference = workExecutorReference(executor);
						if (executor === "human" || executor === "tedi")
							return eq(storeWorkItems.executorType, reference.type);
						return and(
							eq(storeWorkItems.executorType, reference.type),
							eq(storeWorkItems.executorId, reference.id),
						);
					}),
				)
			: options.executorType
				? eq(storeWorkItems.executorType, options.executorType)
				: undefined,
		options.dispatchReadyOnly
			? defaultLane
				? or(sql`${storeWorkItems.dispatchState} = 'ready'`, executorLess)
				: sql`${storeWorkItems.dispatchState} = 'ready'`
			: undefined,
		options.dispatchReadyOnly
			? and(
					isNull(storeWorkItems.handedInAt),
					workAttemptLimitAvailable(db),
					sql`${laneRetryBackoff(db, dispatchNow)} IS NULL`,
					laneDispatchHasNoSettledResult(db),
					sql`NOT ${landedResultHolds(db, storeWorkItems.orgId, storeWorkItems.id)}`,
				)
			: undefined,
		options.dispatchReadyOnly
			? and(
					sql`${workRunBlockWait(db, dispatchNow)} IS NULL`,
					sql`${workUndatedDeferralWait(db)} IS NULL`,
				)
			: undefined,
		options.dispatchReadyOnly
			? notExists(
					db
						.select({ one: sql`1` })
						.from(relation)
						.innerJoin(
							blocker,
							and(
								eq(blocker.orgId, relation.orgId),
								eq(blocker.id, relation.fromWorkItemId),
							),
						)
						.where(
							and(
								eq(relation.orgId, storeWorkItems.orgId),
								eq(relation.toWorkItemId, storeWorkItems.id),
								eq(relation.relationType, "blocks").inlineParams(),
								dependencyBlocks(
									db,
									{
										orgId: relation.orgId,
										fromId: relation.fromWorkItemId,
										toId: relation.toWorkItemId,
										metadata: relation.metadata,
									},
									blocker,
								),
							),
						),
				)
			: undefined,
		// An unexpired Attempt owns the Work; admission answers already_running.
		options.dispatchReadyOnly
			? notExists(
					db
						.select({ one: sql`1` })
						.from(liveAttempt)
						.where(
							and(
								eq(liveAttempt.orgId, storeWorkItems.orgId),
								eq(liveAttempt.workItemId, storeWorkItems.id),
								inArray(liveAttempt.runtimeState, [
									"queued",
									"running",
									"waiting",
									"retrying",
								]).inlineParams(),
								gt(liveAttempt.expiresAt, dispatchNow),
							),
						),
				)
			: undefined,
		options.dispatchReadyOnly
			? sql`NOT ${workHasUnresolvedHumanInteraction(db, dispatchNow)}`
			: undefined,
		// Work whose start date is still ahead is not offered to a runner.
		options.dispatchReadyOnly
			? or(
					isNull(storeWorkItems.startAt),
					lte(storeWorkItems.startAt, dispatchNow),
				)
			: undefined,
		options.workKind
			? eq(storeWorkItems.workKind, options.workKind)
			: undefined,
		options.objectiveId
			? eq(storeWorkItems.objectiveId, options.objectiveId)
			: undefined,
		options.workClass
			? eq(storeWorkItems.workClass, options.workClass)
			: undefined,
		// The org's dominant owner otherwise fills every page, so an owner's
		// items must be selected before paging, not filtered from a page.
		options.accountableOwnerId
			? eq(storeWorkItems.accountableOwnerId, options.accountableOwnerId)
			: undefined,
		options.objectiveLinked === undefined
			? undefined
			: options.objectiveLinked
				? isNotNull(storeWorkItems.objectiveId)
				: isNull(storeWorkItems.objectiveId),
		// A complete id is an exact primary-key lookup; anything shorter is an
		// index-backed range over the prefix. Neither depends on the row's age.
		idPrefix
			? FULL_UUID_PATTERN.test(idPrefix)
				? eq(storeWorkItems.id, idPrefix)
				: and(
						gte(storeWorkItems.id, idPrefix),
						lt(storeWorkItems.id, prefixUpperBound(idPrefix)),
					)
			: undefined,
		titleSubstringFilter(db, titleContains),
		workTextFilter(db, options.searchText),
		options.priority
			? eq(storeWorkItems.priority, options.priority)
			: undefined,
		options.customerVisiblePreFilter
			? and(
					sql`${jsonRead(db, storeWorkItems.metadata, ["agentSession"])} IS NULL`,
					or(
						sql`${jsonRead(db, storeWorkItems.metadata, ["purposeContext"])} IS NULL`,
						notInArray(
							sql`${jsonRead(db, storeWorkItems.metadata, ["purposeContext"])}`,
							[...INTERNAL_WORK_PURPOSE_CONTEXTS],
						),
					),
				)
			: undefined,
		options.mattersThrough
			? or(
					inArray(storeWorkItems.priority, ["urgent", "high"]),
					and(
						isNotNull(storeWorkItems.deadline),
						lte(storeWorkItems.deadline, options.mattersThrough),
					),
					and(
						isNotNull(storeWorkItems.dueDate),
						lte(storeWorkItems.dueDate, options.mattersThrough),
					),
				)
			: undefined,
		options.needsProject
			? and(
					isNull(storeWorkItems.projectId),
					sql`${jsonRead(db, storeWorkItems.metadata, ["needsProject"], "boolean")} = ${coreStore(db) === "d1" ? sql`1` : sql`true`}`,
				)
			: undefined,
		options.awaitingApprovalBy
			? and(
					eq(storeWorkItems.disposition, "accepted"),
					isNotNull(storeWorkItems.handedInAt),
					eq(storeWorkItems.reviewPolicy, "approval"),
					eq(storeWorkItems.reviewerType, "user"),
					eq(storeWorkItems.reviewerId, options.awaitingApprovalBy),
				)
			: undefined,
		// A never-updated row's last change is its creation.
		options.changedSince
			? gte(
					sql`COALESCE(${storeWorkItems.updatedAt}, ${storeWorkItems.createdAt})`,
					options.changedSince,
				)
			: undefined,
		options.changedUntil
			? lte(
					sql`COALESCE(${storeWorkItems.updatedAt}, ${storeWorkItems.createdAt})`,
					options.changedUntil,
				)
			: undefined,
		options.openOrFinishedSince
			? or(
					inArray(storeWorkItems.disposition, ["proposed", "accepted"]),
					and(
						eq(storeWorkItems.disposition, "completed"),
						gte(
							sql`COALESCE(${storeWorkItems.completedAt}, ${storeWorkItems.landedAt})`,
							options.openOrFinishedSince,
						),
					),
				)
			: undefined,
	];
	// Drive D1 text search from FTS rowids instead of scanning the org index.
	const orgFilter =
		options.searchText !== undefined && coreStore(db) === "d1"
			? sql`+${storeWorkItems.orgId} = ${options.orgId}`
			: eq(storeWorkItems.orgId, options.orgId);
	const where = and(orgFilter, ...filters);
	// Priority precedes the existing source, due-date and age ordering.
	const listOrder = options.dispatchReadyOnly
		? [
				sql`CASE ${storeWorkItems.priority} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`,
				sql`coalesce(${jsonRead(db, storeWorkItems.metadata, ["source"])}, '') NOT IN ('tedi.start_agent_run', 'os.workspace.start_run')`,
				sql`${storeWorkItems.dueDate} IS NULL`,
				asc(storeWorkItems.dueDate),
				asc(storeWorkItems.createdAt),
				asc(storeWorkItems.id),
			]
		: options.sortBy === "completion"
			? [
					sql`COALESCE(${storeWorkItems.completedAt}, ${storeWorkItems.landedAt}, ${storeWorkItems.updatedAt}, ${storeWorkItems.createdAt}) DESC`,
					desc(storeWorkItems.id),
				]
			: [
					sql`CASE ${storeWorkItems.priority} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`,
					desc(storeWorkItems.createdAt),
					desc(storeWorkItems.id),
				];
	const filtered = filters.some((filter) => filter !== undefined);
	// A filtered page carries its exact total in a windowed count over the
	// matching set, computed before LIMIT/OFFSET: the page and the count used
	// to run the same scan as two statements (each read ~34,000 rows per call
	// on Postgres, 29 Nov 2026). The windowed form reads the set once; only an
	// out-of-range page returns no row to carry it and pays a second count.
	// Keep descriptions, metadata and contracts out of the window and sort.
	// Fetch the stored columns only for the IDs on this page.
	const page = db
		.select({
			id: storeWorkItems.id,
			filteredTotal: (filtered ? sql<number>`count(*) over ()` : sql<number>`0`)
				.mapWith(Number)
				.as("filtered_total"),
		})
		.from(storeWorkItems)
		.where(where)
		.orderBy(...listOrder)
		.limit(limit)
		.offset(offset)
		.as("page");
	const rows = await db
		.select({
			...selectedStoredColumns(db, workItems, workItemStoredColumns),
			filteredTotal: page.filteredTotal,
		})
		.from(page)
		.innerJoin(storeWorkItems, eq(storeWorkItems.id, page.id))
		.orderBy(...listOrder);
	let total: number;
	if (!filtered) {
		// With no filter the total is the organization's whole Work, which
		// database triggers keep exact in one row; counting it read every Work
		// Item of the organization (about 28,000 rows per call on 17 Nov 2026).
		const [counted] = await db
			.select({ total: storeWorkItemOrgCounts.total })
			.from(storeWorkItemOrgCounts)
			.where(eq(storeWorkItemOrgCounts.orgId, options.orgId));
		total = Number(counted?.total ?? 0);
	} else if (rows.length > 0 || offset === 0) {
		total = Number(rows[0]?.filteredTotal ?? 0);
	} else {
		const [counted] = await db
			.select({ total: sql<number>`count(*)` })
			.from(storeWorkItems)
			.where(where);
		total = Number(counted?.total ?? 0);
	}
	return {
		data: rows.map((row) => {
			const { filteredTotal: _filteredTotal, ...item } = row;
			return normalizeWorkItemRow(
				defaultLane && !item.executorType && !item.executorId
					? { ...item, executorType: "external_agent", executorId: "any-local" }
					: item,
			);
		}),
		total,
	};
}

/** Uncapped goal-loop counts with a bounded operator-facing outstanding preview. */
export async function getGoalLoopWorkItemSnapshot(
	db: DbQueryClient,
	params: {
		orgId: string;
		objectiveId: string;
		outstandingPreviewLimit?: number;
	},
): Promise<{
	total: number;
	doneCount: number;
	outstandingCount: number;
	outstandingIds: string[];
}> {
	const storeWorkItems = coreTable(db, workItems);
	const previewLimit = Math.max(
		0,
		Math.min(Math.trunc(params.outstandingPreviewLimit ?? 100), 500),
	);
	const scoped = db.$with("scoped").as(
		db
			.select({
				id: storeWorkItems.id,
				disposition: storeWorkItems.disposition,
				createdAt: storeWorkItems.createdAt,
			})
			.from(storeWorkItems)
			.where(
				and(
					eq(storeWorkItems.orgId, params.orgId),
					eq(storeWorkItems.objectiveId, params.objectiveId),
				),
			),
	);
	const counts = db.$with("counts").as(
		db
			.select({
				total: sql<unknown>`COUNT(*)`.as("total"),
				doneCount:
					sql<unknown>`COALESCE(SUM(CASE WHEN ${scoped.disposition} = 'completed' THEN 1 ELSE 0 END), 0)`.as(
						"done_count",
					),
				outstandingCount:
					sql<unknown>`COALESCE(SUM(CASE WHEN ${scoped.disposition} != 'completed' THEN 1 ELSE 0 END), 0)`.as(
						"outstanding_count",
					),
			})
			.from(scoped),
	);
	const outstandingPreview = db
		.$with("outstanding_preview")
		.as(
			db
				.select({ id: scoped.id })
				.from(scoped)
				.where(ne(scoped.disposition, "completed"))
				.orderBy(scoped.createdAt, scoped.id)
				.limit(previewLimit),
		);
	const rows = await db
		.with(scoped, counts, outstandingPreview)
		.select({
			total: sql<unknown>`${counts.total}`.as("total"),
			doneCount: sql<unknown>`${counts.doneCount}`.as("doneCount"),
			outstandingCount: sql<unknown>`${counts.outstandingCount}`.as(
				"outstandingCount",
			),
			outstandingId: sql<string | null>`${outstandingPreview.id}`.as(
				"outstandingId",
			),
		})
		.from(counts)
		.leftJoin(outstandingPreview, sql`1 = 1`)
		.orderBy(outstandingPreview.id);
	const totals = rows[0] ?? {
		total: 0,
		doneCount: 0,
		outstandingCount: 0,
		outstandingId: null,
	};
	return {
		total: Number(totals.total),
		doneCount: Number(totals.doneCount),
		outstandingCount: Number(totals.outstandingCount),
		outstandingIds: rows.flatMap((row) =>
			row.outstandingId ? [row.outstandingId] : [],
		),
	};
}

import { acceptanceRefusal, missingForAcceptance } from "./acceptance-rule";
import {
	getScopedWorkItem,
	type WorkActor,
	WorkFactoryError,
} from "./factory-state";
import {
	announceCommittedWorkItemChange,
	noteWorkItemChange,
} from "../../core-store/work-change";
export async function acceptWorkItem(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		acceptanceContract: WorkItemAcceptanceContract;
		approvalReviewerId?: string;
		websiteAuthorization?: {
			scope: WebsiteAuthorization;
			signingSecret: string;
		};
		reviewPolicy?: WorkItemReviewPolicy;
		priority?: WorkItemPriority;
		actor: WorkActor;
		acceptedAt?: string;
		expectedWorkItemVersion?: number;
		proposalVerdict?: WorkProposalVerdict;
		/**
		 * Only for Home's own delegation tasks when the request points at no
		 * project: Home still starts the delegation and marks the task as
		 * needing a project. Never set this for work a person or agent proposed.
		 */
		allowMissingProject?: boolean;
		/** For direct human acceptance, file unassigned Work and name its owner. */
		applyHumanAcceptanceDefaults?: boolean;
		/** A human explicitly chose to accept without assigning a project. */
		keepUnfiled?: boolean;
		/** Use on acceptance where no caller is already starting an executor. */
		applyProjectDispatchDefault?: boolean;
	},
): Promise<WorkItem> {
	const storeWorkItems = coreTable(db, workItems);
	const acceptedAt = params.acceptedAt ?? new Date().toISOString();
	const prior = await getScopedWorkItem(db, params.orgId, params.workItemId);
	if (
		params.expectedWorkItemVersion !== undefined &&
		prior.version !== params.expectedWorkItemVersion
	)
		throw new WorkFactoryError("NOT_READY", "Work changed before acceptance");
	assertWorkReviewPolicyChange(prior, params.reviewPolicy, params.actor);
	if (
		prior.disposition === "accepted" &&
		prior.acceptanceContract?.doneLooksLike !==
			params.acceptanceContract.doneLooksLike
	)
		throw new WorkFactoryError(
			"NOT_READY",
			'Work is already accepted with a different done-when; accepting again would not change it. Change it with `tedix work edit <id> --done-when "..."`',
		);
	// Acceptance is the exit from triage: it fixes where the work lives, what
	// done looks like and who answers for it.
	const acceptWithDefaults =
		params.applyHumanAcceptanceDefaults &&
		prior.disposition === "proposed" &&
		params.actor.type === "user";
	if (params.keepUnfiled && (!acceptWithDefaults || prior.projectId))
		throw new WorkFactoryError(
			"NOT_READY",
			"Only a person can accept an unfiled proposal without a project",
		);
	const allowMissingProject = params.allowMissingProject || params.keepUnfiled;
	// Any accepting actor: Work with no project lands in the Inbox area.
	const defaultToInbox =
		params.applyHumanAcceptanceDefaults &&
		prior.disposition === "proposed" &&
		!prior.projectId &&
		!params.keepUnfiled;
	const defaultOwnerId =
		acceptWithDefaults && !prior.accountableOwnerId
			? params.actor.id
			: undefined;
	const missing =
		prior.disposition === "proposed"
			? missingForAcceptance(
					{
						projectId: prior.projectId,
						accountableOwnerId: defaultOwnerId ?? prior.accountableOwnerId,
					},
					params.acceptanceContract,
					{ allowMissingProject: defaultToInbox || allowMissingProject },
				)
			: [];
	if (missing.length)
		throw new WorkFactoryError(
			"ACCEPTANCE_REQUIRED",
			acceptanceRefusal(missing),
		);
	const project =
		params.applyProjectDispatchDefault &&
		prior.disposition === "proposed" &&
		prior.workKind === "coding" &&
		prior.projectId &&
		!prior.executorType &&
		!prior.executorId &&
		!prior.dispatchState
			? await getProjectByIdForOrganization(db, prior.orgId, prior.projectId)
			: undefined;
	const useAuto =
		project?.status === "active" &&
		project.metadata?.autoDispatchCoding === true;
	const stewardship = useAuto
		? await resolveWorkItemSteward(db, {
				orgId: prior.orgId,
				projectId: project.id,
				workKind: "coding",
				stewardType: prior.stewardType ?? undefined,
				stewardId: prior.stewardId ?? undefined,
			})
		: {};
	const executorReference =
		prior.executorType && prior.executorId
			? { type: prior.executorType, id: prior.executorId }
			: // Accepted Work of any kind with no executor would be listed by no lane.
				({ type: "external_agent", id: "any-local" } as const);
	const executor = executorReference?.id;
	const dispatch =
		prior.dispatchState !== "held" &&
		isLaneReadyExecutorReference(executorReference);
	const receiptId = crypto.randomUUID();
	const parent =
		prior.parentWorkItemId && prior.workClass !== "objective"
			? await getScopedWorkItem(db, params.orgId, prior.parentWorkItemId)
			: null;
	const purposeExceptionExpiresAt = acceptanceRenewedPurposeExpiry(
		prior,
		purposeBoundingParent(parent),
		acceptedAt,
	);
	const inbox = defaultToInbox
		? buildInboxProjectStatements(db, prior.orgId, acceptedAt)
		: undefined;
	const doneLooksLike = params.acceptanceContract.doneLooksLike;
	const riskLevel = acceptedWorkRiskLevel(prior, doneLooksLike);
	const riskChanged = riskLevel !== prior.riskLevel;
	const specificationUpdateId =
		inbox || defaultOwnerId || riskChanged || params.websiteAuthorization
			? crypto.randomUUID()
			: undefined;
	let websiteReceipt: Record<string, JsonValue> | undefined;
	if (params.websiteAuthorization && specificationUpdateId) {
		const scope = WebsiteAuthorizationSchema.parse(
			params.websiteAuthorization.scope,
		);
		const signature = await signOwnedChannelAuthorizationProof(
			params.websiteAuthorization.signingSecret,
			{
				commentId: specificationUpdateId,
				workItemId: prior.id,
				organizationId: prior.orgId,
				authorId: params.actor.id,
				eventType: "work.accepted",
				body: JSON.stringify(scope),
				createdAt: acceptedAt,
			},
		);
		websiteReceipt = {
			websiteAuthorization: scope,
			[OWNED_CHANNEL_AUTHORIZATION_PROOF_KEY]: { version: 1, signature },
		};
	}
	const acceptMutation = db
		.update(storeWorkItems)
		.set({
			disposition: "accepted",
			projectId: inbox?.projectId,
			accountableOwnerType: defaultOwnerId ? "user" : undefined,
			accountableOwnerId: defaultOwnerId,
			admissionSpecRevision: specificationUpdateId,
			executorType: executorReference?.type,
			executorId: executorReference?.id,
			...stewardship,
			riskLevel,
			reviewPolicy: normalizeWorkReviewPolicy(params.reviewPolicy),
			reviewerId: params.approvalReviewerId,
			reviewerType: params.approvalReviewerId ? "user" : undefined,
			priority: params.priority,
			dispatchState: dispatch ? "ready" : undefined,
			...(purposeExceptionExpiresAt ? { purposeExceptionExpiresAt } : {}),
			metadata: {
				...prior.metadata,
				...(params.keepUnfiled ? { needsProject: true } : {}),
				...workAcceptanceLabels({ ...prior, riskLevel }, doneLooksLike),
				...(params.proposalVerdict
					? { proposalDecisionId: params.proposalVerdict.id }
					: {}),
				...(specificationUpdateId ? { specificationUpdateId } : {}),
				...(params.actor.type === "user" &&
				params.reviewPolicy !== undefined &&
				!prior.handedInAt &&
				!prior.reviewOfWorkItemId
					? { reviewSkippedByUser: params.reviewPolicy === "none" }
					: {}),
				...(dispatch ? { laneDispatchReceiptId: receiptId } : {}),
			},
			acceptanceContract: params.acceptanceContract,
			acceptedAt,
			updatedAt: acceptedAt,
			version: sql`${storeWorkItems.version} + 1`,
		})
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				eq(storeWorkItems.id, params.workItemId),
				eq(storeWorkItems.disposition, "proposed"),
				eq(storeWorkItems.version, prior.version),
				defaultOwnerId
					? undefined
					: isNotNull(storeWorkItems.accountableOwnerId),
				inbox || allowMissingProject
					? undefined
					: isNotNull(storeWorkItems.projectId),
			),
		)
		.returning(selectedStoredColumns(db, workItems, workItemStoredColumns));
	const acceptEvent = lifecycleEventInsert(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
		disposition: "accepted",
		expectedVersion: prior.version + 1,
		specificationUpdateId,
		eventType: "work.accepted",
		eventId: websiteReceipt ? specificationUpdateId : undefined,
		proposalDecisionId: params.proposalVerdict?.id,
		actor: params.actor,
		occurredAt: acceptedAt,
		payload: {
			...websiteReceipt,
			...(riskChanged
				? { riskLevel: { from: prior.riskLevel, to: riskLevel } }
				: {}),
			...(params.proposalVerdict
				? { proposalVerdict: params.proposalVerdict }
				: {}),
			...(params.priority !== undefined && params.priority !== prior.priority
				? { priority: { from: prior.priority, to: params.priority } }
				: {}),
		},
	});
	const acceptanceStatements = [
		acceptMutation,
		acceptEvent,
		buildRetireDecidedProposalDigestsStatement(db, {
			orgId: params.orgId,
			workItemId: params.workItemId,
			priorVerdictId: prior.metadata?.proposalDecisionId,
			now: acceptedAt,
		}),
		...ownerWorkApprovalStatements(
			db,
			{ ...prior, riskLevel, version: prior.version + 1 },
			acceptedAt,
		),
		...(dispatch
			? [
					dispatchReceiptInsert(
						db,
						prior,
						String(executor),
						acceptedAt,
						receiptId,
					),
				]
			: []),
	] as const;
	const acceptedRows = inbox
		? (await db.batch([inbox.insert, ...acceptanceStatements]))[1]
		: (await db.batch(acceptanceStatements))[0];
	const item = acceptedRows[0];
	if (!item)
		throw new WorkFactoryError(
			"NOT_READY",
			"Only proposed work can be accepted",
		);
	return normalizeWorkItemRow(item);
}

export interface NativeStewardCloseoutFence {
	homeRunId: string;
	runId: string;
	linkedWorkItemId: string;
	coordinatorAttemptId: string;
	coordinatorAdmissionId: string;
	ownerUserId: string;
	tediId: string;
	targetWorkItemVersion: number;
	sourceAttemptId: string;
	sourceAttemptMetadata: Record<string, JsonValue>;
	sourceCommit: string;
	repositoryTargetId: string;
	policyPackId: string;
	policyDefinition: string;
	capabilityPlanJson: string;
	tediPolicyPackId: string | null;
	tediPolicyDefinition: string | null;
	autonomyLessonClasses: string[];
}

export async function completeWorkItem(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		actor: WorkActor;
		expectedWorkItemVersion?: number;
		completedAt?: string;
		requirePendingHandIn?: boolean;
		nativeStewardCloseout?: NativeStewardCloseoutFence;
		reclassifiedImplementationAttemptId?: string;
		/** Internal timer closeout, fenced against a changed request, policy or Attempt. */
		verifiedDispatcherDelivery?: {
			requestId: string;
			ownerUserId: string;
			requestVersion: number;
			attemptId: string;
			policyPackId: string;
			policyDefinition: string;
		};
		closingComment?: {
			id: string;
			body: string;
			metadata?: Record<string, JsonValue>;
		};
	},
): Promise<WorkItem> {
	const storeKernelRuntimeRuns = coreTable(db, kernelRuntimeRuns);
	const storeRuntimeSubmissions = coreTable(db, runtimeSubmissions);
	const storeOrganizationMembers = coreTable(db, organizationMembers);
	const storeTedis = coreTable(db, tedis);
	const storePolicyPacks = coreTable(db, policyPacks);
	const storeWorkAdmissions = coreTable(db, workAdmissions);
	const storeKernelRequests = coreTable(db, kernelRequests);
	const storeWorkAttempts = coreTable(db, workAttempts);
	const storeWorkEvents = coreTable(db, workEvents);
	const storeWorkItemComments = coreTable(db, workItemComments);
	const storeWorkItems = coreTable(db, workItems);
	const completedAt = params.completedAt ?? new Date().toISOString();
	if (
		params.closingComment &&
		containsCardSecret([
			params.closingComment.body,
			params.closingComment.metadata,
		])
	)
		throw new Error(CARD_SECRET_MESSAGE);
	const item = await getScopedWorkItem(db, params.orgId, params.workItemId);
	// Completion is idempotent. Any peer that re-issues complete on an already
	// completed item reads the settled row back rather than failing, so a
	// double-send drains instead of deadlocking the item.
	const native = params.nativeStewardCloseout;
	const nativeCommentId = native
		? `${native.homeRunId}:steward-closeout:${item.id}:v${native.targetWorkItemVersion}`
		: null;
	if (
		native &&
		(params.actor.type !== "tedi" ||
			params.actor.id !== native.tediId ||
			params.expectedWorkItemVersion !== native.targetWorkItemVersion ||
			params.closingComment?.id !== nativeCommentId ||
			item.id === native.linkedWorkItemId)
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Native steward completion proof is mismatched",
		);
	if (item.disposition === "completed") {
		if (
			native &&
			(item.version !== native.targetWorkItemVersion + 1 ||
				item.metadata?.completionCommentId !== nativeCommentId)
		)
			throw new WorkFactoryError(
				"NOT_READY",
				"Completed Work does not match this native closeout receipt",
			);
		return item;
	}
	if (item.reviewOfWorkItemId)
		throw new WorkFactoryError(
			"NOT_READY",
			"Settle the assigned review or fix Attempt to close this Work",
		);
	if (
		(params.requirePendingHandIn &&
			(!item.handedInAt || item.reviewPolicy !== "approval")) ||
		(!item.handedInAt &&
			item.reviewPolicy === "approval" &&
			item.metadata?.handInFeedback)
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work needs a new hand-in before approval",
		);
	if (
		params.requirePendingHandIn &&
		params.expectedWorkItemVersion !== item.version
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"This hand-in changed before it could be approved",
		);
	if (
		item.handedInAt &&
		(workReviewPolicy(item) !== "approval" ||
			params.actor.type !== "user" ||
			params.actor.id !== item.reviewerId)
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work is waiting for its assigned reviewer",
		);
	if (item.disposition !== "accepted")
		throw new WorkFactoryError(
			"ACCEPTANCE_REQUIRED",
			"Only accepted work can complete",
		);
	const delivery = params.verifiedDispatcherDelivery;
	const implementationId = params.reclassifiedImplementationAttemptId;
	const implementationAttemptParameter = (value: string | undefined) =>
		coreStore(db) === "postgres"
			? sql`${value ?? null}::text`
			: sql`${value ?? null}`;
	if (
		implementationId &&
		(params.actor.type !== "external_agent" ||
			!params.actor.sessionId ||
			params.expectedWorkItemVersion === undefined ||
			item.workKind !== "design")
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Implementation closeout proof is mismatched",
		);
	if (
		params.actor.delegatedCompletion &&
		params.actor.type !== "external_agent"
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Delegated completion proof is mismatched",
		);
	const completeMutation = db
		.update(storeWorkItems)
		.set({
			disposition: "completed",
			...(implementationId
				? {
						workKind: "coding" as const,
						admissionSpecRevision: crypto.randomUUID(),
					}
				: {}),
			completedAt,
			updatedAt: completedAt,
			...(params.closingComment
				? {
						metadata: {
							...item.metadata,
							completionCommentId: params.closingComment.id,
						},
					}
				: {}),
			version: sql`${storeWorkItems.version} + 1`,
		})
		.where(
			and(
				eq(storeWorkItems.id, params.workItemId),
				eq(storeWorkItems.orgId, params.orgId),
				eq(
					storeWorkItems.version,
					params.expectedWorkItemVersion ?? item.version,
				),
				eq(storeWorkItems.disposition, "accepted"),
				params.actor.type === "external_agent"
					? params.actor.delegatedCompletion
						? sql`EXISTS (SELECT 1 FROM ${storeWorkAttempts} delegated_attempt WHERE delegated_attempt.org_id=${params.orgId} AND delegated_attempt.work_item_id=${params.workItemId} AND delegated_attempt.id=${params.actor.delegatedCompletion.attemptId} AND delegated_attempt.runtime_state='finished' AND (delegated_attempt.outcome='succeeded' OR (delegated_attempt.outcome='landed_unverified' AND ${jsonRead(db, sql`delegated_attempt.metadata`, ["settlement", "mode"])} IN ('commit','existing_commits','local_branch','verified_existing','repository_commit'))) AND delegated_attempt.finished_at IS NOT NULL AND (delegated_attempt.expires_at IS NULL OR delegated_attempt.finished_at < delegated_attempt.expires_at) AND NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} delegated_newer WHERE delegated_newer.org_id=delegated_attempt.org_id AND delegated_newer.work_item_id=delegated_attempt.work_item_id AND delegated_newer.attempt_number>delegated_attempt.attempt_number))`
						: sql`EXISTS (SELECT 1 FROM ${storeWorkAttempts} completed_attempt WHERE completed_attempt.org_id=${params.orgId} AND completed_attempt.work_item_id=${params.workItemId} AND (${implementationAttemptParameter(implementationId)} IS NULL OR completed_attempt.id=${implementationAttemptParameter(implementationId)}) AND completed_attempt.executor_type='external_agent' AND completed_attempt.executor_id=${params.actor.id} AND completed_attempt.executor_session_id=${params.actor.sessionId ?? null} AND completed_attempt.runtime_state='finished' AND completed_attempt.outcome='succeeded' AND completed_attempt.finished_at < completed_attempt.expires_at AND NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} successor WHERE successor.org_id=completed_attempt.org_id AND successor.work_item_id=completed_attempt.work_item_id AND successor.attempt_number>completed_attempt.attempt_number))`
					: undefined,
				native
					? and(
							eq(storeWorkItems.stewardType, "tedi"),
							eq(storeWorkItems.stewardId, native.tediId),
							sql`EXISTS (SELECT 1 FROM ${storeTedis} native_tedi WHERE native_tedi.id=${native.tediId} AND native_tedi.organization_id=${params.orgId} AND native_tedi.status='active' AND native_tedi.policy_pack_id ${coreStore(db) === "d1" ? sql`IS` : sql`IS NOT DISTINCT FROM`} ${native.tediPolicyPackId})`,
							native.tediPolicyPackId === null
								? coreStore(db) === "d1"
									? sql`1`
									: sql`true`
								: sql`EXISTS (SELECT 1 FROM ${storePolicyPacks} native_tedi_policy WHERE native_tedi_policy.id=${native.tediPolicyPackId} AND native_tedi_policy.status='active' AND (native_tedi_policy.organization_id IS NULL OR native_tedi_policy.organization_id=${params.orgId}) AND native_tedi_policy.definition=${native.tediPolicyDefinition})`,
							sql`(SELECT count(DISTINCT ${jsonRead(db, sql`native_lesson.payload`, ["classId"])}) FROM ${storeWorkEvents} native_lesson WHERE native_lesson.org_id=${params.orgId} AND native_lesson.event_type='delegation.autonomy.corrected' AND native_lesson.actor_type='user' AND ${coreStore(db) === "d1" ? sql`json_type(native_lesson.payload,'$.classId')='text'` : sql`jsonb_typeof(${jsonRead(db, sql`native_lesson.payload`, ["classId"], "json")})='string'`})=${native.autonomyLessonClasses.length} AND NOT EXISTS (SELECT 1 FROM ${storeWorkEvents} native_lesson WHERE native_lesson.org_id=${params.orgId} AND native_lesson.event_type='delegation.autonomy.corrected' AND native_lesson.actor_type='user' AND ${coreStore(db) === "d1" ? sql`json_type(native_lesson.payload,'$.classId')='text'` : sql`jsonb_typeof(${jsonRead(db, sql`native_lesson.payload`, ["classId"], "json")})='string'`} AND NOT (${anyIds(db, jsonRead(db, sql`native_lesson.payload`, ["classId"]), native.autonomyLessonClasses)}))`,
							sql`EXISTS (SELECT 1 FROM ${storeOrganizationMembers} native_owner WHERE native_owner.organization_id=${params.orgId} AND native_owner.descope_user_id=${native.ownerUserId} AND native_owner.status='active' AND native_owner.role IN ('owner','admin'))`,
							sql`EXISTS (SELECT 1 FROM ${storeKernelRuntimeRuns} native_home WHERE native_home.id=${native.homeRunId} AND native_home.organization_id=${params.orgId} AND native_home.status IN ('queued','running','waiting') AND native_home.delegated_tedi_id=${native.tediId} AND native_home.child_run_id=${native.runId} AND ${jsonRead(db, sql`native_home.metadata`, ["workItemId"])}=${native.linkedWorkItemId} AND ${jsonRead(db, sql`native_home.metadata`, ["redriveInput", "descopeUserId"])}=${native.ownerUserId} AND ${jsonRead(db, sql`native_home.metadata`, ["homeDelegation", "workOrder", "capabilityPlan"], "json")}=${coreStore(db) === "d1" ? sql`${native.capabilityPlanJson}` : jsonParameter(db, JSON.parse(native.capabilityPlanJson))} AND EXISTS (SELECT 1 FROM ${coreStore(db) === "d1" ? sql`json_each(native_home.metadata,'$.homeDelegation.workOrder.capabilityPlan.allowedToolIds')` : sql`jsonb_array_elements_text(${jsonRead(db, sql`native_home.metadata`, ["homeDelegation", "workOrder", "capabilityPlan", "allowedToolIds"], "json")})`} native_read_tool WHERE native_read_tool.value='read_steward_work') AND EXISTS (SELECT 1 FROM ${coreStore(db) === "d1" ? sql`json_each(native_home.metadata,'$.homeDelegation.workOrder.capabilityPlan.allowedToolIds')` : sql`jsonb_array_elements_text(${jsonRead(db, sql`native_home.metadata`, ["homeDelegation", "workOrder", "capabilityPlan", "allowedToolIds"], "json")})`} native_complete_tool WHERE native_complete_tool.value='complete_steward_work') AND ${jsonRead(db, sql`native_home.metadata`, ["homeDelegation", "workOrder", "capabilityPlan", "stewardCloseoutTargets"], "json")} = ${jsonRead(db, sql`native_home.metadata`, ["redriveInput", "runtimeMetadata", "stewardCloseoutTargets"], "json")} AND EXISTS (SELECT 1 FROM ${coreStore(db) === "d1" ? sql`json_each(native_home.metadata,'$.homeDelegation.workOrder.capabilityPlan.stewardCloseoutTargets')` : sql`jsonb_array_elements(${jsonRead(db, sql`native_home.metadata`, ["homeDelegation", "workOrder", "capabilityPlan", "stewardCloseoutTargets"], "json")})`} native_target WHERE ${jsonRead(db, sql`native_target.value`, ["id"])}=${params.workItemId} AND ${jsonRead(db, sql`native_target.value`, ["expectedWorkItemVersion"], "number")}=${native.targetWorkItemVersion} AND ${jsonRead(db, sql`native_target.value`, ["repositoryTargetId"])}=${native.repositoryTargetId}))`,
							sql`EXISTS (SELECT 1 FROM ${storeWorkAttempts} native_coordinator WHERE native_coordinator.id=${native.coordinatorAttemptId} AND native_coordinator.org_id=${params.orgId} AND native_coordinator.work_item_id=${native.linkedWorkItemId} AND native_coordinator.admission_id=${native.coordinatorAdmissionId} AND native_coordinator.executor_type='tedi' AND native_coordinator.executor_id=${native.tediId} AND native_coordinator.run_id=${native.runId} AND native_coordinator.runtime_state IN ('running','waiting','retrying') AND EXISTS (SELECT 1 FROM ${storeWorkItems} native_coordinator_work WHERE native_coordinator_work.id=native_coordinator.work_item_id AND native_coordinator_work.org_id=native_coordinator.org_id AND native_coordinator_work.disposition='accepted' AND EXISTS (SELECT 1 FROM ${storeWorkAdmissions} native_admission WHERE native_admission.id=native_coordinator.admission_id AND native_admission.org_id=native_coordinator.org_id AND native_admission.work_item_id=native_coordinator.work_item_id AND native_admission.decision='admitted' AND native_admission.work_item_version=native_coordinator_work.version AND native_admission.admission_spec_revision=native_coordinator_work.admission_spec_revision)) AND native_coordinator.expires_at > ${coreStore(db) === "d1" ? sql`strftime('%Y-%m-%dT%H:%M:%fZ','now')` : sql`to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`})`,
							sql`NOT EXISTS (SELECT 1 FROM ${storeRuntimeSubmissions} native_abort WHERE native_abort.organization_id=${params.orgId} AND native_abort.run_id=${native.homeRunId} AND native_abort.abort_requested_at IS NOT NULL)`,
							sql`EXISTS (SELECT 1 FROM ${storeWorkAttempts} native_source WHERE native_source.id=${native.sourceAttemptId} AND native_source.org_id=${params.orgId} AND native_source.work_item_id=${params.workItemId} AND native_source.runtime_state='finished' AND native_source.outcome='succeeded' AND native_source.finished_at IS NOT NULL AND native_source.metadata=${jsonParameter(db, native.sourceAttemptMetadata)} AND CASE ${jsonRead(db, sql`native_source.metadata`, ["settlement", "mode"])} WHEN 'commit' THEN ${coreStore(db) === "d1" ? sql`json_extract(native_source.metadata,'$.settlement.commitShas[0]')` : sql`native_source.metadata #>> '{settlement,commitShas,0}'`} WHEN 'existing_commits' THEN ${coreStore(db) === "d1" ? sql`json_extract(native_source.metadata,'$.settlement.commitShas[0]')` : sql`native_source.metadata #>> '{settlement,commitShas,0}'`} WHEN 'local_branch' THEN ${coreStore(db) === "d1" ? sql`json_extract(native_source.metadata,'$.settlement.commitShas[0]')` : sql`native_source.metadata #>> '{settlement,commitShas,0}'`} ELSE ${jsonRead(db, sql`native_source.metadata`, ["settlement", "commitSha"])} END=${native.sourceCommit} AND NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} native_newer WHERE native_newer.org_id=native_source.org_id AND native_newer.work_item_id=native_source.work_item_id AND native_newer.attempt_number>native_source.attempt_number))`,
							sql`EXISTS (SELECT 1 FROM ${storePolicyPacks} native_policy WHERE native_policy.id=${native.policyPackId} AND native_policy.organization_id=${params.orgId} AND native_policy.status='active' AND native_policy.definition=${native.policyDefinition} AND NOT EXISTS (SELECT 1 FROM ${storePolicyPacks} native_newer_policy WHERE native_newer_policy.organization_id=native_policy.organization_id AND native_newer_policy.status='active' AND native_newer_policy.version>native_policy.version))`,
						)
					: undefined,
				delivery
					? and(
							eq(storeWorkItems.workKind, "coding"),
							sql`EXISTS (SELECT 1 FROM ${storePolicyPacks} policy WHERE policy.id=${delivery.policyPackId} AND ${coreStore(db) === "d1" ? sql`json(policy.definition)=json(${delivery.policyDefinition})` : sql`policy.definition=${delivery.policyDefinition}::text::jsonb`})`,
							inArray(storeWorkItems.riskLevel, ["low", "medium"]),
							sql`EXISTS (SELECT 1 FROM ${storePolicyPacks} p WHERE p.id=${delivery.policyPackId} AND p.organization_id=${params.orgId} AND p.status='active' AND ${jsonRead(db, sql`p.definition`, ["kernelRequestCoordinator", "enabled"], "boolean")}=${coreStore(db) === "d1" ? sql`1` : sql`true`} AND EXISTS (SELECT 1 FROM ${coreStore(db) === "d1" ? sql`json_each(p.definition,'$.kernelRequestCoordinator.workAttemptDelivery.completion.projectIds')` : sql`jsonb_array_elements_text(${jsonRead(db, sql`p.definition`, ["kernelRequestCoordinator", "workAttemptDelivery", "completion", "projectIds"], "json")})`} project WHERE project.value=${storeWorkItems.projectId}) AND NOT EXISTS (SELECT 1 FROM ${storePolicyPacks} newer WHERE newer.organization_id=p.organization_id AND newer.status='active' AND newer.version>p.version))`,
							sql`EXISTS (SELECT 1 FROM ${storeKernelRequests} r WHERE r.id=${delivery.requestId} AND r.organization_id=${params.orgId} AND r.owner_user_id=${delivery.ownerUserId} AND r.version=${delivery.requestVersion} AND r.source_kind='work_attempt' AND r.source_id=${delivery.attemptId} AND ${jsonRead(db, sql`r.snapshot`, ["workItemId"])}=${params.workItemId} AND ${jsonRead(db, sql`r.snapshot`, ["attemptId"])}=${delivery.attemptId} AND ${jsonRead(db, sql`r.snapshot`, ["state"])}='verifying' AND ${jsonRead(db, sql`r.snapshot`, ["outcome"])}='verified' AND ${jsonRead(db, sql`r.snapshot`, ["delivery", "status"])}='pending')`,
							sql`EXISTS (SELECT 1 FROM ${storeWorkAttempts} a WHERE a.org_id=${params.orgId} AND a.work_item_id=${params.workItemId} AND a.id=${delivery.attemptId} AND a.outcome='succeeded' AND a.runtime_state='finished' AND a.finished_at IS NOT NULL AND ${jsonRead(db, sql`a.metadata`, ["dispatchVersion"])} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} successor WHERE successor.org_id=a.org_id AND successor.work_item_id=a.work_item_id AND successor.attempt_number>a.attempt_number))`,
						)
					: undefined,
				sql`NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} active_attempt WHERE active_attempt.org_id = ${params.orgId} AND active_attempt.work_item_id = ${params.workItemId} AND active_attempt.runtime_state IN ('queued','running','waiting','retrying') AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${completedAt}))`,
			),
		)
		.returning(selectedStoredColumns(db, workItems, workItemStoredColumns));
	const completeEvent = lifecycleEventInsert(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
		disposition: "completed",
		expectedVersion: item.version + 1,
		eventType: "work.completed",
		actor: params.actor,
		occurredAt: completedAt,
		payload: {
			projectId: item.projectId,
			reviewPolicy: item.reviewPolicy,
			...(item.handedInAt && workReviewPolicy(item) === "approval"
				? { verification: { method: "approval", evidenceRefs: [] } }
				: settlementVerification(undefined)),
		},
	});
	const comment = params.closingComment;
	const [completedRows] = await db.batch([
		completeMutation,
		completeEvent,
		...(comment
			? [
					db.insert(storeWorkItemComments).select(
						db
							.select({
								id: sql<string>`${comment.id}`.as("id"),
								workItemId: storeWorkItems.id,
								orgId: storeWorkItems.orgId,
								authorType: sql<string>`${params.actor.type}`.as("author_type"),
								authorId: sql<string>`${params.actor.id}`.as("author_id"),
								body: sql<string>`${comment.body}`.as("body"),
								metadata: sql<
									Record<string, JsonValue>
								>`${jsonParameter(db, comment.metadata ?? {})}`.as("metadata"),
								createdAt: sql<string>`${completedAt}`.as("created_at"),
							})
							.from(storeWorkItems)
							.where(
								and(
									eq(storeWorkItems.orgId, params.orgId),
									eq(storeWorkItems.id, params.workItemId),
									eq(storeWorkItems.disposition, "completed"),
									eq(
										storeWorkItems.version,
										(params.expectedWorkItemVersion ?? item.version) + 1,
									),
									eq(storeWorkItems.completedAt, completedAt),
									sql`${jsonRead(db, storeWorkItems.metadata, ["completionCommentId"])} = ${comment.id}`,
								),
							),
					),
				]
			: []),
	]);
	const completed = completedRows[0];
	if (!completed)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed while completion was evaluated",
		);
	await retireDecisionReviews(db, {
		orgId: params.orgId,
		workItemId: completed.id,
		now: completedAt,
	});
	return normalizeWorkItemRow(completed);
}

/**
 * Why a guarded Work write matched no row. The same refusal used to read
 * "terminal" for accepted Work that a live Attempt or a concurrent version
 * held, so reads said accepted while writes said terminal. Read the row
 * again and name the guard that actually refused.
 */
async function refusedWorkWriteReason(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		expectedVersion: number;
		at: string;
		terminal: string;
		action: string;
	},
): Promise<string> {
	const current = await getScopedWorkItem(db, p.orgId, p.workItemId);
	if (
		current.disposition === "completed" ||
		current.disposition === "cancelled"
	)
		return `${p.terminal}: it is already ${current.disposition}`;
	if (current.version !== p.expectedVersion)
		return `Work changed before it could be ${p.action}: version ${current.version}, expected ${p.expectedVersion}. Read it again`;
	const storeWorkAttempts = coreTable(db, workAttempts);
	const live = (
		await db
			.select({ id: storeWorkAttempts.id })
			.from(storeWorkAttempts)
			.where(
				and(
					eq(storeWorkAttempts.orgId, p.orgId),
					eq(storeWorkAttempts.workItemId, p.workItemId),
					inArray(storeWorkAttempts.runtimeState, [
						"queued",
						"running",
						"waiting",
						"retrying",
					]),
					or(
						isNull(storeWorkAttempts.expiresAt),
						gt(storeWorkAttempts.expiresAt, p.at),
					),
				),
			)
			.limit(1)
	)[0];
	if (live)
		return `Work is ${current.disposition} with active Attempt ${live.id}; it cannot be ${p.action} until that Attempt settles`;
	return `Work is ${current.disposition} and cannot be ${p.action} in its current state`;
}

export async function cancelWorkItem(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		actor: WorkActor;
		reason?: string;
		expectedWorkItemVersion?: number;
		hygiene?: { humanQuietHours: number; noAttempts: boolean };
		cancelledAt?: string;
		proposalVerdict?: WorkProposalVerdict;
		/**
		 * A triage exit: the item must still be proposed. A duplicate records its
		 * `duplicates` relation in the same batch as the cancellation.
		 */
		triage?:
			| { exit: "declined" }
			| {
					exit: "duplicate";
					relationId: string;
					duplicateOfWorkItemId: string;
			  };
	},
): Promise<WorkItem> {
	const storeWorkAttempts = coreTable(db, workAttempts);
	const storeWorkItemComments = coreTable(db, workItemComments);
	const storeWorkItemRelations = coreTable(db, workItemRelations);
	const storeWorkItems = coreTable(db, workItems);
	const cancelledAt = params.cancelledAt ?? new Date().toISOString();
	const prior = await getScopedWorkItem(db, params.orgId, params.workItemId);
	const humanCutoff = params.hygiene
		? new Date(
				Date.parse(cancelledAt) -
					Math.max(48, params.hygiene.humanQuietHours) * 3600000,
			).toISOString()
		: null;
	const cancelMutation = db
		.update(storeWorkItems)
		.set({
			disposition: "cancelled",
			cancelledAt,
			metadata: params.proposalVerdict
				? { ...prior.metadata, proposalDecisionId: params.proposalVerdict.id }
				: undefined,
			updatedAt: cancelledAt,
			version: sql`${storeWorkItems.version} + 1`,
		})
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				eq(storeWorkItems.id, params.workItemId),
				eq(
					storeWorkItems.version,
					params.expectedWorkItemVersion ?? prior.version,
				),
				params.triage
					? eq(storeWorkItems.disposition, "proposed")
					: inArray(storeWorkItems.disposition, ["proposed", "accepted"]),
				params.proposalVerdict && params.triage?.exit === "duplicate"
					? sql`EXISTS (SELECT 1 FROM ${storeWorkItems} original WHERE original.org_id = ${params.orgId} AND original.id = ${params.triage.duplicateOfWorkItemId} AND original.project_id = ${prior.projectId} AND original.disposition IN ('accepted','completed'))`
					: undefined,
				sql`NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} active_attempt WHERE active_attempt.org_id = ${params.orgId} AND active_attempt.work_item_id = ${params.workItemId} AND active_attempt.runtime_state IN ('queued','running','waiting','retrying') AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${cancelledAt}))`,
				params.hygiene
					? sql`NOT EXISTS (SELECT 1 FROM ${storeWorkItemComments} human_comment WHERE human_comment.org_id = ${params.orgId} AND human_comment.work_item_id = ${params.workItemId} AND human_comment.author_type = 'user' AND (${coreStore(db) === "d1" ? sql`julianday(human_comment.created_at) IS NULL OR julianday(human_comment.created_at) >= julianday(${humanCutoff})` : sql`CASE WHEN pg_input_is_valid(human_comment.created_at, 'timestamp with time zone') THEN (CASE WHEN human_comment.created_at ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN human_comment.created_at::timestamptz ELSE human_comment.created_at::timestamp AT TIME ZONE 'UTC' END) >= ${humanCutoff}::timestamptz ELSE true END`}))`
					: undefined,
				params.hygiene?.noAttempts
					? sql`NOT EXISTS (SELECT 1 FROM ${storeWorkAttempts} prior_attempt WHERE prior_attempt.org_id = ${params.orgId} AND prior_attempt.work_item_id = ${params.workItemId})`
					: undefined,
			),
		)
		.returning(selectedStoredColumns(db, workItems, workItemStoredColumns));
	const cancelEvent = lifecycleEventInsert(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
		disposition: "cancelled",
		expectedVersion: prior.version + 1,
		eventType: "work.cancelled",
		proposalDecisionId: params.proposalVerdict?.id,
		actor: params.actor,
		occurredAt: cancelledAt,
		payload: {
			projectId: prior.projectId,
			reviewPolicy: prior.reviewPolicy,
			...settlementVerification(undefined),
			reason: params.reason ?? null,
			...(params.proposalVerdict
				? { proposalVerdict: params.proposalVerdict }
				: {}),
			...(params.triage ? { triageExit: params.triage.exit } : {}),
			...(params.triage?.exit === "duplicate"
				? { duplicateOfWorkItemId: params.triage.duplicateOfWorkItemId }
				: {}),
		},
	});
	const duplicate =
		params.triage?.exit === "duplicate" ? params.triage : undefined;
	const [cancelledRows] = await db.batch([
		cancelMutation,
		cancelEvent,
		buildRetireDecidedProposalDigestsStatement(db, {
			orgId: params.orgId,
			workItemId: params.workItemId,
			priorVerdictId: prior.metadata?.proposalDecisionId,
			now: cancelledAt,
		}),
		...(duplicate
			? [
					db
						.insert(storeWorkItemRelations)
						.select(
							db
								.select({
									id: sql<string>`${duplicate.relationId}`.as("id"),
									orgId: storeWorkItems.orgId,
									fromWorkItemId: sql<string>`${storeWorkItems.id}`.as(
										"from_work_item_id",
									),
									toWorkItemId:
										sql<string>`${duplicate.duplicateOfWorkItemId}`.as(
											"to_work_item_id",
										),
									relationType: sql<"duplicates">`'duplicates'`.as(
										"relation_type",
									),
									metadata: sql<Record<string, JsonValue>>`'{}'`.as("metadata"),
									createdAt: sql<string>`${cancelledAt}`.as("created_at"),
								})
								.from(storeWorkItems)
								.where(
									and(
										eq(storeWorkItems.orgId, params.orgId),
										eq(storeWorkItems.id, params.workItemId),
										eq(storeWorkItems.version, prior.version + 1),
										eq(storeWorkItems.disposition, "cancelled"),
										params.proposalVerdict
											? sql`${jsonRead(db, storeWorkItems.metadata, ["proposalDecisionId"])} = ${params.proposalVerdict.id}`
											: undefined,
									),
								),
						)
						.onConflictDoNothing(),
				]
			: []),
	]);
	const item = cancelledRows[0];
	if (!item)
		throw new WorkFactoryError(
			"NOT_READY",
			params.triage
				? "Only proposed work can leave triage this way"
				: await refusedWorkWriteReason(db, {
						orgId: params.orgId,
						workItemId: params.workItemId,
						expectedVersion: params.expectedWorkItemVersion ?? prior.version,
						at: cancelledAt,
						terminal: "Terminal work cannot be cancelled",
						action: "cancelled",
					}),
		);
	await retireDecisionReviews(db, {
		orgId: params.orgId,
		workItemId: item.id,
		now: cancelledAt,
	});
	return normalizeWorkItemRow(item);
}

/** Specification fields an approval was given for; any change invalidates it. */
const APPROVED_SPECIFICATION_FIELDS = [
	"projectId",
	"title",
	"description",
	"workKind",
	"objectiveId",
	"workClass",
	"purposeExceptionExpiresAt",
	"riskLevel",
	"priority",
	"accountableOwnerType",
	"accountableOwnerId",
	"stewardType",
	"stewardId",
	"requiredCapabilities",
	"requiredAuthorities",
	"dueDate",
	"deadline",
	"startAt",
	"durationDays",
	"delegationDepth",
	"maxAttempts",
	"rootWorkItemId",
	"rootGoal",
	"budgetShareMicros",
] as const;

/**
 * Lane planning (a laneDispatch state with no other change, or a repeat of
 * the current executor) is bookkeeping, not a new specification. Setting,
 * changing or clearing the exact executor+model requirement is a real
 * specification change: admission fences on the new revision.
 */
function isPlanningOnlyUpdate(
	prior: WorkItem,
	params: Partial<
		Record<(typeof APPROVED_SPECIFICATION_FIELDS)[number], unknown>
	> & {
		actor?: WorkActor;
		executorReference?: WorkExecutorReference;
		laneDispatch?: LaneDispatchPlan;
		doneLooksLike?: string;
	},
): boolean {
	const executorReference = params.executorReference;
	const priorPin = laneDispatchModelRequirement(prior.metadata?.laneDispatch);
	const nextPin =
		params.laneDispatch === undefined || params.actor?.type !== "user"
			? priorPin
			: laneDispatchModelRequirement(params.laneDispatch);
	return (
		params.doneLooksLike === undefined &&
		(params.laneDispatch !== undefined || executorReference !== undefined) &&
		(executorReference === undefined ||
			(executorReference.id === prior.executorId &&
				executorReference.type === prior.executorType)) &&
		JSON.stringify(nextPin ?? null) === JSON.stringify(priorPin ?? null) &&
		APPROVED_SPECIFICATION_FIELDS.every(
			(field) =>
				params[field] === undefined ||
				JSON.stringify(params[field]) === JSON.stringify(prior[field]),
		)
	);
}

export async function updateWorkItemSpecification(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		actor: WorkActor;
		executorReference?: WorkExecutorReference;
		laneDispatch?: LaneDispatchPlan;
		runtimeAppProof?: RuntimeAppProofTarget;
		/** Metadata labels; `null` clears one. */
		planning?: WorkPlanningLabels;
		/** Validated by the caller. */
		projectId?: string;
		title?: string;
		description?: string | null;
		/** Replaces acceptanceContract.doneLooksLike; accepted Work only. */
		doneLooksLike?: string;
		/** Renews acceptanceContract.taskContract.deadline; accepted Work only. */
		taskContractDeadline?: string;
		/**
		 * With a deadline renewal: the parent run can no longer admit this child,
		 * so the owner takes it over as ordinary Work. Decided by the caller.
		 */
		adoptChildDelegation?: boolean;
		workKind?: WorkItemKind;
		objectiveId?: string | null;
		workClass?: WorkItemClass;
		purposeExceptionExpiresAt?: string | null;
		riskLevel?: WorkItemRiskLevel;
		reviewPolicy?: WorkItemReviewPolicy;
		priority?: WorkItemPriority;
		accountableOwnerType?: WorkItemAccountabilityPrincipalType | null;
		accountableOwnerId?: string | null;
		stewardType?: WorkItemAccountabilityPrincipalType | null;
		stewardId?: string | null;
		expectedWorkItemVersion?: number;
		requiredCapabilities?: string[];
		requiredAuthorities?: string[];
		dueDate?: string | null;
		deadline?: string | null;
		startAt?: string | null;
		durationDays?: number | null;
		delegationDepth?: number | null;
		maxAttempts?: number | null;
		rootWorkItemId?: string | null;
		rootGoal?: string | null;
		budgetShareMicros?: number | null;
		updatedAt?: string;
	},
): Promise<WorkItem> {
	const storeWorkAttempts = coreTable(db, workAttempts);
	const storeWorkItems = coreTable(db, workItems);
	const updatedAt = params.updatedAt ?? new Date().toISOString();
	const prior = await getScopedWorkItem(db, params.orgId, params.workItemId);
	assertWorkReviewPolicyChange(prior, params.reviewPolicy, params.actor);
	if (
		params.doneLooksLike !== undefined &&
		(prior.disposition !== "accepted" || !prior.acceptanceContract)
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Done-when can be changed only on accepted Work",
		);
	const priorTaskContract = TaskContractTermsSchema.safeParse(
		prior.acceptanceContract?.taskContract,
	);
	if (
		params.taskContractDeadline !== undefined &&
		(prior.disposition !== "accepted" || !priorTaskContract.success)
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Only accepted Work with a task contract has a deadline to renew",
		);
	const adoptedDelegation =
		params.taskContractDeadline !== undefined &&
		params.adoptChildDelegation &&
		isRecord(prior.metadata?.childDelegation)
			? prior.metadata.childDelegation
			: undefined;
	const acceptanceContract =
		prior.acceptanceContract &&
		(params.doneLooksLike !== undefined ||
			params.taskContractDeadline !== undefined)
			? {
					...prior.acceptanceContract,
					...(params.doneLooksLike !== undefined
						? { doneLooksLike: params.doneLooksLike }
						: {}),
					...(params.taskContractDeadline !== undefined &&
					priorTaskContract.success
						? {
								taskContract: {
									...priorTaskContract.data,
									deadline: params.taskContractDeadline,
								},
							}
						: {}),
				}
			: undefined;
	// Priority and planning labels order the queue; they are not a new
	// specification, so they keep the admission revision and any runner hold.
	const priorityOnly =
		(params.priority !== undefined || params.planning !== undefined) &&
		params.doneLooksLike === undefined &&
		params.taskContractDeadline === undefined &&
		params.executorReference === undefined &&
		params.laneDispatch === undefined &&
		APPROVED_SPECIFICATION_FIELDS.every(
			(field) =>
				field === "priority" ||
				params[field] === undefined ||
				JSON.stringify(params[field]) === JSON.stringify(prior[field]),
		);
	const requestedExecutor = params.executorReference;
	const requestedDispatch =
		params.laneDispatch ??
		(requestedExecutor
			? {
					state: isLaneReadyExecutorReference(requestedExecutor)
						? ("ready" as const)
						: ("held" as const),
				}
			: undefined);
	const stopped = isRunStopHeld(prior);
	if (stopped && requestedDispatch && params.actor.type !== "user")
		throw new WorkFactoryError(
			"NOT_READY",
			"A person must choose a new dispatch plan for this stopped run",
		);
	// Unrelated edits do not release a stopped run or a priority-only hold.
	const priorDispatch = prior.metadata?.laneDispatch as
		| LaneDispatchPlan
		| undefined;
	const laneDispatch =
		requestedDispatch ??
		(!params.runtimeAppProof &&
		!stopped &&
		!priorityOnly &&
		prior.dispatchState === "held" &&
		priorDispatch?.reason
			? { state: "ready" as const }
			: undefined);
	// The model requirement is owner-controlled: a signed-in owner's plan write
	// sets, changes or clears it; any other actor's plan edits keep the pin the
	// owner set, so a runner's hold or reassign cannot drop the requirement.
	const modelRequirement =
		laneDispatch === undefined
			? undefined
			: params.actor.type === "user"
				? laneDispatchModelRequirement(laneDispatch)
				: laneDispatchModelRequirement(priorDispatch);
	const dispatch =
		prior.disposition === "accepted" && laneDispatch?.state === "ready";
	const projectMove =
		params.projectId !== undefined && params.projectId !== prior.projectId
			? { from: prior.projectId, to: params.projectId }
			: null;
	const receiptId = crypto.randomUUID();

	const planningOnly =
		priorityOnly ||
		(params.taskContractDeadline === undefined &&
			isPlanningOnlyUpdate(prior, params));
	const [approvalScope] = planningOnly
		? await db
				.select({
					version: planningApprovalVersion(db, prior).as("approval_version"),
				})
				.from(storeWorkItems)
				.where(
					and(
						eq(storeWorkItems.orgId, params.orgId),
						eq(storeWorkItems.id, params.workItemId),
					),
				)
				.limit(1)
		: [];
	const specificationUpdateId = crypto.randomUUID();
	// Work kept unfiled carries a marker; any move into a project
	// answers that, so the mark goes with it.
	const { needsProject, ...sortedMetadata } = prior.metadata ?? {};
	const clearNeedsProject = Boolean(projectMove?.to) && needsProject === true;
	const baseMetadata = clearNeedsProject ? sortedMetadata : prior.metadata;
	// An adopted child keeps its grant only as history.
	const { childDelegation: _adopted, ...adoptedMetadata } = baseMetadata ?? {};
	const planningLabels = Object.fromEntries(
		Object.entries(params.planning ?? {}).filter(
			([, value]) => value !== undefined,
		),
	);
	const planningChange = Object.fromEntries(
		Object.entries(planningLabels)
			.filter(
				([key, value]) =>
					JSON.stringify(prior.metadata?.[key] ?? null) !==
					JSON.stringify(value),
			)
			.map(([key, value]) => [
				key,
				{ from: prior.metadata?.[key] ?? null, to: value },
			]),
	);
	const updateMutation = db
		.update(storeWorkItems)
		.set({
			metadata: {
				...(adoptedDelegation
					? {
							...adoptedMetadata,
							ownerAdoptedDelegation: {
								...adoptedDelegation,
								adoptedAt: updatedAt,
								adoptedBy: params.actor.id,
							},
						}
					: baseMetadata),
				...(params.actor.type === "user" &&
				params.reviewPolicy !== undefined &&
				!prior.handedInAt &&
				!prior.reviewOfWorkItemId
					? { reviewSkippedByUser: params.reviewPolicy === "none" }
					: {}),
				...planningLabels,
				...(params.runtimeAppProof
					? {
							artifactKind: "runtime_app_revision",
							artifactRuntimeApp: params.runtimeAppProof,
						}
					: {}),
				// A person who names the tool keeps the task on it: routing and
				// failover move only Work that a person left to them, which
				// includes choosing "any-local".
				...(requestedExecutor && params.actor.type === "user"
					? { onlyExecutor: requestedExecutor.id !== "any-local" }
					: {}),
				specificationUpdateId,
				...(dispatch ? { laneDispatchReceiptId: receiptId } : {}),
				...(laneDispatch?.reason ||
				laneDispatch?.note ||
				laneDispatch?.score ||
				laneDispatch?.repository ||
				modelRequirement
					? {
							laneDispatch: {
								...(laneDispatch!.score === undefined
									? {}
									: { score: laneDispatch!.score }),
								...(laneDispatch!.reason
									? { reason: laneDispatch!.reason }
									: {}),
								...(laneDispatch!.note ? { note: laneDispatch!.note } : {}),
								...(laneDispatch!.repository
									? { repository: laneDispatch!.repository }
									: {}),
								...(modelRequirement
									? {
											executor: modelRequirement.executor,
											model: modelRequirement.model,
										}
									: {}),
							},
						}
					: laneDispatch
						? { laneDispatch: null }
						: {}),
			},
			executorType: requestedExecutor?.type,
			executorId: requestedExecutor?.id,
			dispatchState: laneDispatch?.state,
			delegationDepth: params.delegationDepth,
			maxAttempts: params.maxAttempts,
			rootWorkItemId: params.rootWorkItemId,
			rootGoal: params.rootGoal,
			budgetShareMicros: params.budgetShareMicros,
			projectId: projectMove?.to,
			title: params.title,
			description: params.description,
			acceptanceContract,
			workKind: params.workKind,
			objectiveId: params.objectiveId,
			workClass: params.workClass,
			purposeExceptionExpiresAt: params.purposeExceptionExpiresAt,
			riskLevel: params.riskLevel,
			reviewPolicy: normalizeWorkReviewPolicy(params.reviewPolicy),
			priority: params.priority,
			accountableOwnerType: params.accountableOwnerType,
			accountableOwnerId: params.accountableOwnerId,
			stewardType: params.stewardType,
			stewardId: params.stewardId,
			requiredCapabilities: params.requiredCapabilities,
			requiredAuthorities: params.requiredAuthorities,
			dueDate: params.dueDate,
			deadline: params.deadline,
			startAt: params.startAt,
			durationDays: params.durationDays,
			admissionSpecRevision: planningOnly ? undefined : crypto.randomUUID(),
			updatedAt,
			version: sql`${storeWorkItems.version} + 1`,
		})
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				eq(storeWorkItems.id, params.workItemId),
				eq(
					storeWorkItems.version,
					params.expectedWorkItemVersion ?? prior.version,
				),
				eq(storeWorkItems.version, prior.version),
				requestedDispatch === undefined && !params.runtimeAppProof
					? undefined
					: sql`NOT EXISTS (
					SELECT 1 FROM ${storeWorkAttempts}
					WHERE ${storeWorkAttempts.orgId} = ${params.orgId}
					AND ${storeWorkAttempts.workItemId} = ${params.workItemId}
					AND ${storeWorkAttempts.runtimeState} IN ('queued', 'running', 'waiting', 'retrying')
					AND (${storeWorkAttempts.expiresAt} IS NULL OR ${storeWorkAttempts.expiresAt} > ${updatedAt})
				)`,
				ne(storeWorkItems.disposition, "completed"),
				ne(storeWorkItems.disposition, "cancelled"),
			),
		)
		.returning(selectedStoredColumns(db, workItems, workItemStoredColumns));
	const updateEvent = lifecycleEventInsert(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
		disposition: prior.disposition,
		expectedVersion: prior.version + 1,
		specificationUpdateId,
		eventType: "work.specification_updated",
		actor: params.actor,
		occurredAt: updatedAt,
		payload: {
			ownerStarted:
				dispatch && Boolean(requestedExecutor || params.laneDispatch),
			...(projectMove ? { projectMove } : {}),
			...(params.runtimeAppProof
				? { runtimeAppProof: params.runtimeAppProof }
				: {}),
			...(params.priority !== undefined && params.priority !== prior.priority
				? { priority: { from: prior.priority, to: params.priority } }
				: {}),
			...(Object.keys(planningChange).length
				? { planning: planningChange }
				: {}),
			...(params.doneLooksLike !== undefined
				? {
						doneLooksLike: {
							from: prior.acceptanceContract?.doneLooksLike ?? null,
							to: params.doneLooksLike,
						},
					}
				: {}),
			...(params.taskContractDeadline !== undefined && priorTaskContract.success
				? {
						taskContractDeadline: {
							from: priorTaskContract.data.deadline,
							to: params.taskContractDeadline,
						},
						...(adoptedDelegation ? { adoptedChildDelegation: true } : {}),
					}
				: {}),
			...(planningOnly
				? {
						planningApproval: {
							fromVersion: approvalScope?.version ?? prior.version,
							toVersion: prior.version + 1,
							admissionSpecRevision: prior.admissionSpecRevision,
						},
					}
				: {}),
		},
	});
	const reassignedTo =
		requestedExecutor &&
		(requestedExecutor.type !== prior.executorType ||
			requestedExecutor.id !== prior.executorId)
			? requestedExecutor
			: null;
	// Approval proposals are immutable and remain bound to their reviewed version.
	const [updatedRows] = await db.batch([
		updateMutation,
		updateEvent,
		...(reassignedTo
			? [
					lifecycleEventInsert(db, {
						orgId: params.orgId,
						workItemId: params.workItemId,
						disposition: prior.disposition,
						expectedVersion: prior.version + 1,
						specificationUpdateId,
						eventType: WORK_ASSIGNED_EVENT_TYPE,
						actor: params.actor,
						occurredAt: updatedAt,
						payload: workAssignmentPayload(reassignedTo, prior),
					}),
				]
			: []),
		...(priorityOnly
			? []
			: ownerWorkApprovalStatements(
					db,
					{
						...prior,
						version: prior.version + 1,
						riskLevel: params.riskLevel ?? prior.riskLevel,
					},
					updatedAt,
				)),
		...(dispatch
			? [
					dispatchReceiptInsert(
						db,
						prior,
						String(requestedExecutor?.id ?? prior.executorId),
						updatedAt,
						receiptId,
					),
				]
			: []),
	]);
	const item = updatedRows[0];
	if (!item)
		throw new WorkFactoryError(
			"NOT_READY",
			await refusedWorkWriteReason(db, {
				orgId: params.orgId,
				workItemId: params.workItemId,
				expectedVersion: params.expectedWorkItemVersion ?? prior.version,
				at: updatedAt,
				terminal: "Terminal work specifications are immutable",
				action: "edited",
			}),
		);
	return normalizeWorkItemRow(item);
}

/** The filing fields an undo restores exactly, including explicit nulls. */
export interface WorkItemFiling {
	projectId: string | null;
	objectiveId: string | null;
	workClass: WorkItemClass | null;
	purposeExceptionExpiresAt: string | null;
}

/**
 * Undo for filing changes (project move, purpose repair). Writes the supplied
 * values verbatim, nulls included, behind the exact-version fence. Refuses
 * terminal Work and Work with a live Attempt, so an admitted Attempt never
 * sees its purpose change underneath it. Rotates the admission specification
 * revision and appends a `work.filing_restored` event holding both sides.
 * The caller validates that the project and objective belong to the org.
 */
export async function restoreWorkItemFiling(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		actor: WorkActor;
		expectedWorkItemVersion: number;
		filing: WorkItemFiling;
		updatedAt?: string;
	},
): Promise<WorkItem> {
	const storeWorkAttempts = coreTable(db, workAttempts);
	const storeWorkItems = coreTable(db, workItems);
	const updatedAt = params.updatedAt ?? new Date().toISOString();
	const prior = await getScopedWorkItem(db, params.orgId, params.workItemId);
	const specificationUpdateId = crypto.randomUUID();
	const pick = (item: WorkItemFiling) => ({
		projectId: item.projectId,
		objectiveId: item.objectiveId,
		workClass: item.workClass,
		purposeExceptionExpiresAt: item.purposeExceptionExpiresAt,
	});
	const update = db
		.update(storeWorkItems)
		.set({
			metadata: { ...prior.metadata, specificationUpdateId },
			...params.filing,
			admissionSpecRevision: crypto.randomUUID(),
			updatedAt,
			version: sql`${storeWorkItems.version} + 1`,
		})
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				eq(storeWorkItems.id, params.workItemId),
				eq(storeWorkItems.version, params.expectedWorkItemVersion),
				ne(storeWorkItems.disposition, "completed"),
				ne(storeWorkItems.disposition, "cancelled"),
				sql`NOT EXISTS (
					SELECT 1 FROM ${storeWorkAttempts}
					WHERE ${storeWorkAttempts.orgId} = ${params.orgId}
					AND ${storeWorkAttempts.workItemId} = ${params.workItemId}
					AND ${storeWorkAttempts.runtimeState} IN ('queued', 'running', 'waiting', 'retrying')
					AND (${storeWorkAttempts.expiresAt} IS NULL OR ${storeWorkAttempts.expiresAt} > ${updatedAt})
				)`,
			),
		)
		.returning(selectedStoredColumns(db, workItems, workItemStoredColumns));
	const event = lifecycleEventInsert(db, {
		orgId: params.orgId,
		workItemId: params.workItemId,
		disposition: prior.disposition,
		expectedVersion: params.expectedWorkItemVersion + 1,
		specificationUpdateId,
		eventType: "work.filing_restored",
		actor: params.actor,
		occurredAt: updatedAt,
		payload: { from: pick(prior), to: pick(params.filing) },
	});
	const [rows] = await db.batch([update, event]);
	const item = rows[0];
	if (!item)
		throw new WorkFactoryError(
			"NOT_READY",
			"Filing can be restored only on open Work with no live Attempt, at the expected version",
		);
	return normalizeWorkItemRow(item);
}

/**
 * Open Work (proposed or accepted) across a set of projects: the most
 * recently updated items, and an exact open count per project. One batch;
 * the project filter uses the org/project/disposition index.
 */
export async function listOpenWorkItemsAcrossProjects(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectIds: string[];
		titleContains?: string;
		limit?: number;
	},
) {
	const storeWorkItems = coreTable(db, workItems);
	if (params.projectIds.length === 0) return { items: [], counts: [] };
	if (params.projectIds.length > 80)
		throw new Error("At most 80 projects at once");
	const limit = Math.min(Math.max(Math.trunc(params.limit ?? 30), 1), 100);
	const titleContains = params.titleContains?.toLowerCase();
	const where = and(
		eq(storeWorkItems.orgId, params.orgId),
		// bound-params: at most 80 projects, checked above.
		anyIds(db, storeWorkItems.projectId, params.projectIds),
		inArray(storeWorkItems.disposition, ["proposed", "accepted"]),
		titleSubstringFilter(db, titleContains),
	);
	const [rows, counts] = await db.batch([
		db
			.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
			.from(storeWorkItems)
			.where(where)
			.orderBy(
				desc(
					sql`coalesce(${storeWorkItems.updatedAt}, ${storeWorkItems.createdAt})`,
				),
				desc(storeWorkItems.id),
			)
			.limit(limit),
		db
			.select({
				countProjectId: storeWorkItems.projectId,
				openCount: sql<number>`count(*)`,
			})
			.from(storeWorkItems)
			.where(where)
			.groupBy(storeWorkItems.projectId),
	]);
	return {
		items: rows.map(normalizeWorkItemRow),
		counts: counts.map((row) => ({
			projectId: row.countProjectId as string,
			open: Number(row.openCount),
		})),
	};
}
