import { getOrganizationApprovalPolicy } from "../os-approval-rules";
import {
	acceptedWorkRiskLevel,
	workAcceptanceLabels,
} from "./acceptance-labels";
import { evaluateOrganizationApprovalPolicy } from "@tedix/api-contract/utils/organization-approval-policy";
import { organizations as d1Organizations } from "../../schema/organizations";
import { organizationMembers as d1OrganizationMembers } from "../../schema/organization-members";
import { recordCardCreationEdges } from "../decision-graph-writers/card-creation";
import { recordDecisionResolutionEdges } from "../decision-graph-writers/card-resolution";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { WorkItemAcceptanceContractSchema } from "@tedix/api-contract/schemas/work-item-record";
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { jsonParameter } from "../../core-store/dialect";
import { prefixedColumns } from "../../utils/select";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	workItems as d1WorkItems,
	type WorkItem,
} from "../../schema/work-items";
import {
	workApprovalDecisions as d1WorkApprovalDecisions,
	workApprovalProposals as d1WorkApprovalProposals,
	type WorkApprovalDecision,
	type WorkApprovalProposal,
} from "../../schema/work-approvals";
import {
	WorkControlError,
	requireActivePrincipal,
	requireExternalSession,
	requireWorkItem,
} from "./factory-validation";
import { acceptanceRefusal, missingForAcceptance } from "./acceptance-rule";
import {
	requiredWorkAdmissionAuthorities,
	WORK_ADMISSION_APPROVAL_ACTION,
} from "./admission-approval-policy";
import { areSameWorkParty } from "../external-agent-identity/canonical-party";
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
	if (item.disposition === "completed" || item.disposition === "cancelled")
		throw new WorkControlError(
			"NOT_ELIGIBLE",
			"This Work Item is already closed",
		);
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
						sql`EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.orgId}=${p.orgId} AND ${workItems.id}=${proposal.workItemId}
							AND ${workItems.disposition} NOT IN ('completed','cancelled')
							AND ${workItems.version}=${proposal.workItemVersion})`,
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
