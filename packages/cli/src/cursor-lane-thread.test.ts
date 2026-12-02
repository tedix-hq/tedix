import { expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCursorLaneThread } from "./cursor-lane-thread";
import { AgentUnavailable } from "./agent-unavailable";

it("prepares and validates a Cursor chat without blocking runner timers", async () => {
	const directory = mkdtempSync(join(tmpdir(), "cursor-setup-"));
	const executable = join(directory, "agent");
	writeFileSync(
		executable,
		`#!${process.execPath}
await Bun.sleep(80);
const command = process.argv[2];
console.log(command === '--version' ? '1.2.3' : 'fictional-chat');
`,
	);
	chmodSync(executable, 0o700);
	let ticks = 0;
	const timer = setInterval(() => {
		ticks++;
	}, 5);
	try {
		const thread = await createCursorLaneThread(
			directory,
			"fictional",
			undefined,
			executable,
		);
		expect(ticks).toBeGreaterThan(5);
		expect(thread.thread.id).toBe("fictional-chat");
		const resumed = await createCursorLaneThread(
			directory,
			"fictional",
			thread.thread.id,
			executable,
		);
		expect(resumed.thread.id).toBe(thread.thread.id);
		await expect(
			createCursorLaneThread(directory, "fictional", "fictional", executable),
		).rejects.toThrow("session not found");
		await expect(
			createCursorLaneThread(directory, "fictional", undefined, executable, 5),
		).rejects.toBeInstanceOf(AgentUnavailable);
	} finally {
		clearInterval(timer);
		rmSync(directory, { recursive: true, force: true });
	}
});
