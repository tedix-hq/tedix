import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import {
	addWorkItemCommentIfAbsent,
	getOldestWorkItemCommentBySource,
} from "@tedix/db/queries/work-items/comments";
import {
	findWorkItemsBlockedBy,
	queryWorkItemBlockers,
} from "@tedix/db/queries/work-items/relations";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type { BaseContext } from "../../orpc";
import { homePlanAssignmentDispatchContent } from "./plan-dispatch";
import {
	errorMessage,
	isTerminalBlockerStatus,
	nonNullRecord,
} from "./runtime-shared";
import { optionalString } from "@tedix/worker-kit/text";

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

type UnblockedAutoDispatchOutcome =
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
		const assignmentId = optionalString(deferralMeta?.assignmentId);
		const homeRunId = optionalString(deferralMeta?.homeRunId);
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
			const preview = optionalString(blockerMeta?.childRunPreview);
			if (blocker) {
				blockerNote = [
					`Completed dependency: "${blocker.title}" (Work Item ${blocker.id}, disposition ${blocker.disposition}).`,
					...(preview ? ["Its latest result evidence:", preview] : []),
				].join("\n");
			}
		} catch {
			// Fail-soft: dispatch proceeds with the pointer-only note.
		}
		const sourceRequest = optionalString(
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
