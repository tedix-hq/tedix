import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import type {
	FacetSeed,
	LegacyCensusParentFixture,
} from "./legacy-census-fixture";

function parent() {
	const ns = (
		env as unknown as {
			LEGACY_CENSUS: DurableObjectNamespace<LegacyCensusParentFixture>;
		}
	).LEGACY_CENSUS;
	return ns.get(ns.idFromName(crypto.randomUUID()));
}

const facets: FacetSeed[] = [
	{
		className: "ConversationFacet",
		name: "unimported",
		legacyRows: true,
		marker: false,
		sessionKey: "chat:a",
		turnCount: 2,
	},
	{
		className: "JudgeSessionFacet",
		name: "imported",
		legacyRows: true,
		marker: true,
		sessionKey: "judge:b",
		turnCount: 0,
	},
];

describe("legacy census", () => {
	it("reads parent and facet storage, writes nothing and leaves no census facet running", async () => {
		const stub = parent();
		await stub.seed({ legacy: true, facets });
		const before = await stub.snapshots(facets);
		const result = await stub.census();
		expect(result).toEqual({
			receiver: "agent",
			lifecycleStarted: false,
			legacyFacetWakeRowCount: 1,
			predicates: {
				thinkScheduledTasks: true,
				maintenanceLegacyUncancelled: true,
				declaredScheduleRows: true,
				legacyFacetWakeRows: true,
				unimportedLegacyHistory: true,
				// judge:b has parent history and no completed facet turn.
				preCutoverFacetHistory: true,
			},
			unreadable: [],
			facetsInspected: 2,
			facetsUnreadable: 0,
		});
		expect(JSON.stringify(result)).not.toMatch(/PRIVATE|chat:a|judge:b/);
		// The seed class answering again proves the census facets were aborted,
		// so a later runtime open of the same key gets its own class.
		expect(await stub.snapshots(facets)).toEqual(before);
	});

	it("reports every predicate false for a migrated object", async () => {
		const stub = parent();
		await stub.seed({
			legacy: false,
			facets: [
				{ ...facets[0]!, legacyRows: false },
				{ ...facets[1]!, turnCount: 1 },
			],
		});
		const result = await stub.census();
		expect(result.legacyFacetWakeRowCount).toBe(0);
		expect(result.predicates).toEqual({
			thinkScheduledTasks: false,
			maintenanceLegacyUncancelled: false,
			declaredScheduleRows: false,
			legacyFacetWakeRows: false,
			unimportedLegacyHistory: false,
			preCutoverFacetHistory: false,
		});
	});
});
