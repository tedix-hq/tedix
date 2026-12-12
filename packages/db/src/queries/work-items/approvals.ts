import { getOrganizationApprovalPolicy } from "../os-approval-rules";
import {
	acceptedWorkRiskLevel,
	workAcceptanceLabels,
} from "./acceptance-labels";
import { evaluateOrganizationApprovalPolicy } from "@tedix/api-contract/utils/organization-approval-policy";
import {
	hasOwnerWorkDelegation,
	ownerWorkApprovalStatements,
	matchesWorkApprovalVersion,
	ownerWorkApprovalIsCurrent,
} from "./planning-approval";

import { chunkForBoundParams } from "../../utils/batch";
import { organizations as d1Organizations } from "../../schema/organizations";
import { organizationMembers as d1OrganizationMembers } from "../../schema/organization-members";
import { normalizeWorkItemRow } from "./normalization";
import {
	recordCardCreationEdges,
	recordDecisionResolutionEdges,
} from "../decision-graph-writers";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { WorkItemAcceptanceContractSchema } from "@tedix/api-contract/schemas/work-items";
import {
	and,
	asc,
	desc,
	eq,
	getColumns,
	gte,
	inArray,
	isNull,
	ne,
	or,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore, jsonParameter } from "../../core-store/dialect";
import { prefixedColumns } from "../../utils/select";
import {
	workItems as d1WorkItems,
	workEvents as d1WorkEvents,
	type WorkItem,
} from "../../schema/work-items";
import {
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
	type WorkApprovalDecision,
	type WorkApprovalProposal,
} from "../../schema/work-factory";
import {
	WorkControlError,
	requireActivePrincipal,
	requireExternalSession,
	requireWorkItem,
} from "./factory-validation";
import { acceptanceRefusal, missingForAcceptance } from "./acceptance-rule";
import {
	isRunnerOwnerDecision,
	requiredWorkAdmissionAuthorities,
	WORK_ADMISSION_APPROVAL_ACTION,
} from "./admission-approval-policy";
import {
	areSameWorkParty,
	canonicalWorkPartyOwner,
} from "../external-agent-identity/canonical-party";
import { externalAgentPrincipals as d1ExternalAgentPrincipals } from "../../schema/external-agent-identity";
import { dispatcherHealthReports as d1DispatcherHealthReports } from "../../schema/dispatcher-health";
import { humanReservedActionClasses } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { getActiveOrganizationPolicyPack } from "../kernel-runtime-support";
import { tedis as d1Tedis } from "../../schema/tedis";
import { noteWorkItemChange } from "../../core-store/work-change";

export interface ProposeWorkApprovalParams {
	id: string;
	orgId: string;
	workItemId: string;
	workItemVersion: number;
	action?:
		| "admission"
		| "acceptance"
		| "agent.create"
		| "agent.connect"
		| "resource.grant";
	acceptanceContract?: { version: 1; doneLooksLike?: string };
	authorityKey: string;
	proposal: Record<string, JsonValue>;
	requesterType: "user" | "tedi" | "external_agent" | "system";
	requesterId: string;
	requesterSessionId?: string;
	externalSessionKey?: string;
	approverType: "user" | "tedi";
	approverId: string;
	rationale: string;
	expiresAt: string;
	now: string;
}

export interface PendingTediWorkApproval {
	id: string;
	orgId: string;
	workItemId: string;
	workItemVersion: number;
	workItemTitle: string;
	action?: string;
	authorityKey: string;
	proposal: Record<string, JsonValue>;
	requesterType: "user" | "tedi" | "external_agent" | "system";
	requesterId: string;
	approverId: string;
	rationale: string;
	expiresAt: string;
	version: number;
}

/** Pending tedi-addressed admission decisions that need an agent wake. */
export async function listPendingTediWorkApprovals(
	db: DbQueryClient,
	input: { observedAt: string; limit?: number; dueIds?: string[] },
): Promise<PendingTediWorkApproval[]> {
	const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workItems = coreTable(db, d1WorkItems);
	return db
		.select({
			id: workApprovalProposals.id,
			orgId: workApprovalProposals.orgId,
			workItemId: workApprovalProposals.workItemId,
			workItemVersion: workApprovalProposals.workItemVersion,
			workItemTitle: workItems.title,
			action: workApprovalProposals.action,
			authorityKey: workApprovalProposals.authorityKey,
			proposal: workApprovalProposals.proposal,
			requesterType: workApprovalProposals.requesterType,
			requesterId: workApprovalProposals.requesterId,
			approverId: workApprovalProposals.approverId,
			rationale: workApprovalProposals.rationale,
			expiresAt: sql<string>`${workApprovalProposals.expiresAt}`.as(
				"approval_expires_at",
			),
			version: workApprovalProposals.version,
		})
		.from(workApprovalProposals)
		.innerJoin(
			workItems,
			and(
				eq(workItems.id, workApprovalProposals.workItemId),
				eq(workItems.orgId, workApprovalProposals.orgId),
			),
		)
		.where(
			and(
				// bound-params: internal selector from claimWorkDue, LIMIT 50.
				input.dueIds
					? anyIds(db, workApprovalProposals.id, input.dueIds)
					: undefined,
				eq(workApprovalProposals.status, "pending"),
				eq(workApprovalProposals.approverType, "tedi"),
				sql`${workApprovalProposals.expiresAt}>${input.observedAt}`,
			),
		)
		.orderBy(desc(workApprovalProposals.createdAt))
		.limit(limit);
}
function routineAcceptanceContract(
	item: WorkItem,
	approver: {
		approverType: "user" | "tedi";
		approverId: string;
		authorityKey: string;
	},
	value: unknown,
) {
	const parsed = WorkItemAcceptanceContractSchema.safeParse(value);
	if (
		item.disposition !== "proposed" ||
		!["low", "medium"].includes(item.riskLevel) ||
		approver.approverType !== "tedi" ||
		approver.authorityKey !== "work:accept" ||
		!parsed.success ||
		!parsed.data.doneLooksLike?.trim()
	)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Routine acceptance requires proposed low/medium-risk Work, an independent tedi and a non-empty acceptance contract",
		);
	if (acceptedWorkRiskLevel(item, parsed.data.doneLooksLike) === "high")
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"This proposal needs high-risk Work acceptance",
		);
	// The proposal pins the Work Item version, so what is judged here is what
	// the approved decision accepts.
	const missing = missingForAcceptance(item, parsed.data);
	if (missing.length)
		throw new WorkControlError("NOT_ELIGIBLE", acceptanceRefusal(missing));
	if (
		item.accountableOwnerType === "tedi" &&
		item.accountableOwnerId === approver.approverId
	)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"A tedi cannot accept its own Work Item",
		);
	return {
		version: 1 as const,
		doneLooksLike: parsed.data.doneLooksLike.trim(),
	};
}

export async function proposeWorkApproval(
	db: DbQueryClient,
	p: ProposeWorkApprovalParams,
): Promise<WorkApprovalProposal> {
	const item = await requireWorkItem(db, p.orgId, p.workItemId);
	if (item.version !== p.workItemVersion)
		throw new WorkControlError(
			"CONFLICT",
			"Approval proposal Work Item version is stale",
		);
	const action = p.action ?? WORK_ADMISSION_APPROVAL_ACTION;
	if (action !== "admission" && action !== "acceptance")
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Unsupported Work approval action",
		);
	const contract =
		action === "acceptance"
			? routineAcceptanceContract(item, p, p.acceptanceContract)
			: undefined;
	if (action !== "acceptance" && p.acceptanceContract)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"Acceptance contracts require the acceptance action",
		);
	if (
		action === "admission" &&
		!requiredWorkAdmissionAuthorities(
			item,
			await getOrganizationApprovalPolicy(db, p.orgId),
		).includes(p.authorityKey)
	)
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			`Authority ${p.authorityKey} is not required for Work Item admission`,
		);
	if (action === "admission" && p.authorityKey.startsWith("policy:")) {
		const policy = await getOrganizationApprovalPolicy(db, p.orgId);
		const requirement = evaluateOrganizationApprovalPolicy({
			policy,
			organizationId: p.orgId,
			subject: "work",
			actionKind: "admission",
			riskLevel: item.riskLevel,
		}).requirements.find((requirement) => requirement.key === p.authorityKey);
		if (
			!requirement ||
			requirement.approverType !== p.approverType ||
			requirement.approverId !== p.approverId
		)
			throw new WorkControlError(
				"NOT_ELIGIBLE",
				"Approval must be addressed to the policy's named approver",
			);
	}
	await Promise.all([
		requireActivePrincipal(db, {
			orgId: p.orgId,
			type: p.requesterType,
			id: p.requesterId,
		}),
		requireActivePrincipal(db, {
			orgId: p.orgId,
			type: p.approverType,
			id: p.approverId,
		}),
	]);
	// Canonical parties: an owner-host agent and its human owner are one party.
	if (
		await areSameWorkParty(db, {
			organizationId: p.orgId,
			left: { type: p.requesterType, id: p.requesterId },
			right: { type: p.approverType, id: p.approverId },
		})
	)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Requester cannot approve its own proposal",
		);
	if (p.requesterType === "external_agent") {
		if (!p.requesterSessionId || !p.externalSessionKey)
			throw new WorkControlError(
				"INVALID_PRINCIPAL",
				"External requester requires exact session fence",
			);
		await requireExternalSession(db, {
			orgId: p.orgId,
			principalId: p.requesterId,
			sessionId: p.requesterSessionId,
			externalSessionKey: p.externalSessionKey,
		});
	}
	// One pending proposal per scope (uniq_work_approval_pending_scope). Name
	// the live one instead of surfacing the index violation as a server error.
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const requireNoPendingScope = async () => {
		const [pending] = await db
			.select({
				id: workApprovalProposals.id,
				requesterType: workApprovalProposals.requesterType,
				requesterId: workApprovalProposals.requesterId,
				expiresAt: workApprovalProposals.expiresAt,
			})
			.from(workApprovalProposals)
			.where(
				and(
					eq(workApprovalProposals.orgId, p.orgId),
					eq(workApprovalProposals.workItemId, p.workItemId),
					eq(workApprovalProposals.workItemVersion, p.workItemVersion),
					eq(workApprovalProposals.authorityKey, p.authorityKey),
					eq(workApprovalProposals.action, action),
					eq(workApprovalProposals.approverType, p.approverType),
					eq(workApprovalProposals.approverId, p.approverId),
					eq(workApprovalProposals.status, "pending"),
					sql`${workApprovalProposals.expiresAt}>${p.now}`,
				),
			)
			.limit(1);
		if (pending)
			throw new WorkControlError(
				"CONFLICT",
				`Work approval ${pending.id} from ${pending.requesterType}:${pending.requesterId} is already pending for this Work Item version, authority and approver until ${pending.expiresAt}; wait for its decision instead of proposing again`,
			);
	};
	await requireNoPendingScope();
	const expire = db
		.update(workApprovalProposals)
		.set({
			status: "expired",
			resolutionFence: crypto.randomUUID(),
			resolvedAt: p.now,
			version: sql`${workApprovalProposals.version}+1`,
		})
		.where(
			and(
				eq(workApprovalProposals.orgId, p.orgId),
				eq(workApprovalProposals.workItemId, p.workItemId),
				eq(workApprovalProposals.workItemVersion, p.workItemVersion),
				eq(workApprovalProposals.authorityKey, p.authorityKey),
				eq(workApprovalProposals.action, action),
				eq(workApprovalProposals.approverType, p.approverType),
				eq(workApprovalProposals.approverId, p.approverId),
				eq(workApprovalProposals.status, "pending"),
				sql`${workApprovalProposals.expiresAt}<=${p.now}`,
			),
		);
	const insert = db
		.insert(workApprovalProposals)
		.values({
			id: p.id,
			orgId: p.orgId,
			workItemId: p.workItemId,
			workItemVersion: p.workItemVersion,
			authorityKey: p.authorityKey,
			action,
			proposal: contract
				? { ...p.proposal, acceptanceContract: contract }
				: p.proposal,
			requesterType: p.requesterType,
			requesterId: p.requesterId,
			requesterSessionId: p.requesterSessionId,
			requesterExternalSessionKey: p.externalSessionKey,
			approverType: p.approverType,
			approverId: p.approverId,
			status: "pending",
			rationale: p.rationale,
			expiresAt: p.expiresAt,
			resolutionFence: null,
			createdAt: p.now,
			version: 1,
		})
		.returning();
	let rows;
	try {
		[, rows] = await db.batch([expire, insert]);
	} catch (error) {
		// A concurrent proposal won the pending slot between check and insert.
		await requireNoPendingScope();
		throw error;
	}
	if (rows[0] && p.approverType === "user")
		await recordCardCreationEdges(
			db,
			{
				id: `work-approval:${rows[0].id}`,
				orgId: p.orgId,
				workItemId: item.id,
				kind: "question",
				targetType: "user",
				subject: item.title,
				prompt: p.rationale,
				metadata: p.proposal,
				createdAt: p.now,
			},
			item,
		);
	return rows[0]!;
}

export interface DecideWorkApprovalParams {
	id: string;
	orgId: string;
	proposalId: string;
	expectedVersion: number;
	decision: "approved" | "rejected";
	deciderType: "user" | "tedi";
	deciderId: string;
	rationale: string;
	now: string;
}

export async function readWorkApprovalReceipt(
	db: DbQueryClient,
	input: Pick<DecideWorkApprovalParams, "orgId" | "proposalId">,
) {
	const proposals = coreTable(db, d1WorkApprovalProposals);
	const decisions = coreTable(db, d1WorkApprovalDecisions);
	const [receipt] = await db
		.select({
			proposal: prefixedColumns(proposals, "receipt_proposal"),
			decision: prefixedColumns(decisions, "receipt_decision"),
		})
		.from(proposals)
		.innerJoin(
			decisions,
			and(
				eq(decisions.proposalId, proposals.id),
				eq(decisions.resolvedProposalVersion, proposals.version),
				eq(decisions.decision, proposals.status),
			),
		)
		.where(
			and(eq(proposals.orgId, input.orgId), eq(proposals.id, input.proposalId)),
		)
		.limit(1);
	return receipt ?? null;
}

export async function decidePilotWorkApproval(
	db: DbQueryClient,
	input: DecideWorkApprovalParams,
) {
	try {
		await decideWorkApproval(db, input);
	} catch (error) {
		if (!(error instanceof WorkControlError) || error.code !== "CONFLICT")
			throw error;
		const receipt = await readWorkApprovalReceipt(db, input);
		if (
			!receipt ||
			receipt.decision.resolvedProposalVersion !== input.expectedVersion + 1 ||
			receipt.decision.deciderType !== input.deciderType ||
			receipt.decision.deciderId !== input.deciderId ||
			receipt.decision.decision !== input.decision ||
			receipt.decision.rationale !== input.rationale
		)
			throw error;
		if (
			await areSameWorkParty(db, {
				organizationId: input.orgId,
				left: {
					type: receipt.proposal.requesterType,
					id: receipt.proposal.requesterId,
				},
				right: { type: input.deciderType, id: input.deciderId },
			})
		)
			throw new WorkControlError(
				"INVALID_PRINCIPAL",
				"Requester cannot decide its own proposal",
			);
		return receipt;
	}
	const receipt = await readWorkApprovalReceipt(db, input);
	if (!receipt || receipt.decision.id !== input.id)
		throw new Error("Recorded Work approval receipt is unavailable");
	return receipt;
}

export async function decideWorkApproval(
	db: DbQueryClient,
	p: DecideWorkApprovalParams,
): Promise<WorkApprovalDecision> {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workApprovalDecisions = coreTable(db, d1WorkApprovalDecisions);
	const workItems = coreTable(db, d1WorkItems);
	const workEvents = coreTable(db, d1WorkEvents);
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const organizations = coreTable(db, d1Organizations);
	await requireActivePrincipal(db, {
		orgId: p.orgId,
		type: p.deciderType,
		id: p.deciderId,
	});
	const proposal = (
		await db
			.select()
			.from(workApprovalProposals)
			.where(
				and(
					eq(workApprovalProposals.id, p.proposalId),
					eq(workApprovalProposals.orgId, p.orgId),
					eq(workApprovalProposals.version, p.expectedVersion),
					eq(workApprovalProposals.status, "pending"),
					sql`(${workApprovalProposals.expiresAt} IS NULL OR ${workApprovalProposals.expiresAt}>${p.now})`,
				),
			)
			.limit(1)
	)[0];
	if (!proposal)
		throw new WorkControlError(
			"CONFLICT",
			"Approval proposal is no longer resolvable",
		);
	if (
		proposal.approverType !== p.deciderType ||
		proposal.approverId !== p.deciderId
	)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Decision actor is not the designated approver",
		);
	if (
		p.decision === "approved" &&
		proposal.action === "admission" &&
		proposal.authorityKey.startsWith("policy:")
	) {
		const item = await requireWorkItem(db, p.orgId, proposal.workItemId);
		if (
			!requiredWorkAdmissionAuthorities(
				item,
				await getOrganizationApprovalPolicy(db, p.orgId),
			).includes(proposal.authorityKey)
		)
			throw new WorkControlError(
				"CONFLICT",
				"Approval policy changed; request a current decision",
			);
	}
	if (
		await areSameWorkParty(db, {
			organizationId: p.orgId,
			left: { type: proposal.requesterType, id: proposal.requesterId },
			right: { type: p.deciderType, id: p.deciderId },
		})
	)
		throw new WorkControlError(
			"INVALID_PRINCIPAL",
			"Requester cannot decide its own proposal",
		);
	const proposalWork =
		proposal.action === "acceptance" && p.decision === "approved"
			? await requireWorkItem(db, p.orgId, proposal.workItemId)
			: undefined;
	const contract = proposalWork
		? routineAcceptanceContract(
				proposalWork,
				proposal,
				proposal.proposal.acceptanceContract,
			)
		: undefined;
	noteWorkItemChange(p.orgId, proposal.workItemId);
	const resolvedVersion = p.expectedVersion + 1;
	const decisionInsert = db
		.insert(workApprovalDecisions)
		.select(
			db
				.select({
					id: sql<string>`${p.id}`.as("id"),
					proposalId: workApprovalProposals.id,
					resolvedProposalVersion: sql<number>`${resolvedVersion}`.as(
						"resolved_proposal_version",
					),
					decision: sql<typeof p.decision>`${p.decision}`.as("decision"),
					deciderType: sql<typeof p.deciderType>`${p.deciderType}`.as(
						"decider_type",
					),
					deciderId: sql<string>`${p.deciderId}`.as("decider_id"),
					rationale: sql<string>`${p.rationale}`.as("rationale"),
					decidedAt: sql<string>`${p.now}`.as("decided_at"),
				})
				.from(workApprovalProposals)
				.where(
					and(
						eq(workApprovalProposals.id, p.proposalId),
						eq(workApprovalProposals.orgId, p.orgId),
						eq(workApprovalProposals.version, p.expectedVersion),
						eq(workApprovalProposals.status, "pending"),
						sql`${workApprovalProposals.resolutionFence} IS NULL`,
						sql`${workApprovalProposals.expiresAt}>${p.now}`,
						proposal.action === "admission" && p.decision === "approved"
							? sql`EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.orgId}=${p.orgId} AND ${workItems.id}=${proposal.workItemId} AND ${workItems.version}=${proposal.workItemVersion})`
							: undefined,
						contract
							? sql`EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.orgId}=${p.orgId} AND ${workItems.id}=${proposal.workItemId} AND ${workItems.version}=${proposal.workItemVersion} AND ${workItems.disposition}='proposed')`
							: undefined,
					),
				),
		)
		.returning();
	try {
		let decisions: WorkApprovalDecision[];
		if (contract && proposalWork) {
			const recorded = sql`EXISTS (SELECT 1 FROM ${workApprovalDecisions} WHERE ${workApprovalDecisions.id}=${p.id} AND ${workApprovalDecisions.proposalId}=${proposal.id})`;
			const acceptance = db
				.update(workItems)
				.set({
					disposition: "accepted",
					acceptanceContract: contract,
					metadata: {
						...proposalWork.metadata,
						...workAcceptanceLabels(proposalWork, contract.doneLooksLike),
					},
					acceptedAt: p.now,
					updatedAt: p.now,
					version: sql`${workItems.version}+1`,
				})
				.where(
					and(
						eq(workItems.orgId, p.orgId),
						eq(workItems.id, proposal.workItemId),
						eq(workItems.version, proposal.workItemVersion),
						eq(workItems.disposition, "proposed"),
						recorded,
					),
				);
			const event = db.insert(workEvents).select(
				db
					.select({
						id: sql<string>`${crypto.randomUUID()}`.as("id"),
						orgId: workItems.orgId,
						workItemId: workItems.id,
						attemptId: sql<null>`NULL`.as("attempt_id"),
						eventType: sql<string>`'work.accepted'`.as("event_type"),
						actorType: sql<"system">`'system'`.as("actor_type"),
						actorId: sql<string>`'tedix'`.as("actor_id"),
						actorSessionId: sql<null>`NULL`.as("actor_session_id"),
						payload: sql<
							Record<string, JsonValue>
						>`${jsonParameter(db, { executor: "api:work-acceptance", proposalId: proposal.id, decisionId: p.id, deciderType: p.deciderType, deciderId: p.deciderId })}`.as(
							"payload",
						),
						occurredAt: sql<string>`${p.now}`.as("occurred_at"),
					})
					.from(workItems)
					.where(
						and(
							eq(workItems.orgId, p.orgId),
							eq(workItems.id, proposal.workItemId),
							eq(workItems.version, proposal.workItemVersion + 1),
							eq(workItems.disposition, "accepted"),
							recorded,
						),
					),
			);
			// D1 executes the decision, acceptance and provenance as one transaction.
			[decisions] = await db.batch([decisionInsert, acceptance, event]);
		} else decisions = await decisionInsert;
		if (!decisions[0]) throw new Error("lost race");
		await recordDecisionResolutionEdges(db, {
			orgId: p.orgId,
			cardId: `work-approval:${proposal.id}`,
			decisionId: decisions[0].id,
			workItemId: proposal.workItemId,
			occurredAt: decisions[0].decidedAt,
			source: "work_approval_resolution",
			evidenceRef: `work-approval-decision:${decisions[0].id}`,
			note: p.rationale,
		});
		return decisions[0];
	} catch {
		throw new WorkControlError(
			"CONFLICT",
			"Approval proposal lost its resolution race",
		);
	}
}

export async function getWorkApprovalProposal(
	db: DbQueryClient,
	p: { orgId: string; proposalId: string },
) {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	return (
		(
			await db
				.select({
					...getColumns(workApprovalProposals),
				})
				.from(workApprovalProposals)
				.where(
					and(
						eq(workApprovalProposals.orgId, p.orgId),
						eq(workApprovalProposals.id, p.proposalId),
					),
				)
				.limit(1)
		)[0] ?? null
	);
}

/** Task memory needs state only, with the same newest-100 window per Work. */
export async function listTaskMemoryApprovals(
	db: DbQueryClient,
	p: { orgId: string; references: string[]; observedAt: string },
) {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workItems = coreTable(db, d1WorkItems);
	const columns = {
		id: sql`${workApprovalProposals.id}`
			.mapWith(workApprovalProposals.id)
			.as("memory_approval_id"),
		workItemId: sql`${workApprovalProposals.workItemId}`
			.mapWith(workApprovalProposals.workItemId)
			.as("memory_approval_workItemId"),
		action: sql`${workApprovalProposals.action}`
			.mapWith(workApprovalProposals.action)
			.as("memory_approval_action"),
		expiresAt: sql`${workApprovalProposals.expiresAt}`
			.mapWith(workApprovalProposals.expiresAt)
			.as("memory_approval_expiresAt"),
		effectiveStatus:
			sql<string>`CASE WHEN ${workApprovalProposals.status}='pending' AND ${workApprovalProposals.expiresAt}<=${p.observedAt} THEN 'expired' ELSE ${workApprovalProposals.status} END`.as(
				"effective_status",
			),
	};
	const result: Array<{
		id: string;
		workItemId: string;
		action: string;
		expiresAt: string;
		effectiveStatus: string;
		rank: number;
		linked: boolean;
	}> = [];
	for (const ids of chunkForBoundParams([...new Set(p.references)], 50)) {
		const ranked = db.$with("task_memory_approvals").as(
			db
				.select({
					...columns,
					rank: sql<number>`row_number() OVER (PARTITION BY ${workApprovalProposals.workItemId} ORDER BY ${workApprovalProposals.createdAt} DESC, ${workApprovalProposals.id} DESC)`.as(
						"approval_rank",
					),
				})
				.from(workApprovalProposals)
				.innerJoin(
					workItems,
					and(
						eq(workItems.orgId, workApprovalProposals.orgId),
						eq(workItems.id, workApprovalProposals.workItemId),
					),
				)
				.where(
					and(
						eq(workApprovalProposals.orgId, p.orgId),
						anyIds(db, workApprovalProposals.workItemId, ids),
					),
				),
		);
		const linked = await db
			.with(ranked)
			.select()
			.from(ranked)
			.where(sql`${ranked.rank}<=100`)
			.orderBy(ranked.workItemId, ranked.rank);
		// Production statistics otherwise choose a tenant-wide scan for 50 IDs.
		const direct = await db
			.select(columns)
			.from(
				coreStore(db) === "postgres"
					? workApprovalProposals
					: sql`${workApprovalProposals} INDEXED BY sqlite_autoindex_work_approval_proposals_1`,
			)
			.innerJoin(
				workItems,
				and(
					eq(workItems.orgId, workApprovalProposals.orgId),
					eq(workItems.id, workApprovalProposals.workItemId),
				),
			)
			.where(
				and(
					eq(workApprovalProposals.orgId, p.orgId),
					anyIds(db, workApprovalProposals.id, ids),
				),
			);
		result.push(
			...linked.map((row) => ({ ...row, linked: true })),
			...direct.map((row) => ({ ...row, rank: 0, linked: false })),
		);
	}
	return result;
}

export async function listWorkApprovalInbox(
	db: DbQueryClient,
	p: {
		orgId: string;
		proposalId?: string;
		statuses?: Array<
			"pending" | "approved" | "rejected" | "cancelled" | "expired"
		>;
		workItemId?: string;
		projectId?: string;
		authorityKey?: string;
		/** Restrict to proposals this principal decides, requested, or either. */
		party?: {
			type: "user" | "tedi";
			id: string;
			role: "approver" | "requester" | "any";
		};
		cursor?: { at: string; id: string };
		limit?: number;
		observedAt: string;
	},
) {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workApprovalDecisions = coreTable(db, d1WorkApprovalDecisions);
	const workItems = coreTable(db, d1WorkItems);
	const asApprover = p.party
		? and(
				eq(workApprovalProposals.approverType, p.party.type),
				eq(workApprovalProposals.approverId, p.party.id),
			)
		: undefined;
	const asRequester = p.party
		? and(
				eq(workApprovalProposals.requesterType, p.party.type),
				eq(workApprovalProposals.requesterId, p.party.id),
			)
		: undefined;
	const partyFilter =
		p.party?.role === "approver"
			? asApprover
			: p.party?.role === "requester"
				? asRequester
				: p.party
					? or(asApprover, asRequester)
					: undefined;
	const effective = sql<
		"pending" | "approved" | "rejected" | "cancelled" | "expired"
	>`CASE WHEN ${workApprovalProposals.status}='pending' AND ${workApprovalProposals.expiresAt}<=${p.observedAt} THEN 'expired' ELSE ${workApprovalProposals.status} END`;
	const limit = Math.min(p.limit ?? 50, 200);
	const rows = await db
		.select({
			proposal: prefixedColumns(
				workApprovalProposals,
				"work_approval_proposal",
			),
			effectiveStatus: effective.as("effective_status"),
			decision: prefixedColumns(
				workApprovalDecisions,
				"work_approval_decision",
			),
			workItem: prefixedColumns(workItems, "work_approval_item"),
		})
		.from(workApprovalProposals)
		.innerJoin(
			workItems,
			and(
				eq(workItems.orgId, workApprovalProposals.orgId),
				eq(workItems.id, workApprovalProposals.workItemId),
			),
		)
		.leftJoin(
			workApprovalDecisions,
			eq(workApprovalDecisions.proposalId, workApprovalProposals.id),
		)
		.where(
			and(
				eq(workApprovalProposals.orgId, p.orgId),
				p.proposalId ? eq(workApprovalProposals.id, p.proposalId) : undefined,
				// bound-params: statuses is a closed four-value approval-status enum
				p.statuses?.length ? inArray(effective, p.statuses) : undefined,
				p.workItemId
					? eq(workApprovalProposals.workItemId, p.workItemId)
					: undefined,
				p.projectId ? eq(workItems.projectId, p.projectId) : undefined,
				p.authorityKey
					? eq(workApprovalProposals.authorityKey, p.authorityKey)
					: undefined,
				partyFilter,
				p.cursor
					? sql`(${workApprovalProposals.createdAt}<${p.cursor.at} OR (${workApprovalProposals.createdAt}=${p.cursor.at} AND ${workApprovalProposals.id}<${p.cursor.id}))`
					: undefined,
			),
		)
		.orderBy(
			desc(workApprovalProposals.createdAt),
			desc(workApprovalProposals.id),
		)
		.limit(limit + 1);
	const hasMore = rows.length > limit;
	// The joined Work Item crosses the DB boundary like every other work-item
	// read: older accepted rows carry the retired `claims[]`
	// acceptance-contract shape, which the strict read contract rejects.
	const data = rows.slice(0, limit).map((row) => ({
		...row,
		workItem: normalizeWorkItemRow(row.workItem),
	}));
	const last = data.at(-1);
	return {
		data,
		hasMore,
		nextCursor:
			hasMore && last
				? { at: last.proposal.createdAt, id: last.proposal.id }
				: null,
		observedAt: p.observedAt,
	};
}

export type RequestedWorkApprovalEventRow = Pick<
	WorkApprovalProposal,
	| "id"
	| "workItemId"
	| "action"
	| "authorityKey"
	| "approverType"
	| "approverId"
	| "expiresAt"
	| "createdAt"
>;

/**
 * Org-scoped ascending keyset read of approval requests, projected as the
 * `work.approval.requested` MCP event. The proposal body and rationale are
 * deliberately not selected.
 */
export async function listRequestedWorkApprovalEvents(
	db: DbQueryClient,
	p: {
		orgId: string;
		after: { at: string; id: string } | null;
		workItemId?: string;
		approverId?: string;
		limit: number;
	},
): Promise<RequestedWorkApprovalEventRow[]> {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	return db
		.select({
			id: workApprovalProposals.id,
			workItemId: workApprovalProposals.workItemId,
			action: workApprovalProposals.action,
			authorityKey: workApprovalProposals.authorityKey,
			approverType: workApprovalProposals.approverType,
			approverId: workApprovalProposals.approverId,
			expiresAt: workApprovalProposals.expiresAt,
			createdAt: workApprovalProposals.createdAt,
		})
		.from(workApprovalProposals)
		.where(
			and(
				eq(workApprovalProposals.orgId, p.orgId),
				p.workItemId
					? eq(workApprovalProposals.workItemId, p.workItemId)
					: undefined,
				p.approverId
					? eq(workApprovalProposals.approverId, p.approverId)
					: undefined,
				p.after
					? sql`(${workApprovalProposals.createdAt}>${p.after.at} OR (${workApprovalProposals.createdAt}=${p.after.at} AND ${workApprovalProposals.id}>${p.after.id}))`
					: undefined,
			),
		)
		.orderBy(
			asc(workApprovalProposals.createdAt),
			asc(workApprovalProposals.id),
		)
		.limit(p.limit);
}

/** Newest approval request position in the org, used to poll "from now". */
export async function getLatestWorkApprovalPosition(
	db: DbQueryClient,
	orgId: string,
): Promise<{ at: string; id: string } | null> {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const [row] = await db
		.select({
			at: workApprovalProposals.createdAt,
			id: workApprovalProposals.id,
		})
		.from(workApprovalProposals)
		.where(eq(workApprovalProposals.orgId, orgId))
		.orderBy(
			desc(workApprovalProposals.createdAt),
			desc(workApprovalProposals.id),
		)
		.limit(1);
	return row ?? null;
}

/**
 * The organization's designated approval tedi
 * (`gatingPolicy.delegationApprover` on its active policy pack), when it is an
 * active tedi independent of this Work and the Work names no human-reserved
 * action. Otherwise null, and a human owner decides.
 */
async function resolveRiskApprovalTedi(
	db: DbQueryClient,
	item: WorkItem,
): Promise<string | null> {
	if (
		humanReservedActionClasses(`${item.title}\n${item.description ?? ""}`)
			.length
	)
		return null;
	const pack = await getActiveOrganizationPolicyPack(db, item.orgId);
	const gating = pack?.definition?.gatingPolicy;
	const designation =
		gating && typeof gating === "object" && !Array.isArray(gating)
			? (gating as Record<string, JsonValue>).delegationApprover
			: null;
	if (
		!designation ||
		typeof designation !== "object" ||
		Array.isArray(designation) ||
		designation.type !== "tedi" ||
		typeof designation.id !== "string" ||
		!designation.id.trim()
	)
		return null;
	const tediId = designation.id.trim();
	// Not independent: the tedi answers for this Work. Stewardship confers no
	// execution, and admission ignores an approval decided by the executor.
	if (
		item.accountableOwnerType === "tedi" &&
		item.accountableOwnerId === tediId
	)
		return null;
	const tedis = coreTable(db, d1Tedis);
	const [tedi] = await db
		.select({ id: tedis.id })
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, item.orgId),
				eq(tedis.id, tediId),
				eq(tedis.status, "active"),
				isNull(tedis.retiredAt),
				sql`${tedis.slug}<>''`,
			),
		)
		.limit(1);
	return tedi?.id ?? null;
}

export function buildWorkRiskApprovalsStatement(
	db: DbQueryClient,
	item: WorkItem | typeof d1WorkItems,
	now: string,
) {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	return db
		.select({
			approverType: workApprovalProposals.approverType,
			approverId: workApprovalProposals.approverId,
			workItemVersion: workApprovalProposals.workItemVersion,
			status: workApprovalProposals.status,
			expiresAt: sql<string>`${workApprovalProposals.expiresAt}`.as(
				"risk_approval_expires_at",
			),
		})
		.from(workApprovalProposals)
		.where(
			and(
				eq(workApprovalProposals.orgId, item.orgId),
				eq(workApprovalProposals.workItemId, item.id),
				or(
					eq(workApprovalProposals.workItemVersion, item.version),
					and(
						ne(workApprovalProposals.status, "pending"),
						matchesWorkApprovalVersion(db, item),
					),
				),
				ownerWorkApprovalIsCurrent(db, item, now),
				eq(
					workApprovalProposals.authorityKey,
					sql`'risk:' || ${item.riskLevel}`,
				),
				eq(workApprovalProposals.action, "admission"),
			),
		)
		.limit(10);
}

/** A runner that has not reported for this long no longer says who runs the Work. */
const RUNNER_REPORT_WINDOW_MS = 7 * 86400000;

/**
 * The people whose own agents run this Work: the owner of its assigned agent,
 * or the accounts whose machines run its lane. Empty when a runner that is no
 * person's own agent may run it, or when that is not known.
 */
export async function workRunnerOwnerIds(
	db: DbQueryClient,
	item: Pick<WorkItem, "orgId" | "executorType" | "executorId">,
	now: string,
): Promise<string[]> {
	if (item.executorType !== "external_agent" || !item.executorId) return [];
	const principals = coreTable(db, d1ExternalAgentPrincipals);
	const reports = coreTable(db, d1DispatcherHealthReports);
	const [principal, lanes] = await Promise.all([
		db
			.select({
				ownerId: canonicalWorkPartyOwner(db, principals).as("runner_owner_id"),
			})
			.from(principals)
			.where(
				and(
					eq(principals.organizationId, item.orgId),
					eq(principals.id, item.executorId),
				),
			)
			.limit(1),
		db
			.selectDistinct({ reportedBy: reports.reportedBy })
			.from(reports)
			.where(
				and(
					eq(reports.orgId, item.orgId),
					eq(reports.executor, item.executorId),
					gte(
						reports.observedAt,
						new Date(Date.parse(now) - RUNNER_REPORT_WINDOW_MS).toISOString(),
					),
				),
			)
			.limit(50),
	]);
	const owners = new Set<string>();
	if (principal[0]?.ownerId) owners.add(principal[0].ownerId);
	for (const lane of lanes) {
		if (!lane.reportedBy?.startsWith("user:")) return [];
		owners.add(lane.reportedBy.slice("user:".length));
	}
	return [...owners];
}

/** Why Tedix asks again: the newest earlier decision that no longer admits the Work. */
async function riskApprovalRequestReason(
	db: DbQueryClient,
	item: WorkItem,
	authorityKey: string,
	now: string,
	escalated: boolean,
) {
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const workApprovalDecisions = coreTable(db, d1WorkApprovalDecisions);
	const [previous] = await db
		.select({
			workItemVersion: workApprovalProposals.workItemVersion,
			status:
				sql<string>`CASE WHEN ${workApprovalProposals.status}='pending' THEN 'expired' ELSE ${workApprovalProposals.status} END`.as(
					"previous_risk_status",
				),
			approverType: workApprovalProposals.approverType,
			decisionRationale: workApprovalDecisions.rationale,
		})
		.from(workApprovalProposals)
		.leftJoin(
			workApprovalDecisions,
			eq(workApprovalDecisions.proposalId, workApprovalProposals.id),
		)
		.where(
			and(
				eq(workApprovalProposals.orgId, item.orgId),
				eq(workApprovalProposals.workItemId, item.id),
				eq(workApprovalProposals.authorityKey, authorityKey),
				eq(workApprovalProposals.action, "admission"),
				ne(workApprovalProposals.status, "cancelled"),
				or(
					ne(workApprovalProposals.status, "pending"),
					sql`${workApprovalProposals.expiresAt}<=${now}`,
				),
			),
		)
		.orderBy(
			desc(workApprovalProposals.workItemVersion),
			desc(workApprovalProposals.createdAt),
		)
		.limit(1);
	if (!previous) return null;
	const note = previous.decisionRationale?.trim().replace(/\s+/g, " ");
	const quoted = note
		? ` Its reason: "${note.length > 600 ? `${note.slice(0, 599)}…` : note}"`
		: "";
	if (escalated && previous.status === "rejected")
		return `The approval tedi rejected it at version ${previous.workItemVersion}, so you decide whether it may run.${quoted}`;
	if (escalated)
		return "The approval tedi did not decide in time, so you decide whether it may run.";
	if (previous.workItemVersion >= item.version) return null;
	const earlier = `version ${previous.workItemVersion}`;
	if (previous.status === "approved")
		return `The approval given for ${earlier} does not cover version ${item.version}, because the Work changed after it.`;
	if (previous.status === "rejected")
		return `It was rejected at ${earlier}; the Work has changed since, so it needs a new decision.${quoted}`;
	return `The request for ${earlier} expired undecided; the Work has changed since.`;
}

/**
 * Materialize the risk decision that otherwise leaves accepted Work invisible.
 * The designated approval tedi decides when one is valid; a human owner
 * decides otherwise, and also when the tedi rejected the Work or let its
 * request expire. Each new request says why an earlier decision no longer
 * applies. A person's approval does not admit Work that only their own agents
 * run, so Tedix then asks another organization owner or admin as well.
 */
export async function ensureWorkRiskApproval(
	db: DbQueryClient,
	item: WorkItem,
	now: string,
	snapshot?: {
		ownerDelegated: boolean;
		riskApprovals: Awaited<ReturnType<typeof buildWorkRiskApprovalsStatement>>;
		runnerOwnerIds?: readonly string[];
	},
) {
	if (
		item.disposition !== "accepted" ||
		!["high", "critical"].includes(item.riskLevel)
	)
		return;
	const authorityKey = `risk:${item.riskLevel}`;
	if (
		item.riskLevel === "high" &&
		(snapshot?.ownerDelegated ?? (await hasOwnerWorkDelegation(db, item, now)))
	) {
		// The insert-select would do nothing when this exact approval already exists.
		if (
			snapshot?.riskApprovals.some(
				(row) =>
					row.workItemVersion === item.version &&
					row.status === "approved" &&
					row.expiresAt > now,
			)
		)
			return;
		const statements = ownerWorkApprovalStatements(db, item, now);
		if (statements.length) await db.batch(statements);
		return true;
	}
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const existing =
		snapshot?.riskApprovals ??
		(await buildWorkRiskApprovalsStatement(db, item, now));
	const lapsed = (row: (typeof existing)[number]) =>
		row.status === "expired" ||
		(row.status === "pending" && row.expiresAt <= now);
	const runnerApproved = existing.filter(
		(row) => row.status === "approved" && row.approverType === "user",
	);
	const runnerOwnerIds = runnerApproved.length
		? (snapshot?.runnerOwnerIds ?? (await workRunnerOwnerIds(db, item, now)))
		: [];
	// The approval of the person whose own agents run the Work does not admit
	// it, so it neither stands as the decision nor ends the search for one.
	const ownApproval = (row: (typeof existing)[number]) =>
		runnerApproved.includes(row) &&
		isRunnerOwnerDecision(
			{ deciderType: row.approverType, deciderId: row.approverId },
			runnerOwnerIds,
		);
	const second = existing.some(ownApproval);
	// A person's decision stands for this version. A tedi that rejected the
	// Work or let its request lapse hands the decision to a person, so accepted
	// Work never waits for an approval nobody can give.
	if (
		existing.some(
			(row) =>
				!ownApproval(row) &&
				(row.approverType === "user" ||
					(!lapsed(row) && row.status !== "rejected")),
		)
	)
		return;
	const tediId = existing.length
		? null
		: await resolveRiskApprovalTedi(db, item);
	const reason = second
		? "The person whose own agents run it already approved it, so it also needs a second approval from someone else."
		: await riskApprovalRequestReason(
				db,
				item,
				authorityKey,
				now,
				existing.length > 0,
			);
	let approverId = tediId;
	if (second) {
		const [approver] = await db
			.select({ userId: organizationMembers.userId })
			.from(organizationMembers)
			.where(
				and(
					eq(organizationMembers.organizationId, item.orgId),
					eq(organizationMembers.status, "active"),
					eq(organizationMembers.kind, "human"),
					inArray(organizationMembers.role, ["owner", "admin"]),
					sql`${organizationMembers.userId} IS NOT NULL`,
					runnerOwnerIds.length
						? sql`${organizationMembers.userId} NOT IN (${sql.join(
								runnerOwnerIds.map((id) => sql`${id}`),
								sql`, `,
							)})`
						: undefined,
				),
			)
			.orderBy(
				sql`CASE WHEN ${organizationMembers.role}='owner' THEN 0 ELSE 1 END`,
				asc(organizationMembers.userId),
			)
			.limit(1);
		approverId = approver?.userId ?? null;
	} else if (!approverId) {
		const ownerId =
			item.accountableOwnerType === "user" ? item.accountableOwnerId : null;
		const [approver] = await db
			.select({ userId: organizationMembers.userId })
			.from(organizationMembers)
			.where(
				and(
					eq(organizationMembers.organizationId, item.orgId),
					eq(organizationMembers.status, "active"),
					eq(organizationMembers.kind, "human"),
					sql`${organizationMembers.userId} IS NOT NULL`,
					sql`(${organizationMembers.userId}=${ownerId} OR ${organizationMembers.role}='owner')`,
				),
			)
			.orderBy(
				sql`CASE WHEN ${organizationMembers.userId}=${ownerId} THEN 0 ELSE 1 END`,
				asc(organizationMembers.userId),
			)
			.limit(1);
		approverId = approver?.userId ?? null;
	}
	if (!approverId) return;
	// Stable identity also fences concurrent passes after a decision is recorded.
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			`risk-approval:${item.orgId}:${item.id}:${item.version}:${item.riskLevel}${tediId ? `:tedi:${tediId}` : ""}${second ? `:second:${approverId}` : ""}`,
		),
	);
	const hex = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
	// Requests Tedix opened for an earlier version cannot admit this one; keep
	// a single open request for the Work.
	await db
		.update(workApprovalProposals)
		.set({
			status: "cancelled",
			resolutionFence: crypto.randomUUID(),
			resolvedAt: now,
			version: sql`${workApprovalProposals.version}+1`,
		})
		.where(
			and(
				eq(workApprovalProposals.orgId, item.orgId),
				eq(workApprovalProposals.workItemId, item.id),
				sql`${workApprovalProposals.workItemVersion}<${item.version}`,
				eq(workApprovalProposals.authorityKey, authorityKey),
				eq(workApprovalProposals.action, "admission"),
				eq(workApprovalProposals.requesterType, "system"),
				eq(workApprovalProposals.status, "pending"),
			),
		);
	try {
		await proposeWorkApproval(db, {
			id,
			orgId: item.orgId,
			workItemId: item.id,
			workItemVersion: item.version,
			authorityKey,
			requesterType: "system",
			requesterId: "tedix",
			approverType: tediId ? "tedi" : "user",
			approverId,
			proposal: { workItemId: item.id },
			rationale: `This Work needs your approval before it can run because its risk is ${item.riskLevel}.${reason ? ` ${reason}` : ""}`,
			// The redrive wakes a tedi every few minutes; one that cannot decide
			// within a day hands the decision to a human owner.
			expiresAt: new Date(
				Date.parse(now) + (tediId ? 1 : 30) * 86400000,
			).toISOString(),
			now,
		});
	} catch (error) {
		const raced = await db
			.select({ id: workApprovalProposals.id })
			.from(workApprovalProposals)
			.where(
				and(
					eq(workApprovalProposals.orgId, item.orgId),
					eq(workApprovalProposals.id, id),
				),
			)
			.limit(1);
		if (!raced.length) throw error;
	}
	return true;
}

/**
 * Record a high-risk approval someone already gave for this exact run outside
 * the Work approval inbox: the person who picked a tedi in Home, or who (or
 * whose approval tedi) approved Home's held delegation. A pending request
 * already addressed to the same approver is decided instead of duplicated.
 * Critical risk is never carried this way.
 */
export async function recordGivenWorkRiskApproval(
	db: DbQueryClient,
	input: {
		item: WorkItem;
		approverType: "user" | "tedi";
		approverId: string;
		source: string;
		rationale: string;
		now: string;
	},
): Promise<void> {
	const { item } = input;
	if (item.disposition !== "accepted" || item.riskLevel !== "high") return;
	const authorityKey = "risk:high";
	const workApprovalProposals = coreTable(db, d1WorkApprovalProposals);
	const [pending] = await db
		.select({
			id: workApprovalProposals.id,
			version: workApprovalProposals.version,
		})
		.from(workApprovalProposals)
		.where(
			and(
				eq(workApprovalProposals.orgId, item.orgId),
				eq(workApprovalProposals.workItemId, item.id),
				eq(workApprovalProposals.workItemVersion, item.version),
				eq(workApprovalProposals.authorityKey, authorityKey),
				eq(workApprovalProposals.action, WORK_ADMISSION_APPROVAL_ACTION),
				eq(workApprovalProposals.approverType, input.approverType),
				eq(workApprovalProposals.approverId, input.approverId),
				eq(workApprovalProposals.status, "pending"),
				sql`${workApprovalProposals.expiresAt}>${input.now}`,
			),
		)
		.limit(1);
	const proposal =
		pending ??
		(await proposeWorkApproval(db, {
			id: crypto.randomUUID(),
			orgId: item.orgId,
			workItemId: item.id,
			workItemVersion: item.version,
			authorityKey,
			requesterType: "system",
			requesterId: "tedix",
			approverType: input.approverType,
			approverId: input.approverId,
			proposal: { source: input.source },
			rationale: input.rationale,
			expiresAt: new Date(Date.parse(input.now) + 86400000).toISOString(),
			now: input.now,
		}));
	await decideWorkApproval(db, {
		id: crypto.randomUUID(),
		orgId: item.orgId,
		proposalId: proposal.id,
		expectedVersion: proposal.version,
		decision: "approved",
		deciderType: input.approverType,
		deciderId: input.approverId,
		rationale: input.rationale,
		now: input.now,
	});
}
