import { afterEach, expect, it } from "bun:test";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
		memory: (): MachineMemory => ({
			availableBytes: 32 * 1024 ** 3,
			pressure: "normal",
		}),
	};
	return { directory, options, guard: machineAdmission(options) };
}

it("atomically caps racing runner processes and reclaims crashed preparations", async () => {
	const { directory, options, guard } = fixture();
	const source = join(directory, "runner.ts");
	writeFileSync(
		source,
		`
import { machineAdmission } from ${JSON.stringify(new URL("./lane-machine-admission.ts", import.meta.url).pathname)};
const guard = machineAdmission({ directory: process.argv[2], configRoot: process.argv[3], memory: () => ({ availableBytes: 32 * 1024 ** 3, pressure: "normal" }) });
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
