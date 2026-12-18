import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logFilePath, runLogs } from "./supervise-logs";

test("follow prints lines appended while the initial tail is being written", async () => {
	const root = fs.mkdtempSync(join(tmpdir(), "tedix-supervise-logs-"));
	try {
		const path = logFilePath(root, false);
		fs.writeFileSync(path, "older line\ninitial tail\n");
		const controller = new AbortController();
		const output: string[] = [];
		let polled = false;
		const exitCode = await runLogs(
			root,
			{ app: false, follow: true, lines: 1 },
			{
				write(text) {
					output.push(text);
					if (output.length === 1) fs.appendFileSync(path, "appended line\n");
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
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("follow reads the checked file even if the log rotates before the read", async () => {
	const root = fs.mkdtempSync(join(tmpdir(), "tedix-supervise-logs-"));
	const path = logFilePath(root, false);
	const replacement = "new log starts here\n";
	const controller = new AbortController();
	const output: string[] = [];
	const errors: string[] = [];
	const fstat = fs.fstatSync;
	const filesystem: { fstatSync: (fd: number) => fs.Stats } = fs;
	const stat = spyOn(filesystem, "fstatSync").mockImplementationOnce((fd) => {
		const result = fstat(fd);
		fs.renameSync(path, `${path}.old`);
		fs.writeFileSync(path, replacement);
		return result;
	});
	try {
		fs.writeFileSync(path, "old\n");
		let polls = 0;
		const status = await runLogs(
			root,
			{ app: false, follow: true, lines: 0 },
			{
				write: (text) => output.push(text),
				error: (text) => errors.push(text),
				sleep: async () => {
					polls++;
					if (polls === 1) fs.appendFileSync(path, "appended\n");
					if (polls === 3) controller.abort();
				},
				signal: controller.signal,
			},
		);
		expect(status).toBe(0);
		expect(errors).toEqual([]);
		expect(output).toEqual(["appended\n", replacement]);
	} finally {
		stat.mockRestore();
		fs.rmSync(root, { recursive: true, force: true });
	}
});
