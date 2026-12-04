import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countAdmissions, readyCount, stallReasons } from "./runner-watchdog";

test("counts only recent admissions across dispatchers and rotated logs", () => {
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
				line(2, "admission-refused"),
				line(-1),
				'{"event":"admitted"',
			].join("\n"),
		);
		writeFileSync(
			join(root, "a", "dispatcher.log.1"),
			[line(60), line(45), line(1)].join("\n"),
		);
		writeFileSync(join(root, "b", "dispatcher.log"), line(5));
		expect(countAdmissions(root, now)).toBe(3);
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

test("requires ready Work and at least one known stall", () => {
	expect(stallReasons({ ready: 0, admissions: 0, commits: 0 })).toEqual([]);
	expect(stallReasons({ ready: null, admissions: 0, commits: 0 })).toEqual([]);
	expect(stallReasons({ ready: 2, admissions: null, commits: null })).toEqual(
		[],
	);
	expect(stallReasons({ ready: 2, admissions: 1, commits: 1 })).toEqual([]);
	expect(stallReasons({ ready: 2, admissions: 0, commits: 1 })).toEqual([
		"no admissions in 60 minutes",
	]);
	expect(stallReasons({ ready: 2, admissions: null, commits: 0 })).toEqual([
		"no commits on origin/main in 90 minutes",
	]);
});
