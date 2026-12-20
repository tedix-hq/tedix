import type { GrowthSnapshot } from "@tedix/api-contract/contracts/growth-snapshots";
import { expect, it } from "vite-plus/test";
import { absoluteDate } from "@/lib/time";
import {
	expertiseRows,
	growthMetricRows,
	snapshotDrift,
} from "./learning-evidence-helpers";

const snapshot: GrowthSnapshot = {
	id: "snapshot",
	tediId: "tedi",
	orgId: "org",
	snapshotDate: "2026-12-14",
	createdAt: null,
	metrics: {
		facts: 1234,
		avgConfidence: 0.8,
		domains: 2,
		skills: 4,
		avgRevision: 2,
		muscles: 6,
		avgUsage: 1.25,
		autonomyRate: 0.64,
		expertiseLevels: {},
	},
};

it("ranks expertise by competence, fact count, and domain ID without dropping unnamed domains", () => {
	const tied = {
		competenceScore: 0.7,
		factCount: 5,
		avgConfidence: 0.8,
		expertiseLevel: "proficient",
	} as const;
	const rows = expertiseRows([
		{ ...tied, id: "row-c", domainId: "c", factCount: 3 },
		{ ...tied, id: "row-b", domainId: "b" },
		{ ...tied, id: "row-a", domainId: "a", domainName: "" },
		{ ...tied, id: "row-d", domainId: "d", competenceScore: 0.9, factCount: 1 },
	]);

	expect(rows.map((row) => row.domainId)).toEqual(["d", "a", "b", "c"]);
	expect(rows[1]).toMatchObject({ domainName: null, lastActivityAt: null });
});

it("formats weekly counts, averages, and rates with their snapshot provenance", () => {
	const tiles = Object.fromEntries(
		growthMetricRows(snapshot).map(({ id, tile }) => [id, tile]),
	);

	expect(tiles.facts?.value).toBe("1,234");
	expect(tiles["avg-revision"]?.value).toBe("2.0");
	expect(tiles["autonomy-rate"]).toMatchObject({
		value: "64%",
		state: "measured",
		window: `week of ${absoluteDate(snapshot.snapshotDate)}`,
		source: "weekly summary",
	});
});

it("reports drift only when a snapshot exists and the counts differ", () => {
	expect(snapshotDrift(undefined, 2)).toBeNull();
	expect(snapshotDrift(snapshot, 2)).toEqual({
		drifted: false,
		snapshotDomains: 2,
	});
	expect(snapshotDrift(snapshot, 0)).toEqual({
		drifted: true,
		snapshotDomains: 2,
	});
});
