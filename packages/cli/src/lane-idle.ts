import type { LocalDispatcherHealth } from "./dispatcher-health";
import { localExecutors, type LocalExecutor } from "./lane-routing";

export type UnavailableRunner = {
	since: number;
	reason: "unreachable";
};

/** A runner health report from any machine of the organization. */
export type FleetRunner = {
	executor: string;
	running: boolean;
	stale: boolean;
	reportedAt: string;
	duty?: { kind?: string } | null;
};

/**
 * An executor is unavailable while no runner serves it: none on this machine
 * is running, and none anywhere in the organization reported health recently.
 * Without the organization's reports, only this machine's runners are judged.
 * A running runner takes every ready item it may, so it is never full.
 */
export function observeUnavailableRunners(
	reports: LocalDispatcherHealth[],
	previous: Map<LocalExecutor, UnavailableRunner>,
	scope: { workspace: string; organization: string },
	now = Date.now(),
	executors: readonly LocalExecutor[] = localExecutors,
	fleet?: readonly FleetRunner[],
) {
	const next = new Map<LocalExecutor, UnavailableRunner>();
	for (const executor of executors) {
		const matching = reports.filter(
			(row) =>
				row.executor === executor &&
				row.workspace === scope.workspace &&
				row.organization === scope.organization &&
				row.duty?.kind !== "task",
		);
		if (matching.some((row) => row.running)) continue;
		const reported = fleet?.filter(
			(row) => row.executor === executor && row.duty?.kind !== "task",
		);
		if (reported?.some((row) => row.running && !row.stale)) continue;
		if (!reported && !matching.length) continue;
		// A runner that went silent has been gone since its last report.
		const silentSince = Math.max(
			...(reported ?? [])
				.filter((row) => row.running)
				.map((row) => Date.parse(row.reportedAt)),
		);
		next.set(executor, {
			since:
				previous.get(executor)?.since ??
				(Number.isFinite(silentSince) ? Math.min(now, silentSince) : now),
			reason: "unreachable",
		});
	}
	return next;
}

export function idleReason(
	reason: string,
): "held" | "waitingOnPerson" | "noCoordinator" | "other" {
	if (
		/^Coordinator hold|held after|execution.held|retained receipt.*held/i.test(
			reason,
		)
	)
		return "held";
	if (/human|person|Interaction|delegation|consent|MFA/i.test(reason))
		return "waitingOnPerson";
	if (/no ready coordinator/i.test(reason)) return "noCoordinator";
	return "other";
}
