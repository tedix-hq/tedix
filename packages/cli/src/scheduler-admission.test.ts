import { afterEach, expect, it } from "bun:test";
import { fork } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginFileLock } from "./local-file-lock";
import type { MachineMemory } from "./machine-memory";
import { machineAdmission } from "./scheduler-admission";

const directories: string[] = [];
afterEach(() => {
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
function fixture(maxRuns = 2) {
	const directory = mkdtempSync(join(tmpdir(), "machine-admission-"));
	directories.push(directory);
	writeFileSync(join(directory, "settings.json"), JSON.stringify({ maxRuns }));
	const options = {
		directory,
		configRoot: join(directory, "config"),
		freeDiskBytes: () => 200_000_000_000,
		memory: (): MachineMemory => ({
			availableBytes: 32 * 1024 ** 3,
			pressure: "normal",
		}),
	};
	return { directory, options, guard: machineAdmission(options) };
}

it("registers a test config root only in the isolated machine store", () => {
	const { directory, options } = fixture();
	const home = join(directory, "home");
	const live = join(home, ".tedix", "machine-admission");
	const liveState = join(live, "state.json");
	const original = JSON.stringify({ roots: [], reservations: {} });
	mkdirSync(live, { recursive: true });
	writeFileSync(liveState, original);
	const source = `
import { machineAdmission } from ${JSON.stringify(new URL("./scheduler-admission.ts", import.meta.url).pathname)};
const status = machineAdmission({ freeDiskBytes: () => 200_000_000_000, memory: () => ({ availableBytes: 32 * 1024 ** 3, pressure: "normal" }) }).status();
if (status.holdReason) throw new Error(status.holdReason);
`;
	const child = Bun.spawnSync([process.execPath, "-e", source], {
		env: {
			...process.env,
			HOME: home,
			NODE_ENV: "production",
			TEDIX_CONFIG_DIR: options.configRoot,
			TEDIX_TEST_MACHINE_ADMISSION_DIR: directory,
		},
	});
	expect(child.stderr.toString()).toBe("");
	expect(child.exitCode).toBe(0);
	expect(
		JSON.parse(readFileSync(join(directory, "state.json"), "utf8")),
	).toMatchObject({
		roots: [options.configRoot],
	});
	expect(readFileSync(liveState, "utf8")).toBe(original);
});

it("holds new runs below the disk floor and admits them when space recovers", () => {
	const { directory, options } = fixture();
	let available = 99_000_000_000;
	const guard = machineAdmission({
		...options,
		freeDiskBytes: () => available,
	});
	const receipt = join(directory, "next.json");
	const holdReason =
		"Free disk space 99.0 GB is below the 100 GB floor; new runs are held";
	expect(guard.status()).toMatchObject({
		count: 0,
		availableDiskBytes: available,
		minAvailableDiskBytes: 100_000_000_000,
		holdReason,
	});
	const held = guard.reserve(receipt);
	expect(held.token).toBeUndefined();
	expect(held.status.holdReason).toBe(holdReason);

	writeFileSync(
		join(directory, "settings.json"),
		JSON.stringify({ minAvailableDiskBytes: 90_000_000_000 }),
	);
	const reserved = guard.reserve(receipt);
	expect(reserved.status).toMatchObject({ count: 1, holdReason: null });
	expect(reserved.token).toBeDefined();
	available = 89_000_000_000;
	expect(reserved.claimExecutor?.("executor", 1)).toContain("90 GB floor");
	available = 91_000_000_000;
	expect(reserved.claimExecutor?.("executor", 1)).toBeNull();
	reserved.release?.();
});

it("shares one account slot across harnesses without combining tenants", () => {
	const { directory, options, guard } = fixture(4);
	const otherGuard = machineAdmission(options);
	const firstPath = join(directory, "direct.json");
	const first = guard.reserve(firstPath);
	const waiting = otherGuard.reserve(join(directory, "hosted.json"));
	const separate = guard.reserve(join(directory, "other-tenant.json"));
	const shared = { name: "account", key: '["org-a","account"]', cap: 1 };
	expect(first.claimExecutor?.("direct", undefined, shared)).toBeNull();
	expect(waiting.claimExecutor?.("hosted", undefined, shared)).toContain("1/1");
	expect(
		separate.claimExecutor?.("hosted", undefined, {
			...shared,
			key: '["org-b","account"]',
		}),
	).toBeNull();
	writeFileSync(
		firstPath,
		JSON.stringify({
			phase: "running",
			attemptId: "live",
			sharedAccountSlot: shared.key,
		}),
	);
	first.release?.();
	expect(waiting.claimExecutor?.("hosted", undefined, shared)).toContain("1/1");
	writeFileSync(firstPath, JSON.stringify({ phase: "settled" }));
	expect(waiting.claimExecutor?.("hosted", undefined, shared)).toBeNull();
	waiting.release?.();
	separate.release?.();
});

it("samples memory without the lock and counts a reservation made during sampling", () => {
	const { directory, options, guard } = fixture(1);
	const checking = machineAdmission({
		...options,
		memory: () => {
			const probe = beginFileLock(join(directory, "lock"));
			try {
				if (!probe.ready()) throw new Error("Memory sampled under the lock");
			} finally {
				probe.release();
			}
			const other = guard.reserve(join(directory, "other.json"));
			if (!other.release) throw new Error(other.status.holdReason ?? undefined);
			return options.memory();
		},
	});

	expect(checking.reserve(join(directory, "next.json"))).toMatchObject({
		status: { count: 1, holdReason: expect.stringContaining("cap reached") },
	});
});

it("counts a live legacy receipt and reclaims its slot when it settles", () => {
	const { options, guard } = fixture(1);
	const lane = join(options.configRoot, "dispatchers", "lane");
	mkdirSync(lane, { recursive: true });
	const receipt = join(lane, "11111111-1111-4111-8111-111111111111-1.json");
	writeFileSync(
		receipt,
		JSON.stringify({ phase: "running", attemptId: "legacy" }),
	);
	expect(guard.status()).toMatchObject({
		count: 1,
		holdReason: expect.stringContaining("cap reached"),
	});
	writeFileSync(
		receipt,
		JSON.stringify({ phase: "settled", pid: process.pid }),
	);
	expect(guard.status()).toMatchObject({ count: 0, holdReason: null });
});

it("reclaims a dead child's slot after its runner releases it", () => {
	const { options, guard } = fixture(1);
	const lane = join(options.configRoot, "dispatchers", "lane");
	mkdirSync(lane, { recursive: true });
	const receipt = join(lane, "11111111-1111-4111-8111-111111111111-1.json");
	const reservation = guard.reserve(receipt);
	expect(reservation.token).toBeDefined();
	// Larger than the supported systems' PID limit, but valid for kill(pid, 0).
	writeFileSync(
		receipt,
		JSON.stringify({
			phase: "settling",
			attemptId: "unsettled",
			pid: 2 ** 30,
			machineReservation: reservation.token,
		}),
	);
	expect(guard.status()).toMatchObject({
		count: 1,
		holdReason: expect.stringContaining("cap reached"),
	});
	reservation.release?.();
	expect(guard.status()).toMatchObject({ count: 0, holdReason: null });
	// A fresh store must also skip the same stale file during discovery.
	expect(
		machineAdmission({ ...options, directory: join(lane, "scan") }).status(),
	).toMatchObject({ count: 0, holdReason: null });
});

it("atomically caps racing runner processes and reclaims crashed preparations", async () => {
	const { directory, options, guard } = fixture();
	const source = join(directory, "runner.ts");
	writeFileSync(
		source,
		`
import { machineAdmission } from ${JSON.stringify(new URL("./scheduler-admission.ts", import.meta.url).pathname)};
const guard = machineAdmission({ directory: process.argv[2], configRoot: process.argv[3], freeDiskBytes: () => 200_000_000_000, memory: () => ({ availableBytes: 32 * 1024 ** 3, pressure: "normal" }) });
let reservation;
process.on("message", () => {
 reservation = guard.reserve(process.argv[4]);
 process.send({ admitted: !!reservation.release, status: reservation.status });
});
process.send("ready");
`,
	);
	const children = Array.from({ length: 6 }, (_, index) =>
		fork(
			source,
			[
				directory,
				`${options.configRoot}-${index}`,
				join(directory, `run-${index}.json`),
			],
			{
				execPath: process.execPath,
				stdio: ["ignore", "ignore", "inherit", "ipc"],
			},
		),
	);
	try {
		await Promise.all(children.map((child) => once(child, "message")));
		const replies = children.map((child) => once(child, "message"));
		for (const child of children) child.send("reserve");
		const results = (await Promise.all(replies)).map(
			([reply]) => reply as { admitted: boolean },
		);
		expect(results.filter((reply) => reply.admitted)).toHaveLength(2);
		expect(guard.status()).toMatchObject({
			count: 2,
			cap: 2,
			holdReason: expect.stringContaining("cap reached"),
		});
	} finally {
		await Promise.all(
			children.map(async (child) => {
				const exited = once(child, "exit");
				child.kill("SIGKILL");
				await exited;
			}),
		);
	}
	expect(guard.status()).toMatchObject({ count: 0, holdReason: null });
	const next = guard.reserve(join(directory, "next.json"));
	expect(next.release).toBeDefined();
	next.release!();
	expect(guard.status().count).toBe(0);
});

it("pauses the lowest-priority run for urgent Work and keeps its slot until it resumes", () => {
	const { directory, options, guard } = fixture(2);
	const lane = join(options.configRoot, "dispatchers", "lane");
	mkdirSync(lane, { recursive: true });
	const run = (n: number, priority: string, extra = {}) => {
		const path = join(lane, `${n}1111111-1111-4111-8111-111111111111-1.json`);
		writeFileSync(
			path,
			JSON.stringify({
				itemId: `item-${n}`,
				phase: "running",
				attemptId: `attempt-${n}`,
				pid: process.pid,
				pausable: true,
				priority,
				startedAt: n,
				...extra,
			}),
		);
		return path;
	};
	const urgent = {
		itemId: "urgent",
		title: "Fix",
		receipt: join(directory, "urgent.json"),
	};
	const other = join(directory, "other.json");

	// High-priority runs and runs that cannot pause are never chosen.
	run(1, "high");
	run(2, "low", { pausable: false });
	expect(guard.requestPreemption(urgent)).toBeNull();
	const normal = run(1, "normal");
	const low = run(2, "low");

	expect(guard.requestPreemption(urgent)).toMatchObject({
		itemId: "item-2",
		receipt: low,
	});
	// Asking again names the same run instead of pausing a second one.
	expect(guard.requestPreemption(urgent)).toMatchObject({ itemId: "item-2" });
	expect(guard.preemptionFor(low)).toMatchObject({
		urgentItemId: "urgent",
		urgentTitle: "Fix",
	});
	expect(guard.preemptionFor(normal)).toBeNull();

	guard.answerPreemption(low, true);
	writeFileSync(
		low,
		JSON.stringify({
			itemId: "item-2",
			phase: "paused",
			attemptId: "attempt-2",
		}),
	);
	// The freed slot goes to the urgent Work, not to other new runs.
	expect(guard.reserve(other).release).toBeUndefined();
	expect(guard.canResume(low)).toBe(false);
	const started = guard.reserve(urgent.receipt);
	expect(started.release).toBeDefined();

	// Once urgent Work runs, a freed slot goes to the paused run first.
	rmSync(normal);
	expect(guard.reserve(other).release).toBeUndefined();
	expect(guard.canResume(low)).toBe(true);
	started.release?.();
});

it("drops a declined pause request so urgent Work can ask another run", () => {
	const { directory, options, guard } = fixture(1);
	const lane = join(options.configRoot, "dispatchers", "lane");
	mkdirSync(lane, { recursive: true });
	const path = join(lane, "11111111-1111-4111-8111-111111111111-1.json");
	writeFileSync(
		path,
		JSON.stringify({
			itemId: "item-1",
			phase: "running",
			attemptId: "a",
			pid: process.pid,
			pausable: true,
			priority: "normal",
		}),
	);
	const urgent = { itemId: "urgent", receipt: join(directory, "urgent.json") };
	expect(guard.requestPreemption(urgent)).toMatchObject({ itemId: "item-1" });
	guard.answerPreemption(path, false);
	expect(guard.preemptionFor(path)).toBeNull();
	expect(guard.status().holdReason).toBe(
		"Machine run cap reached (1/1); new runs are held",
	);
});
