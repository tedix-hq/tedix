import {
	fitInteractionText,
	WORK_INTERACTION_PROMPT_MAX,
} from "@tedix/api-contract/utils/work-interaction-text";
import { and, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
	ownerOnlyAskClass,
	requiresOwnerApproval,
} from "@tedix/api-contract/utils/human-only-ask";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { jsonParameter, jsonRead } from "../../core-store/pg-sql";
import { noteWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { workAttempts, workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import type { WorkInteraction } from "../../schema/work-interactions";
import { systemComment } from "./publish-review";
import { buildBlockInteraction } from "./run-block-statements";
import {
	workAccountableHuman,
	workAnswerer,
	workRunBlockWait,
} from "./run-block-waits";
import { lifecycleEventInsert } from "./work-item-lifecycle-statements";

const block = (name: string, type: "text" | "number" = "text") =>
	jsonRead(workItems.metadata, ["runBlock", name], type);

function currentHold(db: DbQueryClient, requestId: SQL | string, now: string) {
	return and(
		eq(workItems.disposition, "accepted"),
		inArray(block("kind"), ["person", "approval", "capability", "done"]),
		eq(block("version", "number"), workItems.version),
		eq(block("interactionId"), requestId),
		isNotNull(workRunBlockWait(db, now)),
	);
}

export function heldByRunRequest(db: DbQueryClient, now: string) {
	return sql`EXISTS (SELECT 1 FROM ${workItems}
		WHERE ${workItems.orgId} = ${workInteractions.orgId}
		AND ${workItems.id} = ${workInteractions.workItemId}
		AND ${currentHold(db, sql`${workInteractions.id}`, now)})`;
}

/** Find historical requests by probing the current pointer of accepted Work. */
export function expiredRunBlockRequests(
	db: DbQueryClient,
	orgId: SQL | string,
	now: string,
) {
	const request = alias(workInteractions, "expired_run_request");
	return db
		.select({ id: request.id })
		.from(workItems)
		.innerJoin(
			request,
			and(
				eq(request.orgId, workItems.orgId),
				eq(request.workItemId, workItems.id),
				eq(request.id, block("interactionId")),
			),
		)
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(request.status, "expired"),
				eq(request.source, "work-run-block"),
				eq(request.creatorType, "system"),
				eq(request.creatorId, "tedix"),
				inArray(request.kind, ["question", "handoff"]),
				currentHold(db, sql`${request.id}`, now),
			),
		);
}

type RunRequest = Pick<
	WorkInteraction,
	| "id"
	| "orgId"
	| "kind"
	| "prompt"
	| "subject"
	| "metadata"
	| "targetType"
	| "targetId"
> & { workItemId: string; kind: "question" | "handoff" };

/** Attach the replacement or close the exact hold, after its request expires. */
export async function buildRunBlockExpiry(
	db: DbQueryClient,
	request: RunRequest,
	input: { now: string; expiresAt: string; expired: SQL },
) {
	const { now, expired } = input;
	const { id: requestId, orgId, workItemId } = request;
	const hold = and(
		eq(workItems.orgId, orgId),
		eq(workItems.id, workItemId),
		currentHold(db, requestId, now),
	);
	const [item] = await db
		.select({
			orgId: workItems.orgId,
			version: workItems.version,
			title: workItems.title,
			description: workItems.description,
			reviewPolicy: workItems.reviewPolicy,
			acceptanceContract: workItems.acceptanceContract,
			accountableOwnerType: workItems.accountableOwnerType,
			accountableOwnerId: workItems.accountableOwnerId,
			stewardType: workItems.stewardType,
			stewardId: workItems.stewardId,
			metadata: workItems.metadata,
		})
		.from(workItems)
		.where(hold);
	const runBlock = item?.metadata?.runBlock;
	if (!item || !isRecord(runBlock)) return [];

	// Older sweeps could issue this review without moving the hold's pointer.
	const [legacyReview] =
		request.kind === "question" && !runBlock.expiryRetryOf
			? await db
					.select({ id: workInteractions.id, status: workInteractions.status })
					.from(workInteractions)
					.where(
						and(
							eq(workInteractions.orgId, orgId),
							eq(workInteractions.workItemId, workItemId),
							eq(workInteractions.source, "work-run-block"),
							eq(workInteractions.creatorType, "system"),
							eq(workInteractions.kind, "handoff"),
							inArray(workInteractions.status, ["open", "expired"]),
							eq(
								workInteractions.prompt,
								`The question on this Work expired unanswered (${requestId}). Review the blocker and decide how this Work should proceed.`,
							),
						),
					)
					.orderBy(workInteractions.createdAt, workInteractions.id)
					.limit(1)
			: [];
	const unchanged = and(
		hold,
		eq(workItems.version, item.version),
		sql`${workItems.metadata}->'runBlock' = ${jsonParameter(runBlock)}`,
		sql`${workItems.accountableOwnerType} IS NOT DISTINCT FROM ${item.accountableOwnerType}`,
		sql`${workItems.accountableOwnerId} IS NOT DISTINCT FROM ${item.accountableOwnerId}`,
		sql`${workItems.stewardType} IS NOT DISTINCT FROM ${item.stewardType}`,
		sql`${workItems.stewardId} IS NOT DISTINCT FROM ${item.stewardId}`,
		expired,
	);
	if (runBlock.expiryRetryOf || legacyReview?.status === "expired") {
		// The Work a Check judges still needs its verdict, so the Check stays open
		// and the daily retry asks again.
		if (item.metadata?.reviewStep === "check") {
			noteWorkItemChange(orgId, workItemId);
			return [
				db
					.update(workItems)
					.set({
						metadata: sql`${workItems.metadata} #- '{runBlock,interactionId}' #- '{runBlock,expiryRetryOf}'`,
					})
					.where(unchanged),
			];
		}
		const reason =
			"Closed as outdated because nobody answered the run’s request for help after it was asked twice.";
		const closed = eq(block("expiryClosedBy"), requestId);
		return [
			db
				.update(workItems)
				.set({
					disposition: "cancelled",
					cancelledAt: now,
					updatedAt: now,
					dispatchState: "held",
					version: sql`${workItems.version} + 1`,
					metadata: sql`jsonb_set(${workItems.metadata}, '{runBlock,expiryClosedBy}', ${jsonParameter(requestId)})`,
				})
				.where(
					and(
						unchanged,
						sql`NOT EXISTS (
				SELECT 1 FROM ${workAttempts} a WHERE a.org_id = ${orgId} AND a.work_item_id = ${workItemId}
				AND a.runtime_state IN ('queued','running','waiting','retrying')
				AND (a.expires_at IS NULL OR a.expires_at > ${now})
			)`,
					),
				),
			lifecycleEventInsert(db, {
				orgId,
				workItemId,
				disposition: "cancelled",
				expectedVersion: item.version + 1,
				eventType: "work.cancelled",
				actor: { type: "system", id: "tedix" },
				occurredAt: now,
				after: closed,
				payload: { reason },
			}),
			systemComment(db, {
				id: crypto.randomUUID(),
				item: { orgId, id: workItemId },
				at: now,
				after: closed,
				body: reason,
			}),
		];
	}

	const triage = request.metadata.triage;
	const ownerOnly =
		requiresOwnerApproval(item) ||
		runBlock.supplierKind === "person" ||
		(isRecord(triage) && triage.disposition === "owner") ||
		ownerOnlyAskClass({
			subject:
				typeof runBlock.question === "string"
					? runBlock.question
					: request.subject,
		}) !== null;
	const priorTarget =
		request.targetId &&
		(request.targetType === "user" ||
			(!ownerOnly &&
				(request.targetType === "tedi" ||
					request.targetType === "external_agent")))
			? { type: request.targetType, id: request.targetId }
			: null;
	const target = legacyReview
		? null
		: ((ownerOnly ? null : await workAnswerer(db, item)) ??
			(await workAccountableHuman(db, item)) ??
			priorTarget);

	if (!legacyReview && !target) return [];
	const id = legacyReview?.id ?? crypto.randomUUID();
	const attached = and(
		eq(workItems.orgId, orgId),
		eq(workItems.id, workItemId),
		eq(block("interactionId"), id),
	);
	noteWorkItemChange(orgId, workItemId);
	return [
		db
			.update(workItems)
			.set({
				metadata: sql`jsonb_set(${workItems.metadata}, '{runBlock}', ${workItems.metadata}->'runBlock' || ${jsonParameter(
					{
						interactionId: id,
						expiryRetryOf: requestId,
					},
				)})`,
			})
			.where(
				and(
					unchanged,
					legacyReview
						? sql`EXISTS (SELECT 1 FROM ${workInteractions} q
				WHERE q.org_id = ${orgId} AND q.id = ${id} AND q.status = 'open')`
						: undefined,
				),
			),
		...(target
			? buildBlockInteraction(db, {
					orgId,
					id,
					target,
					at: now,
					kind: request.kind,
					expiresAt: input.expiresAt,
					subject: request.subject,
					prompt: fitInteractionText(
						`The run’s first request for help expired without an answer. Please respond so this Work can continue. ${item.metadata?.reviewStep === "check" ? "This Check waits until someone does." : "If nobody answers this time, the Work will close as outdated."}\n\n${request.prompt}`,
						WORK_INTERACTION_PROMPT_MAX,
						` … [shortened; request ${requestId} keeps the full text]`,
					),
					metadata: { ...(isRecord(triage) ? { triage } : {}) },
					fence: attached,
				})
			: []),
	];
}
