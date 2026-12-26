import { describe, expect, it, vi } from "vite-plus/test";
import {
	interactionExpirySweepDue,
	runWorkMaintenanceTick,
} from "./work-attempt-lease-sweeper";

vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: vi.fn(),
	coreQueryDb: vi.fn(),
}));
vi.mock("@tedix/db/log-stores", () => ({ configureLogStore: vi.fn() }));
vi.mock("@tedix/db/queries/audit/compaction", () => ({
	moveRoutineAuditEventsToLogs: vi.fn().mockResolvedValue(9),
}));
vi.mock("@tedix/db/queries/runtime-submissions/ended-runs", () => ({
	closeEndedRuns: vi.fn().mockResolvedValue({
		results: [{ closed: true }, { closed: false }],
		nextCursor: null,
	}),
}));
vi.mock("@tedix/db/queries/work-items/attempt-expiry", () => ({
	sweepElapsedWorkAttempts: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/interaction-conditions", () => ({
	reconcileWorkInteractionConditions: vi
		.fn()
		.mockRejectedValue(new Error("private query details")),
}));
vi.mock("@tedix/db/queries/work-items/interaction-expiry", () => ({
	sweepObsoleteWorkInteractions: vi
		.fn()
		.mockResolvedValue({ expired: 1, candidates: 2, writes: 1, dryRun: 0 }),
}));
vi.mock("@tedix/db/queries/work-items/lane-stop-notices", () => ({
	notifyStoppedLanes: vi.fn().mockResolvedValue(3),
}));
vi.mock("@tedix/db/queries/work-items/lane-recovery", () => ({
	recoverStuckLaneWork: vi.fn().mockResolvedValue({
		laneRerouted: 4,
		laneFailureQuestions: 0,
		lanePlanHoldsReleased: 1,
		laneCheckHoldsReleased: 0,
	}),
}));
vi.mock("@tedix/db/queries/work-items/interaction-digests", () => ({
	flushWorkInteractionDigests: vi
		.fn()
		.mockResolvedValue({ digests: 5, suppressed: 0, escalated: 0 }),
}));
vi.mock("@tedix/db/queries/work-items/lapsed-check-settlement", () => ({
	settleLapsedChecksInAllOrgs: vi
		.fn()
		.mockResolvedValue({ lapsedChecksSettled: 6, lapsedCheckOrgErrors: 0 }),
}));
vi.mock("@tedix/db/queries/work-items/production-verification-sweep", () => ({
	runHourlyProductionVerification: vi
		.fn()
		.mockResolvedValue({ verificationPasses: 7 }),
}));

describe("work maintenance tick", () => {
	it("returns the remaining counters when its first step rejects", async () => {
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		await expect(
			runWorkMaintenanceTick({} as CloudflareEnv, Date.UTC(2026, 11, 18)),
		).resolves.toEqual({
			interactionConditionsFailed: 1,
			interactionsExpired: 1,
			interactionExpiryCandidates: 2,
			interactionExpiryWrites: 1,
			interactionExpiryDryRuns: 0,
			lanesNotified: 3,
			laneRerouted: 4,
			laneFailureQuestions: 0,
			lanePlanHoldsReleased: 1,
			laneCheckHoldsReleased: 0,
			digests: 5,
			suppressed: 0,
			escalated: 0,
			auditRowsMoved: 9,
			endedRunsClosed: 1,
			endedRunsLeftOpen: 1,
			lapsedChecksSettled: 6,
			lapsedCheckOrgErrors: 0,
			verificationPasses: 7,
		});
		expect(warn).toHaveBeenCalledWith(
			JSON.stringify({
				event: "work_maintenance.step_failed",
				step: "interactionConditions",
				exception: { type: "Error" },
			}),
		);
	});

	it("runs interaction expiry every ten minutes", () => {
		expect(interactionExpirySweepDue(Date.UTC(2026, 11, 18, 0, 5))).toBe(false);
		expect(interactionExpirySweepDue(Date.UTC(2026, 11, 18, 0, 8))).toBe(false);
		expect(interactionExpirySweepDue(Date.UTC(2026, 11, 18, 0, 10))).toBe(true);
	});
});
