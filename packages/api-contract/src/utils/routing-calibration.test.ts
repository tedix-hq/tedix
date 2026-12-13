import { describe, expect, it } from "vite-plus/test";
import {
	buildCalibrationRows,
	calibrationGaps,
	calibrationKey,
	calibrationSuccess,
	pickPrediction,
	planCalibrationFilings,
	type CalibrationAttempt,
	type CalibrationPick,
} from "./routing-calibration";

const pick = (
	decisionId: string,
	expectedSuccess: number,
	extra: Partial<CalibrationPick> = {},
): CalibrationPick => ({
	decisionId,
	organizationId: "org_a",
	expectedSuccess,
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
	infrastructureFailure: false,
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
		expect(
			calibrationSuccess(
				attempt("d", "failed", { infrastructureFailure: true }),
			),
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

describe("calibrationGaps", () => {
	const rowWith = (difference: number) => ({
		organizationId: "org_a",
		route: "codex gpt-5",
		workKind: "research",
		sampleCount: 20,
		meanPrediction: 0.5,
		actualRate: 0.5 + difference,
		difference,
	});

	it("files only gaps strictly above 15 points, in either direction", () => {
		const gaps = calibrationGaps([
			rowWith(0.15),
			rowWith(-0.15),
			rowWith(0.1500001),
			rowWith(-0.2),
		]);
		expect(gaps.map((row) => row.difference)).toEqual([0.1500001, -0.2]);
	});

	it("treats an exact 15 point gap made of float noise as on the boundary", () => {
		const exact = buildCalibrationRows(
			Array.from({ length: 20 }, (_, index) => pick(`p${index}`, 0.5)),
			Array.from({ length: 20 }, (_, index) =>
				attempt(`p${index}`, index < 13 ? "succeeded" : "failed"),
			),
		);
		expect(exact[0]!.difference).toBeCloseTo(0.15, 10);
		expect(calibrationGaps(exact)).toEqual([]);
	});

	it("gives each organization, route and kind one stable key", () => {
		expect(calibrationKey(rowWith(0.2))).toBe(
			"routing-calibration:org_a:codex gpt-5:research",
		);
	});

	it("files a gap once and no duplicate on repeat daily runs", () => {
		const gaps = [rowWith(0.2)];
		const first = planCalibrationFilings(gaps, new Set());
		expect(first.file).toHaveLength(1);
		const openAfterFirst = new Set([calibrationKey(gaps[0]!)]);
		const second = planCalibrationFilings(gaps, openAfterFirst);
		expect(second.file).toEqual([]);
		expect(second.duplicate).toHaveLength(1);
	});

	it("files one item when two rows in one run share a key", () => {
		const plan = planCalibrationFilings(
			[rowWith(0.2), rowWith(-0.3)],
			new Set(),
		);
		expect(plan.file).toHaveLength(1);
		expect(plan.duplicate).toHaveLength(1);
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
		).toEqual({ expectedSuccess: 0.4, route: "codex gpt-5 high" });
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
