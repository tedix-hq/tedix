import type { BaseContext } from "../../orpc";
import type {
	HomeChildRunRecovery,
	HomeChildRunTree,
	HomeChildRunTreeNode,
} from "@tedix/api-contract/schemas/kernel-child-runs";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { nonNullRecord } from "../kernel/runtime-shared";
import { delegationRetryState } from "./delegation-retry";
import { MAX_DELEGATION_RETRIES } from "./delegation-runners";
import { optionalString } from "@tedix/worker-kit/text";

const MAX_RECOVERY_READS = 10;

export const RETRY_CEILING_REASON =
	"Repeated tries did not finish this task. Review what went wrong before trying again.";

/**
 * Pure decision for one failed delegation: may it be started again, and if
 * not, why. Mirrors the checks `retryDelegation` enforces so the button is
 * only offered when the call can succeed.
 */
export function delegationRecoveryFor(input: {
	workItemId: string;
	disposition: string | null;
	workItemMetadata: unknown;
	attempts: Array<{ metadata: unknown; outcome?: string | null }>;
	canEdit: boolean;
}): HomeChildRunRecovery | null {
	if (input.disposition !== "accepted") return null;
	const { latestAttemptMetadata, retryCount } = delegationRetryState(
		input.workItemMetadata,
		input.attempts,
	);
	const itemMetadata = nonNullRecord(input.workItemMetadata) ?? {};
	if (input.attempts[0]?.outcome !== "failed") return null;
	const failureReason =
		optionalString(latestAttemptMetadata.failureReason) ??
		optionalString(itemMetadata.failureReason) ??
		null;
	const base = {
		workItemId: input.workItemId,
		retryCount,
		retryCeiling: MAX_DELEGATION_RETRIES,
		failureReason,
	};
	if (
		latestAttemptMetadata.retryable === false ||
		itemMetadata.retryable === false
	)
		return {
			...base,
			canRetry: false,
			blockedReason: "This failure cannot be tried again as it is.",
		};
	if (retryCount >= MAX_DELEGATION_RETRIES)
		return { ...base, canRetry: false, blockedReason: RETRY_CEILING_REASON };
	if (!input.canEdit)
		return {
			...base,
			canRetry: false,
			blockedReason: "Only people who can edit this chat can retry.",
		};
	return { ...base, canRetry: true, blockedReason: null };
}

function flatten(nodes: HomeChildRunTreeNode[]): HomeChildRunTreeNode[] {
	return nodes.flatMap((node) => [node, ...flatten(node.children)]);
}

/** Adds `recovery` to failed delegation nodes. Fail-soft: a failed read leaves the node as it was. */
export async function attachDelegationRecovery(
	context: BaseContext,
	input: {
		organizationId: string;
		tree: HomeChildRunTree;
		canEdit: boolean;
	},
): Promise<HomeChildRunTree> {
	const targets = flatten(input.tree.nodes)
		.filter(
			(node) =>
				node.status === "failed" &&
				node.childRunId &&
				typeof node.metadata?.workItemId === "string",
		)
		.slice(0, MAX_RECOVERY_READS);
	if (targets.length === 0) return input.tree;
	const byNodeId = new Map<string, HomeChildRunRecovery>();
	await Promise.all(
		targets.map(async (node) => {
			const workItemId = node.metadata?.workItemId as string;
			try {
				const workItem = await getWorkItemById(context.db, workItemId);
				if (!workItem || workItem.orgId !== input.organizationId) return;
				const attempts = await listWorkItemAttempts(context.db, {
					orgId: input.organizationId,
					workItemId,
					limit: 20,
				});
				const recovery = delegationRecoveryFor({
					workItemId,
					disposition: workItem.disposition,
					workItemMetadata: workItem.metadata,
					attempts: attempts.data,
					canEdit: input.canEdit,
				});
				if (recovery) byNodeId.set(node.id, recovery);
			} catch (error) {
				console.warn("[kernelRuntime] child-run recovery read failed", {
					workItemId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}),
	);
	if (byNodeId.size === 0) return input.tree;
	const apply = (nodes: HomeChildRunTreeNode[]): HomeChildRunTreeNode[] =>
		nodes.map((node) => {
			const recovery = byNodeId.get(node.id);
			return {
				...node,
				...(recovery ? { recovery } : {}),
				children: apply(node.children),
			};
		});
	return { ...input.tree, nodes: apply(input.tree.nodes) };
}
