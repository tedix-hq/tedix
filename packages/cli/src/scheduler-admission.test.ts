import { afterEach, expect, it } from "bun:test";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineAdmission, type MachineMemory } from "./scheduler-admission";
import { beginFileLock } from "./local-file-lock";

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
