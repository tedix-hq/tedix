export type SnapshotOperation =
	| "create"
	| "restore"
	| "migrate"
	| "discard"
	| "fallback"
	| "resume";
export type SnapshotOutcome = "success" | "failure" | "skipped";
export type SnapshotReason =
	| "none"
	| "expired"
	| "image_mismatch"
	| "fence_mismatch"
	| "provider_rejected"
	| "sync_failed"
	| "missing_fence"
	| "not_running"
	| "no_snapshot"
	| "disk_preserved"
	| "start_failed";

export interface SnapshotMetric {
	operation: SnapshotOperation;
	outcome: SnapshotOutcome;
	reason: SnapshotReason;
	durationMs?: number;
	ageMs?: number;
	retainedReference: 0 | 1;
}

export function snapshotDataPoint(metric: SnapshotMetric) {
	return {
		blobs: [
			"workstation_snapshot",
			metric.operation,
			metric.outcome,
			metric.reason,
		],
		doubles: [
			metric.durationMs ?? 0,
			metric.ageMs ?? 0,
			metric.retainedReference,
		],
	};
}

export function emitSnapshotMetric(
	dataset: Pick<AnalyticsEngineDataset, "writeDataPoint"> | undefined,
	metric: SnapshotMetric,
): void {
	let metricWrite: "written" | "unconfigured" | "failed" = "unconfigured";
	if (dataset) {
		try {
			dataset.writeDataPoint(snapshotDataPoint(metric));
			metricWrite = "written";
		} catch {
			// The thrown error can carry provider text, so only the state is logged.
			metricWrite = "failed";
		}
	}
	console.info({
		component: "tedi.workstation.snapshot",
		event: `${metric.operation}.${metric.outcome}`,
		reason: metric.reason,
		durationMs: metric.durationMs ?? 0,
		ageMs: metric.ageMs ?? 0,
		retainedReference: metric.retainedReference,
		metricWrite,
	});
}
