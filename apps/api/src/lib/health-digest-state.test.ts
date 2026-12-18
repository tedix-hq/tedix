import type { OpsAlertStateRow } from "@tedix/db/schema/ops-alert-state";
import { expect, it } from "vite-plus/test";
import {
	buildHealthDigest,
	type HealthCondition,
	reconcileHealthConditions,
	unverifiedOngoing,
} from "./health-digest-state";

const nowIso = "2026-12-18T00:00:00.000Z";
const condition: HealthCondition = {
	key: "cost-ledger-dark",
	severity: "P1",
	bucketRank: 2,
	detail: "Cost ledger is stale",
};

function openState(metricBucket: string): OpsAlertStateRow {
	return {
		conditionKey: condition.key,
		severity: condition.severity,
		metricBucket,
		detail: "Previously reported cost ledger staleness",
		status: "open",
		firstSeenAt: nowIso,
		lastSeenAt: nowIso,
		lastNotifiedAt: nowIso,
		notifyCount: 1,
		createdAt: nowIso,
		updatedAt: nowIso,
	};
}

it.each(["", "unknown", "Infinity"])(
	"escalates from stored bucket %j to rank 2",
	(metricBucket) => {
		const result = reconcileHealthConditions(
			[condition],
			[openState(metricBucket)],
			nowIso,
		);

		expect(result.escalated).toHaveLength(1);
		expect(result.writes[0]?.metricBucket).toBe("2");
		expect(
			buildHealthDigest(result, { isWeeklyHeartbeat: false, nowIso })?.text,
		).toContain("ESCALATED:\n  • [P1] Cost ledger is stale");
	},
);

it("repairs an invalid stored bucket without escalating at rank zero", () => {
	const previous = openState("unknown");
	const result = reconcileHealthConditions(
		[{ ...condition, bucketRank: 0 }],
		[previous],
		nowIso,
	);

	expect(result.escalated).toEqual([]);
	expect(result.writes[0]?.metricBucket).toBe("0");
	expect(
		unverifiedOngoing(previous, "Evidence unavailable").condition.bucketRank,
	).toBe(0);
});
