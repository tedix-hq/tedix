import { and, eq, sql, type SQL } from "drizzle-orm";
import {
	WorkRunBlockSchema,
	type WorkRunBlock,
} from "@tedix/api-contract/schemas/work-run-block";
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
import { preferredVerificationDelegate } from "./delegated-approvals";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { WorkFactoryError } from "./factory-state";

/** Shared by the Work board, dispatcher selection and atomic Attempt start. */
export function workRunBlockWait(db: DbQueryClient, now: string) {
	const item = coreTable(db, workItems);
	const items = coreTable(db, workItems);
	const approvals = coreTable(db, workApprovalProposals);
	const interactions = coreTable(db, workInteractions);
	const responses = coreTable(db, workInteractionResponses);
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

export async function buildWorkRunBlockStatements(
	db: DbQueryClient,
	input: {
		item: WorkItem;
		attempt: WorkAttempt;
		result: unknown;
		settledAt: string;
		winner: SQL;
	},
) {
	const { item, attempt, result, settledAt, winner } = input;
	if (!isRecord(result) || result.outcome !== "blocked") return [];
	const parsed = WorkRunBlockSchema.safeParse(result.blocked);
	if (!parsed.success)
		throw new WorkFactoryError("NOT_READY", "Invalid typed run blocker");
	const block: WorkRunBlock = parsed.data;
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
			detail = `Waiting for the owner's answer: ${block.question}`;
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
	const owner =
		item.accountableOwnerType === "user" && item.accountableOwnerId
			? { type: "user" as const, id: item.accountableOwnerId }
			: item.accountableOwnerType === "tedi" && item.accountableOwnerId
				? { type: "tedi" as const, id: item.accountableOwnerId }
				: null;
	const target =
		review && owner?.type === "user"
			? ((await preferredVerificationDelegate(db, item.orgId, owner.id)) ??
				owner)
			: owner;
	const prompt = block.kind === "person" ? block.question : review;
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
	const interactionId =
		previousReview ?? (prompt && target ? crypto.randomUUID() : null);
	const statements = [];

	if (interactionId && !previousReview && target && prompt)
		statements.push(
			buildBlockInteraction(db, {
				id: interactionId,
				target,
				prompt,
				at: settledAt,
				kind: block.kind === "person" ? "question" : "handoff",
				expiresAt:
					block.kind === "person"
						? new Date(Date.parse(settledAt) + 7 * 86_400_000).toISOString()
						: null,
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

function buildBlockInteraction(
	db: DbQueryClient,
	input: {
		id: string;
		target: { type: "user" | "tedi" | "external_agent"; id: string };
		prompt: string;
		at: string;
		kind: "question" | "handoff";
		expiresAt: string | null;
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
					sql<string>`${input.kind === "question" ? "Answer needed for Work" : "Review a Work blocker"}`.as(
						"subject",
					),
				prompt: sql<string>`${input.prompt}`.as("prompt"),
				creatorType: sql<string>`'system'`.as("creator_type"),
				creatorId: sql<string>`'tedix'`.as("creator_id"),
				targetType: sql<string>`${input.target.type}`.as("target_type"),
				targetId: sql<string>`${input.target.id}`.as("target_id"),
				expiresAt: sql<string | null>`${input.expiresAt}`.as("expires_at"),
				createdAt: sql<string>`${input.at}`.as("created_at"),
				metadata: sql`${jsonParameter(db, { source: "work-run-block" })}`.as(
					"metadata",
				),
			})
			.from(items)
			.where(input.fence),
	);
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
			ownerType: items.accountableOwnerType,
			ownerId: items.accountableOwnerId,
		})
		.from(items)
		.where(and(eq(items.orgId, input.orgId), eq(items.id, input.workItemId)));
	if (
		!item?.ownerId ||
		(item.ownerType !== "user" && item.ownerType !== "tedi")
	)
		return;
	const target =
		item.ownerType === "user"
			? ((await preferredVerificationDelegate(
					db,
					input.orgId,
					item.ownerId,
				)) ?? { type: "user" as const, id: item.ownerId })
			: { type: "tedi" as const, id: item.ownerId };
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
	const released = await db
		.update(items)
		.set({
			metadata: jsonWrite(db, metadata, ["runBlock", "liveAt"], event.now),
		})
		.where(
			and(
				eq(items.orgId, event.orgId),
				eq(items.disposition, "accepted"),
				sql`${block("kind")} = 'deploy'
					AND ${anyIds(db, block("commitSha"), commits)}
					AND (${block("surface")} IS NULL OR ${block("surface")} = ${event.surface} OR ${event.surface} = 'all')
					AND ${block("liveAt")} IS NULL
					AND ${jsonRead(db, metadata, ["runBlock", "version"], "number")} = ${items.version}`,
			),
		)
		.returning({ id: items.id });
	for (const { id } of released)
		announceCommittedWorkItemChange(event.orgId, id);
}
