import { jsonParameter, jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { tediApprovalRequests, tedis } from "../../schema-pg/tables/tedis";
import {
	workApprovalProposals,
	workItemRelations,
	workItems,
} from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { auditWriteTable } from "../audit-delivery/tables";
import { interactionAuditTime } from "./interaction-store";
import { and, eq, gte, lte, ne, sql, type SQL } from "drizzle-orm";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { machineAttemptWorkspace } from "@tedix/api-contract/schemas/machine-grants";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { WorkRunBlock } from "@tedix/api-contract/schemas/work-run-block";
import { reportedRunnerCapability } from "@tedix/api-contract/utils/runner-requirements";
import type { DbQueryClient } from "../../query-client";
import type { WorkAttempt } from "../../schema/work-attempts";
import { type WorkItem } from "../../schema/work-items";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { OwnerOnlyAskClass } from "@tedix/api-contract/utils/human-only-ask";
import { WorkFactoryError } from "./factory-state";
import {
	deployWaitDetail,
	routeRunQuestion,
	workAnswerer,
} from "./run-block-waits";

export async function buildWorkRunBlockStatements(
	db: DbQueryClient,
	input: {
		item: WorkItem;
		attempt: WorkAttempt;
		block: WorkRunBlock;
		/** The blocking Work's title when the same batch creates that Work. */
		dependencyTitle?: string;
		settledAt: string;
		winner: SQL;
	},
) {
	const { item, attempt, block, settledAt, winner } = input;
	const items = workItems;
	const approvals = workApprovalProposals;
	const relations = workItemRelations;
	const workFence = and(
		eq(items.orgId, item.orgId),
		eq(items.id, item.id),
		eq(items.version, item.version),
		eq(items.disposition, "accepted"),
		winner,
	);
	let detail = "";
	let machineApproval = false;
	let review: string | undefined;
	let excludedExecutors: string[] = [];
	let reroute = false;
	switch (block.kind) {
		case "work": {
			const [dependency] = input.dependencyTitle
				? [{ title: input.dependencyTitle, disposition: "accepted" as const }]
				: await db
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
			const [proposal] = await db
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
			const card = proposal
				? undefined
				: await readAttemptMachineApproval(
						db,
						attempt,
						block.proposalId,
						settledAt,
					);
			const approval = proposal ?? card;
			const closesWithAttempt =
				card?.workspace === machineAttemptWorkspace(attempt.id);
			machineApproval = !!card;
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
				approval.status === "expired" ||
				(approval.status === "approved" &&
					(approval.resolvedAt ?? "") < attempt.startedAt)
			) {
				detail = `Waiting for review of approval ${block.proposalId}`;
				review = `${detail}. The approval is no longer actionable or the approved run could not continue.`;
			} else if (approval.status === "pending" && closesWithAttempt) {
				// The database closes this card in the same transaction that ends
				// the Attempt, so nobody can approve it any more.
				detail = `Waiting for review of approval ${block.proposalId}`;
				review = `${detail}. The run ended before the computer's owner decided, so the card closed and its command did not run.`;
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
			// One automatic correction per revision for a known equipment gap.
			// Access, consent, unknown requirements and repeat failures stay held.
			reroute =
				!!reportedRunnerCapability(block.capability) &&
				!!executor &&
				item.executorType === "external_agent" &&
				item.dispatchState === "ready" &&
				!!item.projectId &&
				!item.requiredAuthorities.length &&
				!item.metadata?.onlyExecutor &&
				!item.metadata?.requiredExecutor &&
				!item.metadata?.executorRequirement &&
				!(
					Array.isArray(item.metadata?.tags) &&
					item.metadata.tags.some(
						(tag) => typeof tag === "string" && tag.startsWith("requires:"),
					)
				) &&
				!(
					isRecord(previous) &&
					previous.version === item.version &&
					(previous.kind === "capability" ||
						previous.answeredKind === "capability")
				);
			if (!reroute)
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

	// A repeated question keeps its open card; older ones give way to it.
	if (existing)
		statements.push(
			...retireReplacedRunBlocks(db, {
				orgId: item.orgId,
				keepId: existing,
				at: settledAt,
				fence: sql`EXISTS (SELECT 1 FROM ${items} WHERE ${workFence})`,
			}),
		);
	if (interactionId && !previousReview && !existing && target && prompt)
		statements.push(
			...buildBlockInteraction(db, {
				orgId: item.orgId,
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
								sql`${jsonParameter({ requiresVerification: true })}`.as(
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
	const metadata = jsonWrite(items.metadata, ["runBlock"], {
		...block,
		...(machineApproval && { approvalSource: "machine" }),
		detail,
		version: item.version,
		interactionId,
		startedAt: attempt.startedAt,
		settledAt,
		...(review && block.kind !== "person" ? { handoff: review } : {}),
		...(block.kind === "capability"
			? {
					reroute,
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

/** A machine card is a tedi approval, not a Work proposal. Only this
 * admitted session's own call during this Attempt can hold the Work. */
async function readAttemptMachineApproval(
	db: DbQueryClient,
	attempt: WorkAttempt,
	id: string,
	settledAt: string,
) {
	const routing = attempt.metadata.routing;
	if (!attempt.externalSessionKey?.startsWith("tedi:") || !isRecord(routing))
		return;
	const slug = routing.model ?? routing.configuredModel;
	if (typeof slug !== "string" || !slug) return;
	const cards = tediApprovalRequests;
	const [card] = await db
		.select({
			status: cards.status,
			resolvedAt: cards.resolvedAt,
			expiresAt: cards.expiresAt,
			workspace: jsonRead(cards.payload, ["call", "input", "workspace"]),
		})
		.from(cards)
		.innerJoin(
			tedis,
			and(eq(tedis.id, cards.tediId), eq(tedis.organizationId, cards.orgId)),
		)
		.where(
			and(
				eq(cards.id, id),
				eq(cards.orgId, attempt.orgId),
				eq(cards.actionType, HOME_MACHINE_WRITE_ACTION),
				eq(tedis.slug, slug),
				eq(
					jsonRead(cards.payload, ["call", "commandChat"]),
					attempt.externalSessionKey.slice("tedi:".length),
				),
				gte(cards.createdAt, attempt.startedAt),
				lte(cards.createdAt, settledAt),
			),
		);
	return card;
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
	const interactions = workInteractions;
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
		orgId: string;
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
		/** The missing capability every Check sharing this request waits for. */
		capability?: string;
		metadata?: Record<string, JsonValue>;
		fence: SQL | undefined;
	},
) {
	const items = workItems;
	const interactions = workInteractions;
	const insert = db.insert(interactions).select(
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
					sql`${jsonParameter({ ...input.metadata, source: "work-run-block", ...(input.capability ? { capability: input.capability } : {}), ...(input.route ? { triage: { ...questionGateRecord(input.route), ...(input.reroutedFrom ? { reroutedFrom: input.reroutedFrom } : {}) } } : {}) })}`.as(
						"metadata",
					),
			})
			.from(items)
			.where(input.fence),
	);
	return [
		insert,
		...retireReplacedRunBlocks(db, {
			orgId: input.orgId,
			keepId: input.id,
			at: input.at,
		}),
	] as const;
}

/**
 * A Work has one open run-blocker card. Close the others and record which card
 * replaced them; a card's own metadata is immutable. Questions a person or
 * agent asked stay, as does a capability question, which every waiting Check
 * shares. Does nothing unless `keepId` is itself an open run-blocker card.
 */
export function retireReplacedRunBlocks(
	db: DbQueryClient,
	input: { orgId: string; keepId: string; at: string; fence?: SQL },
) {
	const interactions = workInteractions;
	const audit = auditWriteTable(db);
	const fence = crypto.randomUUID();
	// Both statements seek by (org, Work) rather than scan the organization.
	const onKeptWork = sql`${interactions.workItemId} = (SELECT kept.work_item_id FROM work_interactions kept
		WHERE kept.org_id = ${input.orgId} AND kept.id = ${input.keepId}
		AND kept.status = 'open' AND kept.source = 'work-run-block'
		AND ${jsonRead(sql`kept.metadata`, ["capability"])} IS NULL)`;
	return [
		db
			.update(interactions)
			.set({
				status: "cancelled",
				cancelledAt: input.at,
				resolutionFence: fence,
				version: sql`${interactions.version}+1`,
			})
			.where(
				and(
					eq(interactions.orgId, input.orgId),
					eq(interactions.status, "open"),
					eq(interactions.source, "work-run-block"),
					eq(interactions.creatorType, "system"),
					ne(interactions.id, input.keepId),
					sql`${jsonRead(interactions.metadata, ["capability"])} IS NULL`,
					onKeptWork,
					input.fence,
				),
			),
		db.insert(audit).select(
			db
				.select({
					id: sql<string>`${fence} || ':' || ${interactions.id}`.as("id"),
					organizationId: interactions.orgId,
					actorId: sql<string>`'tedix'`.as("actor_id"),
					actorType: sql<string>`'service'`.as("actor_type"),
					action: sql<string>`'decision.superseded'`.as("action"),
					resourceType: sql<string>`'work_interaction'`.as("resource_type"),
					resourceId: interactions.id,
					metadata:
						sql<string>`${jsonParameter({ reason: "newer_run_blocker", replacedById: input.keepId })}`.as(
							"metadata",
						),
					timestamp: sql<number>`${interactionAuditTime(db, input.at)}`.as(
						"timestamp",
					),
				})
				.from(interactions)
				.where(
					and(
						eq(interactions.orgId, input.orgId),
						onKeptWork,
						eq(interactions.resolutionFence, fence),
					),
				),
		),
	] as const;
}
