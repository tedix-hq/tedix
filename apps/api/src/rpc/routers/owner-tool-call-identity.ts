import {
	getScopedWorkItem,
	WorkFactoryError,
} from "@tedix/db/queries/work-items/factory-state";
import type { BaseContext } from "../orpc";
import { canonicalDigest, canonicalJson } from "../../lib/blueprint-digest";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { approvingUserId } from "./kernel/write-executor-owner-tool";

/**
 * The call an owner approval binds, independent of where it was mounted: the
 * organization, the requester, the tool's endpoint (or provider name), its
 * target and exact arguments. A `connect` session names `tedix_unified_tedix__x`;
 * on the organization gateway it is `tedix__x`, and a platform-side replay runs
 * there. The gateway dispatch hash covers the configuration that can affect
 * the call; the per-mount config hash is left out.
 */
export function ownerToolCallIdentity(input: {
	organizationId: string;
	userId: string;
	toolId: string;
	target: Record<string, unknown>;
	args: Record<string, unknown>;
}) {
	const { configHash: _configHash, dispatchHash, ...bindings } = input.target;
	return {
		organizationId: input.organizationId,
		userId: input.userId,
		toolName:
			input.target.transport === "rpc" &&
			typeof input.target.endpoint === "string"
				? input.target.endpoint
				: (input.toolId.split("__").at(-1) ?? input.toolId),
		target: { ...bindings, configuration: dispatchHash },
		args: input.args,
	};
}

/**
 * What a Work is for and who answers for it. An agent's exact-call approval
 * stays valid across Work updates that leave all of this unchanged, such as a
 * restart or a priority or schedule change; any change here voids it.
 */
export function workApprovalScopeDigest(work: WorkItem): Promise<string> {
	return canonicalDigest({
		title: work.title,
		description: work.description,
		workKind: work.workKind,
		riskLevel: work.riskLevel,
		acceptanceContract: work.acceptanceContract,
		requiredCapabilities: work.requiredCapabilities,
		requiredAuthorities: work.requiredAuthorities,
		accountableOwnerType: work.accountableOwnerType,
		accountableOwnerId: work.accountableOwnerId,
		reviewerType: work.reviewerType,
		reviewerId: work.reviewerId,
		projectId: work.projectId,
		objectiveId: work.objectiveId,
		parentWorkItemId: work.parentWorkItemId,
		rootGoal: work.rootGoal,
	});
}

/** Which bindings a retry changed, for a refusal people can act on. */
export function ownerToolCallDifferences(
	stored: ReturnType<typeof ownerToolCallIdentity>,
	call: ReturnType<typeof ownerToolCallIdentity>,
): string[] {
	const differences: string[] = [];
	if (stored.organizationId !== call.organizationId)
		differences.push("organization");
	if (stored.userId !== call.userId) differences.push("requester");
	if (stored.toolName !== call.toolName) differences.push("tool");
	if (canonicalJson(stored.target) !== canonicalJson(call.target))
		differences.push("target");
	if (canonicalJson(stored.args) !== canonicalJson(call.args))
		differences.push("arguments");
	return differences;
}

/** Plain-language card title; the tool slug stays in the payload. */
export function ownerToolApprovalTitle(
	toolId: string,
	skillTitle: string | undefined,
	args: Record<string, unknown> = {},
): string {
	if (skillTitle) return `Run skill: ${skillTitle}`;
	if (
		["retire_unstarted_skill_workflow", "retireUnstartedWorkflow"].includes(
			toolId.split("__").at(-1) ?? toolId,
		)
	)
		return "Retire the old workflow without restarting it";
	const action = (toolId.split("__").at(-1) ?? toolId)
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/[_-]+/g, " ")
		.trim();
	if (/^(?:execute|run)$/i.test(action))
		return typeof args.code === "string"
			? "Run the submitted code"
			: typeof args.command === "string"
				? "Run the submitted command"
				: `Run the ${action.toLowerCase()} tool`;
	if (!action.includes(" "))
		return action
			? `Run the ${action.toLowerCase()} tool`
			: "Run the submitted tool call";
	return action[0]!.toUpperCase() + action.slice(1);
}

/**
 * Evidence for an approval request this call consumed: the approver and
 * time from the stored row, and `presentedHash`, a `canonicalDigest` of what
 * the approval queue shows for it: the stored `description` (the request's
 * title, app and requester line) plus the stored call identity passed in
 * `presented`, which always carries a digest of the stored arguments. Only
 * stored fields are hashed, never the caller's copy.
 */
export async function consumedApprovalEvidence(
	approval: {
		description: string;
		resolvedBy: string | null;
		resolvedAt: string | null;
	},
	presented: Record<string, unknown>,
	now: string,
) {
	return {
		approverId:
			approval.resolvedBy === "policy"
				? "policy"
				: (approvingUserId(approval.resolvedBy) ?? "unknown"),
		approvedAt: approval.resolvedAt ?? now,
		presentedHash: await canonicalDigest({
			description: approval.description,
			...presented,
		}),
	};
}

/** The card and the final dispatch must apply the same Work check. */
export async function matchingApprovalWork(
	context: BaseContext,
	organizationId: string,
	stored: Record<string, unknown>,
) {
	const work =
		typeof stored.workItemId === "string"
			? await getScopedWorkItem(
					context.db,
					organizationId,
					stored.workItemId,
				).catch((error: unknown) => {
					if (error instanceof WorkFactoryError && error.code === "NOT_FOUND")
						return undefined;
					throw error;
				})
			: undefined;
	// A Work update that leaves its scope unchanged (a restart, a
	// priority change) keeps the approval; rows parked before the
	// scope digest existed still need the exact version.
	if (
		!work ||
		work.disposition !== "accepted" ||
		(work.version !== stored.requestingWorkVersion &&
			(typeof stored.requestingWorkScopeDigest !== "string" ||
				stored.requestingWorkScopeDigest !==
					(await workApprovalScopeDigest(work))))
	)
		return null;
	return work;
}
