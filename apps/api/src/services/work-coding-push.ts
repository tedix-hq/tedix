/**
 * Web Push delivery for coding decisions and review evidence:
 * - Work approval proposals targeting a user (`/work?tab=needs-you&type=approvals&proposal=<id>`)
 * - Work interactions targeting a user, including coding questions and bridged
 *   provider approvals (`/work/interactions/<id>`)
 * - Changed files and question steps reported on a live coding Attempt
 *   (`/work/items/<workItemId>?attempt=<attemptId>&file=<path>`)
 *
 * Every message uses fixed private wording and never puts titles, prompts,
 * commands, arguments, diffs, or file contents in the notification text.
 * Authorization is verified before sending and rechecked at the destination.
 */

import { NativeProviderApprovalMetadataSchema } from "@tedix/api-contract/schemas/work-attempt-steps";
import {
	codingApprovalPushPayload,
	codingChangedFilePushPayload,
	codingQuestionPushPayload,
	isSafeAttemptFilePath,
	WebPushPreferencesSchema,
} from "@tedix/api-contract/schemas/web-push";
import {
	getMemberByCanonicalUserId,
	getMemberByUserId,
} from "@tedix/db/queries/organization-members";
import {
	hasVisiblePushConversation,
	listPushConfigs,
} from "@tedix/db/queries/web-push";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type { BaseContext } from "../rpc/context";
import { sendPushToDevices, webPushKeys } from "./web-push";

async function resolveActiveMember(
	context: Pick<BaseContext, "db">,
	organizationId: string,
	targetUserId: string,
): Promise<{ userId: string } | null> {
	const member =
		(await getMemberByUserId(context.db, organizationId, targetUserId)) ??
		(await getMemberByCanonicalUserId(
			context.db,
			organizationId,
			targetUserId,
		));
	if (!member || member.status !== "active" || !member.userId) return null;
	return { userId: member.userId };
}

async function isProjectMuted(
	context: Pick<BaseContext, "db">,
	scope: { organizationId: string; userId: string },
	projectId: string | null | undefined,
): Promise<boolean> {
	if (!projectId) return false;
	const parsed = WebPushPreferencesSchema.safeParse(
		(await listPushConfigs(context.db, scope, "preferences"))[0]?.value,
	);
	return parsed.success && parsed.data.mutedProjectIds.includes(projectId);
}

/**
 * Extract the first safe relative file path from a `file_change` step summary
 * (e.g. `"src/a.ts"` or `"src/a.ts, src/b.ts"`).
 */
export function extractChangedFilePath(text: string): string | null {
	for (const part of text.split(",")) {
		const candidate = part.trim();
		if (isSafeAttemptFilePath(candidate)) return candidate;
	}
	return null;
}

/** Notify a user when a Work approval proposal waits for their decision. */
export async function deliverWorkApprovalPush(
	context: Pick<BaseContext, "db" | "env">,
	proposal: {
		id: string;
		orgId: string;
		approverType: string;
		approverId: string;
	},
): Promise<boolean> {
	const keys = webPushKeys(context.env);
	if (!keys || proposal.approverType !== "user") return false;
	const member = await resolveActiveMember(
		context,
		proposal.orgId,
		proposal.approverId,
	);
	if (!member) return false;
	const scope = { organizationId: proposal.orgId, userId: member.userId };
	const payload = codingApprovalPushPayload({ proposalId: proposal.id });
	const now = Date.now();
	if (
		await hasVisiblePushConversation(
			context.db,
			scope,
			payload.conversationId,
			now,
		)
	)
		return false;
	await sendPushToDevices(context, scope, keys, payload);
	return true;
}

/**
 * Notify a user when a Work interaction (coding question or bridged provider
 * approval) is created for them.
 */
export async function deliverWorkInteractionPush(
	context: Pick<BaseContext, "db" | "env">,
	interaction: {
		id: string;
		orgId: string;
		workItemId?: string | null;
		projectId?: string | null;
		targetType: string;
		targetId: string;
		metadata?: Record<string, unknown> | null;
	},
): Promise<boolean> {
	const keys = webPushKeys(context.env);
	if (!keys || interaction.targetType !== "user") return false;
	const member = await resolveActiveMember(
		context,
		interaction.orgId,
		interaction.targetId,
	);
	if (!member) return false;
	const scope = { organizationId: interaction.orgId, userId: member.userId };
	const isProviderApproval = NativeProviderApprovalMetadataSchema.safeParse(
		interaction.metadata?.nativeProviderApproval,
	).success;
	const payload = isProviderApproval
		? codingApprovalPushPayload({ interactionId: interaction.id })
		: codingQuestionPushPayload({ interactionId: interaction.id });
	if (!isProviderApproval) {
		let projectId = interaction.projectId ?? null;
		if (!projectId && interaction.workItemId) {
			const workItem = await getWorkItemById(
				context.db,
				interaction.workItemId,
				interaction.orgId,
			);
			projectId = workItem?.projectId ?? null;
		}
		if (await isProjectMuted(context, scope, projectId)) return false;
	}
	if (
		await hasVisiblePushConversation(
			context.db,
			scope,
			payload.conversationId,
			Date.now(),
		)
	)
		return false;
	await sendPushToDevices(context, scope, keys, payload);
	return true;
}

/**
 * Notify the accountable user owner when a live coding Attempt reports a
 * question step or a changed file.
 */
export async function deliverWorkAttemptStepPush(
	context: Pick<BaseContext, "db" | "env">,
	input: {
		workItem: {
			id: string;
			orgId: string;
			projectId?: string | null;
			accountableOwnerType: string;
			accountableOwnerId: string;
		};
		attemptId: string;
		steps: readonly { kind: string; text: string }[];
	},
): Promise<boolean> {
	const keys = webPushKeys(context.env);
	if (!keys || input.workItem.accountableOwnerType !== "user") return false;
	const questionStep = [...input.steps]
		.reverse()
		.find((step) => step.kind === "question");
	const fileChangeStep = questionStep
		? undefined
		: [...input.steps].reverse().find((step) => step.kind === "file_change");
	if (!questionStep && !fileChangeStep) return false;

	const filePath = fileChangeStep
		? extractChangedFilePath(fileChangeStep.text)
		: null;
	if (fileChangeStep && !filePath) return false;

	const member = await resolveActiveMember(
		context,
		input.workItem.orgId,
		input.workItem.accountableOwnerId,
	);
	if (!member) return false;
	const scope = { organizationId: input.workItem.orgId, userId: member.userId };
	if (await isProjectMuted(context, scope, input.workItem.projectId))
		return false;
	const payload = questionStep
		? codingQuestionPushPayload({
				workItemId: input.workItem.id,
				attemptId: input.attemptId,
			})
		: codingChangedFilePushPayload({
				workItemId: input.workItem.id,
				attemptId: input.attemptId,
				filePath: filePath ?? undefined,
			});
	if (
		await hasVisiblePushConversation(
			context.db,
			scope,
			payload.conversationId,
			Date.now(),
		)
	)
		return false;
	await sendPushToDevices(context, scope, keys, payload);
	return true;
}
