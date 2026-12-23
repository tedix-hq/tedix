import type { DbClient } from "@tedix/db/client";
import {
	d1RetentionPolicyCutoff,
	d1RetentionPolicyProblem,
} from "@tedix/db/queries/d1-retention";
import { getD1RetentionTableSpec } from "@tedix/db/queries/d1-retention-tables";
import {
	CALL_COST_RETENTION_SAMPLE_LIMIT,
	type CallCostRetentionSampleCursor,
	readCallCostRetentionSample,
	readCallCostSettlementSample,
} from "@tedix/db/queries/call-cost-retention-sample";
import type { D1RetentionPolicyRow } from "@tedix/db/schema/d1-retention";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { resolveWorkerRevision } from "../lib/safe-log-metadata";
import type { D1RetentionTableResult } from "../services/d1-retention-archive-backlog";

type Policy = Parameters<typeof d1RetentionPolicyProblem>[0] & {
	lastReport?: D1RetentionPolicyRow["lastReport"];
};
type SampleRow = Awaited<
	ReturnType<typeof readCallCostSettlementSample>
>[number];
const tableName = "tedi_call_costs";

function cursorFingerprint(cursor: CallCostRetentionSampleCursor | null) {
	return cursor
		? sha256Hex(JSON.stringify([cursor.createdAt, cursor.id]))
		: null;
}

function readScanAfterCursor(
	policy: Policy,
): CallCostRetentionSampleCursor | null {
	const report = policy.lastReport;
	if (
		report?.mode !== policy.mode ||
		(report.keepDaysRow ?? report.keepDays ?? policy.keepDays) !==
			policy.keepDays
	) {
		return null;
	}
	// Seed from an existing copy sweep on upgrade. Once the observer has
	// written its own cursor, null means wrap and start at the oldest rows.
	const previous =
		report.callCostObservationAfter === undefined &&
		policy.mode === "copy_to_logs_db"
			? report.scanAfter
			: report.callCostObservationAfter;
	if (
		previous &&
		typeof previous === "object" &&
		!Array.isArray(previous) &&
		typeof previous.timestamp === "string" &&
		typeof previous.id === "string"
	) {
		return { createdAt: previous.timestamp, id: previous.id };
	}
	return null;
}

export function observeCallCostRetention(
	db: DbClient,
	env: unknown,
	now: Date,
) {
	const salt = crypto.randomUUID();
	const receipt = {
		event: "d1.retention.call_cost_settlement",
		table: tableName,
		runId: `cron-${now.getTime()}`,
		observationId: crypto.randomUUID(),
		scheduledTime: now.toISOString(),
		build: resolveWorkerRevision(env),
		sampleLimit: CALL_COST_RETENTION_SAMPLE_LIMIT,
	};
	let cutoff: string | null = null;
	let policyMode: Policy["mode"] | null = null;
	let policyProblem: string | null = null;
	let cohort: { row: SampleRow; organization: string; identity: string }[] = [];
	let beforeStatus = "measurement_unavailable";
	let coverageComplete: boolean | null = null;
	const emit = (phase: "before" | "after", fields: object) =>
		console.log(
			JSON.stringify({
				...receipt,
				cutoff,
				policyMode,
				policyProblem,
				phase,
				...fields,
			}),
		);

	return {
		async before(policy: Policy | undefined) {
			try {
				if (!policy) {
					beforeStatus = "policy_inactive";
					policyMode = null;
					policyProblem = null;
					coverageComplete = null;
					emit("before", { status: beforeStatus });
					return;
				}
				policyMode = policy.mode;
				policyProblem = d1RetentionPolicyProblem(policy);
				if (!Number.isInteger(policy.keepDays)) {
					beforeStatus = "policy_invalid";
					coverageComplete = null;
					emit("before", { status: beforeStatus });
					return;
				}
				const value = d1RetentionPolicyCutoff(
					getD1RetentionTableSpec(tableName)!,
					now,
					policy,
				);
				if (typeof value !== "string")
					throw new Error("Expected text retention cutoff");
				cutoff = value;
				const scanAfter = readScanAfterCursor(policy);
				const sample = scanAfter
					? await readCallCostRetentionSample(db, cutoff, { after: scanAfter })
					: await readCallCostRetentionSample(db, cutoff);
				cohort = await Promise.all(
					sample.rows
						.filter((row) => row.pending)
						.map(async (row) => ({
							row,
							organization: await sha256Hex(
								JSON.stringify([salt, "organization", row.orgId]),
							),
							identity: await sha256Hex(
								JSON.stringify([
									salt,
									"row",
									row.orgId,
									row.id,
									row.gatewayLogId,
								]),
							),
						})),
				);
				coverageComplete = sample.coverageComplete && !scanAfter;
				beforeStatus = cohort.length
					? "measured"
					: !sample.hasExpiredRows
						? "no_expired_rows"
						: coverageComplete
							? "no_pending_expired_rows"
							: "incomplete_scan";
				emit("before", {
					status: beforeStatus,
					hasExpiredRows: sample.hasExpiredRows,
					sampledRows: sample.rows.length,
					scannedRows: sample.scannedRows,
					scanLimit: sample.scanLimit,
					coverageComplete,
					resumedFromCursor: Boolean(scanAfter),
					scanAfterSha256: await cursorFingerprint(scanAfter),
					nextCursorSha256: await cursorFingerprint(sample.nextCursor),
					rows: cohort.map(({ organization, identity }) => ({
						organization,
						identity,
					})),
				});
				return sample.nextCursor
					? {
							timestamp: sample.nextCursor.createdAt,
							id: sample.nextCursor.id,
						}
					: null;
			} catch {
				beforeStatus = "measurement_unavailable";
				coverageComplete = null;
				emit("before", { status: beforeStatus });
			}
		},
		async after(result?: D1RetentionTableResult) {
			const retention = result
				? {
						stoppedBy: result.stoppedBy,
						problem: result.problem,
						pages: result.timings.pages,
					}
				: null;
			const coverage = coverageComplete === null ? {} : { coverageComplete };
			try {
				if (beforeStatus !== "measured") {
					emit("after", { status: beforeStatus, ...coverage, retention });
					return;
				}
				if (!result) {
					emit("after", {
						status: "measurement_unavailable",
						...coverage,
						retention,
					});
					return;
				}
				const rows = await readCallCostSettlementSample(
					db,
					cohort.map(({ row }) => row.id),
				);
				const byId = new Map(rows.map((row) => [row.id, row]));
				emit("after", {
					status: "measured",
					...coverage,
					retention,
					rows: cohort.map(({ row, organization, identity }) => {
						const current = byId.get(row.id);
						let state:
							| "missing"
							| "pending"
							| "settled"
							| "quarantined"
							| "changed" = "missing";
						if (current) {
							state = "changed";
							if (
								current.orgId === row.orgId &&
								current.gatewayLogId === row.gatewayLogId
							) {
								if (current.pending) state = "pending";
								else if (current.settled) state = "settled";
								else if (current.quarantined) state = "quarantined";
							}
						}
						return { organization, identity, state };
					}),
				});
			} catch {
				emit("after", { status: "measurement_unavailable", retention });
			}
		},
	};
}
