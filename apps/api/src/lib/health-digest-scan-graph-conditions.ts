import type { listGraphProjectionConsumerHealth } from "@tedix/db/queries/graph-projection/backlog";
import {
	type HealthCondition,
	LEDGER_STALE_BUCKETS_HOURS,
	stalenessBucketRank,
} from "./health-digest-state";

type McpScanBacklog = {
	totalEnabledMcp: number;
	dueNow: number;
	staleOver7d: number;
};

type McpScanRun = {
	status: "queued" | "running" | "completed" | "failed";
	startedAt: string;
	completedAt: string | null;
	workflowId: string;
	output: Record<string, unknown> | null;
};

function finiteOutputNumber(
	output: Record<string, unknown> | null,
	key: string,
): number | null {
	const throughput = output?.throughput;
	if (!throughput || typeof throughput !== "object") return null;
	const value = (throughput as Record<string, unknown>)[key];
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Turn durable scan evidence into incident edges. The hourly runner is dark
 * after two missed cadences; a seven-day stale inventory pages only after it
 * crosses a material fleet-relative floor, then deduplicates in ops_alert_state.
 */
export function mcpScanOperationalConditions(
	backlog: McpScanBacklog,
	latest: McpScanRun | null,
	nowMs: number,
): HealthCondition[] {
	if (backlog.totalEnabledMcp === 0) return [];
	const conditions: HealthCondition[] = [];

	if (!latest) {
		conditions.push({
			key: "mcp-scan-dark",
			severity: "P2",
			bucketRank: 1,
			detail: `MCP catalog scan has no durable run evidence for ${backlog.totalEnabledMcp} enabled endpoints`,
		});
	} else {
		const evidenceAt = latest.completedAt ?? latest.startedAt;
		const startedMs = Date.parse(latest.startedAt);
		const evidenceMs =
			latest.completedAt === null ? startedMs : Date.parse(latest.completedAt);
		const hoursStale = (nowMs - evidenceMs) / 3_600_000;
		const failed = latest.status === "failed";
		if (!Number.isFinite(startedMs) || !Number.isFinite(evidenceMs)) {
			conditions.push({
				key: "mcp-scan-dark",
				severity: "P2",
				bucketRank: failed ? 2 : 1,
				detail: `MCP catalog scan ${latest.status} run ${latest.workflowId} has an invalid timestamp`,
			});
		} else if (failed) {
			conditions.push({
				key: "mcp-scan-dark",
				severity: "P2",
				bucketRank: 2,
				detail: `MCP catalog scan failed: ${latest.workflowId} at ${evidenceAt}`,
			});
		} else if (hoursStale > 2) {
			conditions.push({
				key: "mcp-scan-dark",
				severity: "P2",
				bucketRank: hoursStale > 6 ? 2 : 1,
				detail: `MCP catalog scan evidence dark ${Math.round(hoursStale * 10) / 10}h (last ${latest.status} run ${latest.workflowId} at ${evidenceAt})`,
			});
		}
	}

	const staleFloor = Math.max(25, Math.ceil(backlog.totalEnabledMcp * 0.05));
	if (backlog.staleOver7d >= staleFloor) {
		const staleRatio = backlog.staleOver7d / backlog.totalEnabledMcp;
		const scansPerMinute = finiteOutputNumber(
			latest?.output ?? null,
			"scansPerMinute",
		);
		const clearanceMinutes = finiteOutputNumber(
			latest?.output ?? null,
			"estimatedMinutesToClear",
		);
		const throughput = scansPerMinute
			? `; latest ${scansPerMinute} scans/min${clearanceMinutes ? `, ${clearanceMinutes}m estimated clearance` : ""}`
			: "";
		conditions.push({
			key: "mcp-scan-backlog",
			severity: "P2",
			bucketRank: staleRatio >= 0.5 ? 3 : staleRatio >= 0.25 ? 2 : 1,
			detail: `MCP scan backlog materially stale: ${backlog.staleOver7d}/${backlog.totalEnabledMcp} endpoints over 7d, ${backlog.dueNow} due now${throughput}`,
		});
	}

	return conditions;
}

/**
 * Pending work and successful progress must both be over six hours old before
 * paging. An idle consumer or a newly resumed queue is not a stalled consumer.
 * Missing, malformed or future success stamps are not proof of progress: the
 * pending head supplies their grace window. Invalid pending stamps are explicit
 * evidence failures rather than NaN comparisons that silently resolve alerts.
 * Reuse the digest's six-hour darkness floor and coarse escalation ladder.
 */
export function graphProjectionConsumerHealthConditions(
	rows: Awaited<ReturnType<typeof listGraphProjectionConsumerHealth>>,
	nowMs: number,
): HealthCondition[] {
	return rows.flatMap((row): HealthCondition[] => {
		if (row.oldestPendingAt === null) return [];
		const pendingMs = Date.parse(row.oldestPendingAt);
		const successMs =
			row.lastSuccessAt === null ? Number.NaN : Date.parse(row.lastSuccessAt);
		const validSuccess = Number.isFinite(successMs) && successMs <= nowMs;
		const key = `graph-projection-stale:${row.organizationId}`;
		if (!Number.isFinite(pendingMs) || pendingMs > nowMs) {
			return [
				{
					key,
					severity: "P2",
					bucketRank: 1,
					detail: `graph projection consumer ${row.organizationId}: invalid pending timestamp; successful progress cannot be assessed`,
				},
			];
		}
		const stalledHours =
			(nowMs - Math.max(pendingMs, validSuccess ? successMs : pendingMs)) /
			3_600_000;
		if (stalledHours <= LEDGER_STALE_BUCKETS_HOURS[0]) return [];
		const successLabel =
			row.lastSuccessAt === null
				? "never"
				: validSuccess
					? row.lastSuccessAt
					: "invalid";
		return [
			{
				key,
				severity: "P2",
				bucketRank: stalenessBucketRank(stalledHours),
				detail: `graph projection consumer ${row.organizationId} stalled ${Math.round(stalledHours * 10) / 10}h (last success ${successLabel}; pending since ${row.oldestPendingAt})`,
			},
		];
	});
}
