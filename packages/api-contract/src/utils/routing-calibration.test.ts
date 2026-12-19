import { describe, expect, it } from "vite-plus/test";
import {
	buildCalibrationRows,
	calibrationGaps,
	calibrationSuccess,
	pickPrediction,
	planCalibrationAdjustments,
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
	failureAttribution: outcome === "failed" ? "model" : null,
	...extra,
});

describe("calibrationSuccess", () => {
	it.each([
		["landed_unverified", null, true],
		[null, null, null],
		["expired", null, null],
		["failed", "infrastructure", null],
		["rejected", "dispatch", null],
		["failed", "unknown", null],
	] as const)(
		"classifies outcome %s with attribution %s",
		(outcome, failureAttribution, expected) => {
			expect(
				calibrationSuccess(attempt("d", outcome, { failureAttribution })),
			).toBe(expected);
		},
	);

	it("counts a reworked landing as a failure", () => {
		expect(
			calibrationSuccess(
				attempt("d", "succeeded", { reworkedAt: "2026-12-01" }),
			),
		).toBe(false);
	});
});

describe("buildCalibrationRows", () => {
	it("measures the gap using only the first counted Attempt for each pick", () => {
		const rows = buildCalibrationRows(
			[
				pick("a", 0.2),
				pick("b", 0.6),
				pick("cancelled", 0.9),
				pick("missing", 0.9),
			],
			[
				attempt("a", "succeeded"),
				attempt("a", "failed"),
				attempt("b", "failed"),
				attempt("cancelled", "cancelled"),
			],
		);
		expect(rows).toMatchObject([
			{
				sampleCount: 2,
				meanPrediction: 0.4,
				actualRate: 0.5,
				difference: expect.closeTo(0.1),
			},
		]);
	});

	it("does not match an Attempt from another organization", () => {
		expect(
			buildCalibrationRows(
				[pick("a", 0.5, { organizationId: "org_b" })],
				[attempt("a", "succeeded")],
			),
		).toEqual([]);
	});

	it("groups by organization, route and kind of Work", () => {
		const rows = buildCalibrationRows(
			[
				pick("a", 0.5),
				pick("b", 0.5, { route: "claude opus" }),
				pick("c", 0.5),
				pick("d", 0.5, { organizationId: "org_b" }),
			],
			[
				attempt("a", "succeeded"),
				attempt("b", "succeeded"),
				attempt("c", "succeeded", { workKind: "other" }),
				attempt("d", "succeeded", { organizationId: "org_b" }),
			],
		);
		expect(
			rows.map((row) => [row.organizationId, row.route, row.workKind]).sort(),
		).toEqual([
			["org_a", "claude opus", "research"],
			["org_a", "codex gpt-5", "other"],
			["org_a", "codex gpt-5", "research"],
			["org_b", "codex gpt-5", "research"],
		]);
	});
});

describe("planCalibrationAdjustments", () => {
	const now = new Date("2026-12-15T04:53:00.000Z");
	const measured = (
		count: number,
		succeeded: number,
		prediction: number,
		extra: Partial<CalibrationPick> = {},
	) =>
		buildCalibrationRows(
			Array.from({ length: count }, (_, index) =>
				pick(`p${index}`, prediction, extra),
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

	it("corrects an underestimate without compounding on corrected picks", () => {
		const { changes, report } = planCalibrationAdjustments(
			measured(8, 7, 0.84),
			[],
			now,
		);
		expect(changes).toMatchObject([
			{ action: "adjusted", previousOffset: 0, offset: 0.035 },
		]);
		expect(report[0]!.gap).toBeCloseTo(0, 3);
		expect(calibrationGaps(report)).toEqual([]);
		const { offset } = changes[0]!;
		const again = planCalibrationAdjustments(
			measured(8, 7, 0.875, { estimate: 0.84, offset }),
			[current(offset)],
			now,
		);
		expect(again.changes).toEqual([]);
	});

	it("caps a stored offset just above five points and flags the remaining gap", () => {
		const { changes, report } = planCalibrationAdjustments(
			measured(4, 4, 0.035),
			[current(0.051)],
			now,
		);
		expect(changes).toMatchObject([
			{ action: "adjusted", previousOffset: 0.051, offset: 0.05 },
		]);
		expect(calibrationGaps(report)).toMatchObject([
			{ meanCalibrated: expect.closeTo(0.085) },
		]);
	});

	it("rolls back a correction its own picks did worse under and holds it", () => {
		const { changes, report } = planCalibrationAdjustments(
			measured(10, 5, 0.8, { estimate: 0.5, offset: 0.3 }),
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
			new Date("2026-12-21T04:53:00.000Z"),
		);
		expect(during.changes).toEqual([]);
		expect(during.report[0]!.held).toBe(true);
	});

	it("clears a correction with no picks left in the window", () => {
		const { changes } = planCalibrationAdjustments(
			[],
			[current(0.2), current(0, { workKind: "coding", action: "cleared" })],
			now,
		);
		expect(changes).toMatchObject([
			{
				workKind: "research",
				action: "cleared",
				offset: 0,
				previousOffset: 0.2,
			},
		]);
	});
});

describe("pickPrediction", () => {
	const chosen = { key: "k1", tool: "codex", model: "gpt-5", effort: "high" };

	it("reads the chosen route and separates its adjusted prediction from its estimate", () => {
		expect(
			pickPrediction({
				chosen: "k1",
				choices: [
					{
						key: "k0",
						tool: "claude",
						model: "opus",
						effort: null,
						expectedSuccess: 0.9,
					},
					{
						...chosen,
						expectedSuccess: 0.55,
						uncalibratedSuccess: 0.5,
						calibrationOffset: 0.05,
					},
				],
			}),
		).toEqual({
			expectedSuccess: 0.55,
			estimate: 0.5,
			offset: 0.05,
			route: "codex gpt-5 high",
		});
	});

	it("uses the recorded prediction as the estimate for legacy picks", () => {
		expect(
			pickPrediction({
				chosen: "k1",
				choices: [{ ...chosen, expectedSuccess: 0.4 }],
			}),
		).toMatchObject({ estimate: 0.4, offset: 0 });
	});

	it("omits a pick with no recorded prediction", () => {
		expect(pickPrediction({ chosen: "k1", choices: [chosen] })).toBeNull();
	});
});
