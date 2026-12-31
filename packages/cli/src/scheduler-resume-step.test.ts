import { saveComputerLimits } from "./computer-limits";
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
	const configRoot = join(directory, "config");
	saveComputerLimits(
		{ workspace: "test", organization: "org_test" },
		{ maxRuns: 30 },
		directory,
	);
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
				"After a restart 7 of 20 interrupted runs are back; 13 wait: interrupted runs start one every 20 s",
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
		"one every 20 s",
	);
	// The host already runs this turn: it takes no memory it does not use already.
	availableBytes = 1 * GiB;
	const working = { ...lapsed, liveCheckouts: [{ repo: "/repo" }] };
	expect(guard.reserve(receipt(3, working)).token).toBeString();
});

it("starts urgent Work between returning runs, faster with plenty of memory", () => {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "resume-step-")));
	directories.push(directory);
	const configRoot = join(directory, "config");
	const lane = join(configRoot, "dispatchers", "lane");
	mkdirSync(lane, { recursive: true });
	let availableBytes = 40 * GiB;
	const guard = machineAdmission({
		directory,
		configRoot,
		freeDiskBytes: () => 500e9,
		memory: () => ({ availableBytes, pressure: "normal" }),
	});
	const path = (n: number) =>
		join(lane, `${n}1111111-1111-4111-8111-111111111111-1.json`);
	for (const n of [1, 2, 3])
		writeFileSync(
			path(n),
			JSON.stringify({ phase: "deferred", outcome: "expired", repo: "/repo" }),
		);
	let now = Date.parse("2026-12-28T16:00:00Z");
	const after = (ms: number) => setSystemTime(new Date((now += ms)));
	const urgent = () => guard.reserve(path(9), false, true);
	after(0);

	expect(guard.reserve(path(1)).token).toBeString();
	expect(guard.reserve(path(2)).status.holdReason).toContain("one every 10 s");
	guard.reserve(path(3));
	expect(urgent().status.holdReason).toContain("one every 10 s");

	// The next step is the urgent Work's, offered without a pass.
	after(10_000);
	expect(guard.reserve(path(2)).status.holdReason).toBe(
		"urgent Work starts next",
	);
	expect(guard.resumeTurn(lane)).toBe(path(9));
	expect(urgent().token).toBeString();
	guard.endResumeTurn(path(9));

	// Under the floor nothing starts, urgent or not.
	after(10_000);
	availableBytes = 4 * GiB;
	expect(guard.resumeTurn(lane)).toBeNull();
	expect(guard.reserve(path(8), false, true).token).toBeUndefined();
	availableBytes = 40 * GiB;

	// Waiting runs stay counted however long a pass takes.
	for (let minute = 0; minute < 5; minute++) {
		after(60_000);
		availableBytes = 4 * GiB;
		guard.resumeTurn(lane);
		availableBytes = 40 * GiB;
	}
	expect(guard.resumeProgress()).toMatchObject({ back: 1, waiting: 2 });

	// A run that does not ask for its step holds nothing back.
	const turn = guard.resumeTurn(lane)!;
	guard.endResumeTurn(turn);
	expect(guard.resumeProgress()?.waiting).toBe(1);
});
