import { isPostgresUniqueViolation } from "../../utils/unique-constraint";
import { jsonParameter, jsonRead } from "../../core-store/pg-sql";
import {
	workCaseItems,
	workEvents,
	workItemComments,
	workItems,
	workItemSources,
} from "../../schema-pg/tables/work";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { ImportedTaskComment } from "@tedix/api-contract/schemas/work-item-import";
import { type WorkItemReviewPolicy } from "@tedix/api-contract/schemas/work-item-verification";
import { and, eq, ne, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type {
	WorkItemAccountabilityPrincipalType,
	WorkItemClass,
	WorkItemKind,
	WorkItemPriority,
	WorkItemRiskLevel,
} from "../../schema/work-item-enums";
import { type WorkItem, workItemStoredColumns } from "../../schema/work-items";
import { normalizeWorkItemRow } from "./normalization";
import { keepTaskText } from "./task-text-originals";
import {
	defaultWorkReviewPolicy,
	normalizeWorkReviewPolicy,
} from "@tedix/db/queries/work-items/work-review-policy";
import { resolveWorkItemSteward } from "./stewardship";
import {
	appendOpenShipAlert,
	joinShipObservation,
	shipRunRepository,
	shipStepScope,
} from "./ship-alerts";
import { selectedStoredColumns, type WorkActor } from "./factory-state";
import {
	announceCommittedWorkItemChange,
	noteWorkItemChange,
} from "../../core-store/work-change";
import { workAssignmentPayload } from "@tedix/db/queries/work-items/work-item-lifecycle-statements";
import { REPEATING_TASK_ACTOR } from "./repeating-task-actor";

export interface CreateWorkItemParams {
	id: string;
	orgId: string;
	/** Supplied by authenticated ingress, never from request metadata. */
	createdBy?: WorkActor;
	title: string;
	description?: string;
	sourceDocumentId?: string;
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
	workspaceId?: string;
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
	importHistory?: {
		groupId?: string;
		comments?: ImportedTaskComment[];
	};
	createdAt: string;
}

/**
 * Another Work Item in the organization already holds this sourceIntentId.
 * Carries the unique violation's code and constraint so callers that match
 * the database error keep working.
 */
export class WorkItemSourceIntentConflictError extends Error {
	readonly code = "23505";
	readonly constraint = "uniq_work_items_org_source_intent";
	constructor() {
		super(
			'duplicate key value violates unique constraint "uniq_work_items_org_source_intent"',
		);
		this.name = "WorkItemSourceIntentConflictError";
	}
}

export async function createWorkItem(
	db: DbQueryClient,
	params: CreateWorkItemParams,
): Promise<WorkItem> {
	const storeWorkItems = workItems;
	const stewardship = await resolveWorkItemSteward(db, params);
	const metadata = params.metadata;
	if (
		!params.sourceDocumentId &&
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
					sql`${jsonRead(storeWorkItems.metadata, ["failedJob"])} = ${metadata.failedJob}`,
				),
				sha: metadata.productSha,
				runUrl: metadata.runUrl,
				now: params.createdAt,
				metadata,
			});
			if (existing) return normalizeWorkItemRow(existing);
			const observed = await joinShipObservation(db, {
				id: params.id,
				orgId: params.orgId,
				repository,
				title: params.title,
				description: params.description,
				sha: metadata.productSha,
				runUrl: metadata.runUrl,
				metadata,
				now: params.createdAt,
			});
			if (observed) return normalizeWorkItemRow(observed);
		}
	}

	const { insert, related } = buildWorkItemCreation(db, params, stewardship);
	// A reused source intent is an expected outcome for a single task.
	const [rows] = await db.batch([
		insert
			.onConflictDoNothing({
				target: [workItems.orgId, workItems.sourceIntentId],
			})
			.returning(selectedStoredColumns(workItems, workItemStoredColumns)),
		...related,
	]);
	if (!rows[0] && params.sourceIntentId)
		throw new WorkItemSourceIntentConflictError();
	const row = rows[0];
	if (!row) throw new Error("Work Item insert returned no row");
	if (params.createdBy) announceCommittedWorkItemChange(row.orgId, row.id);
	return normalizeWorkItemRow(row);
}

function buildWorkItemCreation(
	db: DbQueryClient,
	params: CreateWorkItemParams,
	stewardship: Awaited<ReturnType<typeof resolveWorkItemSteward>>,
) {
	const storeWorkItems = workItems;
	const storeWorkEvents = workEvents;
	const {
		createdBy,
		approvalReviewerId,
		sourceDocumentId,
		importHistory,
		...values
	} = params;
	// Unspecified review keeps the normal escalation rules; only a human can opt out.
	const storedMetadata = { ...params.metadata };
	delete storedMetadata.reviewSkippedByUser;
	delete storedMetadata.ownerAdoptedDelegation;
	delete storedMetadata.chatTaskResultOutputId;
	delete storedMetadata.repeatHandoff;
	if (
		createdBy?.type !== REPEATING_TASK_ACTOR.type ||
		createdBy.id !== REPEATING_TASK_ACTOR.id
	) {
		delete storedMetadata.firstAfterHandoff;
		delete storedMetadata.repeatHandoffFrom;
	}
	if (createdBy?.type === "user" && params.reviewPolicy === "none")
		storedMetadata.reviewSkippedByUser = true;
	const admissionSpecRevision = crypto.randomUUID();
	// Matches only the row this call inserts, so a create that lost to another
	// with the same id adds no second event, original or source.
	const inserted = and(
		eq(storeWorkItems.orgId, params.orgId),
		eq(storeWorkItems.id, params.id),
		eq(storeWorkItems.admissionSpecRevision, admissionSpecRevision),
	);
	const insert = db.insert(storeWorkItems).values({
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
		admissionSpecRevision,
		priority: params.priority ?? "normal",
		provenance: params.provenance ?? {},
		metadata: storedMetadata,
	});
	const originals = keepTaskText(db, params, params.createdAt);
	const sources = sourceDocumentId
		? [
				db.insert(workItemSources).select(
					db
						.select({
							id: sql<string>`${crypto.randomUUID()}`.as("id"),
							orgId: storeWorkItems.orgId,
							workItemId: storeWorkItems.id,
							provider: sql<string>`'tedix-output'`.as("provider"),
							externalId: sql<string>`${sourceDocumentId}`.as("external_id"),
							kind: sql<"document">`'document'`.as("kind"),
							externalUrl: sql<string>`${`/outputs/${sourceDocumentId}`}`.as(
								"external_url",
							),
							createdAt: storeWorkItems.createdAt,
						})
						.from(storeWorkItems)
						.where(inserted),
				),
			]
		: [];
	const events = createdBy
		? [
				db.insert(storeWorkEvents).select(
					db
						.select({
							id: sql<string>`${crypto.randomUUID()}`.as("id"),
							orgId: storeWorkItems.orgId,
							workItemId: storeWorkItems.id,
							eventType: sql<string>`${"work.created"}`.as("event_type"),
							actorType: sql<string>`${createdBy.type}`.as("actor_type"),
							actorId: sql<string>`${createdBy.id}`.as("actor_id"),
							actorSessionId: sql<string | null>`${
								createdBy.sessionId ?? null
							}`.as("actor_session_id"),
							payload: sql<Record<string, JsonValue>>`${jsonParameter({
								workItemVersion: 1,
								priority: { from: null, to: params.priority ?? "normal" },
								// Work created with an executor is also `work.item.assigned`.
								...(params.executorType && params.executorId
									? workAssignmentPayload({
											type: params.executorType,
											id: params.executorId,
										})
									: {}),
							})}`.as("payload"),
							occurredAt: sql<string>`${params.createdAt}`.as("occurred_at"),
						})
						.from(storeWorkItems)
						.where(inserted),
				),
			]
		: [];
	const importedGroup = importHistory?.groupId
		? [
				db.insert(workCaseItems).select(
					db
						.select({
							id: sql<string>`${crypto.randomUUID()}`.as("id"),
							orgId: storeWorkItems.orgId,
							caseId: sql<string>`${importHistory.groupId}`.as("case_id"),
							workItemId: storeWorkItems.id,
							discoveredAt: storeWorkItems.createdAt,
						})
						.from(storeWorkItems)
						.where(inserted),
				),
			]
		: [];
	const importedComments = importHistory?.comments?.length
		? [
				db.insert(workItemComments).select(
					db
						.select({
							id: sql<string>`entry.value ->> 'id'`.as("id"),
							workItemId: storeWorkItems.id,
							orgId: storeWorkItems.orgId,
							authorType: sql<"imported">`'imported'`.as("author_type"),
							body: sql<string>`entry.value ->> 'body'`.as("body"),
							metadata: sql<
								Record<string, JsonValue>
							>`entry.value -> 'metadata'`.as("metadata"),
							createdAt: sql<string>`entry.value ->> 'createdAt'`.as(
								"created_at",
							),
						})
						.from(storeWorkItems)
						.crossJoin(
							sql`jsonb_array_elements(${jsonParameter(
								importHistory.comments.map(({ body, author, date }, index) => ({
									id: `imported-${params.id}-${String(index).padStart(3, "0")}`,
									body,
									metadata: {
										sourceAuthor: author ?? null,
										sourceDate: date ?? null,
									},
									createdAt: importedCommentTime(date) ?? params.createdAt,
								})),
							)}) AS entry(value)`,
						)
						.where(inserted),
				),
			]
		: [];
	return {
		insert,
		related: [
			...events,
			...originals,
			...sources,
			...importedGroup,
			...importedComments,
		],
	};
}

/** Only a date with an unambiguous interpretation controls chronological order. */
function importedCommentTime(date: string | undefined) {
	if (!date || !/^\d{4}-\d{2}-\d{2}(?:T.+(?:Z|[+-]\d{2}:\d{2}))?$/.test(date))
		return undefined;
	const time = new Date(date);
	return Number.isNaN(time.getTime()) ? undefined : time.toISOString();
}

/** Create all rows of a confirmed import or roll back if a source key was taken. */
export async function createImportedWorkItems(
	db: DbQueryClient,
	params: readonly (CreateWorkItemParams & {
		sourceIntentId: string;
		executorType: "human";
	})[],
): Promise<void> {
	// Every importer takes overlapping source keys in the same order.
	const ordered = [...params].sort((a, b) =>
		a.sourceIntentId.localeCompare(b.sourceIntentId),
	);
	const [first, ...rest] = ordered.map((item) =>
		buildWorkItemCreation(db, item, {}),
	);
	if (!first) return;
	try {
		await db.batch([
			first.insert,
			...rest.map(({ insert }) => insert),
			...first.related,
			...rest.flatMap(({ related }) => related),
		]);
	} catch (error) {
		if (
			isPostgresUniqueViolation(error) &&
			(error as { constraint?: unknown }).constraint ===
				"uniq_work_items_org_source_intent"
		)
			throw new WorkItemSourceIntentConflictError();
		throw error;
	}
	for (const item of ordered)
		if (item.createdBy) noteWorkItemChange(item.orgId, item.id);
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
	const storeWorkItems = workItems;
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
