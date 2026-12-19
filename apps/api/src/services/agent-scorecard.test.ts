import { describe, expect, it } from "vite-plus/test";
import { summarizeTediScorecard } from "./agent-scorecard";

type Activity = Parameters<typeof summarizeTediScorecard>[0];

const activity = (codeRuns: unknown[]) =>
	({
		agents: [{ id: "tedi-1", name: "Tedi", fallbackName: "tedi" }],
		homeRuns: [],
		codeRuns,
		machineCalls: [],
		usage: [],
		ledger: [],
	}) as unknown as Activity;

const completed = {
	id: "run-1",
	tediId: "tedi-1",
	status: "completed",
	startedAt: "2026-12-19T10:00:00.000Z",
	finishedAt: "2026-12-19T10:01:00.000Z",
};

describe("tedi scorecard duration", () => {
	it("ignores a queued run that has not started", () => {
		const [row] = summarizeTediScorecard(
			activity([
				completed,
				{
					id: "run-2",
					tediId: "tedi-1",
					status: "queued",
					startedAt: null,
					finishedAt: null,
				},
			]),
			Date.parse("2026-12-19T11:00:00.000Z"),
		);
		expect(row?.durationMs).toBe(60_000);
	});

	it("is unknown when a finished run has no start", () => {
		const [row] = summarizeTediScorecard(
			activity([
				completed,
				{ ...completed, id: "run-2", startedAt: null, status: "failed" },
			]),
			Date.parse("2026-12-19T11:00:00.000Z"),
		);
		expect(row?.durationMs).toBeNull();
	});
});
