import type { DbClient } from "@tedix/db/client";
import {
	d1RetentionPolicyCutoff,
	d1RetentionPolicyProblem,
	getD1RetentionTableSpec,
} from "@tedix/db/queries/d1-retention";
import {
	CALL_COST_RETENTION_SAMPLE_LIMIT,
	readCallCostRetentionSample,
	readCallCostSettlementSample,
} from "@tedix/db/queries/platform-job-storage";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { resolveWorkerRevision } from "../lib/safe-log-metadata";
import type { D1RetentionTableResult } from "../services/d1-retention-archive";

type Policy = Parameters<typeof d1RetentionPolicyProblem>[0];
type SampleRow = Awaited<
	ReturnType<typeof readCallCostSettlementSample>
>[number];
const tableName = "tedi_call_costs";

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
					emit("before", { status: beforeStatus });
					return;
				}
				policyMode = policy.mode;
				policyProblem = d1RetentionPolicyProblem(policy);
				if (!Number.isInteger(policy.keepDays)) {
					beforeStatus = "policy_invalid";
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
				const sample = await readCallCostRetentionSample(db, cutoff);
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
				beforeStatus = cohort.length
					? "measured"
					: sample.hasExpiredRows
						? "no_pending_expired_rows"
						: "no_expired_rows";
				emit("before", {
					status: beforeStatus,
					hasExpiredRows: sample.hasExpiredRows,
					sampledRows: sample.rows.length,
					rows: cohort.map(({ organization, identity }) => ({
						organization,
						identity,
					})),
				});
			} catch {
				beforeStatus = "measurement_unavailable";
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
			try {
				if (beforeStatus !== "measured") {
					emit("after", { status: beforeStatus, retention });
					return;
				}
				if (!result) {
					emit("after", { status: "measurement_unavailable", retention });
					return;
				}
				const rows = await readCallCostSettlementSample(
					db,
					cohort.map(({ row }) => row.id),
				);
				const byId = new Map(rows.map((row) => [row.id, row]));
				emit("after", {
					status: "measured",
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
