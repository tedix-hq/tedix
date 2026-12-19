import { requireOrgId } from "../../org-scope";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import { type KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
import { listTediRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/tedi-reads";
import { addWorkItemRelation } from "@tedix/db/queries/work-items/relations";
import {
	childRunStatusKey,
	errorMessage,
	isTerminalHomeRunStatus,
} from "../kernel/runtime-shared";
import { delegationVerifyCommand } from "../kernel/delegation-verification";
import { summarizeChildRuntimeEvents } from "../kernel/child-run-events";

export /**
 * Materialize a Home plan's inferred cross-owner dependency edges into canonical
 * `work_item_relations` rows at approval time — the moment the plan's owners first
 * have Work Items. Each plan edge is BLOCKER → DEPENDENT (`fromOwnerTediId`
 * finishes before `toOwnerTediId` starts); we map it 1:1 (no flip) to a
 * `relationType:"blocks"` row with `fromWorkItemId` = the blocker's Work Item and
 * `toWorkItemId` = the dependent's — the EXACT direction the dispatch-time gate
 * (`queryWorkItemBlockers`) reads. `ownerToWorkItemId` is built by the approval
 * pre-pass (owner tedi id → just-created Work Item id); an edge whose endpoint was
 * not approved this turn (partial approval) or that is a self-edge is skipped.
 *
 * `addWorkItemRelation` is idempotent (onConflictDoUpdate on the unique
 * from/to/type index), so a re-approval never duplicates a relation. Fail-soft:
 * a per-edge or outer failure NEVER throws — it must not break the approval /
 * dispatch path (mirrors surfaceUnblockedDependents).
 */
async function createHomePlanDependencyRelations(
	context: BaseContext,
	input: {
		plan: HomePlan;
		ownerToWorkItemId: Map<string, string>;
		organizationId: string;
		homePlanId: string;
		createdAt: string;
	},
): Promise<void> {
	try {
		for (const edge of input.plan.dependencies) {
			const fromWorkItemId = input.ownerToWorkItemId.get(edge.fromOwnerTediId);
			const toWorkItemId = input.ownerToWorkItemId.get(edge.toOwnerTediId);
			// Partial approval: one (or both) owners has no Work Item this turn — skip.
			if (!fromWorkItemId || !toWorkItemId) continue;
			// Defensive: never write a self-blocking row (the planner already drops
			// self-edges, but two owners could in principle collapse to one item).
			if (fromWorkItemId === toWorkItemId) continue;
			try {
				await addWorkItemRelation(context.db, {
					id: crypto.randomUUID(),
					orgId: input.organizationId,
					fromWorkItemId,
					toWorkItemId,
					relationType: "blocks",
					metadata: {
						reason: edge.reason,
						source: "kernelRuntime.plan.inferredDependency",
						homePlanId: input.homePlanId,
					},
					createdAt: input.createdAt,
				});
			} catch (error) {
				console.warn(
					"[kernelRuntime] createHomePlanDependencyRelations edge insert failed (fail-soft)",
					{
						fromWorkItemId,
						toWorkItemId,
						error: errorMessage(error),
					},
				);
			}
		}
	} catch (error) {
		console.warn(
			"[kernelRuntime] createHomePlanDependencyRelations failed (fail-soft)",
			{
				homePlanId: input.homePlanId,
				error: errorMessage(error),
			},
		);
	}
}

/**
 * Live child-run summaries for the MESSAGE surface, keyed by
 * `childRunStatusKey(delegatedTediId, childRunId)`.
 *
 * `homeRunsById` (the already-classified run surface for the same conversation)
 * is what makes this read agree with `readChildRunStatusesForRunRows`: a
 * TERMINAL parent Home run is skipped, exactly as that function skips terminal
 * rows. A parent the operator canceled is a settled turn — re-reading the child
 * it dispatched can only produce a later, contradicting status (the child runs
 * on and finishes), and it costs one child-ledger query per delegated turn in
 * the history page. The persisted `metadata.childRunStatus` on the run record is
 * authoritative for those rows.
 */
export async function readChildRunStatuses(
	context: BaseContext,
	rows: KernelRuntimeEvent[],
	homeRunsById: Map<string, HomeRun>,
): Promise<Map<string, Record<string, unknown>>> {
	const refs = new Map<
		string,
		{
			runId: string;
			tediId: string;
			verifyCommand: string | null;
		}
	>();
	for (const row of rows) {
		if (!row.delegatedTediId || !row.childRunId) continue;
		const homeRun = row.runId ? homeRunsById.get(row.runId) : undefined;
		if (homeRun && isTerminalHomeRunStatus(homeRun.status)) continue;
		refs.set(childRunStatusKey(row.delegatedTediId, row.childRunId), {
			runId: row.childRunId,
			tediId: row.delegatedTediId,
			verifyCommand: delegationVerifyCommand(homeRun?.metadata),
		});
	}
	const statuses = new Map<string, Record<string, unknown>>();
	await Promise.all(
		[...refs.entries()].map(async ([key, ref]) => {
			try {
				const childRows = await listTediRuntimeEvents(context.db, {
					organizationId: requireOrgId(context),
					tediId: ref.tediId,
					runId: ref.runId,
					order: "desc",
					limit: 25,
				});
				const status = summarizeChildRuntimeEvents(childRows, {
					verifyCommand: ref.verifyCommand,
				});
				if (status) statuses.set(key, status);
			} catch (error) {
				console.warn("[kernelRuntime] child run status read failed", {
					exception: safeExceptionTopology(error),
					runId: ref.runId,
					tediId: ref.tediId,
				});
			}
		}),
	);
	return statuses;
}

const LIVE_CHILD_RUN_STATUSES = new Set([
	"queued",
	"running",
	"streaming",
	"requires_approval",
]);

/** A non-terminal child read counts only with activity after its wake was queued. */
export function childRunProvenLive(
	observed: Record<string, unknown> | undefined,
	wakeQueuedAt: string | undefined,
): boolean {
	if (
		!observed ||
		!LIVE_CHILD_RUN_STATUSES.has(String(observed.childRunStatus))
	)
		return false;
	const latestMs =
		typeof observed.childRunLatestEventAt === "string"
			? Date.parse(observed.childRunLatestEventAt)
			: Number.NaN;
	const queuedMs = wakeQueuedAt ? Date.parse(wakeQueuedAt) : Number.NaN;
	return (
		Number.isFinite(latestMs) &&
		Number.isFinite(queuedMs) &&
		latestMs > queuedMs
	);
}
