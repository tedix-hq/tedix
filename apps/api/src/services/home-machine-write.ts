import { hashValue } from "@tedix/agent-governance/hash";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import {
	type HomeMachineWriteTool,
	needsMachineWriteApproval,
} from "@tedix/api-contract/schemas/machine-tool-names";
import { RequestMachineToolCallInputSchema } from "@tedix/api-contract/schemas/machine-tool-calls";
import { findHomeMachineWriteGrant } from "@tedix/db/queries/approval-reads";
import { createApprovalRequestWithAudit } from "@tedix/db/queries/approvals/create";
import { getOrganizationApprovalPolicy } from "@tedix/db/queries/os-approval-rules";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import {
	CHECKOUT_RUN_ENDED,
	checkoutRunEnded,
} from "./machine-attempt-checkout";
import { writeMachineToolRefusedRecord } from "./machine-change-records";
import { machineOwner } from "./machine-owner";
import type { MachineCallRequest } from "./machine-tool-call-model";
import { queueMachineToolCall } from "./machine-tool-call-queue";
import { readQueuedMachineCall } from "./organization-machine";
import { sendPushToDevices, webPushKeys } from "./web-push";

type Deps = Pick<BaseContext, "db" | "env">;
const TTL_HOURS = 1;

export async function assertHomeMachineWriteOwner(
	context: BaseContext,
	approval: TediApprovalRequest,
) {
	const call = RequestMachineToolCallInputSchema.safeParse(
		approval.payload.call,
	).data;
	if (
		context.authType !== "user" ||
		context.organizationId !== approval.orgId ||
		context.tediId ||
		context.ownerHostSessionId ||
		context.externalAgentPrincipalId ||
		context.browserAgentSeat ||
		!context.user?.sub ||
		context.user.sub !== approval.payload.approverUserId ||
		!call ||
		context.user.sub !==
			(await machineOwner(context, approval.orgId, call.machine))?.subject
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the signed-in computer owner can decide this write",
		);
}

export async function reviewHomeMachineWrite(
	deps: Deps,
	params: {
		orgId: string;
		tediId: string;
		call: MachineCallRequest & { tool: HomeMachineWriteTool };
		/** Offer and accept no standing decision for the rest of the chat. */
		onceOnly?: boolean;
	},
) {
	const { orgId, tediId, call } = params;
	const owner = await machineOwner(deps, orgId, call.machine);
	if (!owner)
		throw createError(
			ErrorCodes.PRECONDITION_FAILED,
			"Tedix could not identify the computer's owner, so it cannot request write approval.",
		);
	const now = new Date();
	const argsHash = await hashValue(call.input);
	// A standing decision is limited to this tedi, computer, tool, chat and
	// location, and for typing to the one terminal it was asked for.
	// Without a chat identity only a one-time decision is offered.
	const grantKey =
		call.commandChat && !params.onceOnly
			? await hashValue([
					call.machine,
					call.tool,
					call.commandChat,
					call.input.workspace ?? null,
					call.input.folder ?? null,
					...(call.input.terminal === undefined ? [] : [call.input.terminal]),
				])
			: null;
	const grant = grantKey
		? await findHomeMachineWriteGrant(deps.db, {
				orgId,
				tediId,
				ownerId: owner.subject,
				grantKey,
				now: now.toISOString(),
			})
		: undefined;
	if (
		grant?.resolvedAt &&
		grant.payload.ownerId === owner.id &&
		grant.payload.approvalPolicyRevision ===
			(await getOrganizationApprovalPolicy(deps.db, orgId)).revision
	)
		return {
			receipt: {
				approverId: owner.id,
				approvedAt: grant.resolvedAt,
				approvalRequestId: grant.id,
				kind: "durable_grant" as const,
				singleUse: false,
			},
		};

	const id = crypto.randomUUID();
	const workflowId = `approval-${id}`;
	const action =
		call.tool === "control_mac"
			? "request visible screen control"
			: call.tool === "browser_tab"
				? "use a visible browser tab"
				: call.tool === "terminal_open"
					? "open a live terminal"
					: call.tool === "terminal_write"
						? "type into its live terminal"
						: call.tool.replaceAll("_", " ");
	const description = `Allow this tedi to ${action} on ${call.machine}?`;
	// Omit undefined optional input fields from the persisted JSON.
	const { commandChat, replyConversationId, ...request } = call;
	const card = await createApprovalRequestWithAudit(
		deps.db,
		{
			id,
			tediId,
			orgId,
			workflowId,
			description,
			actionType: HOME_MACHINE_WRITE_ACTION,
			payload: {
				kind: "home_machine_write",
				approverUserId: owner.subject,
				ownerId: owner.id,
				argsHash,
				grantKey,
				call: {
					...request,
					...(commandChat ? { commandChat } : {}),
					...(replyConversationId ? { replyConversationId } : {}),
				},
			},
			createdAt: now.toISOString(),
			expiresAt: new Date(now.getTime() + TTL_HOURS * 3_600_000).toISOString(),
		},
		{
			organizationId: orgId,
			actorId: tediId,
			actorType: "tedi",
			action: "approval.requested",
			resourceType: "approval_request",
			resourceId: id,
			metadata: { actionType: HOME_MACHINE_WRITE_ACTION, argsHash },
		},
	);
	// The run ended while the card was being made: the database stored it closed.
	if (card.status !== "pending")
		throw createError(ErrorCodes.CONFLICT, CHECKOUT_RUN_ENDED);
	try {
		await startHomeMachineWriteApprovalWorkflow(deps.env, {
			id,
			tediId,
			orgId,
			workflowId,
		});
	} catch (error) {
		// The decision can start the workflow again from the persisted card.
		console.warn("Machine write approval workflow did not start", {
			exception: safeExceptionTopology(error),
		});
	}
	const keys = webPushKeys(deps.env);
	if (keys) {
		try {
			await sendPushToDevices(
				deps,
				{ organizationId: orgId, userId: owner.id },
				keys,
				{
					title: "Review a request to change your computer",
					body: "A tedi wants to change files or run a command. Review the request before allowing it.",
					url: `/work?tab=needs-you&type=approvals&approval=${id}`,
					tag: `machine-approval:${id}`,
					conversationId: `machine-approval:${id}`,
				},
			);
		} catch (error) {
			console.warn("Machine approval notification failed", {
				exception: safeExceptionTopology(error),
			});
		}
	}
	return { pendingId: id };
}

export async function startHomeMachineWriteApprovalWorkflow(
	env: Deps["env"],
	approval: Pick<TediApprovalRequest, "id" | "tediId" | "orgId" | "workflowId">,
) {
	if (!approval.workflowId)
		throw new Error("Machine approval workflow ID is missing");
	await env.APPROVAL_WORKFLOW.create({
		id: approval.workflowId,
		params: {
			approvalRequestId: approval.id,
			tediId: approval.tediId,
			orgId: approval.orgId,
			ttlHours: TTL_HOURS,
		},
	});
}

/** True for a card about the checkout of a run that has ended. */
export async function homeMachineWriteRunEnded(
	deps: Pick<Deps, "db">,
	approval: Pick<TediApprovalRequest, "actionType" | "orgId" | "payload">,
): Promise<boolean> {
	if (approval.actionType !== HOME_MACHINE_WRITE_ACTION) return false;
	const call = RequestMachineToolCallInputSchema.safeParse(
		approval.payload.call,
	).data;
	return checkoutRunEnded(deps.db, approval.orgId, call?.input.workspace);
}

/** The workflow can retry this dispatch, but the approval ID can queue only one call. */
export async function dispatchApprovedHomeMachineWrite(
	deps: Deps,
	approval: TediApprovalRequest,
) {
	if (
		approval.actionType !== HOME_MACHINE_WRITE_ACTION ||
		approval.status !== "approved" ||
		!approval.resolvedAt ||
		approval.expiresAt <= new Date().toISOString()
	)
		return;
	const { payload, tediId, orgId, id } = approval;
	const ownerSubject = payload.approverUserId;
	const call = RequestMachineToolCallInputSchema.safeParse(payload.call).data;
	if (
		(payload.approvalScope !== "once" && payload.approvalScope !== "grant") ||
		typeof ownerSubject !== "string" ||
		approval.resolvedBy !== `user:${ownerSubject}` ||
		!call ||
		!needsMachineWriteApproval(call.tool) ||
		payload.argsHash !== (await hashValue(call.input))
	)
		return;
	const owner = await machineOwner(deps, orgId, call.machine);
	if (owner?.subject !== ownerSubject || owner.id !== payload.ownerId) return;
	if (
		payload.approvalPolicyRevision !==
		(await getOrganizationApprovalPolicy(deps.db, orgId)).revision
	)
		return;
	const tedi = await getTediByIdForOrganization(deps.db, tediId, orgId);
	if (!tedi || tedi.retiredAt !== null) return;
	if (await readQueuedMachineCall(deps, { orgId, id })) return;
	if (await homeMachineWriteRunEnded(deps, approval)) {
		// Approved in the moment its run ended: record that it never ran.
		await writeMachineToolRefusedRecord({
			orgId,
			callId: id,
			machineName: call.machine,
			tool: call.tool,
			input: call.input,
			requester: { type: "tedi", id: tediId },
			reason: "checkout_run_ended",
		});
		return;
	}
	await queueMachineToolCall(deps, {
		orgId,
		requester: { type: "tedi", id: tediId },
		tediMayWrite: true,
		input: call,
		approvedWrite: {
			callId: id,
			receipt: {
				approverId: owner.id,
				approvedAt: approval.resolvedAt,
				approvalRequestId: id,
				kind: "machine_request",
				boundArgsHash: String(payload.argsHash),
				singleUse: true,
			},
		},
	});
}
