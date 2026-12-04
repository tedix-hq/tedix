import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countThroughput, deliverAlert, readyCount } from "./runner-watchdog";

test("delivers an alert when admissions and settlements drop but are still moving", () => {
	const root = mkdtempSync(join(tmpdir(), "runner-watchdog-"));
	const now = Date.now();
	const line = (minutesAgo: number, event = "admitted") =>
		JSON.stringify({ at: new Date(now - minutesAgo * 60_000), event });
	try {
		mkdirSync(join(root, "a"));
		mkdirSync(join(root, "b"));
		writeFileSync(
			join(root, "a", "dispatcher.log"),
			[
				line(1),
				line(3, "settled"),
				line(2, "admission-refused"),
				line(-1),
				'{"event":"admitted"',
			].join("\n"),
		);
		writeFileSync(
			join(root, "a", "dispatcher.log.1"),
			[
				line(60),
				line(70),
				line(90),
				line(60, "settled"),
				line(75, "settled"),
				line(120, "settled"),
				line(1),
			].join("\n"),
		);
		writeFileSync(join(root, "b", "dispatcher.log"), line(5));
		const throughput = countThroughput(root, now);
		expect(throughput).toEqual({
			admitted: { current: 2, previous: 3 },
			settled: { current: 1, previous: 2 },
		});
		const sent: string[] = [];
		deliverAlert(
			"Tedix runner stall",
			{ ready: 10, throughput, commits: 3 },
			[],
			(message) => sent.push(message),
		);
		expect(sent).toEqual([
			"Tedix runner stall: 10 ready Work Items; admitted runs fell from 3 to 2 per hour; settled runs fell from 2 to 1 per hour. Admitted/60m: 2. Settled/60m: 1. Commits/90m: 3.",
		]);
	} finally {
		rmSync(root, { recursive: true });
	}
});

test("uses the total from the ready-only query, not the size of the first page", () => {
	expect(
		readyCount(
			'{"data":[{"dispatchState":"ready"}],"pagination":{"total":245}}',
		),
	).toBe(245);
	expect(readyCount('{"data":[],"pagination":{"total":0}}')).toBe(0);
	expect(() => readyCount('{"error":"unavailable"}')).toThrow();
});

test("requires ready Work and tracks each alert through recovery independently", () => {
	const healthy = { current: 1, previous: 1 };
	const metrics = {
		ready: 2,
		throughput: { admitted: healthy, settled: { current: 0, previous: 0 } },
		commits: 0,
	};
	const sent: string[] = [];
	const send = (message: string) => sent.push(message);
	expect(
		deliverAlert("stall", { ...metrics, ready: 0 }, ["commits"], send),
	).toEqual([]);
	expect(
		deliverAlert("stall", { ...metrics, ready: null }, ["commits"], send),
	).toEqual(["commits"]);
	expect(sent).toEqual([]);
	expect(
		deliverAlert("stall", { ...metrics, throughput: null }, [], send),
	).toEqual(["commits"]);
	expect(sent.pop()).toContain("no commits on origin/main in 90 minutes");
	const delivered = deliverAlert("stall", metrics, ["commits"], send);
	expect(delivered).toEqual(["settled", "commits"]);
	expect(sent.pop()).toContain(
		"2 ready Work Items; no runs settled in 60 minutes.",
	);
	expect(deliverAlert("stall", metrics, delivered, send)).toEqual(delivered);
	expect(
		deliverAlert(
			"stall",
			{ ...metrics, throughput: { admitted: healthy, settled: healthy } },
			delivered,
			send,
		),
	).toEqual(["commits"]);
	expect(sent).toEqual([]);
});
