import { and, eq, gt, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { WorkRunBlock } from "@tedix/api-contract/schemas/work-run-block";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-items";
import { listRunnerPolicyRevisions } from "../runner-policy";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	booleanValue,
	coreStore,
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
import { recordObservedWorkDeployments } from "./events";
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
			WHEN 'capability' THEN CASE WHEN ${jsonRead(db, item.metadata, ["runBlock", "reroute"], "boolean")} = ${booleanValue(db, false)} THEN ${field("detail")} END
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

/**
 * A run blocker holds only on the Work version it names. A maintenance write
 * that bumps the version without changing what the Work asks for must carry
 * the blocker along, or the Work runs early and Ship no longer finds it. A
 * deploy, dependency or owner answer does not depend on the executor; an
 * approval is tied to its revision and a capability block is answered by the
 * new executor, so those are not carried.
 */
export function carryWorkRunBlock(
	db: DbQueryClient,
	metadata: SQL,
	item: Pick<WorkItem, "metadata" | "version">,
): SQL {
	const block = item.metadata?.runBlock;
	return isRecord(block) &&
		block.version === item.version &&
		(block.kind === "deploy" ||
			block.kind === "work" ||
			block.kind === "person")
		? jsonWrite(db, metadata, ["runBlock", "version"], item.version + 1)
		: metadata;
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
type QuestionJudge = (input: {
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
async function routeRunQuestion(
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
	let reroute = false;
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
			detail = `Waiting for Ship to report ${block.commitSha} live${block.surface ? ` on ${block.surface}` : ""}`;
			break;
		case "person":
			break;
		case "done":
			detail = "Waiting for completion review";
			review = block.evidence;
			break;
		case "capability": {
			detail = `Waiting for an executor with ${block.capability}${block.note ? ` (runner wrote: ${block.note})` : ""}`;
			const tags = item.metadata?.tags;
			reroute =
				!item.metadata?.onlyExecutor &&
				!item.metadata?.requiredExecutor &&
				!item.metadata?.executorRequirement &&
				!item.requiredCapabilities.length &&
				!item.requiredAuthorities.length &&
				!laneDispatchModelRequirement(item.metadata?.laneDispatch) &&
				!(
					Array.isArray(tags) &&
					tags.some(
						(tag) => typeof tag === "string" && tag.startsWith("requires:"),
					)
				);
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
			const policy =
				coreStore(db) === "postgres"
					? ((await listRunnerPolicyRevisions(db, item.orgId, 1))[0]?.policy ??
						platformRunnerPolicy)
					: platformRunnerPolicy;
			const knownRoute = policy.routing.rules.some((rule) =>
				rule.routes.some(
					(route) =>
						!excludedExecutors.includes(route.executor) &&
						route.capabilities?.includes(block.capability),
				),
			);
			if (!reroute || !knownRoute)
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
	const previousReview =
		isRecord(previous) &&
		previous.kind === "capability" &&
		previous.version === item.version &&
		block.kind === "capability" &&
		previous.capability === block.capability &&
		typeof previous.interactionId === "string"
			? previous.interactionId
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
		...(block.kind === "capability" ? { reroute, excludedExecutors } : {}),
	});
	statements.push(
		db
			.update(items)
			.set({
				metadata,
				...(reroute
					? {
							executorType: "external_agent" as const,
							executorId: "any-local",
							admissionSpecRevision: crypto.randomUUID(),
						}
					: {}),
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

/**
 * A recipient may become available after settlement. Attach the request and
 * its run-block pointer together; a concurrent sweep or Work edit wins at most
 * once. Covers held questions and held review handoffs on user- and
 * tedi-owned Work.
 */
export async function reconcileUnassignedRunQuestions(
	db: DbQueryClient,
	orgId: string,
	at: string,
	{
		deadlineMs = Infinity,
		judge,
		workItemId,
	}: {
		deadlineMs?: number;
		judge?: QuestionJudge;
		workItemId?: string;
	} = {},
) {
	const items = coreTable(db, workItems);
	const field = (name: string, kind: "text" | "number" = "text") =>
		jsonRead(db, items.metadata, ["runBlock", name], kind);
	const pending = and(
		eq(items.orgId, orgId),
		workItemId ? eq(items.id, workItemId) : undefined,
		eq(items.disposition, "accepted"),
		inArray(items.accountableOwnerType, ["user", "tedi"]),
		sql`${field("version", "number")} = ${items.version}
			AND (${field("kind")} = 'person' OR ${field("handoff")} IS NOT NULL)`,
		isNull(field("interactionId")),
	);
	let after = "";
	let attached = 0;
	while (Date.now() < deadlineMs) {
		const rows = await db
			.select({
				orgId: items.orgId,
				id: items.id,
				version: items.version,
				accountableOwnerType: items.accountableOwnerType,
				accountableOwnerId: items.accountableOwnerId,
				stewardType: items.stewardType,
				stewardId: items.stewardId,
				metadata: items.metadata,
			})
			.from(items)
			.where(and(pending, gt(items.id, after)))
			.orderBy(items.id)
			.limit(25);
		for (const item of rows) {
			if (Date.now() >= deadlineMs) return attached;
			const block = item.metadata?.runBlock;
			if (!isRecord(block) || typeof block.settledAt !== "string") continue;
			const question =
				block.kind === "person" && typeof block.question === "string"
					? block.question
					: null;
			const handoff =
				block.kind !== "person" && typeof block.handoff === "string"
					? block.handoff
					: null;
			if (!question && !handoff) continue;
			const check =
				item.metadata?.reviewStep === "check" &&
				block.checkPrerequisite === true;
			const route = question
				? await routeRunQuestion(db, item, question, at, check, judge)
				: null;
			const target = route ? route.target : await workAnswerer(db, item);
			if (!target || Date.now() >= deadlineMs) continue;
			const detail =
				route?.detail ??
				`Waiting for the ${target.type === "user" ? "Work steward" : "verification delegate"} to review this blocker: ${handoff}`;
			const id = crypto.randomUUID();
			const updatedBlock = jsonWrite(
				db,
				items.metadata,
				["runBlock", "interactionId"],
				id,
			);
			const [updated] = await db.batch([
				db
					.update(items)
					.set({
						metadata: jsonWrite(
							db,
							updatedBlock,
							["runBlock", "detail"],
							detail,
						),
					})
					.where(
						and(
							pending,
							eq(items.id, item.id),
							eq(items.version, item.version),
							question
								? sql`${field("question")} = ${question}`
								: sql`${field("handoff")} = ${handoff}`,
							sql`${field("settledAt")} = ${block.settledAt}`,
						),
					)
					.returning({ id: items.id }),
				buildBlockInteraction(db, {
					id,
					target,
					subject: check ? checkPrerequisiteSubject : undefined,
					prompt: route?.prompt ?? handoff!,
					at,
					kind: route ? "question" : "handoff",
					expiresAt: route?.expiresAt ?? null,
					route: route ?? undefined,
					fence: and(
						eq(items.orgId, orgId),
						eq(items.id, item.id),
						sql`${field("interactionId")} = ${id}`,
					),
				}),
			]);
			if (updated.length) {
				attached++;
				announceCommittedWorkItemChange(orgId, item.id);
			}
		}
		if (rows.length < 25) return attached;
		after = rows.at(-1)!.id;
	}
	return attached;
}

/**
 * Move open run-blocker questions that reached the accountable owner without
 * an owner-only class to the Work's named answerer. A request's recipient is
 * immutable, so the owner's copy is withdrawn and the answerer is asked in
 * the same batch; each step is fenced on the one before, so a concurrent
 * answer or Work edit leaves everything unchanged. Nothing is answered.
 */
export async function rerouteOwnerRunQuestions(
	db: DbQueryClient,
	orgId: string,
	at: string,
	{
		deadlineMs = Infinity,
		workItemId,
	}: { deadlineMs?: number; workItemId?: string } = {},
) {
	const items = coreTable(db, workItems);
	const interactions = coreTable(db, workInteractions);
	const field = (name: string, kind: "text" | "number" = "text") =>
		jsonRead(db, items.metadata, ["runBlock", name], kind);
	let moved = 0;
	for (let after = ""; Date.now() < deadlineMs;) {
		const rows = await db
			.select({
				orgId: items.orgId,
				id: items.id,
				version: items.version,
				accountableOwnerType: items.accountableOwnerType,
				accountableOwnerId: items.accountableOwnerId,
				stewardType: items.stewardType,
				stewardId: items.stewardId,
				metadata: items.metadata,
				requestId: sql<string>`${interactions.id}`.as("request_id"),
				requestVersion: sql<number>`${interactions.version}`.as(
					"request_version",
				),
				requestSubject: sql<string>`${interactions.subject}`.as(
					"request_subject",
				),
				requestDisposition: sql<string | null>`${jsonRead(
					db,
					interactions.metadata,
					["triage", "disposition"],
				)}`.as("request_disposition"),
			})
			.from(items)
			.innerJoin(
				interactions,
				and(
					eq(interactions.orgId, items.orgId),
					eq(interactions.workItemId, items.id),
					sql`${interactions.id} = ${field("interactionId")}`,
				),
			)
			.where(
				and(
					eq(items.orgId, orgId),
					workItemId ? eq(items.id, workItemId) : undefined,
					eq(items.disposition, "accepted"),
					eq(items.accountableOwnerType, "user"),
					sql`${field("kind")} = 'person' AND ${field("version", "number")} = ${items.version}`,
					eq(interactions.status, "open"),
					eq(interactions.kind, "question"),
					eq(interactions.creatorType, "system"),
					eq(interactions.targetType, "user"),
					sql`${interactions.targetId} = ${items.accountableOwnerId}`,
					sql`${jsonRead(db, interactions.metadata, ["source"])} = 'work-run-block'`,
					sql`(${interactions.expiresAt} IS NULL OR ${interactions.expiresAt} > ${at})`,
					gt(items.id, after),
				),
			)
			.orderBy(items.id)
			.limit(50);
		for (const row of rows) {
			if (Date.now() >= deadlineMs) break;
			const block = row.metadata?.runBlock;
			if (!isRecord(block) || typeof block.question !== "string") continue;
			const check =
				row.metadata?.reviewStep === "check" &&
				block.checkPrerequisite === true;
			// Clef already judged it owner-only, or its words name an owner-only class.
			if (
				row.requestDisposition === "owner" ||
				(!check && ownerOnlyAskClass({ subject: block.question }) !== null)
			)
				continue;
			const target = await workAnswerer(db, row);
			if (!target) continue;
			const route = await routeRunQuestion(
				db,
				row,
				block.question,
				at,
				check,
				async () => "investigate",
			);
			if (route.target?.type !== target.type || route.target.id !== target.id)
				continue;
			const id = crypto.randomUUID();
			const fence = crypto.randomUUID();
			const [, updated] = await db.batch([
				db
					.update(interactions)
					.set({
						status: "cancelled",
						cancelledAt: at,
						resolutionFence: fence,
						version: sql`${interactions.version}+1`,
					})
					.where(
						and(
							eq(interactions.orgId, orgId),
							eq(interactions.id, row.requestId),
							eq(interactions.version, row.requestVersion),
							eq(interactions.status, "open"),
						),
					),
				db
					.update(items)
					.set({
						metadata: jsonWrite(
							db,
							jsonWrite(db, items.metadata, ["runBlock", "interactionId"], id),
							["runBlock", "detail"],
							route.detail,
						),
					})
					.where(
						and(
							eq(items.orgId, orgId),
							eq(items.id, row.id),
							eq(items.version, row.version),
							sql`${field("interactionId")} = ${row.requestId}`,
							sql`EXISTS (SELECT 1 FROM ${interactions} withdrawn
							WHERE withdrawn.org_id = ${orgId} AND withdrawn.id = ${row.requestId}
							AND withdrawn.resolution_fence = ${fence})`,
						),
					)
					.returning({ id: items.id }),
				buildBlockInteraction(db, {
					id,
					target,
					subject: check ? checkPrerequisiteSubject : row.requestSubject,
					prompt: route.prompt,
					at,
					kind: "question",
					expiresAt: route.expiresAt,
					route: {
						judgment: null,
						ownerClass: null,
						answererRole: route.answererRole,
					},
					reroutedFrom: row.requestId,
					fence: and(
						eq(items.orgId, orgId),
						eq(items.id, row.id),
						sql`${field("interactionId")} = ${id}`,
					),
				}),
			]);
			if (updated.length) {
				moved++;
				announceCommittedWorkItemChange(orgId, row.id);
			}
		}
		if (rows.length < 50) break;
		after = rows.at(-1)!.id;
	}
	return moved;
}

export async function buildExpiredRunQuestionReview(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		interactionId: string;
		at: string;
		fence: SQL;
	},
) {
	const items = coreTable(db, workItems);
	const [item] = await db
		.select({
			orgId: items.orgId,
			accountableOwnerType: items.accountableOwnerType,
			accountableOwnerId: items.accountableOwnerId,
			stewardType: items.stewardType,
			stewardId: items.stewardId,
			question: jsonRead(db, items.metadata, ["runBlock", "question"], "text"),
		})
		.from(items)
		.where(and(eq(items.orgId, input.orgId), eq(items.id, input.workItemId)));
	if (
		!item?.accountableOwnerId ||
		(item.accountableOwnerType !== "user" &&
			item.accountableOwnerType !== "tedi")
	)
		return;
	// Owner-only questions stay with the accountable person; anything else goes
	// to the named answerer, and to that person only when no answerer exists.
	const ownerOnly =
		typeof item.question === "string" &&
		ownerOnlyAskClass({ subject: item.question }) !== null;
	const target = ownerOnly
		? await workAccountableHuman(db, item)
		: ((await workAnswerer(db, item)) ??
			(await workAccountableHuman(db, item)));
	if (!target) return;
	return {
		statement: buildBlockInteraction(db, {
			id: crypto.randomUUID(),
			target,
			at: input.at,
			kind: "handoff",
			expiresAt: null,
			prompt: `The question on this Work expired unanswered (${input.interactionId}). Review the blocker and decide how this Work should proceed.`,
			fence: and(
				eq(items.orgId, input.orgId),
				eq(items.id, input.workItemId),
				eq(items.disposition, "accepted"),
				sql`${jsonRead(db, items.metadata, ["runBlock", "interactionId"])} = ${input.interactionId}
				AND ${jsonRead(db, items.metadata, ["runBlock", "version"], "number")} = ${items.version}`,
				input.fence,
			),
		}),
	};
}

/**
 * Every distinct commit named by an open deploy blocker, so a Ship event can
 * be checked against all of them. Read in pages after deduplication: a cap
 * would leave the remaining blockers parked after their commit went live.
 */
export async function listOpenWorkDeployBlockCommits(
	db: DbQueryClient,
	orgId: string,
) {
	const items = coreTable(db, workItems);
	const block = (name: string) =>
		jsonRead(db, items.metadata, ["runBlock", name]);
	const page = 200;
	const commits: string[] = [];
	for (let after = ""; ;) {
		const rows = await db
			.selectDistinct({
				commitSha: sql<string>`${block("commitSha")}`.as("commit_sha"),
			})
			.from(items)
			.where(
				and(
					eq(items.orgId, orgId),
					eq(items.disposition, "accepted"),
					sql`${block("kind")} = 'deploy' AND ${block("liveAt")} IS NULL
						AND ${jsonRead(db, items.metadata, ["runBlock", "version"], "number")} = ${items.version}
						AND ${block("commitSha")} > ${after}`,
				),
			)
			.orderBy(sql`commit_sha`)
			.limit(page);
		for (const { commitSha } of rows)
			if (typeof commitSha === "string" && /^[a-f0-9]{40}$/.test(commitSha))
				commits.push(commitSha);
		const last = rows.at(-1)?.commitSha;
		if (rows.length < page || typeof last !== "string") return commits;
		after = last;
	}
}

/**
 * A green Ship deploy releases every deploy blocker in the organization whose
 * commit it contains. The caller proves containment (the deployed commit
 * itself, or an ancestor of it); a deploy names the main head, rarely the
 * blocker's own commit.
 */
export async function releaseWorkDeployBlocks(
	db: DbQueryClient,
	event: {
		orgId: string;
		liveCommits: readonly string[];
		surface: string;
		now: string;
	},
) {
	const commits = [...new Set(event.liveCommits)].filter((sha) =>
		/^[a-f0-9]{40}$/.test(sha),
	);
	if (!commits.length) return;
	const items = coreTable(db, workItems);
	const metadata = items.metadata;
	const block = (name: string) => jsonRead(db, metadata, ["runBlock", name]);
	const matches = and(
		eq(items.orgId, event.orgId),
		eq(items.disposition, "accepted"),
		sql`${block("kind")} = 'deploy'
			AND ${anyIds(db, block("commitSha"), commits)}
			AND (${block("surface")} IS NULL OR ${block("surface")} = ${event.surface} OR ${event.surface} = 'all')
			AND ${block("liveAt")} IS NULL
			AND ${jsonRead(db, metadata, ["runBlock", "version"], "number")} = ${items.version}`,
	);
	const waiting = await db
		.select({
			id: items.id,
			reviewOf: items.reviewOfWorkItemId,
			commitSha: sql<string>`${block("commitSha")}`.as("commit_sha"),
		})
		.from(items)
		.where(matches);
	// A Check can wait for its parent delivery. Record the observed deployment before
	// releasing the blocker so a retry can finish releasing it after a partial failure.
	await recordObservedWorkDeployments(db, {
		orgId: event.orgId,
		liveAt: event.now,
		surface: event.surface,
		work: waiting.map((row) => ({
			workItemId: row.reviewOf ?? row.id,
			commitSha: row.commitSha,
		})),
	});
	const released = await db
		.update(items)
		.set({
			metadata: jsonWrite(db, metadata, ["runBlock", "liveAt"], event.now),
		})
		.where(matches)
		.returning({ id: items.id });
	for (const { id } of released)
		announceCommittedWorkItemChange(event.orgId, id);
}
