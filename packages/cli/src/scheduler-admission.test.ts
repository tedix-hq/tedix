import type { ComputerLimits } from "@tedix/api-contract/schemas/computer-limits";
import { saveComputerLimits } from "./computer-limits";
import { afterEach, expect, it } from "bun:test";
import { fork } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { MachineMemory } from "./machine-memory";
import { refreshReceiptIndex } from "./receipt-index";
import { machineAdmission } from "./scheduler-admission";
import { PREPARING_ELSEWHERE } from "./scheduler-admission-checks";

const admissionImport = `import { machineAdmission } from ${JSON.stringify(new URL("./scheduler-admission.ts", import.meta.url).pathname)};`;
const healthyMemory: MachineMemory = {
	availableBytes: 32 * 1024 ** 3,
	pressure: "normal",
};
const freeDiskBytes = 200_000_000_000;
const childProbes = `freeDiskBytes: () => ${freeDiskBytes}, memory: () => (${JSON.stringify(healthyMemory)})`;
const directories: string[] = [];
afterEach(() => {
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function writeJson(path: string, value: object) {
	writeFileSync(path, JSON.stringify(value));
}

function fixture(maxRuns = 2) {
	// In tests the guard resolves symlinks, and macOS keeps its temporary folder
	// behind one. The receipt index is keyed by path, so use the resolved path.
	const directory = realpathSync(
		mkdtempSync(join(tmpdir(), "machine-admission-")),
	);
	directories.push(directory);
	const configRoot = join(directory, "config");
	const settings = (limits: ComputerLimits) =>
		saveComputerLimits(
			{ workspace: "test", organization: "org_test" },
			limits,
			directory,
		);
	settings({ maxRuns });
	const options = {
		directory,
		configRoot,
		freeDiskBytes: () => freeDiskBytes,
		memory: () => healthyMemory,
	};
	const lane = join(options.configRoot, "dispatchers", "lane");
	mkdirSync(lane, { recursive: true });
	const receipt = (n = 1) =>
		join(lane, `${n}1111111-1111-4111-8111-111111111111-1.json`);
	return {
		directory,
		settings,
		options,
		guard: machineAdmission(options),
		receipt,
	};
}

function writeRunningReceipt(path: string, priority: string, pausable = true) {
	writeJson(path, {
		itemId: basename(path),
		phase: "running",
		attemptId: "running-attempt",
		pid: process.pid,
		pausable,
		priority,
	});
}

it("reads test receipts without touching the live machine store", () => {
	const { directory, options, receipt } = fixture();
	const home = join(directory, "home");
	const live = join(home, ".tedix", "machine-admission");
	const liveState = join(live, "state.json");
	const original = JSON.stringify({ roots: [], reservations: {} });
	mkdirSync(live, { recursive: true });
	writeFileSync(liveState, original);
	writeJson(receipt(), { phase: "running", attemptId: "test-attempt" });
	const source = `
${admissionImport}
console.log(machineAdmission({ ${childProbes} }).status().count);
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
	expect(child.exitCode).toBe(0);
	expect(child.stdout.toString().trim()).toBe("1");
	expect(readFileSync(liveState, "utf8")).toBe(original);
});

it("reserves disk across dispatchers until a checkout finishes preparing", () => {
	const { options, settings, receipt } = fixture(3);
	settings({ checkoutRoomGB: 60 });
	const first = machineAdmission(options).reserve(receipt());
	const other = machineAdmission(options);
	expect(first.token).toBeDefined();
	expect(other.reserve(receipt(2)).token).toBeUndefined();
	writeJson(receipt(), { machineReservation: first.token, phase: "preparing" });
	expect(other.reserve(receipt(2)).token).toBeUndefined();
	expect(first.claimExecutor?.("executor", 1)).toBeNull();
	writeRunningReceipt(receipt(), "normal");
	expect(other.reserve(receipt(2)).token).toBeDefined();
});

it("lets one of two runners prepare the same Work until the first has an Attempt", () => {
	const { options, receipt } = fixture(3);
	const otherLane = join(options.configRoot, "dispatchers", "other-lane");
	mkdirSync(otherLane, { recursive: true });
	const otherReceipt = join(otherLane, basename(receipt()));
	const first = machineAdmission(options).reserve(receipt());
	const other = machineAdmission(options);
	expect(first.token).toBeDefined();
	expect(other.reserve(otherReceipt).status.holdReason).toBe(
		PREPARING_ELSEWHERE,
	);
	writeJson(receipt(), { machineReservation: first.token, phase: "preparing" });
	expect(other.reserve(otherReceipt).status.holdReason).toBe(
		PREPARING_ELSEWHERE,
	);
	// Other Work is not held, and a failed preparation frees this one.
	const unrelated = other.reserve(join(otherLane, basename(receipt(2))));
	expect(unrelated.token).toBeDefined();
	first.release?.();
	expect(other.reserve(otherReceipt).token).toBeDefined();
});

it("rechecks the configured disk floor before reserving and claiming an executor", () => {
	const { options, settings, receipt } = fixture();
	let available = 99_000_000_000;
	const guard = machineAdmission({
		...options,
		freeDiskBytes: () => available,
	});
	const held = guard.reserve(receipt());
	expect(held.token).toBeUndefined();
	expect(held.status.holdReason).toContain("100 GB floor");

	settings({ maxRuns: 2, minFreeDiskGB: 90 });
	const reserved = guard.reserve(receipt());
	available = 89_000_000_000;
	expect(reserved.claimExecutor?.("executor", 1)).toContain("90 GB floor");
	available = 91_000_000_000;
	expect(reserved.claimExecutor?.("executor", 1)).toBeNull();
	reserved.release?.();
});

it("uses the most careful limit of the organizations a computer works for", () => {
	const { options, settings } = fixture();
	settings({ minFreeDiskGB: 50, maxRuns: 20 });
	const save = (organization: string, limits?: ComputerLimits) =>
		saveComputerLimits(
			{ workspace: "test", organization },
			limits,
			options.directory,
		);
	save("org_unset");
	expect(machineAdmission(options).status()).toMatchObject({
		cap: 20,
		minAvailableDiskBytes: 50e9,
	});
	save("org_other", { minFreeDiskGB: 80, maxRuns: 5 });
	expect(machineAdmission(options).status()).toMatchObject({
		cap: 5,
		minAvailableDiskBytes: 80e9,
	});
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
	expect(otherGuard.sharedAccountLoad()?.get(shared.key)).toBe(1);
	expect(waiting.claimExecutor?.("hosted", undefined, shared)).toContain("1/1");
	expect(
		separate.claimExecutor?.("hosted", undefined, {
			...shared,
			key: '["org-b","account"]',
		}),
	).toBeNull();
	writeJson(firstPath, {
		phase: "running",
		attemptId: "live",
		sharedAccountSlot: shared.key,
	});
	first.release?.();
	expect(otherGuard.sharedAccountLoad()?.get(shared.key)).toBe(1);
	expect(waiting.claimExecutor?.("hosted", undefined, shared)).toContain("1/1");
	writeJson(firstPath, { phase: "settled" });
	expect(otherGuard.sharedAccountLoad()?.has(shared.key)).toBe(false);
	expect(waiting.claimExecutor?.("hosted", undefined, shared)).toBeNull();
	waiting.release?.();
	separate.release?.();
});

it("samples memory without the lock and counts a reservation made during sampling", () => {
	const { options, guard, receipt } = fixture(1);
	const checking = machineAdmission({
		...options,
		memory: () => {
			guard.reserve(receipt(2));
			return options.memory();
		},
	});

	expect(checking.reserve(receipt()).status).toMatchObject({
		count: 1,
		holdReason: expect.stringContaining("cap reached"),
	});
});

it("counts a live legacy receipt and reclaims its slot when it settles", () => {
	const { guard, receipt } = fixture(1);
	writeJson(receipt(), { phase: "running", attemptId: "legacy" });
	expect(guard.reserve(receipt(2)).token).toBeUndefined();
	writeJson(receipt(), { phase: "settled", pid: process.pid });
	expect(guard.reserve(receipt(2)).token).toBeDefined();
});

it("finds an unregistered run in the background without holding the event loop", async () => {
	const { directory, options, receipt } = fixture(1);
	const dispatchers = join(options.configRoot, "dispatchers");
	const guard = machineAdmission({ ...options, background: true });
	for (let n = 0; n < 200; n++)
		writeJson(
			join(
				dispatchers,
				"lane",
				`00000000-0000-4000-8000-${String(n).padStart(12, "0")}-1.json`,
			),
			{ phase: "settled", attemptId: "ended" },
		);
	expect(guard.status().count).toBe(0);
	// A run an older CLI started, after the store's last scan went stale.
	writeRunningReceipt(receipt(), "normal");
	const statePath = join(directory, "state.json");
	writeJson(statePath, {
		...JSON.parse(readFileSync(statePath, "utf8")),
		scannedAt: 1,
	});
	expect(guard.status().count).toBe(0);
	// Counts event loop turns, not time: a fast refresh can end between timers.
	let turns = 0;
	let counting = setImmediate(function count() {
		turns++;
		counting = setImmediate(count);
	});
	await refreshReceiptIndex(dispatchers);
	clearImmediate(counting);
	expect(turns).toBeGreaterThan(1);
	expect(guard.status().count).toBe(1);
	expect(guard.reserve(receipt(2)).token).toBeUndefined();
	// A receipt that cannot be read holds new runs until it is repaired.
	writeFileSync(receipt(), "{");
	expect(guard.status().holdReason).toContain("admission check failed");
});

it("reclaims a dead child's slot after its runner releases it", () => {
	const { directory, options, guard, receipt } = fixture(1);
	const reservation = guard.reserve(receipt());
	// Larger than the supported systems' PID limit, but valid for kill(pid, 0).
	writeJson(receipt(), {
		phase: "settling",
		attemptId: "unsettled",
		pid: 2 ** 30,
		machineReservation: reservation.token,
	});
	expect(guard.reserve(receipt(2)).token).toBeUndefined();
	reservation.release?.();
	expect(guard.reserve(receipt(2)).token).toBeDefined();
	// A fresh store must also skip the same stale file during discovery.
	expect(
		machineAdmission({
			...options,
			directory: join(directory, "scan"),
		}).status().count,
	).toBe(0);
});

it("atomically caps racing runner processes and reclaims crashed preparations", async () => {
	const { directory, options, guard } = fixture();
	const source = join(directory, "runner.ts");
	writeFileSync(
		source,
		`
${admissionImport}
const guard = machineAdmission({ directory: process.argv[2], configRoot: process.argv[3], ${childProbes} });
process.on("message", () => {
	process.send(Boolean(guard.reserve(process.argv[4]).token));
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
		expect(
			(await Promise.all(replies)).filter(([admitted]) => admitted),
		).toHaveLength(2);
	} finally {
		await Promise.all(
			children.map(async (child) => {
				const exited = once(child, "exit");
				child.kill("SIGKILL");
				await exited;
			}),
		);
	}
	expect(guard.reserve(join(directory, "next.json"))).toMatchObject({
		token: expect.any(String),
		status: { count: 1 },
	});
});

it("serializes state saves even when a runner misses an incumbent claim", async () => {
	const { directory, options, guard } = fixture(1);
	const source = join(directory, "contender.ts");
	writeFileSync(
		source,
		`
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
${admissionImport}
const [, configRoot, role] = process.argv.slice(2);
const directory = fs.realpathSync(process.argv[2]);
const guard = machineAdmission({ directory, configRoot, ${childProbes} });
if (role === "first") {
	const write = fs.writeFileSync;
	spyOn(fs, "writeFileSync").mockImplementation((path, ...args) => {
		write(path, ...args);
		if (path !== join(directory, "state.json.tmp")) return;
		process.send("staged");
		fs.readSync(0, Buffer.alloc(1), 0, 1);
	});
} else {
	const list = fs.readdirSync;
	// Simulate a lock directory scan that did not return the incumbent.
	spyOn(fs, "readdirSync").mockImplementation((path, ...args) =>
		path === join(directory, "lock") && args.length === 0 ? [] : list(path, ...args)
	);
	const wait = Atomics.wait;
	spyOn(Atomics, "wait").mockImplementationOnce((...args) => {
		process.send("waiting");
		return wait(...args);
	});
}
const { token, status } = guard.reserve(join(directory, role + ".json"));
process.send({ admitted: Boolean(token), holdReason: status.holdReason });
process.on("message", () => {});
`,
	);
	const start = (role: string) =>
		fork(source, [directory, options.configRoot, role], {
			execPath: process.execPath,
			stdio: ["pipe", "ignore", "inherit", "ipc"],
		});
	const first = start("first");
	const children = [first];
	try {
		const [staged] = await once(first, "message");
		expect(staged).toBe("staged");
		const second = start("second");
		children.push(second);
		const [secondEvent] = await once(second, "message");
		const firstResult = once(first, "message");
		const secondResult =
			secondEvent === "waiting" ? once(second, "message") : [secondEvent];
		first.stdin!.end("x");
		const [firstReply] = await firstResult;
		const [secondReply] = await secondResult;
		expect(firstReply).toEqual({ admitted: true, holdReason: null });
		expect(secondReply).toEqual({
			admitted: false,
			holdReason: expect.stringContaining("Machine run cap reached"),
		});
		expect(guard.status().count).toBe(1);
	} finally {
		await Promise.all(
			children.map(async (child) => {
				if (child.exitCode !== null || child.signalCode !== null) return;
				const exited = once(child, "exit");
				child.kill("SIGKILL");
				await exited;
			}),
		);
	}
}, 15_000);

it("pauses the lowest-priority run for urgent Work and keeps its slot until it resumes", () => {
	const { directory, guard, receipt } = fixture();
	const normal = receipt();
	const low = receipt(2);
	const urgent = {
		itemId: "urgent",
		title: "Fix",
		receipt: join(directory, "urgent.json"),
	};
	const other = join(directory, "other.json");

	// High-priority runs and runs that cannot pause are never chosen.
	writeRunningReceipt(normal, "high");
	writeRunningReceipt(low, "low", false);
	expect(guard.requestPreemption(urgent)).toBeNull();
	writeRunningReceipt(normal, "normal");
	writeRunningReceipt(low, "low");

	expect(guard.requestPreemption(urgent)?.receipt).toBe(low);
	// Asking again names the same run instead of pausing a second one.
	expect(guard.requestPreemption(urgent)?.receipt).toBe(low);
	expect(guard.preemptionFor(low)).toMatchObject({
		urgentItemId: "urgent",
		urgentTitle: "Fix",
	});
	expect(guard.preemptionFor(normal)).toBeNull();

	guard.answerPreemption(low, true);
	writeJson(low, { phase: "paused" });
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

it("drops a declined pause request without freeing the running slot", () => {
	const { directory, guard, receipt } = fixture(1);
	const path = receipt();
	writeRunningReceipt(path, "normal");
	const urgent = { itemId: "urgent", receipt: join(directory, "urgent.json") };
	guard.requestPreemption(urgent);
	expect(guard.preemptionFor(path)?.urgentItemId).toBe(urgent.itemId);
	guard.answerPreemption(path, false);
	expect(guard.preemptionFor(path)).toBeNull();
	expect(guard.reserve(urgent.receipt).token).toBeUndefined();
});
