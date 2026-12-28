import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logFilePath, runLogs, tailLines } from "./supervise-logs";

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

test("a long tail reads each byte once and keeps characters split between chunks", () => {
	const root = fs.mkdtempSync(join(tmpdir(), "tedix-supervise-logs-"));
	const read = spyOn(fs, "readSync");
	try {
		const path = logFilePath(root, false);
		const chunk = 64 * 1024;
		const wanted = [`${"a".repeat(chunk)}é${"b".repeat(chunk - 7)}`, "last"];
		const tail = `${wanted.join("\n")}\n`;
		const bytes = Buffer.from(`${"older line\n".repeat(20_000)}${tail}`);
		// The first chunk boundary from the end falls inside the two-byte "é".
		expect(bytes[bytes.length - chunk]! & 0xc0).toBe(0x80);
		fs.writeFileSync(path, Buffer.concat([bytes, Buffer.from("later\n")]));

		const maxBytes = Buffer.byteLength(tail) + 100;
		for (const count of [2, 1_000]) {
			read.mockClear();
			const lines = tailLines(path, count, bytes.length, maxBytes).split("\n");
			expect(lines.slice(-2)).toEqual(wanted);
			expect(lines.slice(0, -2).every((line) => line === "older line")).toBe(
				true,
			);
			const total = read.mock.results.reduce(
				(sum, result) => sum + Number(result.value),
				0,
			);
			expect(total).toBeLessThanOrEqual(maxBytes);
		}
	} finally {
		read.mockRestore();
		fs.rmSync(root, { recursive: true, force: true });
	}
});
