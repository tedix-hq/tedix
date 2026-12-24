import { expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
	laneProcessIdentity,
	reapLaneProcess,
	setLaneProcessReaders,
} from "./lane-process-recovery";
import { kernelProcessFacts } from "./process-facts";

it("reaps only the original process group bound to the native session and start identity", async () => {
	const id = "11111111-1111-4111-8111-111111111111";
	const argv = [
		process.execPath,
		"-e",
		"console.log('ready');setInterval(()=>{},1000)",
		id,
	];
	const child = spawn(process.execPath, argv.slice(1), {
		detached: true,
		stdio: ["ignore", "pipe", "ignore"],
	});
	try {
		await once(child.stdout!, "data");
		setLaneProcessReaders((pid) => {
			const facts = kernelProcessFacts(pid);
			// Sandboxes may hide argv even when the kernel supplies the group and birth time.
			if (facts)
				return { ...facts, argv: facts.argv.length ? facts.argv : argv };
		});
		const identity = laneProcessIdentity(child.pid!, `codex:${id}`)!;
		expect(laneProcessIdentity(child.pid!, "codex:other")).toBeUndefined();
		expect(
			await reapLaneProcess(child.pid!, `codex:${id}`, "different-start-time"),
		).toBe(false);
		const exited = once(child, "exit");
		expect(await reapLaneProcess(child.pid!, `codex:${id}`, identity)).toBe(
			true,
		);
		await exited;
	} finally {
		setLaneProcessReaders();
		try {
			process.kill(-child.pid!, "SIGTERM");
		} catch {}
	}
});
