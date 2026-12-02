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

it("correlates exact protected rows and records settlement, loss and failed measurements separately", async () => {
	const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		const rows = ["visible", "charged", "absent", "changed"].map((id) => ({
			id: `private-${id}`,
			gatewayLogId: `private-log-${id}`,
			orgId: "private-organization",
			pending: true,
			settled: false,
		}));
		vi.mocked(readCallCostRetentionSample).mockResolvedValueOnce(rows);
		vi.mocked(readCallCostSettlementSample).mockResolvedValueOnce([
			rows[0]!,
			{ ...rows[1]!, pending: false, settled: true },
			{ ...rows[3]!, orgId: "other-organization" },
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
		});
		expect(after).toMatchObject({
			status: "measured",
			phase: "after",
			observationId: before.observationId,
			cutoff: before.cutoff,
			rows: before.rows.map((row: object, index: number) => ({
				...row,
				state: ["pending", "settled", "missing", "changed"][index],
			})),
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
		expect(readCallCostSettlementSample).toHaveBeenCalledTimes(1);
	} finally {
		consoleLog.mockRestore();
	}
});
