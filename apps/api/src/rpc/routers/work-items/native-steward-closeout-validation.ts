import { DelegationCapabilityPlanSchema } from "@tedix/api-contract/schemas/kernel-delegation";
import {
	NativeStewardCloseoutProofSchema,
	StewardCloseoutTargetsSchema,
	type NativeStewardCloseoutProof,
} from "@tedix/api-contract/schemas/steward-closeout";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { listSubmissionsByRun } from "@tedix/db/queries/runtime-submissions/read-models";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { getWorkItemCommentById } from "@tedix/db/queries/work-items/comments";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { requireOrgId } from "../../org-scope";
import { assertTediAccess } from "../work-items-tedi-access";
import { assertWorkItemAccess } from "./access-guards";

const forbidden = (message: string): never => {
	throw createError(ErrorCodes.FORBIDDEN, message);
};

export function normalizeNativeStewardCloseoutInput(input: {
	nativeStewardCloseout: NativeStewardCloseoutProof & { id: string };
}) {
	const { id, ...proof } = input.nativeStewardCloseout;
	return { id, nativeStewardCloseout: proof };
}

export async function assertNativeStewardCloseout(
	context: BaseContext,
	input: { id: string; nativeStewardCloseout: NativeStewardCloseoutProof },
) {
	const proof = NativeStewardCloseoutProofSchema.parse(
		input.nativeStewardCloseout,
	);
	if (
		context.authType !== "service-binding" ||
		!context.tediId ||
		context.externalAgentPrincipalId ||
		context.headers.get("X-Tedix-Mcp-Tool-Id") ||
		context.serviceBindingAuthorization?.source === "mcp-tool" ||
		context.headers.get("X-Tedix-Caller-Source") !== "http-platform-client"
	)
		return forbidden("Steward closeout requires the native tedi runtime");
	if (input.id === proof.linkedWorkItemId || !/^[a-f\d-]{36}$/i.test(input.id))
		return forbidden(
			"The coordinator's own Work cannot be a steward closeout target",
		);
	const organizationId = requireOrgId(context);
	const tedi = await assertTediAccess(context, context.tediId!, organizationId);
	if (tedi.status !== "active")
		return forbidden("Steward closeout requires an active tedi");
	const home = await getKernelRuntimeRun(context.db, {
		id: proof.homeRunId,
		organizationId,
	});
	if (
		!home ||
		!["queued", "running", "waiting"].includes(home.status) ||
		home.delegatedTediId !== tedi.id ||
		home.childRunId !== proof.runId ||
		home.metadata?.workItemId !== proof.linkedWorkItemId
	)
		return forbidden("Steward closeout does not match an active Home dispatch");
	const original = asRecord(home!.metadata?.redriveInput);
	const delegation = asRecord(home!.metadata?.homeDelegation);
	const order = asRecord(delegation?.workOrder);
	const capabilityPlan = order?.capabilityPlan;
	const plan = DelegationCapabilityPlanSchema.safeParse(capabilityPlan);
	const requested = StewardCloseoutTargetsSchema.safeParse(
		asRecord(original?.runtimeMetadata)?.stewardCloseoutTargets,
	);
	if (
		!plan.success ||
		!requested.success ||
		!plan.data.stewardCloseoutTargets ||
		JSON.stringify(plan.data.stewardCloseoutTargets) !==
			JSON.stringify(requested.data) ||
		!plan.data.allowedToolIds.includes("read_steward_work") ||
		!plan.data.allowedToolIds.includes("complete_steward_work") ||
		typeof original?.descopeUserId !== "string"
	)
		return forbidden(
			"Home did not authorize this exact native steward closeout request",
		);
	const target = plan.data.stewardCloseoutTargets!.find(
		(row) =>
			row.id === input.id &&
			row.expectedWorkItemVersion === proof.expectedWorkItemVersion,
	);
	if (!target) forbidden("Work is outside the owner's frozen closeout targets");
	const owner = await getMemberByUserId(
		context.db,
		organizationId,
		original.descopeUserId as string,
	);
	if (owner?.status !== "active" || !["owner", "admin"].includes(owner.role))
		return forbidden("The original requesting owner is no longer active");
	const ownerSubject = owner.descopeUserId;
	if (!ownerSubject)
		return forbidden("The original requesting owner is no longer active");
	const coordinatorWork = await assertWorkItemAccess(
		context,
		proof.linkedWorkItemId,
	);
	if (
		coordinatorWork.disposition !== "accepted" ||
		(
			await listSubmissionsByRun(context.db, organizationId, proof.homeRunId)
		).some((row) => row.abortRequestedAt)
	)
		return forbidden("The native coordinator request was canceled or revoked");
	const linked = (
		await listWorkItemAttempts(context.db, {
			orgId: organizationId,
			workItemId: proof.linkedWorkItemId,
			limit: 1,
		})
	).data[0];
	if (
		!linked ||
		linked.executorType !== "tedi" ||
		linked.executorId !== tedi.id ||
		linked.runId !== proof.runId ||
		!linked.admissionId
	)
		return forbidden(
			"The native coordinator Attempt no longer owns this request",
		);
	const coordinator = await getAuthoritativeWorkItemAttempt(context.db, {
		orgId: organizationId,
		workItemId: proof.linkedWorkItemId,
		attemptId: linked!.id,
		executor: { type: "tedi", id: tedi.id },
	});
	const item = await assertWorkItemAccess(context, input.id);
	if (
		item.stewardType !== "tedi" ||
		item.stewardId !== tedi.id ||
		item.workKind !== "coding"
	)
		return forbidden(
			"Only this tedi's own coding Work stewardship permits closeout",
		);
	const commentId = `${proof.homeRunId}:steward-closeout:${item.id}:v${proof.expectedWorkItemVersion}`;
	if (item.disposition === "completed") {
		const comment = await getWorkItemCommentById(context.db, commentId);
		const receipt = asRecord(comment?.metadata);
		if (
			item.version !== proof.expectedWorkItemVersion + 1 ||
			item.metadata?.completionCommentId !== commentId ||
			comment?.orgId !== organizationId ||
			comment.workItemId !== item.id ||
			comment.authorType !== "tedi" ||
			comment.authorId !== tedi.id ||
			receipt?.source !== "native-steward-closeout.v1" ||
			receipt.homeRunId !== proof.homeRunId ||
			receipt.childRunId !== proof.runId ||
			receipt.linkedWorkItemId !== proof.linkedWorkItemId ||
			receipt.targetWorkItemVersion !== proof.expectedWorkItemVersion
		)
			return forbidden(
				"Completed Work does not match this exact closeout receipt",
			);
		return {
			tedi,
			capabilityPlanJson: JSON.stringify(capabilityPlan),
			item,
			proof,
			target: target!,
			ownerSubject,
			coordinator,
			commentId,
			completed: true as const,
		};
	}
	if (
		item.disposition !== "accepted" ||
		item.version !== proof.expectedWorkItemVersion
	)
		return forbidden("The accepted target Work version changed");
	return {
		tedi,
		capabilityPlanJson: JSON.stringify(capabilityPlan),
		item,
		proof,
		target: target!,
		ownerSubject,
		coordinator,
		commentId,
		completed: false as const,
	};
}
