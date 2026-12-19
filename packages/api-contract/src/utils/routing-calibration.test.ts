import { describe, expect, it } from "vite-plus/test";
import {
	buildCalibrationRows,
	calibrationGaps,
	calibrationSuccess,
	pickPrediction,
	planCalibrationAdjustments,
	ROLLBACK_HOLD_DAYS,
	type CalibrationAttempt,
	type CalibrationPick,
	type CurrentCalibration,
} from "./routing-calibration";

const pick = (
	decisionId: string,
	expectedSuccess: number,
	extra: Partial<CalibrationPick> = {},
): CalibrationPick => ({
	decisionId,
	organizationId: "org_a",
	expectedSuccess,
	estimate: expectedSuccess,
	offset: 0,
	route: "codex gpt-5",
	...extra,
});

const attempt = (
	decisionId: string,
	outcome: string | null,
	extra: Partial<CalibrationAttempt> = {},
): CalibrationAttempt => ({
	decisionId,
	organizationId: "org_a",
	workKind: "research",
	outcome,
	reworkedAt: null,
	failureAttribution:
		outcome === "failed" || outcome === "rejected" ? "model" : null,
	...extra,
});

describe("calibrationSuccess", () => {
	it("counts verified and unverified landings as successes", () => {
		expect(calibrationSuccess(attempt("d", "succeeded"))).toBe(true);
		expect(calibrationSuccess(attempt("d", "landed_unverified"))).toBe(true);
	});

	it("counts a rework as a failure and skips unsettled or excluded Attempts", () => {
		expect(
			calibrationSuccess(
				attempt("d", "succeeded", { reworkedAt: "2026-12-01" }),
			),
		).toBe(false);
		expect(calibrationSuccess(attempt("d", "failed"))).toBe(false);
		expect(calibrationSuccess(attempt("d", null))).toBeNull();
		expect(calibrationSuccess(attempt("d", "cancelled"))).toBeNull();
		expect(calibrationSuccess(attempt("d", "expired"))).toBeNull();
		for (const failureAttribution of [
			"infrastructure",
			"dispatch",
			"unknown",
		] as const)
			expect(
				calibrationSuccess(attempt("d", "rejected", { failureAttribution })),
			).toBeNull();
	});
});

describe("buildCalibrationRows", () => {
	it("matches each pick to its settled Attempt and reports the gap", () => {
		const rows = buildCalibrationRows(
			[pick("a", 0.5), pick("b", 0.5), pick("c", 0.8), pick("d", 0.5)],
			[
				attempt("a", "succeeded"),
				attempt("b", "failed"),
				attempt("c", "succeeded"),
				attempt("d", "cancelled"),
			],
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			organizationId: "org_a",
			route: "codex gpt-5",
			workKind: "research",
			sampleCount: 3,
		});
		expect(rows[0]!.meanPrediction).toBeCloseTo(1.8 / 3, 10);
		expect(rows[0]!.actualRate).toBeCloseTo(2 / 3, 10);
		expect(rows[0]!.difference).toBeCloseTo(2 / 3 - 1.8 / 3, 10);
	});

	it("skips picks with no matching Attempt and Attempts from another organization", () => {
		const rows = buildCalibrationRows(
			[
				pick("a", 0.5),
				pick("x", 0.5),
				pick("y", 0.5, { organizationId: "org_b" }),
			],
			[attempt("a", "succeeded"), attempt("y", "succeeded")],
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.sampleCount).toBe(1);
	});

	it("groups by organization, route and kind of Work", () => {
		const rows = buildCalibrationRows(
			[pick("a", 0.5), pick("b", 0.5, { route: "claude opus" })],
			[
				attempt("a", "succeeded"),
				attempt("b", "succeeded", { workKind: "other" }),
			],
		);
		expect(rows.map((row) => [row.route, row.workKind]).sort()).toEqual([
			["claude opus", "other"],
			["codex gpt-5", "research"],
		]);
	});

	it("uses the first settled Attempt once when a decision repeats", () => {
		const attempts = [attempt("a", "succeeded"), attempt("a", "failed")];
		const first = buildCalibrationRows([pick("a", 0.5)], attempts);
		const again = buildCalibrationRows([pick("a", 0.5)], attempts);
		expect(first).toEqual(again);
		expect(first[0]!.sampleCount).toBe(1);
	});
});

describe("planCalibrationAdjustments", () => {
	const now = new Date("2026-12-15T04:53:00.000Z");
	/** Picks estimated at `estimate`, of which `succeeded` landed. */
	const measured = (
		count: number,
		succeeded: number,
		estimate: number,
		extra: Partial<CalibrationPick> = {},
	) =>
		buildCalibrationRows(
			Array.from({ length: count }, (_, index) =>
				pick(`p${index}`, estimate, extra),
			),
			Array.from({ length: count }, (_, index) =>
				attempt(`p${index}`, index < succeeded ? "succeeded" : "failed"),
			),
		);
	const current = (
		offset: number,
		extra: Partial<CurrentCalibration> = {},
	): CurrentCalibration => ({
		organizationId: "org_a",
		route: "codex gpt-5",
		workKind: "research",
		action: "adjusted",
		offset,
		createdAt: "2026-12-14T04:53:00.000Z",
		...extra,
	});

	it("corrects an underestimate so the remaining gap is under 10 points", () => {
		const { changes, report } = planCalibrationAdjustments(
			measured(8, 7, 0.84),
			[],
			now,
		);
		expect(changes).toHaveLength(1);
		expect(changes[0]).toMatchObject({ action: "adjusted", previousOffset: 0 });
		expect(changes[0]!.offset).toBe(0.035);
		expect(Math.abs(report[0]!.gap)).toBeLessThan(0.01);
		expect(calibrationGaps(report)).toEqual([]);
	});

	it("caps an extreme positive correction and reports the remaining gap", () => {
		const { changes, report } = planCalibrationAdjustments(
			measured(4, 4, 0.035),
			[],
			now,
		);
		expect(changes[0]).toMatchObject({ offset: 0.05, previousOffset: 0 });
		expect(report[0]!.meanCalibrated).toBeCloseTo(0.085);
		expect(calibrationGaps(report)).toEqual(report);
	});

	it("records the replacement of a stored offset even just above the cap", () => {
		const { changes, report } = planCalibrationAdjustments(
			measured(4, 4, 0.035),
			[current(0.051)],
			now,
		);
		expect(changes).toMatchObject([
			{ action: "adjusted", previousOffset: 0.051, offset: 0.05 },
		]);
		expect(changes[0]!.reason).toContain("Positive offsets are capped");
		expect(report[0]!.offset).toBe(0.05);
	});

	it("does not compound on a repeat run over picks it already corrected", () => {
		const first = planCalibrationAdjustments(measured(8, 7, 0.621), [], now);
		const offset = first.changes[0]!.offset;
		const again = planCalibrationAdjustments(
			measured(8, 7, 0.621 + offset, { estimate: 0.621, offset }),
			[current(offset)],
			now,
		);
		expect(again.changes).toEqual([]);
		expect(again.report[0]!.offset).toBe(offset);
	});

	it("rolls back a correction its own picks did worse under and holds it", () => {
		// Corrected from 50% to 80%, yet half of the corrected picks failed.
		const rows = measured(10, 5, 0.8, { estimate: 0.5, offset: 0.3 });
		const { changes, report } = planCalibrationAdjustments(
			rows,
			[current(0.3)],
			now,
		);
		expect(changes).toMatchObject([
			{ action: "rolled_back", offset: 0, previousOffset: 0.3 },
		]);
		expect(report[0]).toMatchObject({ offset: 0, held: true });

		const during = planCalibrationAdjustments(
			measured(10, 9, 0.5),
			[current(0, { action: "rolled_back", createdAt: now.toISOString() })],
			new Date(now.getTime() + (ROLLBACK_HOLD_DAYS - 1) * 86_400_000),
		);
		expect(during.changes).toEqual([]);
		expect(during.report[0]!.held).toBe(true);
	});

	it("clears a correction with no picks left in the window", () => {
		const { changes } = planCalibrationAdjustments([], [current(0.2)], now);
		expect(changes).toMatchObject([
			{ action: "cleared", offset: 0, previousOffset: 0.2 },
		]);
		expect(
			planCalibrationAdjustments([], [current(0, { action: "cleared" })], now)
				.changes,
		).toEqual([]);
	});
});

describe("pickPrediction", () => {
	it("reads the chosen route's recorded expectedSuccess", () => {
		expect(
			pickPrediction({
				chosen: "k1",
				fallback: null,
				summary: "",
				choices: [
					{
						key: "k0",
						tool: "claude",
						model: "opus",
						effort: null,
						attempts: 1,
						measured: true,
						expectedCostUsd: null,
						expectedSuccess: 0.9,
					},
					{
						key: "k1",
						tool: "codex",
						model: "gpt-5",
						effort: "high",
						attempts: 1,
						measured: true,
						expectedCostUsd: null,
						expectedSuccess: 0.4,
					},
				],
			}),
		).toEqual({
			expectedSuccess: 0.4,
			estimate: 0.4,
			offset: 0,
			route: "codex gpt-5 high",
		});
	});

	it("separates the calibration a pick applied from its estimate", () => {
		expect(
			pickPrediction({
				chosen: "k1",
				fallback: null,
				summary: "",
				choices: [
					{
						key: "k1",
						tool: "codex",
						model: "gpt-5",
						effort: null,
						attempts: 1,
						measured: true,
						expectedCostUsd: null,
						expectedSuccess: 0.7,
						uncalibratedSuccess: 0.5,
						calibrationOffset: 0.2,
					},
				],
			}),
		).toEqual({
			expectedSuccess: 0.7,
			estimate: 0.5,
			offset: 0.2,
			route: "codex gpt-5",
		});
	});

	it("returns null without a chosen route or a recorded prediction", () => {
		expect(pickPrediction(null)).toBeNull();
		expect(
			pickPrediction({
				chosen: null,
				fallback: "no_route",
				summary: "",
				choices: [],
			}),
		).toBeNull();
	});
});
