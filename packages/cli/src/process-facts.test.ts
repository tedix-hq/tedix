import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import {
	kernelProcessCwd,
	kernelProcessFacts,
	kernelProcessTable,
	turnProcessBusy,
} from "./process-facts";

const supported = process.platform === "linux" || process.platform === "darwin";

describe.skipIf(!supported)("kernel process facts", () => {
	test("reports this process's group, birth, name and directory", () => {
		const facts = kernelProcessFacts(process.pid)!;
		expect(facts.pid).toBe(process.pid);
		expect(facts.ppid).toBe(process.ppid);
		expect(facts.pgid).toBeGreaterThan(0);
		expect(facts.start.length).toBeGreaterThan(0);
		expect(facts.comm.length).toBeGreaterThan(0);
		expect(facts.cwd).toBe(realpathSync(process.cwd()));
		expect(kernelProcessCwd(process.pid)).toBe(facts.cwd);
	});

	test("lists the process table without spawning", () => {
		const table = kernelProcessTable()!;
		expect(table.length).toBeGreaterThan(10);
		expect(table.find((row) => row.pid === process.pid)?.ppid).toBe(
			process.ppid,
		);
	});

	test("reports a spawned child's group and arguments", async () => {
		const { spawn } = await import("node:child_process");
		const id = "33333333-3333-4333-8333-333333333333";
		const child = spawn(
			process.execPath,
			["-e", "console.log('ready'); setInterval(()=>{},1000)", id],
			{ detached: true, stdio: ["ignore", "pipe", "ignore"] },
		);
		const exited = once(child, "close");
		const pid = child.pid!;
		try {
			const [ready] = await Promise.race([once(child.stdout!, "data"), exited]);
			expect(String(ready).trim()).toBe("ready");
			const facts = kernelProcessFacts(pid)!;
			expect(facts.pgid).toBe(pid);
			if (process.platform === "linux") expect(facts.argv).toContain(id);
		} finally {
			try {
				process.kill(-pid, "SIGKILL");
			} catch {}
			await exited;
		}
	});
	test("distinguishes an idle process tree from a working grandchild", async () => {
		const { spawn } = await import("node:child_process");
		const child = spawn(
			"/bin/sh",
			[
				"-c",
				'"$@"; exit "$?"',
				"worker",
				process.execPath,
				"-e",
				`process.stdin.once("data", () => {
					console.log("working");
					const deadline = Date.now() + 800;
					while (Date.now() < deadline) {}
					process.exit(0);
				});
				console.log("waiting");`,
			],
			{ detached: true, stdio: ["pipe", "pipe", "ignore"] },
		);
		const exited = once(child, "close");
		const busy = turnProcessBusy(() => child.pid);
		try {
			await once(child.stdout, "data");
			expect(busy()).toBe(true);
			// An idle Bun runtime still wakes up and spends a little CPU each
			// second; that must not count as work.
			for (let sample = 0; sample < 3; sample++) {
				await Bun.sleep(1100);
				expect(busy()).toBe(false);
			}
			const working = once(child.stdout, "data");
			child.stdin.write("go");
			await working;
			await Bun.sleep(300);
			expect(busy()).toBe(true);
		} finally {
			try {
				process.kill(-child.pid!, "SIGKILL");
			} catch {}
			await exited;
		}
	});
});
