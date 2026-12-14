import type { WorkProposalVerdict } from "@tedix/api-contract/schemas/work-proposal-triage";
import {
	WebsiteAuthorizationSchema,
	type WebsiteAuthorization,
} from "@tedix/api-contract/schemas/mcp-governance";
import {
	signOwnedChannelAuthorizationProof,
	OWNED_CHANNEL_AUTHORIZATION_PROOF_KEY,
} from "@tedix/db/queries/owned-channel-authorization";
import {
	acceptedWorkRiskLevel,
	workAcceptanceLabels,
} from "./acceptance-labels";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	coreStore,
	jsonRead,
	jsonParameter,
} from "../../core-store/dialect";
import { kernelRuntimeRuns } from "../../schema/cognitive-runtime";
import { runtimeSubmissions } from "../../schema/runtime-submissions";
import { organizationMembers } from "../../schema/organization-members";
import { tedis } from "../../schema/tedis";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	containsCardSecret,
	CARD_SECRET_MESSAGE,
} from "@tedix/api-contract/utils/card-secrets";
import { type WorkItemReviewPolicy } from "@tedix/api-contract/schemas/work-items";
import { isLaneReadyExecutorReference } from "@tedix/api-contract/schemas/work-execution";
import { and, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { policyPacks } from "../../schema/control-plane";
import { workAdmissions } from "../../schema/work-factory";
import { kernelRequests } from "../../schema/kernel-requests";
import {
	type WorkItem,
	type WorkItemAcceptanceContract,
	type WorkItemAccountabilityPrincipalType,
	type WorkItemClass,
	type WorkItemKind,
	type WorkItemPriority,
	type WorkItemRiskLevel,
	workAttempts,
	workEvents,
	workItemComments,
	workItemRelations,
	workItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import { normalizeWorkItemRow } from "./normalization";
import { ownerWorkApprovalStatements } from "./planning-approval";
import {
	acceptanceRenewedPurposeExpiry,
	purposeBoundingParent,
} from "./purpose";
import {
	defaultWorkReviewPolicy,
	assertWorkReviewPolicyChange,
	normalizeWorkReviewPolicy,
	workReviewPolicy,
} from "@tedix/db/queries/work-items/work-review-policy";
import { settlementVerification } from "@tedix/db/queries/work-items/review-steps";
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
import { acceptanceRefusal, missingForAcceptance } from "./acceptance-rule";
import {
	getScopedWorkItem,
	selectedStoredColumns,
	type WorkActor,
	WorkFactoryError,
} from "./factory-state";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import {
	workAssignmentPayload,
	lifecycleEventInsert,
	dispatchReceiptInsert,
	refusedWorkWriteReason,
} from "@tedix/db/queries/work-items/work-item-lifecycle-statements";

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
	delete storedMetadata.ownerAdoptedDelegation;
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
