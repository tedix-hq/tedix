import type { BaseContext } from "../../orpc";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { reconcileHomeRunRowsFromChildStatus } from "../kernel/run-store-reconciliation";
import { normalizeHomeRunRecord } from "../kernel/run-store-normalization";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import { listKernelRuntimeRuns } from "@tedix/db/queries/kernel-run-reads";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import {
	childRunStatusKey,
	errorMessage,
	isTerminalHomeRunStatus,
} from "../kernel/runtime-shared";
import { homeRuntimeEventId } from "@tedix/api-contract/utils/runtime-events";
import {
	readChildRunStatusesForRunRows,
	readOptionalHomePlanFromRun,
} from "../kernel/home-plan";
import { childRunProvenLive } from "./home-plan-relations";

/**
 * Reconcile a set of kernel home-run rows whose CHILD run IDs are known (the
 * IDs stored in `metadata.kernelInboxRunIds` on a wake turn, which are the
 * child-run IDs that woke the alarm). Finds the PARENT rows by `childRunId IN
 * (childRunIds)`, then runs the standard on-read reconciler against current
 * child-run event evidence so their status/progress/preview reflect the
 * completed delegations.
 *
 * Called by the inbox-wake turn body in `turn-work.ts` when
 * `runtimeMetadata.source === "kernel.inboxWakeAlarm"`. Fail-soft: errors are
 * logged and an empty result is returned so the wake turn still settles
 * cleanly; every requested child is then held so its wake row stays pending.
 */
export type InboxWakeReconcileResult = {
	runs: Array<HomeRun>;
	/**
	 * Direct child runs whose deterministic parent `message.completed` event owns
	 * delivery after reconciliation. That event is idempotently written/repaired;
	 * an inbox wake must not publish the same child result under its own run id.
	 */
	canonicalDirectCompletionChildRunIds: ReadonlySet<string>;
	freshlySettledBranches: Array<{
		childRunId: string;
		delegatedTediId: string;
		parentRunId: string;
		required: boolean;
		status: "completed" | "failed" | "canceled";
	}>;
	synthesisBranches: Array<{
		childRunId: string;
		delegatedTediId: string;
		parentRunId: string;
		required: boolean;
		status: "completed" | "failed" | "canceled";
	}>;
	/**
	 * The childRunId values for parent rows that were non-terminal BEFORE this
	 * reconcile call and became terminal (completed/failed/canceled) AFTER it.
	 * Rows that were already terminal before the call are excluded — those were
	 * delivered by the parent-waits on-read path and must NOT generate a second
	 * assistant message on the wake.
	 */
	freshlySettledChildRunIds: ReadonlySet<string>;
	/**
	 * Children whose direct parent row is still open after this reconcile while
	 * the child read does not prove the child is still running. Their wake rows
	 * must stay pending so a later wake settles the parent. Also children whose
	 * run ended while its Work Item could not be read.
	 */
	heldChildRunIds: ReadonlySet<string>;
};

export async function reconcileInboxWakeRuns(
	context: BaseContext,
	input: {
		organizationId: string;
		childRunIds: string[];
		/**
		 * Set by the inbox wake: wake-row `queuedAt` per child run. Only a wake
		 * reports held children; the sweep backstop has no wake row to keep.
		 */
		wake?: { queuedAtByChildRunId: Readonly<Record<string, string>> };
	},
): Promise<InboxWakeReconcileResult> {
	const empty: InboxWakeReconcileResult = {
		runs: [],
		canonicalDirectCompletionChildRunIds: new Set(),
		freshlySettledBranches: [],
		synthesisBranches: [],
		freshlySettledChildRunIds: new Set(),
		heldChildRunIds: new Set(),
	};
	if (input.childRunIds.length === 0) return empty;
	try {
		// Direct delegations carry the child reference in a column. Multi-tedi plan
		// branches carry it in metadata.homePlan, so read a bounded set of live org
		// runs and match those references in memory as well. This is the wake-path
		// equivalent of the trace reader's reference convergence; no evidence is
		// copied into the queue row.
		const [directRows, recentPlanCandidates] = await Promise.all([
			listKernelRuntimeRuns(context.db, {
				organizationId: input.organizationId,
				childRunIds: input.childRunIds,
				orderBy: "none",
				limit: input.childRunIds.length,
			}),
			listKernelRuntimeRuns(context.db, {
				organizationId: input.organizationId,
				limit: 200,
			}),
		]);
		const wantedChildIds = new Set(input.childRunIds);
		const planRows = recentPlanCandidates.filter((row) =>
			readOptionalHomePlanFromRun(row)?.assignments.some(
				(assignment) =>
					assignment.childRunId && wantedChildIds.has(assignment.childRunId),
			),
		);
		const rows = [
			...new Map(
				[...directRows, ...planRows].map((row) => [row.id, row]),
			).values(),
		];
		if (rows.length === 0) return empty;
		const prePlanAssignments = new Map<
			string,
			{
				delegatedTediId: string;
				parentRunId: string;
				required: boolean;
				status: string;
			}
		>();
		const existingPlanSynthesisEventIds = new Set<string>();
		await Promise.all(
			planRows.map(async (row) => {
				const eventId = homeRuntimeEventId({
					organizationId: row.organizationId,
					kind: "message.completed",
					conversationId: row.conversationId,
					runId: row.id,
					suffix: "plan-convergence",
				});
				const [existing] = await listKernelRuntimeEvents(context.db, {
					id: eventId,
					organizationId: row.organizationId,
					limit: 1,
				});
				if (existing) existingPlanSynthesisEventIds.add(eventId);
			}),
		);
		for (const row of rows) {
			for (const assignment of readOptionalHomePlanFromRun(row)?.assignments ??
				[]) {
				if (
					!assignment.childRunId ||
					!wantedChildIds.has(assignment.childRunId)
				)
					continue;
				prePlanAssignments.set(assignment.childRunId, {
					delegatedTediId: assignment.ownerTediId,
					parentRunId: row.id,
					required: assignment.required,
					status: assignment.status,
				});
			}
		}

		// Record which parent rows were already terminal BEFORE reconcile so the
		// wake intercept can detect "already delivered by the parent-waits path".
		const preReconcileTerminalChildRunIds = new Set<string>(
			rows
				.filter(
					(r) =>
						r.childRunId !== null &&
						isTerminalHomeRunStatus(r.status as TediRunStatus),
				)
				.map((r) => r.childRunId as string),
		);
		const { childRunStatuses, unavailableChildRunKeys } =
			await readChildRunStatusesForRunRows(context, rows, {
				includeTerminalSteering: true,
			});
		const unreadWorkItemChildRunIds = new Set<string>();
		const reconciledRows = await reconcileHomeRunRowsFromChildStatus(context, {
			unreadWorkItemChildRunIds,
			repairTerminal: true,
			unavailableChildRunKeys,
			childRunStatuses,
			rows,
		});
		// Direct-delegation reconciliation owns the deterministic completion event
		// on the PARENT run (and repairs a missing event on completion wakes). Mark every
		// terminal direct child as canonically owned here, regardless of whether it
		// became terminal before or during this wake. The synthetic wake run must
		// never relay that same child result under a fresh run id; client-side
		// message/run-id dedup cannot recognize those as the same delivery.
		const canonicalDirectCompletionChildRunIds = new Set<string>(
			reconciledRows
				.filter(
					(row) =>
						row.childRunId &&
						row.delegatedTediId &&
						isTerminalHomeRunStatus(row.status as TediRunStatus),
				)
				.map((row) => row.childRunId as string),
		);
		const runs = reconciledRows.map((row) =>
			normalizeHomeRunRecord(row, childRunStatuses),
		);
		const freshlySettledBranches: InboxWakeReconcileResult["freshlySettledBranches"] =
			[];
		const synthesisBranches: InboxWakeReconcileResult["synthesisBranches"] = [];
		for (const row of reconciledRows) {
			const reconciledPlan = readOptionalHomePlanFromRun(row);
			for (const assignment of reconciledPlan?.assignments ?? []) {
				if (
					!assignment.childRunId ||
					!wantedChildIds.has(assignment.childRunId)
				)
					continue;
				const previous = prePlanAssignments.get(assignment.childRunId);
				if (
					previous &&
					!["completed", "failed", "canceled"].includes(previous.status) &&
					(assignment.status === "completed" ||
						assignment.status === "failed" ||
						assignment.status === "canceled")
				) {
					freshlySettledBranches.push({
						childRunId: assignment.childRunId,
						delegatedTediId: assignment.ownerTediId,
						parentRunId: row.id,
						required: assignment.required,
						status: assignment.status,
					});
				}
			}
			const synthesisEventId = homeRuntimeEventId({
				organizationId: row.organizationId,
				kind: "message.completed",
				conversationId: row.conversationId,
				runId: row.id,
				suffix: "plan-convergence",
			});
			if (
				reconciledPlan &&
				["completed", "failed", "canceled"].includes(reconciledPlan.status) &&
				!existingPlanSynthesisEventIds.has(synthesisEventId)
			) {
				for (const assignment of reconciledPlan.assignments) {
					if (
						assignment.childRunId &&
						(assignment.status === "completed" ||
							assignment.status === "failed" ||
							assignment.status === "canceled")
					) {
						synthesisBranches.push({
							childRunId: assignment.childRunId,
							delegatedTediId: assignment.ownerTediId,
							parentRunId: row.id,
							required: assignment.required,
							status: assignment.status,
						});
					}
				}
			}
		}

		// A childRunId is "freshly settled" when the parent row was non-terminal
		// before reconcile AND is now terminal.
		const freshlySettledChildRunIds = new Set<string>([
			...freshlySettledBranches.map((branch) => branch.childRunId),
			...runs
				.filter(
					(r) =>
						r.childRunId !== null &&
						isTerminalHomeRunStatus(r.status) &&
						!preReconcileTerminalChildRunIds.has(r.childRunId as string),
				)
				.map((r) => r.childRunId as string),
		]);
		// A completion wake whose direct parent is still open did not deliver.
		// The reconcile can leave it open silently: the child ledger read was
		// stale or unavailable, or another writer won the parent's status CAS.
		const heldChildRunIds = new Set<string>(
			input.wake ? unreadWorkItemChildRunIds : [],
		);
		for (const row of input.wake ? reconciledRows : []) {
			if (
				!row.delegatedTediId ||
				!row.childRunId ||
				!wantedChildIds.has(row.childRunId) ||
				readOptionalHomePlanFromRun(row) ||
				isTerminalHomeRunStatus(row.status as TediRunStatus)
			)
				continue;
			const childKey = childRunStatusKey(row.delegatedTediId, row.childRunId);
			const observed = childRunStatuses.get(childKey);
			if (
				childRunProvenLive(
					observed,
					input.wake?.queuedAtByChildRunId[row.childRunId],
				)
			)
				continue;
			heldChildRunIds.add(row.childRunId);
			console.warn("[inboxWake] direct parent still open after wake", {
				parentRunId: row.id,
				parentStatus: row.status,
				childRunId: row.childRunId,
				childRunStatus: observed?.childRunStatus ?? null,
				childRunLatestEventAt: observed?.childRunLatestEventAt ?? null,
				childReadUnavailable: unavailableChildRunKeys.has(childKey),
			});
		}
		return {
			runs,
			canonicalDirectCompletionChildRunIds,
			freshlySettledBranches,
			freshlySettledChildRunIds,
			heldChildRunIds,
			synthesisBranches,
		};
	} catch (error) {
		console.warn("[inboxWake] reconcileInboxWakeRuns failed", {
			error: errorMessage(error),
			organizationId: input.organizationId,
			childRunIds: input.childRunIds,
		});
		return input.wake
			? { ...empty, heldChildRunIds: new Set(input.childRunIds) }
			: empty;
	}
}
