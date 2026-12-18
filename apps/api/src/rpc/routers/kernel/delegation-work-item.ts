/** Creates and claims delegation Work Items and surfaces unblocked dependents. */
import { ORPCError } from "@orpc/server";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { HOME_DELEGATION_PURPOSE_CONTEXT } from "@tedix/api-contract/schemas/work-purpose-context";
import type { ExecutionRequirement } from "@tedix/api-contract/schemas/execution-evidence";
import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import { type KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import {
	addWorkItemCommentIfAbsent,
	getOldestWorkItemCommentBySource,
} from "@tedix/db/queries/work-items/comments";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import { cancelWorkItem } from "@tedix/db/queries/work-items/work-item-cancel";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import {
	getWorkItemById,
	getWorkItemBySourceIntentId,
	listWorkItems,
} from "@tedix/db/queries/work-items/work-item-reads";
import { recordGivenWorkRiskApproval } from "@tedix/db/queries/work-items/risk-approvals";
import { workItemPurposeFor } from "@tedix/db/queries/work-items/purpose";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { findRequestContextProjectId } from "@tedix/db/queries/projects";
import {
	findWorkItemsBlockedBy,
	queryWorkItemBlockers,
} from "@tedix/db/queries/work-items/relations";
import { requestFilingSettings } from "../../../services/request-filing-settings";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { HOME_DELEGATION_REVIEW_SOURCE } from "./delegation-approver";
import { homePlanAssignmentDispatchContent } from "./plan-dispatch";
import {
	errorMessage,
	isTerminalBlockerStatus,
	nonNullRecord,
	stringFromPayload,
} from "./runtime-shared";
import {
	admitWorkAttempt,
	startWorkItemAttempt,
	WORK_ATTEMPT_LEASE_TTL_MS,
} from "../work-items/attempt-admission";
import type { DelegationRequiredProofKind } from "./delegation-proof";

/**
 * Budget for the dispatch handoff itself — the apps/api → child-DO accept-and-
 * queue leg, not the child's turn. Sized to the async inject cap (12s, see
 * packages/provisioning `injectAgentMessage`) plus the <=3s `starting` probe
 * and bounded service-binding/DO cold-start overhead. A 15s budget left no
 * transport margin and false-failed a live dispatch after the child had
 * already claimed its Work Item.
 * This is a request-lifetime clock and must NOT be reused as a staleness window.
 */
export const KERNEL_DELEGATE_ENQUEUE_BUDGET_MS = 20_000;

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
 * The project a Home request already points at: its objective's project, the
 * project the delegated tedi leads, the requesting person's default project,
 * or the organization's only project. Null when the request names none; Home
 * then still starts the delegation and marks the task with
 * {@link NEEDS_PROJECT_METADATA} so a person can sort it later.
 */
export async function homeRequestProjectId(
	context: BaseContext,
	input: {
		organizationId: string;
		objectiveId?: string | null;
		tediId: string;
	},
): Promise<string | null> {
	const userId = context.userId ?? context.gatewayEndUserId;
	return findRequestContextProjectId(context.db, {
		orgId: input.organizationId,
		objectiveId: input.objectiveId,
		leadTediId: input.tediId,
		defaultProjectId: userId
			? (
					await requestFilingSettings(context.db, {
						organizationId: input.organizationId,
						userId,
					})
				).intakeProjectId
			: null,
	});
}

/**
 * The active person who sent or approved this Home request, with their role.
 * Absent for tedis, API keys and internal callers that name no person.
 */
export async function homeRequestingPerson(
	context: BaseContext,
	organizationId: string,
): Promise<{ type: "user"; id: string; role: string | null } | undefined> {
	if (
		context.tediId ||
		(context.authType !== "user" && context.authType !== "service-binding")
	)
		return undefined;
	const subject = context.descopeUserId ?? context.user?.sub;
	if (!subject) return undefined;
	const member = await getMemberByUserId(context.db, organizationId, subject);
	return member?.status === "active" && member.kind === "human" && member.userId
		? { type: "user", id: member.userId, role: member.role ?? null }
		: undefined;
}

/** Marks a Home task that started without a project, so it can be sorted later. */
export const NEEDS_PROJECT_METADATA = { needsProject: true } as const;

/** The note Home leaves on a task it started without a project. */
export const NEEDS_PROJECT_NOTE =
	"Home started this without a project because the request pointed at none. Move it to a project to sort it.";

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
		if (!input.riskApprovedBy) return;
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
		allowMissingProject: !projectId,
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

/** Hard cap for a derived Work Item title (first clause, no trailing punctuation). */
export const DELEGATION_WORK_ITEM_TITLE_MAX = 60;

/**
 * Derive a short imperative Work Item title from an operator prompt. A raw
 * prompt is never used as a title: it is often a paragraph, carries
 * formatting instructions ("as a markdown table…"), and reads as noise on the
 * board. Rules, in order:
 *  1. An explicit `title` wins (trimmed, capped).
 *  2. Otherwise the FIRST CLAUSE of the prompt — up to the first sentence
 *     terminator, semicolon, colon, em dash, or newline — with leading
 *     courtesy ("please", "can you", "could you", "por favor", "puedes")
 *     stripped and the first letter capitalized.
 *  3. Capped at {@link DELEGATION_WORK_ITEM_TITLE_MAX} chars on a word
 *     boundary, with any trailing punctuation removed.
 *  4. Empty input ⇒ "Home delegation".
 */
export function delegationWorkItemTitle(
	content: string,
	explicitTitle?: string,
): string {
	const explicit = explicitTitle?.trim().replace(/\s+/g, " ");
	if (explicit) return capTitle(explicit);
	// A context reference carries its own colons, so clause-splitting below would
	// stop inside the token and title the item `[[tedix-context`. Four items on
	// the board were created that way, with the real instruction left in the body
	// and the widget hiding them from customers rather than the title being
	// right. Drop the references before deriving anything from the text.
	const flat = content
		.replace(/\[\[[^\]]*\]\]/g, " ")
		.replace(/\[\[[^\n]*/g, " ")
		.trim()
		.replace(/\s+/g, " ");
	if (!flat) return "Home delegation";
	// A period ends a sentence only before a space or the end, so a quoted tool
	// such as billing.get_agent_usage stays whole: cut at its dot, the title
	// read "Verify billing" and acceptance rated the read ask high risk.
	const clause = flat.split(/[!?;:\n]|\.(?=\s|$)|\s[—–-]\s/)[0]?.trim() ?? flat;
	const stripped = clause
		.replace(
			/^(?:(?:hi|hello|hey|hola)[,!\s]+)?(?:please|por favor)[,\s]+/i,
			"",
		)
		.replace(
			/^(?:can|could|would|will)\s+you\s+(?:please\s+)?|^(?:puedes|podr[ií]as|me\s+puedes)\s+/i,
			"",
		)
		.trim();
	const base = stripped || clause || flat;
	return capTitle(base.charAt(0).toUpperCase() + base.slice(1));
}

function capTitle(value: string): string {
	let out = value;
	if (out.length > DELEGATION_WORK_ITEM_TITLE_MAX) {
		out = out.slice(0, DELEGATION_WORK_ITEM_TITLE_MAX);
		const lastSpace = out.lastIndexOf(" ");
		if (lastSpace > DELEGATION_WORK_ITEM_TITLE_MAX / 2)
			out = out.slice(0, lastSpace);
	}
	out = out.replace(/[\s.,;:!?…\-—–]+$/u, "").trim();
	return out || "Home delegation";
}

/**
 * Resolve the Work Item id tracking a direct-delegation run row: the linkage
 * stamped on the run metadata (fast path), else a fallback lookup by
 * sourceIntentId=childRunId. Fail-soft: any error → null.
 */
export async function resolveDelegationWorkItemId(
	context: BaseContext,
	row: KernelRuntimeRun,
): Promise<string | null> {
	const stamped =
		stringFromPayload(nonNullRecord(row.metadata)?.workItemId) ??
		stringFromPayload(nonNullRecord(row.runtimeMetadata)?.workItemId);
	if (stamped) return stamped;
	if (!row.childRunId) return null;
	try {
		const match = (
			await listWorkItems(context.db, {
				orgId: row.organizationId,
				limit: 500,
			})
		).find((item) => item.sourceIntentId === row.childRunId);
		return match?.id ?? null;
	} catch (error) {
		console.warn("[kernelRuntime] resolveDelegationWorkItemId failed", {
			runId: row.id,
			childRunId: row.childRunId,
			error: errorMessage(error),
		});
		return null;
	}
}

/**
 * Narrow child-enqueue port for the unblock watcher's auto-dispatch. Injected by
 * the caller (run-store wires the cognitive-runtime enqueue client) because this
 * module must stay import-cycle-free of kernel-runtime.ts and
 * cognitive-runtime.ts. The enqueue MUST be idempotency-keyed on
 * `childClientRequestId` so a double-fired reconcile never double-spawns.
 */
export type KernelChildEnqueue = (input: {
	childClientRequestId: string;
	content: string;
	delegateToTediId: string;
	metadata: Record<string, unknown>;
}) => Promise<{
	childRunId: string | null;
	childConversationId?: string | null;
	error?: string | null;
	status?: string | null;
}>;

export type UnblockedAutoDispatchOutcome =
	| { dispatched: true; assignmentId: string; childRunId: string | null }
	| {
			dispatched: false;
			reason:
				| "no-deferral"
				| "not-eligible"
				| "already-latched"
				| "dispatch-error";
			error?: string;
	  };

/**
 * Auto-dispatch a Home-plan assignment whose dispatch was DEFERRED by the
 * cross-tedi blocker gate (created + operator-approved with dispatch requested,
 * but no child run minted because a sibling blocker was non-terminal) now that
 * its blockers are all terminal. The operator gate is preserved: approval
 * already happened at plan-approval time; only the dispatch was parked — this
 * is the missing executor of that parked dispatch, closing the cross-assignment
 * deadlock (live repro: Home run 234803c5, a "waiting for CFO" assignment that
 * outlived its completed blocker forever).
 *
 * Idempotency, layered:
 *   1. a deterministic `{dependentId}:autodispatch` comment latch (D1 single-
 *      statement insert; the reconcile that loses the insert skips),
 *   2. eligibility re-check on the plan row (status "approved", no childRunId),
 *   3. the enqueue's own `{homeRunId}:plan:unblocked:{assignmentId}` idempotency
 *      key, deduplicated by the cognitive runtime.
 * Fail-soft: never throws; a failed dispatch leaves the latch consumed and the
 * error surfaced on the dependency_unblocked comment so the operator can still
 * re-approve manually (the pre-existing fallback path).
 */
export async function autoDispatchDeferredAssignment(
	context: BaseContext,
	input: {
		blockerWorkItemId: string;
		createdAt: string;
		dependentWorkItemId: string;
		enqueue: KernelChildEnqueue;
		organizationId: string;
	},
): Promise<UnblockedAutoDispatchOutcome> {
	try {
		const deferral = await getOldestWorkItemCommentBySource(context.db, {
			orgId: input.organizationId,
			workItemId: input.dependentWorkItemId,
			source: "kernelRuntime.approvePlanAssignments",
		});
		const deferralMeta = nonNullRecord(deferral?.metadata);
		const assignmentId = stringFromPayload(deferralMeta?.assignmentId);
		const homeRunId = stringFromPayload(deferralMeta?.homeRunId);
		if (!assignmentId || !homeRunId)
			return { dispatched: false, reason: "no-deferral" };

		const run = await getKernelRuntimeRun(context.db, {
			id: homeRunId,
			organizationId: input.organizationId,
		});
		const runMetadata = nonNullRecord(run?.metadata);
		const plan = nonNullRecord(runMetadata?.homePlan) as HomePlan | null;
		const assignment = plan?.assignments?.find((a) => a.id === assignmentId);
		if (
			!run ||
			!plan ||
			!assignment ||
			assignment.status !== "approved" ||
			assignment.childRunId
		) {
			return { dispatched: false, reason: "not-eligible" };
		}

		// Single-statement latch: exactly one reconcile wins the dispatch.
		const latch = await addWorkItemCommentIfAbsent(context.db, {
			id: `${input.dependentWorkItemId}:autodispatch`,
			workItemId: input.dependentWorkItemId,
			orgId: input.organizationId,
			authorType: "system",
			authorId: "home",
			body: `Auto-dispatching deferred assignment ${assignmentId} (approved at plan approval; dispatch was parked on a sibling blocker).`,
			metadata: {
				assignmentId,
				clearedByWorkItemId: input.blockerWorkItemId,
				homeRunId,
				source: "kernelRuntime.autoDispatchDeferredAssignment",
			},
			createdAt: input.createdAt,
		});
		if (!latch.inserted) {
			return { dispatched: false, reason: "already-latched" };
		}

		// Inject the blocker's terminal output so the dependent actually receives
		// the sibling result its objective references (the deadlock's root cause:
		// assignments fire into isolated contexts with no data channel).
		let blockerNote = `Blocker Work Item ${input.blockerWorkItemId} is terminal; see its Work Item comments for the full result.`;
		try {
			const blocker = await getWorkItemById(
				context.db,
				input.blockerWorkItemId,
			);
			const blockerMeta = nonNullRecord(blocker?.metadata);
			const preview = stringFromPayload(blockerMeta?.childRunPreview);
			if (blocker) {
				blockerNote = [
					`Completed dependency: "${blocker.title}" (Work Item ${blocker.id}, disposition ${blocker.disposition}).`,
					...(preview ? ["Its latest result evidence:", preview] : []),
				].join("\n");
			}
		} catch {
			// Fail-soft: dispatch proceeds with the pointer-only note.
		}
		const sourceRequest = stringFromPayload(
			nonNullRecord(runMetadata?.redriveInput)?.content,
		);
		const content = [
			homePlanAssignmentDispatchContent({
				assignment,
				homeRunId,
				plan,
				sourceRequest,
				workItemId: input.dependentWorkItemId,
			}),
			"",
			"Dependency output (this assignment was dispatched after its blocker finished):",
			blockerNote,
		].join("\n");

		const childClientRequestId = `${homeRunId}:plan:unblocked:${assignmentId}`;
		const result = await input.enqueue({
			childClientRequestId,
			content,
			delegateToTediId: assignment.ownerTediId,
			metadata: {
				homeConversationId: run.conversationId,
				homePlanAssignmentId: assignmentId,
				homePlanId: plan.id,
				homeRunId,
				source: "kernelRuntime.autoDispatchDeferredAssignment",
				workItemId: input.dependentWorkItemId,
			},
		});
		if (result.error && !result.childRunId) {
			return {
				dispatched: false,
				reason: "dispatch-error",
				error: result.error,
			};
		}

		// Reflect the dispatch on the plan's assignment entry so reconciliation
		// tracks the child and the operator card leaves "waiting for ...".
		// Fail-soft: the child run is already the canonical record; a lost
		// metadata update is repaired by the next reconcile's child lookup.
		try {
			const nextPlan: HomePlan = {
				...plan,
				assignments: plan.assignments.map((a) =>
					a.id === assignmentId
						? {
								...a,
								childConversationId: result.childConversationId ?? null,
								childRunId: result.childRunId,
								dispatchedAt: input.createdAt,
								error: null,
								status: "queued",
							}
						: a,
				),
			};
			await updateKernelRuntimeRunForOrg(context.db, {
				id: homeRunId,
				organizationId: input.organizationId,
				patch: {
					metadata: { ...runMetadata, homePlan: nextPlan },
					updatedAt: input.createdAt,
				},
			});
		} catch (error) {
			console.warn(
				"[kernelRuntime] autoDispatchDeferredAssignment plan-metadata update failed (fail-soft)",
				{ assignmentId, homeRunId, error: errorMessage(error) },
			);
		}
		return { dispatched: true, assignmentId, childRunId: result.childRunId };
	} catch (error) {
		return {
			dispatched: false,
			reason: "dispatch-error",
			error: errorMessage(error),
		};
	}
}

/**
 * UNBLOCK WATCHER: after a Work Item reaches a terminal disposition, handle its
 * dependents (the items it `blocks`) that are NOW fully unblocked — i.e. ALL of
 * the dependent's blockers are terminal (done/cancelled per the dispatch gate).
 *
 * When the caller injects a `KernelChildEnqueue` AND the dependent is a
 * plan assignment whose dispatch was deferred by the cross-tedi blocker gate
 * (operator-approved with dispatch requested — no NEW authority is exercised),
 * the parked dispatch is executed via {@link autoDispatchDeferredAssignment}.
 * Everything else stays SURFACE ONLY: a `dependency_unblocked` comment naming
 * the now-ready item; re-dispatch of anything not pre-approved remains
 * operator-gated. Fail-soft (never throws) and idempotent via deterministic
 * comment ids so repeated reconcile polls collapse to one row.
 */
export async function surfaceUnblockedDependents(
	context: BaseContext,
	input: {
		blockerWorkItemId: string;
		organizationId: string;
		createdAt: string;
	},
	deps?: { enqueue?: KernelChildEnqueue },
): Promise<void> {
	try {
		const dependents = await findWorkItemsBlockedBy(
			context.db,
			input.blockerWorkItemId,
			input.organizationId,
		);
		for (const dependent of dependents) {
			// Skip dependents that are themselves already terminal — nothing to start.
			if (isTerminalBlockerStatus(dependent.disposition)) continue;
			let allBlockersTerminal = true;
			try {
				const blockers = await queryWorkItemBlockers(
					context.db,
					dependent.id,
					input.organizationId,
				);
				allBlockersTerminal = blockers.every((b) =>
					isTerminalBlockerStatus(b.disposition),
				);
			} catch (error) {
				console.warn(
					"[kernelRuntime] surfaceUnblockedDependents blocker recheck failed",
					{ dependentId: dependent.id, error: errorMessage(error) },
				);
				// Could not confirm all blockers are terminal — do not surface yet.
				continue;
			}
			if (!allBlockersTerminal) continue;
			let outcome: UnblockedAutoDispatchOutcome | null = null;
			if (deps?.enqueue) {
				outcome = await autoDispatchDeferredAssignment(context, {
					blockerWorkItemId: input.blockerWorkItemId,
					createdAt: input.createdAt,
					dependentWorkItemId: dependent.id,
					enqueue: deps.enqueue,
					organizationId: input.organizationId,
				});
				if (
					outcome.dispatched === false &&
					outcome.reason === "already-latched"
				) {
					// A prior reconcile already owns this dispatch; its comment stands.
					continue;
				}
			}
			const body = outcome?.dispatched
				? `Dependency cleared: "${dependent.title}" was auto-dispatched (child run ${outcome.childRunId ?? "pending"}) — its approval predates the deferral; no re-approval needed.`
				: `Dependency cleared: "${dependent.title}" is now unblocked (all blockers are done or cancelled) and is dispatchable. Re-approve it to dispatch.${outcome && "error" in outcome && outcome.error ? ` (Auto-dispatch failed: ${outcome.error})` : ""}`;
			try {
				await addWorkItemCommentIfAbsent(context.db, {
					id: `${dependent.id}:unblocked:${input.blockerWorkItemId}`,
					workItemId: dependent.id,
					orgId: input.organizationId,
					authorType: "system",
					authorId: "home",
					body,
					metadata: {
						dependentWorkItemId: dependent.id,
						clearedByWorkItemId: input.blockerWorkItemId,
						source: "kernelRuntime.surfaceUnblockedDependents",
						...(outcome?.dispatched
							? {
									autoDispatched: true,
									autoDispatchedChildRunId: outcome.childRunId,
								}
							: {}),
					},
					createdAt: input.createdAt,
				});
			} catch (error) {
				console.warn(
					"[kernelRuntime] surfaceUnblockedDependents comment insert failed",
					{ dependentId: dependent.id, error: errorMessage(error) },
				);
			}
		}
	} catch (error) {
		console.warn(
			"[kernelRuntime] surfaceUnblockedDependents failed (fail-soft)",
			{
				blockerWorkItemId: input.blockerWorkItemId,
				error: errorMessage(error),
			},
		);
	}
}
