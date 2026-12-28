import { afterEach, expect, it, setSystemTime } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineAdmission } from "./scheduler-admission";

const GiB = 1024 ** 3;
const directories: string[] = [];
afterEach(() => {
	setSystemTime();
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

it("brings 20 interrupted runs back one at a time as memory allows", () => {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "resume-step-")));
	directories.push(directory);
	writeFileSync(
		join(directory, "settings.json"),
		JSON.stringify({ maxRuns: 30 }),
	);
	const configRoot = join(directory, "config");
	const lane = join(configRoot, "dispatchers", "lane");
	mkdirSync(lane, { recursive: true });
	let availableBytes = 2 * GiB;
	const guard = machineAdmission({
		directory,
		configRoot,
		freeDiskBytes: () => 500e9,
		memory: () => ({ availableBytes, pressure: "normal" }),
	});
	const path = (n: number) =>
		join(
			lane,
			`${String(n).padStart(8, "0")}-1111-4111-8111-111111111111-1.json`,
		);
	const write = (n: number, row: object) =>
		writeFileSync(path(n), JSON.stringify(row));
	const runs = Array.from({ length: 20 }, (_, n) => n + 1);
	for (const n of runs)
		write(n, { phase: "admitted", attemptId: `attempt-${n}` });
	let now = Date.parse("2026-12-28T12:00:00Z");
	setSystemTime(new Date(now));

	// Too little memory: none starts, and the status says why.
	for (const n of runs)
		expect(guard.resumeStep(path(n))).toContain("below the 5.0 GiB floor");
	expect(guard.resumeProgress()).toMatchObject({ back: 0, waiting: 20 });
	expect(guard.waitingResumes().size).toBe(20);

	// Each step lets one run back, however many ask.
	availableBytes = 12 * GiB;
	const back = new Set<number>();
	for (let step = 1; step <= 20; step++) {
		now += 30_000;
		setSystemTime(new Date(now));
		// Memory that runs short again stops the next step.
		if (step === 10) {
			availableBytes = 3 * GiB;
			expect(
				runs.filter((n) => !back.has(n) && !guard.resumeStep(path(n))),
			).toEqual([]);
			availableBytes = 12 * GiB;
		}
		const started = runs.filter(
			(n) => !back.has(n) && !guard.resumeStep(path(n)),
		);
		expect(started).toHaveLength(1);
		back.add(started[0]!);
		if (step === 7) {
			expect(guard.resumeProgress()?.summary).toBe(
				"After a restart 7 of 20 interrupted runs are back; 13 wait: interrupted runs start one every 30 s",
			);
			// New Work waits behind them.
			write(99, {});
			expect(guard.reserve(path(99)).status.holdReason).toBe(
				"13 interrupted runs come back first; new runs are held",
			);
		}
	}
	expect(back.size).toBe(20);
	expect(guard.resumeProgress()).toBeNull();
	expect(guard.reserve(path(99)).token).toBeString();
});

it("steps a lapsed run's new Attempt but not one whose turn already works", () => {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "resume-step-")));
	directories.push(directory);
	const configRoot = join(directory, "config");
	const lane = join(configRoot, "dispatchers", "lane");
	mkdirSync(lane, { recursive: true });
	let availableBytes = 12 * GiB;
	const guard = machineAdmission({
		directory,
		configRoot,
		freeDiskBytes: () => 500e9,
		memory: () => ({ availableBytes, pressure: "normal" }),
	});
	const receipt = (n: number, row: object) => {
		const path = join(lane, `${n}1111111-1111-4111-8111-111111111111-1.json`);
		writeFileSync(path, JSON.stringify(row));
		return path;
	};
	const lapsed = { phase: "deferred", outcome: "expired", repo: "/repo" };
	expect(guard.reserve(receipt(1, lapsed)).token).toBeString();
	expect(guard.reserve(receipt(2, lapsed)).status.holdReason).toContain(
		"one every 30 s",
	);
	// The host already runs this turn: it takes no memory it does not use already.
	availableBytes = 1 * GiB;
	const working = { ...lapsed, liveCheckouts: [{ repo: "/repo" }] };
	expect(guard.reserve(receipt(3, working)).token).toBeString();
});
