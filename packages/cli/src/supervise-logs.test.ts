import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logFilePath, runLogs } from "./supervise-logs";

test("follow prints lines appended while the initial tail is being written", async () => {
	const root = mkdtempSync(join(tmpdir(), "tedix-supervise-logs-"));
	try {
		const path = logFilePath(root, false);
		writeFileSync(path, "older line\ninitial tail\n");
		const controller = new AbortController();
		const output: string[] = [];
		let polled = false;
		const exitCode = await runLogs(
			root,
			{ app: false, follow: true, lines: 1 },
			{
				write(text) {
					output.push(text);
					if (output.length === 1) appendFileSync(path, "appended line\n");
				},
				error: (text) => {
					throw new Error(text);
				},
				sleep: async () => {
					if (polled) controller.abort();
					polled = true;
				},
				signal: controller.signal,
			},
		);
		expect(exitCode).toBe(0);
		expect(output).toEqual(["initial tail\n", "appended line\n"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
