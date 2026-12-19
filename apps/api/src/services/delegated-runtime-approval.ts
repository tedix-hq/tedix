import type { z } from "zod";
import type { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { namesOtherOrganization } from "@tedix/api-contract/utils/approval-holds";
import {
	delegatedClassAllowed,
	ownerToolCallDelegationRule,
} from "@tedix/api-contract/utils/delegated-approvals";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { independentApprovalActor } from "@tedix/db/queries/work-items/approval-actors";
import { delegatedApprover } from "@tedix/db/queries/work-items/approval-delegates";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { verifiedActiveWorkActor } from "../rpc/routers/work-items-principal";
import { parseHomeToolWritePayload } from "../rpc/routers/kernel/write-executor-owner-tool";
import type { BaseContext } from "../rpc/orpc";

/** Resolve checks the caller; execution checks the saved decider again. */
export async function runtimeApprovalDelegate(
	context: BaseContext,
	approval: TediApprovalRequest,
	receipt?: z.infer<typeof DelegatedApprovalReceiptSchema>,
) {
	if (approval.actionType === "mcp.tool_call")
		return ownerToolCallDelegate(context, approval, receipt);
	const payload = parseHomeToolWritePayload(approval.payload);
	if (
		approval.payload.delegatedApprovalUndoneAt ||
		approval.actionType !== "home.tool_write" ||
		!payload?.initiatedByUserId ||
		payload.organizationId !== approval.orgId ||
		!delegatedClassAllowed({
			actionClass: "change",
			declaredClass: approval.payload.declaredClass,
		}) ||
		namesOtherOrganization(
			[payload.args, ...(payload.additionalArgs ?? [])],
			approval.orgId,
			// Standing delegation must inspect the entire stored call.
			Infinity,
		)
	)
		return null;
	const owner = await getMemberByUserId(
		context.db,
		approval.orgId,
		payload.initiatedByUserId,
	);
	if (owner?.status !== "active" || !owner.userId) return null;
	if (
		receipt &&
		(receipt.ownerId !== owner.userId ||
			approval.resolvedBy !== `${receipt.actorType}:${receipt.actorId}`)
	)
		return null;
	const actor = receipt
		? { type: receipt.actorType, id: receipt.actorId }
		: await verifiedActiveWorkActor(context, approval.orgId);
	if (
		!(await independentApprovalActor(
			context.db,
			approval.orgId,
			{ type: "tedi", id: approval.tediId },
			actor,
		)) ||
		!(await independentApprovalActor(
			context.db,
			approval.orgId,
			{ type: "user", id: owner.userId },
			actor,
		))
	)
		return null;
	return delegatedApprover(context.db, {
		orgId: approval.orgId,
		ownerId: owner.userId,
		actor,
	});
}

/**
 * An agent's exact gateway call: the decider must be the Work owner's verified
 * delegate, independent of both the requesting agent and the owner.
 */
async function ownerToolCallDelegate(
	context: BaseContext,
	approval: TediApprovalRequest,
	receipt?: z.infer<typeof DelegatedApprovalReceiptSchema>,
) {
	const payload = approval.payload;
	const requester = isRecord(payload.requestingAgent)
		? payload.requestingAgent.principalId
		: undefined;
	// The stored approver is the owner's sign-in subject, as on human decisions.
	const ownerSubject = payload.approverUserId;
	if (
		payload.delegatedApprovalUndoneAt ||
		typeof requester !== "string" ||
		typeof ownerSubject !== "string" ||
		!ownerToolCallDelegationRule(payload, approval.orgId).eligible
	)
		return null;
	const owner = await getMemberByUserId(
		context.db,
		approval.orgId,
		ownerSubject,
	);
	if (owner?.status !== "active" || !owner.userId) return null;
	if (
		receipt &&
		(receipt.ownerId !== owner.userId ||
			approval.resolvedBy !== `${receipt.actorType}:${receipt.actorId}`)
	)
		return null;
	const actor = receipt
		? { type: receipt.actorType, id: receipt.actorId }
		: await verifiedActiveWorkActor(context, approval.orgId);
	for (const party of [
		{ type: "external_agent" as const, id: requester },
		{ type: "user" as const, id: owner.userId },
	])
		if (
			!(await independentApprovalActor(
				context.db,
				approval.orgId,
				party,
				actor,
			))
		)
			return null;
	return delegatedApprover(context.db, {
		orgId: approval.orgId,
		ownerId: owner.userId,
		actor,
	});
}
