import { afterEach, describe, expect, it } from "bun:test";
import {
	appendFileSync,
	mkdtempSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLogsArgs, runLogs, tailLines } from "./supervise-logs";

const dirs: string[] = [];
const tmp = () => {
	const dir = mkdtempSync(join(tmpdir(), "supervise-logs-"));
	dirs.push(dir);
	return dir;
};
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

const lines = (n: number, from = 1) =>
	Array.from({ length: n }, (_, i) => `line ${from + i}`).join("\n") + "\n";

describe("supervise logs", () => {
	it("prints the last N lines, and the app log with --app", async () => {
		const dir = tmp();
		writeFileSync(join(dir, "supervisor.log"), lines(10));
		writeFileSync(join(dir, "supervisor.app.log"), "app one\napp two\n");
		expect(tailLines(join(dir, "supervisor.log"), 3)).toBe(
			"line 8\nline 9\nline 10",
		);
		const out: string[] = [];
		const opts = parseLogsArgs(["-n", "2"]);
		if (typeof opts === "string") throw new Error(opts);
		await runLogs(dir, opts, { write: (t) => out.push(t), error: () => {} });
		expect(out.join("")).toBe("line 9\nline 10\n");
		const app = parseLogsArgs(["--app"]);
		if (typeof app === "string") throw new Error(app);
		const appOut: string[] = [];
		await runLogs(dir, app, { write: (t) => appOut.push(t), error: () => {} });
		expect(appOut.join("")).toBe("app one\napp two\n");
	});

	it("reports a missing file without throwing", async () => {
		const errors: string[] = [];
		const code = await runLogs(
			tmp(),
			{ app: false, follow: false, lines: 5 },
			{ write: () => {}, error: (t) => errors.push(t) },
		);
		expect(code).toBe(1);
		expect(errors.join("")).toContain("No log at");
	});

	it("follows appended text and picks up a rotated file", async () => {
		const dir = tmp();
		const path = join(dir, "supervisor.log");
		writeFileSync(path, lines(2));
		const out: string[] = [];
		const controller = new AbortController();
		let tick = 0;
		const sleep = async () => {
			tick++;
			if (tick === 1) appendFileSync(path, "appended\n");
			else if (tick === 2) {
				renameSync(path, join(dir, "supervisor.log.1"));
				writeFileSync(path, "fresh\n");
			} else controller.abort();
		};
		await runLogs(
			dir,
			{ app: false, follow: true, lines: 1 },
			{
				write: (t) => out.push(t),
				error: () => {},
				sleep,
				signal: controller.signal,
			},
		);
		expect(out.join("")).toBe("line 2\nappended\nfresh\n");
	});

	it("rejects unknown arguments", () => {
		expect(parseLogsArgs(["--nope"])).toContain("Unknown");
		expect(parseLogsArgs(["-n", "x"])).toContain("whole number");
	});
});
