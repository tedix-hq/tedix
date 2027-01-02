import { booleanValue, jsonRead } from "../../core-store/pg-sql";
import { tediApprovalRequests, tedis } from "../../schema-pg/tables/tedis";
import {
	workApprovalProposals,
	workEvidence,
	workItems,
} from "../../schema-pg/tables/work";
import {
	workInteractionResponses,
	workInteractions,
} from "../../schema-pg/tables/work-interactions";
import { and, eq, sql } from "drizzle-orm";
import { RELEASE_DEPLOY_SURFACES } from "@tedix/api-contract/schemas/work-run-block";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import type { DbQueryClient } from "../../query-client";
import { type WorkItem } from "../../schema/work-items";
import { checkEvidenceAgent } from "./check-suppliers";
import { preferredVerificationDelegate } from "./approval-actors";
import {
	isEvidenceCheckQuestion,
	isRoutineWorkQuestion,
	ownerOnlyAskClass,
	requiresOwnerApproval,
} from "@tedix/api-contract/utils/human-only-ask";

/** Evidence submitted directly by the owner after this Check stopped. */
export function checkOwnerEvidence() {
	const item = workItems;
	return sql<boolean>`EXISTS (SELECT 1 FROM ${workEvidence} posted
				WHERE ${jsonRead(item.metadata, ["runBlock", "checkPrerequisite"], "boolean")} = ${booleanValue(true)}
					AND ${item.accountableOwnerType} = 'user'
					AND posted.org_id = ${item.orgId}
					AND posted.work_item_id IN (${item.id}, ${item.reviewOfWorkItemId})
					AND posted.attempt_id IS NULL AND posted.submitted_by_type = 'user'
					AND posted.submitted_by_id = ${item.accountableOwnerId}
					AND posted.submitted_at >= ${jsonRead(item.metadata, ["runBlock", "settledAt"])})`;
}

/**
 * Shared by the Work board, dispatcher selection and atomic Attempt start.
 * A block holds only the Work version it was recorded on: any later edit
 * releases it, whether or not its request is still open. Accepting its request
 * makes the block `answered`, which holds nothing.
 */
export function workRunBlockWait(db: DbQueryClient, now: string) {
	const item = workItems;
	const items = workItems;
	const approvals = workApprovalProposals;
	const interactions = workInteractions;
	const responses = workInteractionResponses;
	const field = (name: string) => jsonRead(item.metadata, ["runBlock", name]);
	return sql<string | null>`${sql`CASE
		WHEN ${jsonRead(item.metadata, ["runBlock", "version"], "number")} = ${item.version}
		THEN CASE ${field("kind")}
			WHEN 'work' THEN CASE WHEN NOT EXISTS (
				SELECT 1 FROM ${items} dependency WHERE dependency.org_id = ${item.orgId}
					AND dependency.id = ${field("workItemId")}
					AND dependency.disposition IN ('completed','cancelled')
					AND (CASE dependency.disposition WHEN 'completed' THEN dependency.completed_at
						ELSE dependency.cancelled_at END) >= ${field("startedAt")}
			) THEN ${field("detail")} END
			WHEN 'approval' THEN CASE WHEN ${field("approvalSource")} = 'machine' THEN CASE WHEN NOT EXISTS (
				SELECT 1 FROM ${tediApprovalRequests} card WHERE card.org_id = ${item.orgId}
					AND card.id = ${field("proposalId")} AND card.action_type = ${HOME_MACHINE_WRITE_ACTION}
					AND card.status = 'approved' AND card.resolved_at >= ${field("startedAt")}
					AND card.resolved_at < card.expires_at
			) THEN ${field("detail")} END WHEN NOT EXISTS (
				SELECT 1 FROM ${approvals} approval WHERE approval.org_id = ${item.orgId}
					AND approval.work_item_id = ${item.id} AND approval.id = ${field("proposalId")}
					AND approval.work_item_version = ${item.version} AND approval.status = 'approved'
					AND approval.resolved_at >= ${field("startedAt")}
					AND approval.expires_at > ${now}
			) THEN ${field("detail")} END
			WHEN 'person' THEN CASE WHEN NOT EXISTS (
				SELECT 1 FROM ${interactions} request JOIN ${responses} reply
					ON reply.org_id = request.org_id AND reply.interaction_id = request.id
					AND reply.resolution_fence = request.resolution_fence
				WHERE request.org_id = ${item.orgId}
					AND request.work_item_id IN (${item.id}, ${field("capabilityWorkItemId")})
					AND request.id = ${field("interactionId")} AND request.status = 'resolved'
					AND reply.resolves_request = ${booleanValue(true)}
					AND ((reply.responder_type = request.target_type AND reply.responder_id = request.target_id)
						OR (request.target_type = 'external_agent' AND reply.responder_type = 'user'
							AND ${item.accountableOwnerType} = 'user' AND reply.responder_id = ${item.accountableOwnerId}))
					AND reply.response_kind IN ('answer','input_provided','handoff_accepted')
					AND lower(trim(reply.body)) <> 'stop'
			) AND NOT ${checkOwnerEvidence()} AND NOT EXISTS (
				SELECT 1 FROM ${items} provider WHERE provider.org_id = ${item.orgId}
					AND provider.id = ${field("capabilityWorkItemId")}
					AND provider.disposition IN ('completed','cancelled')
					AND ${field("shared")} IS NULL
			) THEN ${field("detail")} END
			WHEN 'deploy' THEN CASE WHEN ${field("liveAt")} IS NULL THEN ${field("detail")} END
			WHEN 'time' THEN CASE WHEN ${field("until")} > ${now} THEN ${field("detail")} END
			WHEN 'capability' THEN CASE WHEN ${jsonRead(item.metadata, ["runBlock", "reroute"], "boolean")} = ${booleanValue(false)}
				OR ${field("handoff")} IS NOT NULL THEN ${field("detail")} END
			WHEN 'done' THEN ${field("detail")}
			WHEN 'prerequisite' THEN ${field("detail")}
		END
	END`}`;
}

/** The open recipient of the current Check blocker, including shared requests. */
export function checkRequestTarget(now: string) {
	const item = workItems;
	const field = (name: string) => jsonRead(item.metadata, ["runBlock", name]);
	return sql<
		(typeof workInteractions.$inferSelect)["targetType"] | null
	>`${sql`CASE
		WHEN ${item.reviewOfWorkItemId} IS NOT NULL
			AND ${jsonRead(item.metadata, ["reviewStep"])} = 'check'
			AND ${field("kind")} = 'person'
			AND ${jsonRead(item.metadata, ["runBlock", "version"], "number")} = ${item.version}
		THEN (
			SELECT request.target_type FROM ${workInteractions} request
			WHERE request.org_id = ${item.orgId}
				AND request.id = ${field("interactionId")}
				AND request.work_item_id IN (${item.id}, ${field("capabilityWorkItemId")})
				AND request.status = 'open'
				AND (request.expires_at IS NULL OR request.expires_at > ${now})
		)
	END`}`;
}

/** What a Work Item's run blocker is still waiting for, or null when it may run. */
export async function getWorkRunBlockWait(
	db: DbQueryClient,
	orgId: string,
	workItemId: string,
	now: string,
) {
	const items = workItems;
	const [row] = await db
		.select({ wait: workRunBlockWait(db, now).as("run_block_wait") })
		.from(items)
		.where(and(eq(items.orgId, orgId), eq(items.id, workItemId)));
	return row?.wait ?? null;
}

export async function workVerificationTarget(
	db: DbQueryClient,
	item: Pick<
		WorkItem,
		| "orgId"
		| "accountableOwnerType"
		| "accountableOwnerId"
		| "stewardType"
		| "stewardId"
	>,
) {
	if (!item.accountableOwnerId) return null;
	if (item.accountableOwnerType === "tedi")
		return { type: "tedi" as const, id: item.accountableOwnerId };
	if (item.accountableOwnerType !== "user") return null;
	return preferredVerificationDelegate(
		db,
		item.orgId,
		item.accountableOwnerId,
		item.stewardType === "tedi" ? (item.stewardId ?? undefined) : undefined,
	);
}

/**
 * Who answers a Work question that is not owner-only: the verification
 * delegate, with the Work's human steward as the named backup.
 */
export async function workAnswerer(
	db: DbQueryClient,
	item: Parameters<typeof workVerificationTarget>[1],
) {
	const delegate = await workVerificationTarget(db, item);
	if (delegate) return delegate;
	return item.accountableOwnerType === "user" &&
		item.stewardType === "user" &&
		item.stewardId &&
		item.stewardId !== item.accountableOwnerId
		? { type: "user" as const, id: item.stewardId }
		: null;
}

/**
 * The person who may settle an owner-only ask on this Work: the accountable
 * user, or for tedi-owned Work its human steward or the tedi's owner.
 */
export async function workAccountableHuman(
	db: DbQueryClient,
	item: Pick<
		WorkItem,
		| "orgId"
		| "accountableOwnerType"
		| "accountableOwnerId"
		| "stewardType"
		| "stewardId"
	>,
) {
	if (!item.accountableOwnerId) return null;
	if (item.accountableOwnerType === "user")
		return { type: "user" as const, id: item.accountableOwnerId };
	if (item.accountableOwnerType !== "tedi") return null;
	if (item.stewardType === "user" && item.stewardId)
		return { type: "user" as const, id: item.stewardId };
	const table = tedis;
	const [tedi] = await db
		.select({ ownerUserId: table.ownerUserId })
		.from(table)
		.where(
			and(
				eq(table.organizationId, item.orgId),
				eq(table.id, item.accountableOwnerId),
			),
		)
		.limit(1);
	return tedi?.ownerUserId
		? { type: "user" as const, id: tedi.ownerUserId }
		: null;
}

type QuestionWork = Parameters<typeof workVerificationTarget>[1] &
	Partial<
		Pick<
			WorkItem,
			"title" | "description" | "acceptanceContract" | "reviewPolicy"
		>
	>;
export type QuestionJudge = (input: {
	orgId: string;
	ownerId: string;
	question: string;
}) => Promise<"owner" | "investigate" | null>;

/**
 * The question gate for a run blocker. Owner-only classes go to the
 * accountable person; every other question goes to a named answerer that
 * answers from evidence or escalates. Without a judge (at settlement) an
 * unclassified question waits briefly for Clef triage; once triage has run,
 * an unclear verdict escalates one level to the answerer instead of waiting.
 */
export async function routeRunQuestion(
	db: DbQueryClient,
	item: QuestionWork,
	question: string,
	at: string,
	/** Set for what a Check lacks; the Check itself said if a person must supply it. */
	checkPrerequisite?: { person: boolean; workId: string | null; name?: string },
	judge?: QuestionJudge,
) {
	const ask = { subject: question, prompt: "" };
	// Words such as "sign-in" in an evidence request do not make it the owner's.
	const ownerClass =
		checkPrerequisite && !checkPrerequisite.person
			? null
			: requiresOwnerApproval(item)
				? "approval"
				: ownerOnlyAskClass(ask);
	const investigation =
		!!checkPrerequisite ||
		(!ownerClass &&
			(isRoutineWorkQuestion(ask) || isEvidenceCheckQuestion(question)));
	const judgment =
		!ownerClass &&
		!investigation &&
		item.accountableOwnerType === "user" &&
		item.accountableOwnerId &&
		judge
			? await judge({
					orgId: item.orgId,
					ownerId: item.accountableOwnerId,
					question,
				})
			: null;
	const reserved =
		checkPrerequisite?.person === true ||
		Boolean(ownerClass) ||
		judgment === "owner";
	const triaged =
		investigation ||
		judge !== undefined ||
		item.accountableOwnerType !== "user";
	const target = reserved
		? await workAccountableHuman(db, item)
		: triaged
			? checkPrerequisite
				? (
						await checkEvidenceAgent(db, {
							check: item,
							workId: checkPrerequisite.workId,
							name: checkPrerequisite.name,
							at,
						})
					).target
				: await workAnswerer(db, item)
			: null;
	const answerer = target && !reserved;
	const waiting = reserved
		? target
			? `Waiting for the accountable person's answer (${ownerClass ?? "owner-only"})`
			: "No accountable person can answer this owner-only question yet"
		: target
			? target.type === "user"
				? "Waiting for the Work steward's answer"
				: "Waiting for the verification delegate's answer"
			: triaged
				? "No verification delegate or steward is configured for this question"
				: "Waiting for triage to identify who can answer this question";
	return {
		target,
		detail: `${waiting}: ${question}`,
		prompt:
			answerer && !checkPrerequisite
				? `${question}\n\nCheck the available evidence and cite it in your answer. If only the accountable person can settle this (approval, sign-in or consent, money, outbound message, legal or people decision), say so and cite that evidence so it moves to them. This request grants no authority to take action.`
				: question,
		judgment,
		ownerClass,
		answererRole: reserved
			? ("owner" as const)
			: target?.type === "user"
				? ("steward" as const)
				: target
					? ("delegate" as const)
					: null,
		expiresAt:
			target &&
			(target.type === "user" ||
				(item.accountableOwnerType === "tedi" && !checkPrerequisite))
				? new Date(Date.parse(at) + 7 * 86_400_000).toISOString()
				: null,
	};
}

export function deployWaitDetail(commitSha: string, surface?: string | null) {
	if (
		surface &&
		(RELEASE_DEPLOY_SURFACES as readonly string[]).includes(surface)
	)
		return `Waiting for a ${surface} release containing ${commitSha}`;
	return `Waiting for Ship to report ${commitSha} live${surface ? ` on ${surface}` : ""}`;
}
