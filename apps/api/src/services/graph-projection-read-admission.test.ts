import { describe, expect, it } from "vite-plus/test";
import {
	GRAPH_GDS_RESULTS_MAX_AGE_MS,
	graphProjectionReadAdmission,
} from "./graph-projection-read-admission";

const checkedAt = "2026-07-27T06:00:00.000Z";

function inspection(overrides: Record<string, unknown> = {}) {
	return {
		transportHealthy: true,
		checkedAt,
		readiness: {
			state: "ready" as const,
			reason: null,
			persistedWatermark: 12,
			gdsWatermark: 0,
			projectionEpoch: "generation-a",
			gdsEpoch: null,
			nodeMismatchCount: 0,
			edgeMismatchCount: 0,
			lifecycleMismatchCount: 0,
			repairId: "repair-1",
			repairPhase: "complete" as const,
			repairCursor: null,
			repairHighWater: 12,
			repairStartedAt: "2026-07-27T05:00:00.000Z",
			lastCertifiedAt: "2026-07-27T05:59:00.000Z",
		},
		backlog: {
			cursor: 12,
			highWaterSequence: 12,
			pendingCount: 0,
			retryCount: 0,
			poisonedCount: 0,
			oldestPendingAt: null,
		},
		...overrides,
	};
}

describe("graph projection read admission", () => {
	it("admits only a fresh, caught-up, certified projection", () => {
		expect(graphProjectionReadAdmission({ inspection: inspection() })).toEqual({
			allowed: true,
			reason: null,
		});
	});

	it("fails closed immediately when any canonical mutation is pending", () => {
		const current = inspection();
		expect(
			graphProjectionReadAdmission({
				inspection: {
					...current,
					backlog: {
						...current.backlog,
						highWaterSequence: 13,
						pendingCount: 1,
						oldestPendingAt: "2026-07-27T05:59:59.000Z",
					},
				},
			}),
		).toEqual({ allowed: false, reason: "projection_backlog_pending" });
	});

	describe("GDS reads while graph updates arrive", () => {
		const gdsRead = (
			ageMs: number,
			readiness: Record<string, unknown> = {},
			backlog: Record<string, unknown> = {},
		) => {
			const current = inspection();
			return graphProjectionReadAdmission({
				inspection: {
					...current,
					readiness: {
						...current.readiness,
						state: "catching_up",
						reason: "outbox_backlog_pending",
						// Two updates were applied since the refresh, one more waits.
						gdsWatermark: 10,
						gdsEpoch: "generation-a",
						...readiness,
					},
					backlog: {
						...current.backlog,
						highWaterSequence: 13,
						pendingCount: 1,
						...backlog,
					},
				},
				requiresGds: true,
				gdsRefreshedAt: new Date(Date.parse(checkedAt) - ageMs).toISOString(),
			});
		};

		it("admits results up to the chosen age and refuses older ones", () => {
			expect(gdsRead(GRAPH_GDS_RESULTS_MAX_AGE_MS)).toEqual({
				allowed: true,
				reason: null,
			});
			expect(gdsRead(GRAPH_GDS_RESULTS_MAX_AGE_MS + 1)).toEqual({
				allowed: false,
				reason: "gds_results_too_old",
			});
		});

		it.each([
			[
				"a failed parity check",
				{ reason: "outbox_backlog:1@12/13,fact_parity_failed" },
				{},
				"outbox_backlog:1@12/13,fact_parity_failed",
			],
			[
				"a cleared or older generation",
				{ gdsWatermark: 0, gdsEpoch: null },
				{},
				"gds_epoch_stale",
			],
			["a poisoned update", {}, { poisonedCount: 1 }, "projection_poisoned"],
			[
				"an old certification",
				{ lastCertifiedAt: "2026-07-26T20:00:00.000Z" },
				{},
				"projection_certification_stale",
			],
		])("still refuses after %s", (_name, readiness, backlog, reason) => {
			expect(gdsRead(0, readiness, backlog)).toEqual({
				allowed: false,
				reason,
			});
		});
	});

	it("rejects transport-only health and stale certification", () => {
		expect(
			graphProjectionReadAdmission({
				inspection: inspection({ readiness: null }),
			}),
		).toEqual({ allowed: false, reason: "projection_not_certified" });
		const current = inspection();
		expect(
			graphProjectionReadAdmission({
				inspection: {
					...current,
					readiness: {
						...current.readiness,
						lastCertifiedAt: "2026-07-26T20:00:00.000Z",
					},
				},
			}),
		).toEqual({ allowed: false, reason: "projection_certification_stale" });
	});

	it("rejects a certified row whose persisted watermark drifted or generation is missing", () => {
		const current = inspection();
		expect(
			graphProjectionReadAdmission({
				inspection: {
					...current,
					readiness: {
						...current.readiness,
						persistedWatermark: 11,
					},
				},
			}),
		).toEqual({ allowed: false, reason: "projection_watermark_mismatch" });
		expect(
			graphProjectionReadAdmission({
				inspection: {
					...current,
					readiness: {
						...current.readiness,
						projectionEpoch: null,
					},
				},
			}),
		).toEqual({ allowed: false, reason: "projection_generation_missing" });
	});

	it("never admits an incomplete or uncaught-up baseline repair", () => {
		const current = inspection();
		expect(
			graphProjectionReadAdmission({
				inspection: {
					...current,
					readiness: {
						...current.readiness,
						repairPhase: "facts",
					},
				},
			}),
		).toEqual({ allowed: false, reason: "baseline_repair_incomplete" });
		expect(
			graphProjectionReadAdmission({
				inspection: {
					...current,
					readiness: {
						...current.readiness,
						repairHighWater: 13,
					},
				},
			}),
		).toEqual({ allowed: false, reason: "baseline_repair_incomplete" });
	});
});
