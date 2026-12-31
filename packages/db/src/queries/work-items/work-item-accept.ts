import { sameOutcome } from "@tedix/api-contract/utils/quoted-billing-answers";
import { keepTaskText } from "./task-text-originals";
import { workItems } from "../../schema-pg/tables/work";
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
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { type WorkItemReviewPolicy } from "@tedix/api-contract/schemas/work-item-verification";
import { isLaneReadyExecutorReference } from "@tedix/api-contract/schemas/work-execution";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { WorkItemPriority } from "../../schema/work-item-enums";
import {
	type WorkItem,
	type WorkItemAcceptanceContract,
	workItemStoredColumns,
} from "../../schema/work-items";
import { normalizeWorkItemRow } from "./normalization";
import { ownerWorkApprovalStatements } from "./planning-approval";
import {
	acceptanceRenewedPurposeExpiry,
	purposeBoundingParent,
} from "./purpose";
import {
	assertWorkReviewPolicyChange,
	normalizeWorkReviewPolicy,
} from "@tedix/db/queries/work-items/work-review-policy";
import {
	buildInboxProjectStatements,
	getProjectByIdForOrganization,
} from "../projects/crud";
import { resolveStartingSteward, resolveWorkItemSteward } from "./stewardship";
import { buildRetireDecidedProposalDigestsStatement } from "./proposal-digests";
import { buildCloseAcceptedCiAlertStatements } from "./interaction-ci-alerts";
import { acceptanceRefusal, missingForAcceptance } from "./acceptance-rule";
import {
	getScopedWorkItem,
	selectedStoredColumns,
	type WorkActor,
	WorkFactoryError,
} from "./factory-state";
import {
	lifecycleEventInsert,
	dispatchReceiptInsert,
} from "@tedix/db/queries/work-items/work-item-lifecycle-statements";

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
		/**
		 * The accepted outcome clearly asks for no code change: coding Work is
		 * accepted as research, so it finishes on its posted result.
		 */
		noCodeOutcome?: boolean;
		/** One of many tasks of an import: its owner gets no message for each. */
		imported?: boolean;
	},
): Promise<WorkItem> {
	const storeWorkItems = workItems;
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
		!sameOutcome(
			prior.acceptanceContract?.doneLooksLike,
			params.acceptanceContract.doneLooksLike,
		)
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
	const startingSteward =
		prior.executorType || prior.executorId || prior.dispatchState === "held"
			? {}
			: await resolveStartingSteward(db, prior);
	const stewardStarts = Boolean(startingSteward.stewardId);
	const executorReference =
		prior.executorType && prior.executorId
			? { type: prior.executorType, id: prior.executorId }
			: stewardStarts
				? undefined
				: // Accepted Work of any kind with no executor would be listed by no lane.
					({ type: "external_agent", id: "any-local" } as const);
	const executor = executorReference?.id;
	const dispatch =
		executorReference !== undefined &&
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
	const researchInstead =
		params.noCodeOutcome === true &&
		prior.workKind === "coding" &&
		!params.websiteAuthorization;
	const inbox = defaultToInbox
		? buildInboxProjectStatements(db, prior.orgId, acceptedAt)
		: undefined;
	const doneLooksLike = params.acceptanceContract.doneLooksLike;
	const riskLevel = acceptedWorkRiskLevel(prior, doneLooksLike);
	const riskChanged = riskLevel !== prior.riskLevel;
	const ciDecision =
		params.actor.type === "user" &&
		!params.imported &&
		(prior.metadata?.repositoryObserver === true ||
			prior.metadata?.repositoryObserver === 1) &&
		typeof prior.metadata.event === "object" &&
		prior.metadata.event !== null &&
		"kind" in prior.metadata.event &&
		prior.metadata.event.kind === "ci_red"
			? doneLooksLike
			: undefined;
	const specificationUpdateId =
		inbox ||
		defaultOwnerId ||
		riskChanged ||
		params.websiteAuthorization ||
		ciDecision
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
			workKind: researchInstead ? "research" : undefined,
			projectId: inbox?.projectId,
			accountableOwnerType: defaultOwnerId ? "user" : undefined,
			accountableOwnerId: defaultOwnerId,
			admissionSpecRevision: specificationUpdateId,
			executorType: executorReference?.type,
			executorId: executorReference?.id,
			...stewardship,
			...startingSteward,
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
				...(researchInstead ? { noCodeOutcome: true } : {}),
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
				// Work routing hands it to its steward, so no computer is offered it.
				...(stewardStarts ? { stewardStarts: true } : {}),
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
		.returning(selectedStoredColumns(workItems, workItemStoredColumns));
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
			...(params.imported ? { imported: true } : {}),
			...websiteReceipt,
			...(riskChanged
				? { riskLevel: { from: prior.riskLevel, to: riskLevel } }
				: {}),
			...(researchInstead
				? { workKind: { from: "coding", to: "research" } }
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
		...(ciDecision && specificationUpdateId
			? buildCloseAcceptedCiAlertStatements(db, {
					orgId: params.orgId,
					workItemId: params.workItemId,
					specificationUpdateId,
					actorId: params.actor.id,
					doneLooksLike: ciDecision,
					now: acceptedAt,
				})
			: []),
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
		...keepTaskText(
			db,
			{ ...prior, acceptanceContract: params.acceptanceContract },
			acceptedAt,
		),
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
