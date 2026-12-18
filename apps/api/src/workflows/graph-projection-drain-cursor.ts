import type { WorkflowStep } from "cloudflare:workers";
import type { DbClient } from "@tedix/db/client";
import { countPendingGraphProjectionEvents } from "@tedix/db/queries/graph-projection/backlog";
import {
	releaseGraphProjectionLease,
	renewGraphProjectionLease,
} from "@tedix/db/queries/graph-projection/lease-cursor";
import {
	confirmGraphProjectionReadyWithoutBacklog,
	getGraphProjectionReadState,
	setGraphProjectionReadiness,
} from "@tedix/db/queries/graph-projection/readiness";

type CursorContext = {
	db: DbClient;
	step: WorkflowStep;
	organizationId: string;
	leaseToken: string;
	projectionEpoch: string;
	cursor: number;
};

export async function checkGraphProjectionCatchUp(
	{
		db,
		step,
		organizationId,
		leaseToken,
		projectionEpoch,
		cursor,
	}: CursorContext,
	blockedReason: string | null,
): Promise<{ pending: number; reason?: "baseline_repair_incomplete" } | null> {
	const pending = await step.do(
		`pending-${cursor}`,
		{ retries: { limit: 3, delay: "2 seconds" }, timeout: "30 seconds" },
		async () => {
			return countPendingGraphProjectionEvents(db, organizationId, cursor);
		},
	);
	if (pending > 0) {
		await step.do(
			`mark-backlog-${cursor}`,
			{ retries: { limit: 3, delay: "2 seconds" }, timeout: "30 seconds" },
			async () => {
				await setGraphProjectionReadiness(db, {
					organizationId,
					state: blockedReason ? "degraded" : "catching_up",
					reason: blockedReason ?? "outbox_backlog_remaining",
					projectionEpoch,
					persistedWatermark: cursor,
				});
				await releaseGraphProjectionLease(db, organizationId, leaseToken);
			},
		);
		return { pending };
	}

	const baselineJson = await step.do(
		"read-baseline-state",
		{ retries: { limit: 3, delay: "2 seconds" }, timeout: "30 seconds" },
		async () =>
			JSON.stringify(await getGraphProjectionReadState(db, organizationId)),
	);
	const baseline = JSON.parse(baselineJson) as Awaited<
		ReturnType<typeof getGraphProjectionReadState>
	>;
	const baselineComplete =
		baseline?.repairPhase === "complete" &&
		baseline.repairId !== null &&
		baseline.repairHighWater !== null &&
		cursor >= baseline.repairHighWater;
	if (baselineComplete) return null;

	await step.do(
		"mark-baseline-incomplete",
		{ retries: { limit: 3, delay: "2 seconds" }, timeout: "30 seconds" },
		async () => {
			await setGraphProjectionReadiness(db, {
				organizationId,
				state: "catching_up",
				reason: "baseline_repair_incomplete",
				projectionEpoch,
				persistedWatermark: cursor,
			});
			await releaseGraphProjectionLease(db, organizationId, leaseToken);
		},
	);
	return { pending: 0, reason: "baseline_repair_incomplete" };
}

export async function confirmGraphProjectionCursorReady({
	db,
	step,
	organizationId,
	leaseToken,
	projectionEpoch,
	cursor,
}: CursorContext): Promise<{ ready: boolean; pending: number }> {
	const readyConfirmationJson = await step.do(
		"confirm-ready-with-no-new-backlog",
		{ retries: { limit: 5, delay: "2 seconds" }, timeout: "30 seconds" },
		async () => {
			const renewed = await renewGraphProjectionLease(
				db,
				organizationId,
				leaseToken,
			);
			if (!renewed) throw new Error("graph projection lease was lost");
			const now = new Date().toISOString();
			const ready = await confirmGraphProjectionReadyWithoutBacklog(db, {
				organizationId,
				projectionEpoch,
				persistedWatermark: cursor,
				updatedAt: now,
			});
			const pending = ready
				? 0
				: await countPendingGraphProjectionEvents(db, organizationId, cursor);
			if (!ready) {
				await setGraphProjectionReadiness(db, {
					organizationId,
					state: "catching_up",
					reason: "outbox_backlog_arrived_during_certification",
					projectionEpoch,
					persistedWatermark: cursor,
				});
			}
			await releaseGraphProjectionLease(db, organizationId, leaseToken);
			return JSON.stringify({
				ready,
				pending,
			});
		},
	);
	return JSON.parse(readyConfirmationJson) as {
		ready: boolean;
		pending: number;
	};
}
