import { afterEach, expect, it } from "bun:test";
import { fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineAdmission, type MachineMemory } from "./lane-machine-admission";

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
		load: () => ({ load1: 0, cores: 8 }),
		memory: (): MachineMemory => ({
			availableBytes: 32 * 1024 ** 3,
			pressure: "normal",
		}),
	};
	return { directory, options, guard: machineAdmission(options) };
}

it.each(["directory", "symlink", "dangling symlink"])(
	"isolates tests from a live store configured as a %s",
	(kind) => {
		const { directory } = fixture();
		const home = join(directory, "home");
		const live = join(home, ".tedix", "machine-admission");
		const destination =
			kind === "directory" ? live : join(directory, "live-target");
		const lock = join(destination, "lock");
		const state = join(destination, "state.json");
		const alias = join(directory, "alias");
		if (kind !== "dangling symlink") {
			mkdirSync(lock, { recursive: true });
			writeFileSync(state, "live state");
			writeFileSync(join(lock, "live-claim.json"), "live claim");
		}
		if (kind !== "directory") {
			mkdirSync(join(home, ".tedix"), { recursive: true });
			symlinkSync("../../live-target", live, "dir");
		}
		symlinkSync(live, alias, "junction");
		const fixtureStore = join(directory, "linked-fixture");
		mkdirSync(fixtureStore);
		symlinkSync(lock, join(fixtureStore, "lock"), "junction");

		const child = spawnSync(
			process.execPath,
			[
				"-e",
				`
		import assert from "node:assert/strict";
		import { machineAdmission } from ${JSON.stringify(new URL("./lane-machine-admission.ts", import.meta.url).pathname)};
		const memory = () => ({ availableBytes: 32 * 1024 ** 3, pressure: "normal" });
		assert.equal(machineAdmission({ memory, load: () => ({ load1: 0, cores: 8 }) }).status().cap, 2);
		assert.throws(() => machineAdmission({ directory: ${JSON.stringify(live)} }), /cannot use the live store/);
		assert.throws(() => machineAdmission({ directory: ${JSON.stringify(join(alias, "new"))} }), /cannot use the live store/);
		assert.throws(() => machineAdmission({ directory: ${JSON.stringify(fixtureStore)} }), /cannot use the live store/);
		process.env.TEDIX_TEST_MACHINE_ADMISSION_DIR = ${JSON.stringify(destination)};
		assert.throws(() => machineAdmission(), /cannot use the live store/);
		delete process.env.TEDIX_TEST_MACHINE_ADMISSION_DIR;
		assert.throws(() => machineAdmission(), /require an isolated store/);
	`,
			],
			{
				env: {
					...process.env,
					HOME: home,
					USERPROFILE: home,
					NODE_ENV: "test",
					TEDIX_TEST_MACHINE_ADMISSION_DIR: directory,
				},
				encoding: "utf8",
				timeout: 5000,
			},
		);
		expect(child.error).toBeUndefined();
		expect(child.stderr).toBe("");
		expect(child.status).toBe(0);
		if (kind === "dangling symlink") {
			expect(existsSync(destination)).toBe(false);
		} else {
			expect(readFileSync(state, "utf8")).toBe("live state");
			expect(readdirSync(lock)).toEqual(["live-claim.json"]);
		}
	},
);

it("atomically caps racing runner processes and reclaims crashed preparations", async () => {
	const { directory, options, guard } = fixture();
	const source = join(directory, "runner.ts");
	writeFileSync(
		source,
		`
import { machineAdmission } from ${JSON.stringify(new URL("./lane-machine-admission.ts", import.meta.url).pathname)};
const guard = machineAdmission({ directory: process.argv[2], configRoot: process.argv[3], memory: () => ({ availableBytes: 32 * 1024 ** 3, pressure: "normal" }), load: () => ({ load1: 0, cores: 8 }) });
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

it("counts retained native turns across roots once and allows their continuation during a hold", () => {
	const { directory, options, guard } = fixture(1);
	const folder = join(options.configRoot, "dispatchers", "lane");
	mkdirSync(folder, { recursive: true });
	const receipt = join(folder, "00000000-0000-4000-8000-000000000001-1.json");
	writeFileSync(
		receipt,
		JSON.stringify({
			phase: "running",
			attemptId: "attempt",
			pid: process.pid,
		}),
	);
	expect(guard.status()).toMatchObject({ count: 1, cap: 1 });
	const sibling = machineAdmission({
		...options,
		configRoot: join(directory, "other"),
		memory: () => ({ availableBytes: 32 * 1024 ** 3, pressure: "warning" }),
	});
	expect(sibling.reserve(join(directory, "new.json")).release).toBeUndefined();
	const adopted = sibling.reserve(receipt, true);
	expect(adopted.release).toBeDefined();
	expect(sibling.status().count).toBe(1);
	adopted.release!();
	expect(guard.status().count).toBe(1);
	writeFileSync(
		receipt,
		JSON.stringify({
			phase: "settled",
			attemptId: "attempt",
			pid: process.pid,
		}),
	);
	expect(guard.status()).toMatchObject({ count: 0, holdReason: null });
});

it("releases deferred terminal Attempts despite a reused PID and admits fresh work", () => {
	const { directory, options, guard } = fixture(1);
	const folder = join(options.configRoot, "dispatchers", "lane");
	mkdirSync(folder, { recursive: true });
	const receipt = join(folder, "00000000-0000-4000-8000-000000000001-1.json");
	writeFileSync(
		receipt,
		JSON.stringify({
			phase: "running",
			attemptId: "attempt",
			pid: process.pid,
		}),
	);
	expect(guard.status().count).toBe(1);
	for (const outcome of ["expired", "failed", "cancelled", "succeeded"]) {
		writeFileSync(
			receipt,
			JSON.stringify({
				phase: "deferred",
				outcome,
				attemptId: "attempt",
				pid: process.pid,
			}),
		);
		expect(guard.status()).toMatchObject({
			count: 0,
			cap: 1,
			holdReason: null,
		});
	}
	const next = guard.reserve(join(directory, "next.json"));
	expect(next.release).toBeDefined();
	expect(guard.status().count).toBe(1);
	next.release!();
	// Retrying the same receipt reserves its preparation before rewriting the old receipt.
	const retry = guard.reserve(receipt);
	expect(retry.release).toBeDefined();
	expect(guard.status().count).toBe(1);
	retry.release!();
	expect(guard.status().count).toBe(0);
});

it("holds an additional run at twice the CPU count with eleven reservations", () => {
	const { directory, options, guard } = fixture(12);
	let load1 = 15.9;
	const sibling = machineAdmission({
		...options,
		load: () => ({ load1, cores: 8 }),
	});
	for (let n = 0; n < 11; n++)
		expect(
			guard.reserve(join(directory, `run-${n}.json`)).release,
		).toBeDefined();
	const next = join(directory, "next.json");
	load1 = 16;
	expect(sibling.reserve(next)).toMatchObject({
		status: {
			count: 11,
			holdReason: expect.stringContaining("2× 8 CPU cores"),
		},
	});
	expect(sibling.reserve(next).release).toBeUndefined();
	load1 = 15.9;
	expect(sibling.reserve(next).release).toBeDefined();
});

it("holds on low memory, pressure and unreadable checks, then recovers", () => {
	const { directory, options } = fixture();
	let sample: MachineMemory = { availableBytes: 1024 ** 3, pressure: "normal" };
	let failure = false;
	const guard = machineAdmission({
		...options,
		memory: () => {
			if (failure) throw new Error("probe failed");
			return sample;
		},
	});
	const reserve = () => guard.reserve(join(directory, "run.json"));
	expect(reserve().status.holdReason).toContain("Available memory");
	for (const pressure of ["warning", "critical"] as const) {
		sample = { availableBytes: 32 * 1024 ** 3, pressure };
		expect(reserve().release).toBeUndefined();
		expect(guard.status().holdReason).toContain(pressure);
	}
	failure = true;
	expect(reserve().status).toMatchObject({
		count: null,
		holdReason: expect.stringContaining("probe failed"),
	});
	failure = false;
	sample.pressure = "normal";
	const recovered = reserve();
	expect(recovered.release).toBeDefined();
	recovered.release!();
	writeFileSync(join(directory, "settings.json"), "invalid");
	expect(reserve().release).toBeUndefined();
});

it.each(["settled", "failed", "deferred", "running"])(
	"reclaims a %s run with no live Attempt without the dispatcher releasing it",
	(phase) => {
		const { directory, options, guard } = fixture(1);
		const receipt = join(directory, "run.json");
		const first = guard.reserve(receipt);
		const sibling = machineAdmission(options);
		expect(first.token).toBeDefined();
		writeFileSync(
			receipt,
			JSON.stringify({ phase, machineReservation: first.token }),
		);
		const retry = sibling.reserve(receipt);
		expect(retry.release).toBeDefined();
		// The retry hasn't written its receipt yet. An old terminal receipt
		// or a late release from the dead run must not free the new slot.
		first.release!();
		expect(guard.status().count).toBe(1);
		expect(guard.reserve(receipt).release).toBeUndefined();
		retry.release!();
		expect(guard.status().count).toBe(0);
	},
);

it("reclaims a legacy reservation after the receipt becomes terminal", () => {
	const { directory, guard } = fixture(1);
	const receipt = join(directory, "run.json");
	const key = createHash("sha256").update(receipt).digest("hex");
	writeFileSync(
		join(directory, "state.json"),
		JSON.stringify({
			roots: [],
			reservations: { [key]: { receipt, pid: process.pid, token: "legacy" } },
		}),
	);
	writeFileSync(
		receipt,
		JSON.stringify({ phase: "running", attemptId: "live" }),
	);
	expect(guard.reserve(receipt).release).toBeUndefined();
	writeFileSync(
		receipt,
		JSON.stringify({ phase: "deferred", attemptId: "live" }),
	);
	const retry = guard.reserve(receipt);
	expect(retry.release).toBeDefined();
	retry.release!();
});

it("lets Work reserve again after its release could not reach the store", () => {
	const { directory, guard } = fixture();
	const receipt = join(directory, "run.json");
	const first = guard.reserve(receipt);
	// An unreadable claim makes the lock fail at once, as a busy lock does after its wait.
	mkdirSync(join(directory, "lock"), { recursive: true });
	writeFileSync(join(directory, "lock", "broken.json"), "{}");
	first.release!();
	rmSync(join(directory, "lock", "broken.json"));
	const second = guard.reserve(receipt);
	expect(second.release).toBeDefined();
	second.release!();
	expect(guard.status().count).toBe(0);
});
