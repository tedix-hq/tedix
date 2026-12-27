/** Creates and claims Work Items for direct Home delegations. */
import { ORPCError } from "@orpc/server";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import type { ExecutionRequirement } from "@tedix/api-contract/schemas/execution-requirement";
import { HOME_DELEGATION_PURPOSE_CONTEXT } from "@tedix/api-contract/schemas/work-purpose-context";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { addWorkItemCommentIfAbsent } from "@tedix/db/queries/work-items/comments";
import { workItemPurposeFor } from "@tedix/db/queries/work-items/purpose";
import {
	recordAutoModeRiskApproval,
	recordGivenWorkRiskApproval,
} from "@tedix/db/queries/work-items/risk-approvals";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import { cancelWorkItem } from "@tedix/db/queries/work-items/work-item-cancel";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import {
	getWorkItemById,
	getWorkItemBySourceIntentId,
} from "@tedix/db/queries/work-items/work-item-reads";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import {
	admitWorkAttempt,
	startWorkItemAttempt,
	WORK_ATTEMPT_LEASE_TTL_MS,
} from "../work-items/attempt-admission";
import { HOME_DELEGATION_REVIEW_SOURCE } from "./delegation-approver";
import type { DelegationRequiredProofKind } from "./delegation-proof";
import {
	homeRequestProjectId,
	NEEDS_PROJECT_METADATA,
	NEEDS_PROJECT_NOTE,
} from "./delegation-request-context";
import { delegationWorkItemTitle } from "./delegation-work-item-title";
import { errorMessage, nonNullRecord } from "./runtime-shared";

export function requiredProofKindForExecution(
	requirement: ExecutionRequirement,
): DelegationRequiredProofKind {
	if (requirement.surface !== "native") return "terminal_execution";
	return requirement.requiredCapabilities.includes("repository_edit")
		? "code"
		: null;
}

/**
 * The unexpired active Attempt on the Work Item that is not a re-dispatch of
 * this Home delegation, if any: another executor, or the same tedi through a
 * different run. Approving onto it would start a second writer, which
 * admission refuses as `already_running`.
 */
export async function findForeignActiveAttempt(
	context: BaseContext,
	input: {
		assigneeTediId: string;
		homeRunId: string;
		now: string;
		organizationId: string;
		workItemId: string;
	},
) {
	const page = await listWorkItemAttempts(context.db, {
		orgId: input.organizationId,
		workItemId: input.workItemId,
		limit: 100,
	});
	return (
		page.data.find(
			(attempt) =>
				["queued", "running", "waiting", "retrying"].includes(
					attempt.runtimeState,
				) &&
				!(
					attempt.executorType === "tedi" &&
					attempt.executorId === input.assigneeTediId &&
					nonNullRecord(attempt.metadata)?.homeRunId === input.homeRunId
				) &&
				attempt.expiresAt !== null &&
				Date.parse(attempt.expiresAt) > Date.parse(input.now),
		) ?? null
	);
}

/**
 * Whether the Work Item already has an unexpired active Attempt bound to this
 * exact child run and tedi executor — the signature of a repeated dispatch of
 * one delegation, never of a different run competing for the item.
 */
async function hasOwnActiveAttempt(
	context: BaseContext,
	input: {
		assigneeTediId: string;
		childRunId: string;
		now: string;
		organizationId: string;
		workItemId: string;
	},
): Promise<boolean> {
	const page = await listWorkItemAttempts(context.db, {
		orgId: input.organizationId,
		workItemId: input.workItemId,
		limit: 100,
	});
	return page.data.some(
		(attempt) =>
			["queued", "running", "waiting", "retrying"].includes(
				attempt.runtimeState,
			) &&
			attempt.executorType === "tedi" &&
			attempt.executorId === input.assigneeTediId &&
			attempt.runId === input.childRunId &&
			attempt.expiresAt !== null &&
			Date.parse(attempt.expiresAt) > Date.parse(input.now),
	);
}

/**
 * Reuse an operator-selected canonical Work Item or eagerly create one and
 * start its fenced attempt
 * for a kernel DIRECT delegation. New items are keyed to the child run id so a
 * double dispatch upserts a single row. Returns the Work Item id (for run-row
 * linkage). Admission and attempt start are mandatory: any failure propagates
 * before a caller can dispatch execution.
 */
export async function createDelegationWorkItem(
	context: BaseContext,
	input: {
		assigneeTediId: string;
		autonomyClass?: string;
		childRunId: string;
		content: string;
		/**
		 * Optional short imperative title. Absent ⇒ derived from `content` by
		 * {@link delegationWorkItemTitle}; the raw prompt is never used as-is.
		 */
		title?: string;
		conversationId: string;
		createdAt: string;
		executionRequirement: ExecutionRequirement;
		homeRunId: string;
		objectiveId?: string;
		organizationId: string;
		/**
		 * The person or approval tedi who already approved this exact dispatch.
		 * When acceptance rates the Work high risk from its wording, their
		 * decision is recorded as its risk approval, so admission does not refuse
		 * a delegation that was already approved.
		 */
		riskApprovedBy?: { type: "user" | "tedi"; id: string };
		workItemId?: string;
	},
): Promise<string> {
	const agentSession = `kernel:${input.childRunId}`;
	const recordRiskApproval = async (item: WorkItem) => {
		// Without a person or approval tedi, only the organization's auto mode
		// may start high-risk Work; it records nothing when it is off.
		if (!input.riskApprovedBy) {
			await recordAutoModeRiskApproval(context.db, item, input.createdAt);
			return;
		}
		await recordGivenWorkRiskApproval(context.db, {
			item,
			approverType: input.riskApprovedBy.type,
			approverId: input.riskApprovedBy.id,
			source: "kernelRuntime.directDelegation",
			rationale:
				input.riskApprovedBy.type === "user"
					? "Approved in Home when this delegation was sent or approved."
					: "The approval tedi approved this Home delegation.",
			now: input.createdAt,
		});
	};
	const existing = input.workItemId
		? await getWorkItemById(context.db, input.workItemId)
		: await getWorkItemBySourceIntentId(context.db, {
				orgId: input.organizationId,
				sourceIntentId: input.childRunId,
			});
	if (existing) {
		if (
			existing.orgId !== input.organizationId ||
			(existing.accountableOwnerType === "tedi" &&
				existing.accountableOwnerId !== input.assigneeTediId)
		) {
			throw createError(
				ErrorCodes.CONFLICT,
				`Work Item ${existing.id} is unavailable for this delegation`,
			);
		}
		// A held Home delegation item an agent approver admitted is Home's own
		// wrapper, not an operator-selected canonical item: it settles and
		// cancels with the delegation like a freshly minted one.
		const homeDelegationReview =
			nonNullRecord(existing.metadata)?.source ===
				HOME_DELEGATION_REVIEW_SOURCE &&
			nonNullRecord(existing.metadata)?.homeRunId === input.homeRunId;
		// A re-dispatch of the SAME child run (an approval whose request was
		// canceled after it admitted the Attempt but before delivery, then
		// approved again) already owns its Attempt. Re-admitting it would be
		// refused as `already_running` and strand the card until the lease
		// lapses; the retained Attempt is the authority the runtime binds to.
		if (
			await hasOwnActiveAttempt(context, {
				assigneeTediId: input.assigneeTediId,
				childRunId: input.childRunId,
				now: input.createdAt,
				organizationId: input.organizationId,
				workItemId: existing.id,
			})
		)
			return existing.id;
		// Only Home's own held item takes the carried approval; an operator-
		// selected Work Item keeps the approvals it already needs.
		if (homeDelegationReview) await recordRiskApproval(existing);
		const admission = await admitWorkAttempt(context.db, {
			workItem: existing,
			executor: { type: "tedi", id: input.assigneeTediId },
			leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
			now: input.createdAt,
		});
		await startWorkItemAttempt(context, {
			workItemId: existing.id,
			orgId: input.organizationId,
			admissionId: admission.id,
			admission,
			executor: { type: "tedi", id: input.assigneeTediId },
			runId: input.childRunId,
			startedAt: input.createdAt,
			expiresAt: admission.expiresAt,
			metadata: {
				agentSession,
				source: "kernelRuntime.directDelegation",
				homeRunId: input.homeRunId,
				childRunId: input.childRunId,
				canonicalWorkItemReuse: !homeDelegationReview,
				...(input.autonomyClass ? { autonomyClass: input.autonomyClass } : {}),
			},
		});
		return existing.id;
	}
	if (input.workItemId) {
		throw createError(
			ErrorCodes.CONFLICT,
			`Work Item ${input.workItemId} is unavailable for this delegation`,
		);
	}
	const projectId = await homeRequestProjectId(context, {
		organizationId: input.organizationId,
		objectiveId: input.objectiveId,
		tediId: input.assigneeTediId,
	});
	const workItem = await createWorkItem(context.db, {
		id: crypto.randomUUID(),
		orgId: input.organizationId,
		title: delegationWorkItemTitle(input.content, input.title),
		description: input.content.trim() || undefined,
		workKind: "operations",
		priority: "normal",
		projectId: projectId ?? undefined,
		accountableOwnerType: "tedi",
		accountableOwnerId: input.assigneeTediId,
		stewardType: "system",
		stewardId: "home",
		// The delegated tedi runs it; without an executor, acceptance would put
		// it on the default local lane.
		executorType: "tedi",
		executorId: input.assigneeTediId,
		...workItemPurposeFor({
			objectiveId: input.objectiveId,
			workClass: "maintenance",
			now: new Date(input.createdAt),
		}),
		sourceSessionKey: input.conversationId,
		sourceIntentId: input.childRunId,
		provenance: {
			source: "kernelRuntime.directDelegation",
			homeRunId: input.homeRunId,
			childRunId: input.childRunId,
		},
		metadata: {
			agentSession,
			delegatedTediId: input.assigneeTediId,
			homeRunId: input.homeRunId,
			childRunId: input.childRunId,
			source: "kernelRuntime.directDelegation",
			...(projectId ? {} : NEEDS_PROJECT_METADATA),
			purposeContext: input.objectiveId
				? "objective"
				: HOME_DELEGATION_PURPOSE_CONTEXT,
			executionRequirement: input.executionRequirement,
			requiredProofKind: requiredProofKindForExecution(
				input.executionRequirement,
			),
		},
		createdAt: input.createdAt,
	});
	if (!projectId)
		await addWorkItemCommentIfAbsent(context.db, {
			id: `${workItem.id}:needs-project`,
			workItemId: workItem.id,
			orgId: input.organizationId,
			authorType: "system",
			authorId: "home",
			body: NEEDS_PROJECT_NOTE,
			metadata: NEEDS_PROJECT_METADATA,
			createdAt: input.createdAt,
		});
	const acceptedWorkItem = await acceptWorkItem(context.db, {
		orgId: input.organizationId,
		workItemId: workItem.id,
		acceptanceContract: {
			version: 1,
			doneLooksLike:
				"The delegated tedi completed the requested work and settled its Attempt with the result.",
		},
		actor: { type: "system", id: "home" },
		acceptedAt: input.createdAt,
		// Work with no project lands in the Inbox area.
		applyHumanAcceptanceDefaults: true,
	});
	await recordRiskApproval(acceptedWorkItem);
	try {
		const admission = await admitWorkAttempt(context.db, {
			workItem: acceptedWorkItem,
			executor: { type: "tedi", id: input.assigneeTediId },
			leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
			now: input.createdAt,
		});
		await startWorkItemAttempt(context, {
			workItemId: workItem.id,
			orgId: input.organizationId,
			admissionId: admission.id,
			admission,
			executor: { type: "tedi", id: input.assigneeTediId },
			runId: input.childRunId,
			startedAt: input.createdAt,
			expiresAt: admission.expiresAt,
			metadata: {
				agentSession,
				source: "kernelRuntime.directDelegation",
				homeRunId: input.homeRunId,
				childRunId: input.childRunId,
				...(input.autonomyClass ? { autonomyClass: input.autonomyClass } : {}),
			},
		});
	} catch (error) {
		// No run exists for a refused delegation, so its fresh task would sit
		// accepted with nothing to start it.
		await cancelWorkItem(context.db, {
			orgId: input.organizationId,
			workItemId: workItem.id,
			actor: { type: "system", id: "home" },
			reason: `Home could not start this delegation: ${errorMessage(error)}`,
			cancelledAt: input.createdAt,
		}).catch((cancelError: unknown) => {
			console.warn("[kernelRuntime] refused delegation task release failed", {
				workItemId: workItem.id,
				error: errorMessage(cancelError),
			});
		});
		throw delegationAdmissionError(error, acceptedWorkItem.riskLevel);
	}
	return workItem.id;
}

/**
 * Name a refused delegation plainly. An approval Home could not carry for a
 * sensitive-sounding request is the usual cause: only a person who picks the
 * tedi themselves vouches for its wording.
 */
function delegationAdmissionError(
	error: unknown,
	riskLevel: WorkItem["riskLevel"],
): unknown {
	if (!(error instanceof ORPCError) || error.code !== "CONFLICT") return error;
	const reason = error.message.replace(/\.$/, "");
	const riskHint =
		reason === `Approval risk:${riskLevel} is missing`
			? ` Its wording rates the Work ${riskLevel} risk, which needs a person's approval when an agent sends the request. Send it from Home as a person, or reword it.`
			: "";
	return baseErrorConstructors.CONFLICT({
		message: `Home did not start this delegation: ${reason}.${riskHint}`,
		data: error.data,
		cause: error,
	});
}
