import { sameOutcome } from "@tedix/api-contract/utils/quoted-billing-answers";
import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
} from "@tedix/api-contract/schemas/work-attempts";
import { getRunnerChecks } from "@tedix/db/queries/runner-policy";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { attemptSessionEditedWork } from "@tedix/db/queries/work-items/attempt-authority";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { getWorkAttemptRepositoryAdmission } from "@tedix/db/queries/work-items/attempt-repository";
import { delegatedApprover } from "@tedix/db/queries/work-items/approval-delegates";
import { ownerOnlyCompletionProblem } from "@tedix/db/queries/work-items/work-review-policy";
import type { WorkAttempt } from "@tedix/db/schema/work-attempts";
import type { WorkItem } from "@tedix/db/schema/work-items";
import type { BaseContext } from "../../orpc";
import { artifactCloseoutProblem } from "./closeout-artifact";
import { hasRecoveredCommitCustody } from "./recovered-commit-custody";

/**
 * Whether an external agent may complete this Work Item itself: it is
 * accepted, its latest Attempt is this agent's own (same principal and
 * verified session) and settled succeeded. Coding Work requires delivery proof;
 * accepted credential, payment or external-messaging actions stay owner-only.
 */
export async function canCompleteOwnSucceededAttempt(
	context: BaseContext,
	item: WorkItem,
	actor: { id: string; sessionId?: string | null },
): Promise<boolean> {
	if (item.disposition !== "accepted" || !actor.sessionId) return false;

	const { data } = await listWorkItemAttempts(context.db, {
		orgId: item.orgId,
		workItemId: item.id,
		limit: 1,
	});
	const latest = data[0];
	if (
		!latest ||
		latest.executorType !== "external_agent" ||
		latest.executorId !== actor.id ||
		latest.executorSessionId !== actor.sessionId ||
		latest.outcome !== "succeeded"
	)
		return false;

	return (
		!(await ownAttemptCompletionProblem(context, item, latest)) &&
		(await hasRecoveredCommitCustody(context, latest))
	);
}

/**
 * The person an owner delegation would answer for: the accountable user, or
 * the owning person of an accountable tedi. Other principal types have no
 * delegated-approvals lead agent.
 */
async function workItemDelegationOwnerId(
	context: BaseContext,
	item: WorkItem,
): Promise<string | null> {
	if (item.accountableOwnerType === "user" && item.accountableOwnerId)
		return item.accountableOwnerId;
	if (item.accountableOwnerType === "tedi" && item.accountableOwnerId) {
		const tedi = await getTediById(context.db, item.accountableOwnerId);
		if (
			tedi?.organizationId === item.orgId &&
			tedi.status === "active" &&
			!tedi.retiredAt &&
			tedi.ownerUserId
		)
			return tedi.ownerUserId;
	}
	return null;
}

/**
 * Whether the calling agent is the Work owner's configured lead agent under
 * the organization's delegated-approvals policy, completing Work whose latest
 * Attempt settled succeeded, or landed_unverified with a commit on main. The
 * returned proof fences `completeWorkItem` to that Attempt and records the
 * owner the agent acts for.
 */
export async function leadAgentCompletion(
	context: BaseContext,
	item: WorkItem,
	actor: { id: string; sessionId?: string | null },
): Promise<{
	onBehalfOf: { type: "user"; id: string };
	attemptId: string;
} | null> {
	if (item.disposition !== "accepted" || !actor.sessionId) return null;
	const checks = await getRunnerChecks(context.db, item.orgId);
	if (ownerOnlyCompletionProblem(item, checks)) return null;
	const ownerId = await workItemDelegationOwnerId(context, item);
	if (!ownerId) return null;
	const receipt = await delegatedApprover(context.db, {
		orgId: item.orgId,
		ownerId,
		actor: { type: "external_agent", id: actor.id },
	});
	if (!receipt) return null;
	const { data } = await listWorkItemAttempts(context.db, {
		orgId: item.orgId,
		workItemId: item.id,
		limit: 1,
	});
	const latest = data[0];
	if (
		!latest ||
		latest.runtimeState !== "finished" ||
		(latest.outcome !== "succeeded" && latest.outcome !== "landed_unverified")
	)
		return null;
	const settlement = WorkAttemptSettlementSchema.safeParse(
		latest.metadata?.settlement,
	).data;
	if (
		latest.outcome === "landed_unverified" &&
		!workSettlementCommits(settlement).length
	)
		return null;
	const admission = await getWorkAttemptRepositoryAdmission(context.db, latest);
	if (
		!admission ||
		admission.workItemVersion !== item.version ||
		admission.admissionSpecRevision !== item.admissionSpecRevision
	)
		return null;
	if (!(await hasRecoveredCommitCustody(context, latest))) return null;
	return {
		onBehalfOf: { type: "user", id: receipt.ownerId },
		attemptId: latest.id,
	};
}

export async function ownAttemptCompletionProblem(
	context: BaseContext,
	item: WorkItem,
	attempt: WorkAttempt,
): Promise<string | undefined> {
	const reserved = ownerOnlyCompletionProblem(
		item,
		await getRunnerChecks(context.db, item.orgId),
	);
	if (reserved) return reserved;
	const metadata = attempt.metadata;
	const settlement = WorkAttemptSettlementSchema.safeParse(
		metadata.settlement,
	).data;
	const artifact =
		settlement?.mode === "skill_revision" ||
		settlement?.mode === "runtime_app_revision" ||
		settlement?.mode === "native_sheet_revision";
	// Settlement already checked the receipt and the active theme version.
	const themeCommit = settlement?.mode === "cms_theme_commit";
	if (
		item.workKind === "coding" &&
		!artifact &&
		!themeCommit &&
		!workSettlementCommits(settlement).length
	)
		return "Coding closeout requires full commit IDs or verified delivery of the configured artifact.";
	const admission = await getWorkAttemptRepositoryAdmission(
		context.db,
		attempt,
	);
	if (
		!admission ||
		((admission.workItemVersion !== item.version ||
			admission.admissionSpecRevision !== item.admissionSpecRevision) &&
			!(await attemptSessionEditedWork(
				context.db,
				attempt,
				admission.workItemVersion,
				item.version,
			)))
	)
		return "The Attempt was admitted for a different Work revision. Read the current Work before retrying.";

	const result = metadata?.laneResult;
	if (
		metadata.lane !== true &&
		metadata.dispatchVersion === undefined &&
		result === undefined
	) {
		if (artifact && settlement.mode !== "skill_revision")
			return artifactCloseoutProblem(context, item, attempt, settlement);
		return item.workKind === "coding" && !artifact
			? undefined
			: "Non-coding closeout requires the Work owner or a declared dispatcher outcome.";
	}

	const declaredCompletion =
		result &&
		typeof result === "object" &&
		!Array.isArray(result) &&
		(result.outcome === "completed" ||
			result.outcome === "already_satisfied") &&
		typeof result.contractVersion === "number" &&
		result.workItemId === item.id &&
		result.workVersion === admission.workItemVersion &&
		result.contractVersion === item.acceptanceContract?.version &&
		sameOutcome(
			result.outcomeText,
			item.acceptanceContract?.doneLooksLike ?? item.title,
		);
	if (
		metadata.dispatchVersion !== admission.workItemVersion ||
		!declaredCompletion
	)
		return "Closeout requires a completed or already-satisfied declaration for this Work revision and its accepted outcome.";
	if (artifact)
		return artifactCloseoutProblem(context, item, attempt, settlement);
}
