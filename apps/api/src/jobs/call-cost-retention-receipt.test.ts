import { expect, it, vi } from "vite-plus/test";
import {
	readCallCostRetentionSample,
	readCallCostSettlementSample,
} from "@tedix/db/queries/platform-job-storage";
import { observeCallCostRetention } from "./call-cost-retention-receipt";

vi.mock("@tedix/db/queries/platform-job-storage", () => ({
	CALL_COST_RETENTION_SAMPLE_LIMIT: 64,
	readCallCostRetentionSample: vi.fn(),
	readCallCostSettlementSample: vi.fn(),
}));

it("correlates exact protected rows and records settlement, quarantine, loss, policy problems and empty states separately", async () => {
	const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		const rows = ["visible", "charged", "quarantined", "absent", "changed"].map(
			(id) => ({
				id: `private-${id}`,
				gatewayLogId: `private-log-${id}`,
				orgId: "private-organization",
				pending: true,
				settled: false,
				quarantined: false,
			}),
		);
		vi.mocked(readCallCostRetentionSample).mockResolvedValueOnce({
			hasExpiredRows: true,
			rows,
			scannedRows: rows.length,
			scanLimit: 500,
			coverageComplete: true,
			nextCursor: null,
		});
		vi.mocked(readCallCostSettlementSample).mockResolvedValueOnce([
			rows[0]!,
			{ ...rows[1]!, pending: false, settled: true },
			{ ...rows[2]!, pending: false, quarantined: true },
			{ ...rows[4]!, orgId: "other-organization" },
		]);
		const db = {} as Parameters<typeof observeCallCostRetention>[0];
		const now = new Date("2026-12-02T03:27:00Z");
		const policy = {
			tableName: "tedi_call_costs",
			mode: "copy_to_logs_db",
			keepDays: 90,
		} as const;
		const result = {
			stoppedBy: "done",
			problem: null,
			timings: { pages: 1 },
		} as NonNullable<
			Parameters<ReturnType<typeof observeCallCostRetention>["after"]>[0]
		>;
		const receipt = observeCallCostRetention(
			db,
			{ GIT_SHA: "example-build" },
			now,
		);
		await receipt.before(policy);
		await receipt.after(result);
		expect(readCallCostRetentionSample).toHaveBeenCalledWith(db, "2026-09-03");
		expect(readCallCostSettlementSample).toHaveBeenCalledWith(
			db,
			rows.map(({ id }) => id),
		);
		const [before, after] = consoleLog.mock.calls.map(([line]) =>
			JSON.parse(line),
		);
		expect(before).toMatchObject({
			status: "measured",
			phase: "before",
			build: "example-build",
			runId: `cron-${now.getTime()}`,
			policyMode: "copy_to_logs_db",
			policyProblem: null,
			hasExpiredRows: true,
			sampledRows: rows.length,
			scannedRows: rows.length,
			scanLimit: 500,
			coverageComplete: true,
			resumedFromCursor: false,
		});
		expect(after).toMatchObject({
			status: "measured",
			phase: "after",
			observationId: before.observationId,
			cutoff: before.cutoff,
			policyProblem: null,
			coverageComplete: true,
			rows: before.rows.map((row: object, index: number) => ({
				...row,
				state: ["pending", "settled", "quarantined", "missing", "changed"][
					index
				],
			})),
		});
		expect(JSON.stringify(consoleLog.mock.calls)).not.toContain("private-");

		// F1: move_to_logs_db still measures when keepDays is valid, recording policyProblem separately.
		vi.mocked(readCallCostRetentionSample).mockResolvedValueOnce({
			hasExpiredRows: true,
			rows: [rows[0]!],
			scannedRows: 1,
			scanLimit: 500,
			coverageComplete: true,
			nextCursor: null,
		});
		vi.mocked(readCallCostSettlementSample).mockResolvedValueOnce([rows[0]!]);
		const moveReceipt = observeCallCostRetention(db, {}, now);
		await moveReceipt.before({
			tableName: "tedi_call_costs",
			mode: "move_to_logs_db",
			keepDays: 90,
		});
		await moveReceipt.after({
			stoppedBy: "skipped",
			problem: "call_cost_source_retirement_disabled",
			timings: { pages: 0 },
		} as NonNullable<
			Parameters<ReturnType<typeof observeCallCostRetention>["after"]>[0]
		>);
		const [moveBefore, moveAfter] = consoleLog.mock.calls
			.slice(-2)
			.map(([line]) => JSON.parse(line));
		expect(moveBefore).toMatchObject({
			status: "measured",
			cutoff: "2026-09-03",
			policyMode: "move_to_logs_db",
			policyProblem: "call_cost_source_retirement_disabled",
		});
		expect(moveAfter).toMatchObject({
			status: "measured",
			cutoff: "2026-09-03",
			policyMode: "move_to_logs_db",
			policyProblem: "call_cost_source_retirement_disabled",
			rows: [{ ...moveBefore.rows[0], state: "pending" }],
		});

		// F3 + F4: distinguish no expired rows, complete empty scan, and incomplete scan.
		vi.mocked(readCallCostRetentionSample)
			.mockResolvedValueOnce({
				hasExpiredRows: false,
				rows: [],
				scannedRows: 0,
				scanLimit: 500,
				coverageComplete: true,
				nextCursor: null,
			})
			.mockResolvedValueOnce({
				hasExpiredRows: true,
				rows: [],
				scannedRows: 12,
				scanLimit: 500,
				coverageComplete: true,
				nextCursor: null,
			})
			.mockResolvedValueOnce({
				hasExpiredRows: true,
				rows: [],
				scannedRows: 500,
				scanLimit: 500,
				coverageComplete: false,
				nextCursor: { createdAt: "2026-08-01", id: "private-cursor-id" },
			})
			.mockResolvedValueOnce({
				hasExpiredRows: true,
				rows: [],
				scannedRows: 10,
				scanLimit: 500,
				coverageComplete: true,
				nextCursor: null,
			});
		const noExpired = observeCallCostRetention(db, {}, now);
		await noExpired.before(policy);
		await noExpired.after(result);
		const noPending = observeCallCostRetention(db, {}, now);
		await noPending.before(policy);
		await noPending.after(result);
		const incomplete = observeCallCostRetention(db, {}, now);
		await incomplete.before(policy);
		await incomplete.after(result);
		const resumed = observeCallCostRetention(db, {}, now);
		await resumed.before({
			...policy,
			lastReport: {
				mode: "copy_to_logs_db",
				scanAfter: { timestamp: "2026-08-01", id: "private-cursor-id" },
			},
		});
		await resumed.after(result);
		expect(readCallCostRetentionSample).toHaveBeenLastCalledWith(
			db,
			"2026-09-03",
			{ after: { createdAt: "2026-08-01", id: "private-cursor-id" } },
		);
		const emptyEvents = consoleLog.mock.calls
			.slice(-8)
			.map(([line]) => JSON.parse(line));
		expect(emptyEvents.map((e) => e.status)).toEqual([
			"no_expired_rows",
			"no_expired_rows",
			"no_pending_expired_rows",
			"no_pending_expired_rows",
			"incomplete_scan",
			"incomplete_scan",
			"incomplete_scan",
			"incomplete_scan",
		]);
		expect(emptyEvents[4]).toMatchObject({
			scannedRows: 500,
			scanLimit: 500,
			coverageComplete: false,
			resumedFromCursor: false,
			scanAfterSha256: null,
			nextCursorSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(emptyEvents[6]).toMatchObject({
			scannedRows: 10,
			scanLimit: 500,
			coverageComplete: false,
			resumedFromCursor: true,
			scanAfterSha256: emptyEvents[4].nextCursorSha256,
			nextCursorSha256: null,
		});
		expect(JSON.stringify(consoleLog.mock.calls)).not.toContain("private-");

		vi.mocked(readCallCostRetentionSample).mockRejectedValueOnce(
			new Error("reader failed"),
		);
		const failed = observeCallCostRetention(db, {}, now);
		await failed.before(policy);
		await failed.after(result);
		expect(
			consoleLog.mock.calls.slice(-2).map(([line]) => JSON.parse(line).status),
		).toEqual(["measurement_unavailable", "measurement_unavailable"]);
		expect(readCallCostSettlementSample).toHaveBeenCalledTimes(2);
	} finally {
		consoleLog.mockRestore();
	}
});
