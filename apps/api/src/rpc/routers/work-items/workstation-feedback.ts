import type { RunSteeringMessage } from "@tedix/api-contract/schemas/kernel-run-control";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { findKernelRuntimeRunByChild } from "@tedix/db/queries/kernel-run-reads";
import { recordWorkAttemptMessageDelivery } from "@tedix/db/queries/work-items/attempt-messages";
import { getWorkstationInspectionAuthority } from "@tedix/db/queries/workstation-lease-bundle";
import type { WorkAttemptMessageRow } from "@tedix/db/schema/work-attempt-activity";
import { type BaseContext } from "../../orpc";
import { userHoldsPermission } from "../../orpc-authorization";
import { requireOwnerAdminWorkItemAuthor } from "./access-guards";

type FeedbackTarget = {
	orgId: string;
	workItemId: string;
	attemptId: string;
};

type FeedbackAttempt = {
	executorType: string;
	executorId: string;
	runId: string | null;
	metadata: unknown;
};

export async function requireWorkstationFeedbackAuthor(
	context: BaseContext,
	orgId: string,
) {
	await requireOwnerAdminWorkItemAuthor(context, orgId, "Repository feedback");
	return userHoldsPermission(context, "secrets:manage");
}

export async function workstationFeedbackRoute(
	context: BaseContext,
	target: FeedbackTarget,
	attempt: FeedbackAttempt,
	requireLiveLease: boolean,
) {
	if (
		attempt.executorType !== "tedi" ||
		!attempt.runId ||
		!context.env.TEDI_SERVICE
	)
		return null;
	if (requireLiveLease) {
		const authority = await getWorkstationInspectionAuthority(context.db, {
			...target,
			tediId: attempt.executorId,
		});
		if (!authority) return null;
	}
	const run = await findKernelRuntimeRunByChild(context.db, {
		organizationId: target.orgId,
		delegatedTediId: attempt.executorId,
		childRunId: attempt.runId,
	});
	if (
		!run?.childConversationId ||
		run.organizationId !== target.orgId ||
		run.childRunId !== attempt.runId ||
		run.delegatedTediId !== attempt.executorId
	)
		return null;
	const workIds = [run.metadata, run.runtimeMetadata].flatMap((metadata) =>
		isRecord(metadata) && Object.hasOwn(metadata, "workItemId")
			? [metadata.workItemId]
			: [],
	);
	if (
		workIds.length === 0 ||
		workIds.some((workId) => workId !== target.workItemId)
	)
		return null;
	if (
		isRecord(attempt.metadata) &&
		((Object.hasOwn(attempt.metadata, "homeRunId") &&
			attempt.metadata.homeRunId !== run.id) ||
			(Object.hasOwn(attempt.metadata, "childRunId") &&
				attempt.metadata.childRunId !== attempt.runId))
	)
		return null;
	return run;
}

type FeedbackRoute = NonNullable<
	Awaited<ReturnType<typeof workstationFeedbackRoute>>
>;

const nativeFeedbackId = (messageId: string) => `work-feedback:${messageId}`;

async function recordFeedbackReceipts(
	context: BaseContext,
	target: FeedbackTarget,
	messages: readonly WorkAttemptMessageRow[],
	receipts: readonly RunSteeringMessage[],
) {
	const byId = new Map(receipts.map((receipt) => [receipt.id, receipt]));
	const deliveredIds: string[] = [];
	const appliedIds: string[] = [];
	const at = new Date().toISOString();
	const updated = messages.map((message) => {
		const receipt = byId.get(nativeFeedbackId(message.id));
		if (
			message.kind !== "follow_up" ||
			message.appliedAt !== null ||
			receipt?.content !== message.body ||
			(receipt.status !== "queued" && receipt.status !== "read")
		)
			return message;
		if (message.deliveredAt === null || receipt.status === "read")
			deliveredIds.push(message.id);
		if (receipt.status === "read") appliedIds.push(message.id);
		return {
			...message,
			deliveredAt: message.deliveredAt ?? at,
			appliedAt: receipt.status === "read" ? at : null,
		};
	});
	if (deliveredIds.length > 0)
		await recordWorkAttemptMessageDelivery(context.db, {
			...target,
			deliveredIds,
			appliedIds,
			at,
		});
	return updated;
}

export async function dispatchWorkstationFeedback(
	context: BaseContext,
	target: FeedbackTarget,
	route: FeedbackRoute,
	message: WorkAttemptMessageRow,
) {
	if (message.appliedAt !== null) return message;
	const { controlHomeRunSteering } =
		await import("../kernel-runtime/run-steering");
	const receipts = await controlHomeRunSteering(context, route, {
		action: "enqueue",
		id: nativeFeedbackId(message.id),
		content: message.body,
	});
	if (
		!receipts.some(
			(receipt) =>
				receipt.id === nativeFeedbackId(message.id) &&
				receipt.content === message.body &&
				(receipt.status === "queued" || receipt.status === "read"),
		)
	)
		return null;
	const [updated] = await recordFeedbackReceipts(
		context,
		target,
		[message],
		receipts,
	);
	return updated ?? null;
}

export async function reconcileWorkstationFeedback(
	context: BaseContext,
	target: FeedbackTarget,
	route: FeedbackRoute,
	messages: WorkAttemptMessageRow[],
) {
	const { controlHomeRunSteering } =
		await import("../kernel-runtime/run-steering");
	const receipts = await controlHomeRunSteering(context, route, {
		action: "inspect",
	});
	return recordFeedbackReceipts(context, target, messages, receipts);
}
