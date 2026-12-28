import { createCommitResolver } from "@tedix/db/queries/git-commit-aliases";
import type { KernelRequestPolicy } from "@tedix/api-contract/schemas/kernel-request";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { findKernelRunAssistantReply } from "@tedix/db/queries/kernel-runtime-events/single-run-reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { CloudPushHandoffSchema } from "@tedix/api-contract/utils/cloud-push";
import {
	getRecordedWorkItemAttempt,
	listWorkItemAttempts,
} from "@tedix/db/queries/work-items/attempt-reads";
import { getOsOutput } from "../services/workspace-output-storage-reads";
import {
	getOsWorkspace,
	isOsWorkspaceVisibleTo,
} from "@tedix/db/queries/os-workspaces/workspaces";
import type { BaseContext } from "../rpc/orpc";
import { resolveKernelConversationAccess } from "./conversation-access";
import type { KernelAcceptanceReader } from "./request-coordinator";
import { readConfiguredRepositoryDelivery } from "./request-repository-target-readers";

export {
	readConfiguredRepositoryDelivery,
	repositoryTargetGithubToken,
} from "./request-repository-target-readers";

/** Uses the stored source owner as an ACL subject, never as an OAuth or tool grant. */
export function kernelAcceptanceReader(
	context: BaseContext,
	source: {
		organizationId: string;
		ownerUserId: string;
		conversationId: string | null;
		sourceId?: string;
	},
	policy: KernelRequestPolicy,
	fetchFn: typeof fetch = fetch,
): KernelAcceptanceReader {
	async function assertSourceAccess() {
		const member = await getMemberByUserId(
			context.db,
			source.organizationId,
			source.ownerUserId,
		);
		if (member?.status !== "active")
			throw new Error("Source owner is not an active member");
		if (
			source.conversationId &&
			!(
				await resolveKernelConversationAccess(context.db, {
					organizationId: source.organizationId,
					conversationId: source.conversationId,
					descopeUserId: source.ownerUserId,
					required: "read",
				})
			).allowed
		)
			throw new Error("Source conversation access revoked");
	}
	return {
		async readHomeResponse() {
			await assertSourceAccess();
			if (!source.sourceId || !source.conversationId)
				throw new Error("Home source unavailable");
			const run = await getKernelRuntimeRun(context.db, {
				organizationId: source.organizationId,
				id: source.sourceId,
			});
			if (
				!run ||
				(run.status !== "completed" && run.metadata?.handedToRunner !== true) ||
				run.conversationId !== source.conversationId ||
				!run.outputMessageId
			)
				throw new Error("Home response is not settled");
			const workItemId =
				run.metadata?.workItemId ?? run.runtimeMetadata?.workItemId;
			if (typeof workItemId !== "string")
				throw new Error("Canonical Work unavailable");
			const work = await getWorkItemById(
				context.db,
				workItemId,
				source.organizationId,
			);
			const attempt = (
				await listWorkItemAttempts(context.db, {
					orgId: source.organizationId,
					workItemId,
					limit: 1,
				})
			).data[0];
			const handoff = CloudPushHandoffSchema.safeParse(
				work?.metadata?.cloudPushHandoff,
			).data;
			const sourceAttempt =
				handoff && run.metadata?.handedToRunner === true
					? await getRecordedWorkItemAttempt(context.db, {
							orgId: source.organizationId,
							workItemId,
							attemptId: handoff.attemptId,
						})
					: null;
			const continuation =
				sourceAttempt?.runId === run.childRunId &&
				sourceAttempt?.outcome === "cancelled" &&
				CloudPushHandoffSchema.safeParse(
					sourceAttempt.metadata.cloudPushHandoff,
				).data?.attemptId === handoff?.attemptId &&
				attempt?.executorType === "external_agent" &&
				attempt.attemptNumber > sourceAttempt.attemptNumber &&
				Boolean(work?.handedInAt);
			if (
				!work ||
				work.disposition === "cancelled" ||
				!attempt ||
				(attempt.outcome !== "succeeded" &&
					!(continuation && attempt.outcome === "landed_unverified"))
			)
				throw new Error("Canonical Work is not settled");
			const response = await findKernelRunAssistantReply(context.db, {
				organizationId: source.organizationId,
				conversationId: source.conversationId,
				runId: source.sourceId,
				messageId: run.outputMessageId,
				notBefore:
					continuation && sourceAttempt
						? sourceAttempt.startedAt
						: attempt.startedAt,
				selection: "prefer-main",
			});
			if (!response) throw new Error("Durable Home reply unavailable");
			return { attemptId: attempt.id, receiptRef: response.id };
		},
		canonicalCommit: createCommitResolver(context.db).canonicalCommit,
		async readFullOutputRevision(check) {
			await assertSourceAccess();
			const output = await getOsOutput(context.db, {
				organizationId: source.organizationId,
				outputId: check.outputId,
			});
			if (!output || output.status !== "active")
				throw new Error("Output unavailable");
			if (output.workspaceId) {
				const workspace = await getOsWorkspace(context.db, {
					organizationId: source.organizationId,
					workspaceId: output.workspaceId,
				});
				if (
					!workspace ||
					!isOsWorkspaceVisibleTo(workspace, { userIds: [source.ownerUserId] })
				)
					throw new Error("Output access denied");
			}
			if (!output.currentRevisionId) throw new Error("Output has no revision");
			return {
				revisionId: output.currentRevisionId,
				evidenceRef: `os-output:${output.id}:revision:${output.currentRevisionId}`,
			};
		},
		async readRepositoryDelivery(check) {
			await assertSourceAccess();
			return readConfiguredRepositoryDelivery(
				context,
				source.organizationId,
				policy,
				check,
				fetchFn,
			);
		},
	};
}
