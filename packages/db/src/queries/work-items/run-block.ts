import { and, eq, sql, type SQL } from "drizzle-orm";
import {
	RELEASE_DEPLOY_SURFACES,
	type WorkRunBlock,
} from "@tedix/api-contract/schemas/work-run-block";
import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	workEvidence,
	workItemRelations,
	workItems,
	type WorkAttempt,
	type WorkItem,
} from "../../schema/work-items";
import {
	workApprovalProposals,
	workInteractions,
	workInteractionResponses,
} from "../../schema/work-factory";
import { tedis } from "../../schema/tedis";
import { preferredVerificationDelegate } from "./delegated-approvals";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	isEvidenceCheckQuestion,
	isRoutineWorkQuestion,
	ownerOnlyAskClass,
	type OwnerOnlyAskClass,
} from "@tedix/api-contract/utils/human-only-ask";
import { WorkFactoryError } from "./factory-state";

/** Shared by the Work board, dispatcher selection and atomic Attempt start. */
export function workRunBlockWait(db: DbQueryClient, now: string) {
	const item = coreTable(db, workItems);
	const items = coreTable(db, workItems);
	const approvals = coreTable(db, workApprovalProposals);
	const interactions = coreTable(db, workInteractions);
	const responses = coreTable(db, workInteractionResponses);
	// A Check's prerequisite is also met by evidence its owner posts afterwards.
	const evidence = coreTable(db, workEvidence);
	const field = (name: string) =>
		jsonRead(db, item.metadata, ["runBlock", name]);
	return sql<string | null>`${sql`CASE
		WHEN ${jsonRead(db, item.metadata, ["runBlock", "version"], "number")} = ${item.version}
		THEN CASE ${field("kind")}
			WHEN 'work' THEN CASE WHEN NOT EXISTS (
				SELECT 1 FROM ${items} dependency WHERE dependency.org_id = ${item.orgId}
					AND dependency.id = ${field("workItemId")}
					AND dependency.disposition IN ('completed','cancelled')
					AND (CASE dependency.disposition WHEN 'completed' THEN dependency.completed_at
						ELSE dependency.cancelled_at END) >= ${field("startedAt")}
			) THEN ${field("detail")} END
			WHEN 'approval' THEN CASE WHEN NOT EXISTS (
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
				WHERE request.org_id = ${item.orgId} AND request.work_item_id = ${item.id}
					AND request.id = ${field("interactionId")} AND request.status = 'resolved'
					AND reply.resolves_request = ${booleanValue(db, true)}
					AND reply.responder_type = request.target_type AND reply.responder_id = request.target_id
					AND reply.response_kind IN ('answer','input_provided','handoff_accepted')
					AND lower(trim(reply.body)) <> 'stop'
			) AND NOT EXISTS (
				SELECT 1 FROM ${evidence} posted
				WHERE ${jsonRead(db, item.metadata, ["runBlock", "checkPrerequisite"], "boolean")} = ${booleanValue(db, true)}
					AND ${item.accountableOwnerType} = 'user'
					AND posted.org_id = ${item.orgId}
					AND posted.work_item_id IN (${item.id}, ${item.reviewOfWorkItemId})
					AND posted.attempt_id IS NULL AND posted.submitted_by_type = 'user'
					AND posted.submitted_by_id = ${item.accountableOwnerId}
					AND posted.submitted_at >= ${field("settledAt")}
			) THEN ${field("detail")} END
			WHEN 'deploy' THEN CASE WHEN ${field("liveAt")} IS NULL THEN ${field("detail")} END
			WHEN 'capability' THEN CASE WHEN ${jsonRead(db, item.metadata, ["runBlock", "reroute"], "boolean")} = ${booleanValue(db, false)}
				OR ${field("handoff")} IS NOT NULL THEN ${field("detail")} END
			WHEN 'done' THEN ${field("detail")}
		END
	END`}`;
}

/** What a Work Item's run blocker is still waiting for, or null when it may run. */
export async function getWorkRunBlockWait(
	db: DbQueryClient,
	orgId: string,
	workItemId: string,
	now: string,
) {
	const items = coreTable(db, workItems);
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
	const table = coreTable(db, tedis);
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

export const checkPrerequisiteSubject =
	"Verify a prerequisite for an independent Check";

type QuestionWork = Parameters<typeof workVerificationTarget>[1];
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
	checkPrerequisite = false,
	judge?: QuestionJudge,
) {
	const ask = { subject: question, prompt: "" };
	const ownerClass = checkPrerequisite ? null : ownerOnlyAskClass(ask);
	const investigation =
		checkPrerequisite ||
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
	const reserved = Boolean(ownerClass) || judgment === "owner";
	const triaged =
		investigation ||
		judge !== undefined ||
		item.accountableOwnerType !== "user";
	const target = reserved
		? await workAccountableHuman(db, item)
		: triaged
			? checkPrerequisite
				? await workVerificationTarget(db, item)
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

export async function buildWorkRunBlockStatements(
	db: DbQueryClient,
	input: {
		item: WorkItem;
		attempt: WorkAttempt;
		block: WorkRunBlock;
		settledAt: string;
		winner: SQL;
	},
) {
	const { item, attempt, block, settledAt, winner } = input;
	const items = coreTable(db, workItems);
	const approvals = coreTable(db, workApprovalProposals);
	const relations = coreTable(db, workItemRelations);
	const workFence = and(
		eq(items.orgId, item.orgId),
		eq(items.id, item.id),
		eq(items.version, item.version),
		eq(items.disposition, "accepted"),
		winner,
	);
	let detail = "";
	let review: string | undefined;
	let excludedExecutors: string[] = [];
	switch (block.kind) {
		case "work": {
			const [dependency] = await db
				.select({
					title: items.title,
					disposition: items.disposition,
				})
				.from(items)
				.where(
					and(eq(items.orgId, item.orgId), eq(items.id, block.workItemId)),
				);
			if (!dependency || block.workItemId === item.id)
				throw new WorkFactoryError(
					"NOT_READY",
					"A blocker must name another Work Item in this organization",
				);
			detail = `Waiting for Work ${block.workItemId} (${dependency.title})`;
			if (dependency.disposition === "proposed")
				review = `Review proposed dependency ${block.workItemId} before this Work can continue.`;
			break;
		}
		case "approval": {
			const [approval] = await db
				.select({
					status: approvals.status,
					resolvedAt: approvals.resolvedAt,
					expiresAt: approvals.expiresAt,
				})
				.from(approvals)
				.where(
					and(
						eq(approvals.orgId, item.orgId),
						eq(approvals.workItemId, item.id),
						eq(approvals.workItemVersion, item.version),
						eq(approvals.id, block.proposalId),
					),
				);
			if (!approval)
				throw new WorkFactoryError(
					"NOT_READY",
					"Approval must belong to this Work revision",
				);
			detail = `Waiting for approval ${block.proposalId}`;
			if (
				approval.expiresAt <= settledAt ||
				approval.status === "rejected" ||
				approval.status === "cancelled" ||
				(approval.status === "approved" &&
					(approval.resolvedAt ?? "") < attempt.startedAt)
			) {
				detail = `Waiting for review of approval ${block.proposalId}`;
				review = `${detail}. The approval is no longer actionable or the approved run could not continue.`;
			}
			break;
		}
		case "deploy":
			detail = deployWaitDetail(block.commitSha, block.surface);
			break;
		case "person":
			break;
		case "done":
			detail = "Waiting for completion review";
			review = block.evidence;
			break;
		case "capability": {
			detail = `Waiting for an executor with ${block.capability}${block.note ? ` (runner wrote: ${block.note})` : ""}`;
			const previous = item.metadata?.runBlock;
			if (
				isRecord(previous) &&
				previous.version === item.version &&
				previous.kind === "capability" &&
				previous.capability === block.capability &&
				Array.isArray(previous.excludedExecutors)
			)
				excludedExecutors = previous.excludedExecutors.filter(
					(value): value is string => typeof value === "string",
				);
			const executor =
				item.executorId === "any-local"
					? attempt.externalSessionKey?.split(":", 1)[0]
					: item.executorId;
			if (executor && !excludedExecutors.includes(executor))
				excludedExecutors.push(executor);
			// Work that needs a capability waits for one. Another executor would
			// only hit the same wall, so the block is handed to a person to resolve.
			review = `${detail}. Review routing or arrange access before another run.`;
			break;
		}
	}
	const questionRoute =
		block.kind === "person"
			? await routeRunQuestion(db, item, block.question, settledAt)
			: null;
	const target = questionRoute
		? questionRoute.target
		: review
			? await workAnswerer(db, item)
			: null;
	const prompt = questionRoute?.prompt ?? review;
	if (questionRoute) detail = questionRoute.detail;
	else if (review && !target)
		detail = `${detail}. No verification delegate or steward is configured; the review request is sent when one is`;
	const previous = item.metadata?.runBlock;
	const sameCapabilityBlock =
		isRecord(previous) &&
		previous.kind === "capability" &&
		previous.version === item.version &&
		block.kind === "capability" &&
		previous.capability === block.capability
			? previous
			: null;
	const previousReview =
		typeof sameCapabilityBlock?.interactionId === "string"
			? sameCapabilityBlock.interactionId
			: null;
	const kind = block.kind === "person" ? "question" : "handoff";
	const existing =
		!previousReview && prompt && target
			? await openEquivalentBlockRequest(db, {
					orgId: item.orgId,
					workItemId: item.id,
					target,
					kind,
					prompt,
					at: settledAt,
				})
			: null;
	const interactionId =
		previousReview ??
		existing ??
		(prompt && target ? crypto.randomUUID() : null);
	const statements = [];

	if (interactionId && !previousReview && !existing && target && prompt)
		statements.push(
			buildBlockInteraction(db, {
				id: interactionId,
				target,
				prompt,
				at: settledAt,
				kind,
				expiresAt: questionRoute?.expiresAt ?? null,
				route: questionRoute ?? undefined,
				fence: workFence,
			}),
		);

	if (block.kind === "work") {
		statements.push(
			db
				.insert(relations)
				.select(
					db
						.select({
							id: sql<string>`${crypto.randomUUID()}`.as("id"),
							orgId: items.orgId,
							fromWorkItemId: sql<string>`${block.workItemId}`.as(
								"from_work_item_id",
							),
							toWorkItemId: sql<string>`${items.id}`.as("to_work_item_id"),
							relationType: sql<string>`'blocks'`.as("relation_type"),
							createdAt: sql<string>`${settledAt}`.as("created_at"),
							metadata:
								sql`${jsonParameter(db, { requiresVerification: true })}`.as(
									"metadata",
								),
						})
						.from(items)
						.where(workFence),
				)
				.onConflictDoNothing({
					target: [
						relations.fromWorkItemId,
						relations.toWorkItemId,
						relations.relationType,
					],
				}),
		);
	}
	const metadata = jsonWrite(db, items.metadata, ["runBlock"], {
		...block,
		detail,
		version: item.version,
		interactionId,
		startedAt: attempt.startedAt,
		settledAt,
		...(review && block.kind !== "person" ? { handoff: review } : {}),
		...(block.kind === "capability"
			? {
					reroute: false,
					excludedExecutors,
					firstBlockedAt:
						sameCapabilityBlock?.firstBlockedAt ??
						sameCapabilityBlock?.settledAt ??
						settledAt,
				}
			: {}),
	});
	statements.push(
		db
			.update(items)
			.set({
				metadata,
			})
			.where(workFence),
	);
	return statements;
}

/** What the question gate decided, kept on the request for the owner digest and replay. */
function questionGateRecord(route: {
	judgment: "owner" | "investigate" | null;
	ownerClass: OwnerOnlyAskClass | null;
	answererRole: "owner" | "steward" | "delegate" | null;
}) {
	return {
		gate: "work-question-gate.v1",
		answerer: route.answererRole,
		...(route.ownerClass ? { ownerClass: route.ownerClass } : {}),
		...(route.judgment ? { model: "clef", disposition: route.judgment } : {}),
	};
}

/**
 * An open request on the same Work that already asks the same recipient the
 * same thing. A repeated blocker points at it instead of asking again.
 */
async function openEquivalentBlockRequest(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		target: { type: "user" | "tedi" | "external_agent"; id: string };
		kind: "question" | "handoff";
		prompt: string;
		at: string;
	},
) {
	const interactions = coreTable(db, workInteractions);
	const [row] = await db
		.select({ id: interactions.id })
		.from(interactions)
		.where(
			and(
				eq(interactions.orgId, input.orgId),
				eq(interactions.workItemId, input.workItemId),
				eq(interactions.status, "open"),
				eq(interactions.kind, input.kind),
				eq(interactions.targetType, input.target.type),
				eq(interactions.targetId, input.target.id),
				eq(interactions.prompt, input.prompt),
				sql`(${interactions.expiresAt} IS NULL OR ${interactions.expiresAt} > ${input.at})`,
			),
		)
		.limit(1);
	return row?.id ?? null;
}

export function buildBlockInteraction(
	db: DbQueryClient,
	input: {
		id: string;
		target: { type: "user" | "tedi" | "external_agent"; id: string };
		prompt: string;
		subject?: string;
		at: string;
		kind: "question" | "handoff";
		expiresAt: string | null;
		route?: {
			judgment: "owner" | "investigate" | null;
			ownerClass: OwnerOnlyAskClass | null;
			answererRole: "owner" | "steward" | "delegate" | null;
		};
		/** The owner's withdrawn copy this request replaces. */
		reroutedFrom?: string;
		fence: SQL | undefined;
	},
) {
	const items = coreTable(db, workItems);
	const interactions = coreTable(db, workInteractions);
	return db.insert(interactions).select(
		db
			.select({
				id: sql<string>`${input.id}`.as("id"),
				orgId: items.orgId,
				workItemId: items.id,
				projectId: items.projectId,
				kind: sql<string>`${input.kind}`.as("kind"),
				subject:
					sql<string>`${input.subject ?? (input.kind === "question" ? "Answer needed for Work" : "Review a Work blocker")}`.as(
						"subject",
					),
				prompt: sql<string>`${input.prompt}`.as("prompt"),
				creatorType: sql<string>`'system'`.as("creator_type"),
				creatorId: sql<string>`'tedix'`.as("creator_id"),
				targetType: sql<string>`${input.target.type}`.as("target_type"),
				targetId: sql<string>`${input.target.id}`.as("target_id"),
				expiresAt: sql<string | null>`${input.expiresAt}`.as("expires_at"),
				createdAt: sql<string>`${input.at}`.as("created_at"),
				metadata:
					sql`${jsonParameter(db, { source: "work-run-block", ...(input.route ? { triage: { ...questionGateRecord(input.route), ...(input.reroutedFrom ? { reroutedFrom: input.reroutedFrom } : {}) } } : {}) })}`.as(
						"metadata",
					),
			})
			.from(items)
			.where(input.fence),
	);
}
