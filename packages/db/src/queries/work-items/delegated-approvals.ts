import { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { delegatedCardAllowed } from "@tedix/api-contract/utils/delegated-approvals";
import { and, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	workInteractions as d1WorkInteractions,
	type WorkInteraction,
} from "../../schema/work-interactions";
import { delegatedApprover } from "./approval-delegates";
import { interactionColumns } from "./interaction-store";
import type { InteractionActor } from "./interactions";

/** Retargeting preserves the ordinary response trigger and the actual decider. */
export async function claimDelegatedApproval(
	db: DbQueryClient,
	p: {
		request: WorkInteraction;
		actor: InteractionActor;
		expectedVersion: number;
		now: string;
		cardAction?: string;
	},
) {
	const request = p.request;
	if (
		request.version !== p.expectedVersion ||
		request.status !== "open" ||
		(request.expiresAt && request.expiresAt <= p.now)
	)
		return null;
	const prior = DelegatedApprovalReceiptSchema.safeParse(
		request.metadata.delegatedApproval,
	).data;
	const ownerId =
		request.targetType === "user" ? request.targetId : prior?.ownerId;
	if (!ownerId || !delegatedCardAllowed(request, p.cardAction)) return null;
	const receipt = await delegatedApprover(db, {
		orgId: request.orgId,
		ownerId,
		actor: p.actor,
		requester: { type: request.creatorType, id: request.creatorId },
	});
	if (!receipt) return null;
	if (request.targetType === p.actor.type && request.targetId === p.actor.id)
		return prior?.actorId === p.actor.id ? { request, receipt } : null;
	if (request.targetType !== "user") return null;
	const workInteractions = coreTable(db, d1WorkInteractions);
	const [row] = await db
		.update(workInteractions)
		.set({
			targetType: receipt.actorType,
			targetId: receipt.actorId,
			metadata: { ...request.metadata, delegatedApproval: receipt },
			version: sql`${workInteractions.version}+1`,
		})
		.where(
			and(
				eq(workInteractions.orgId, request.orgId),
				eq(workInteractions.id, request.id),
				eq(workInteractions.version, p.expectedVersion),
				eq(workInteractions.targetType, "user"),
				eq(workInteractions.targetId, ownerId),
				eq(workInteractions.status, "open"),
				sql`(${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt}>${p.now})`,
			),
		)
		.returning(interactionColumns(db));
	return row ? { request: row, receipt } : null;
}
