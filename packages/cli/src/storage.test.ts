import { saveComputerLimits } from "./computer-limits";
import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStorageCommand } from "./storage";
import { diskUsage } from "./storage-blocks";

afterEach(() =>
	saveComputerLimits({ workspace: "test", organization: "org_test" }, null),
);

const directories: string[] = [];
const saved = process.env.TEDIX_CONFIG_DIR;

afterEach(() => {
	for (const dir of directories.splice(0))
		rmSync(dir, { recursive: true, force: true });
	if (saved === undefined) delete process.env.TEDIX_CONFIG_DIR;
	else process.env.TEDIX_CONFIG_DIR = saved;
});

function configDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tedix-storage-cmd-"));
	directories.push(dir);
	process.env.TEDIX_CONFIG_DIR = dir;
	return dir;
}

describe("tedix storage", () => {
	test("clean --dry-run reports expiry and rotation without changing files", async () => {
		const dir = configDir();
		const runs = join(dir, "dispatchers", "runner", "runs");
		const stale = join(runs, "stale-run.expired-1700000000000");
		mkdirSync(stale, { recursive: true });
		const payload = join(stale, "junk");
		writeFileSync(payload, "expired run data");
		saveComputerLimits(
			{ workspace: "test", organization: "org_test" },
			{ cleanup: { logMaxMB: 0.001, logKeepFiles: 1 } },
		);
		// A fresh archive exercises run-log rotation without depending on the
		// host's free disk, which can expire settled run folders early.
		const attempt = join(
			dir,
			"dispatchers",
			"runner",
			"archive",
			`fresh-${Date.now()}`,
			"attempt",
		);
		mkdirSync(attempt, { recursive: true });
		const logs = [join(dir, "supervisor.log"), join(attempt, "stdout-0.log")];
		const contents = "x".repeat(4096);
		let backupBytes = 0;
		for (const log of logs) {
			writeFileSync(log, contents);
			writeFileSync(`${log}.1`, "old");
			backupBytes += diskUsage(`${log}.1`, undefined, undefined, true).bytes;
		}
		const lines: string[] = [];
		const original = console.log;
		console.log = (line?: unknown) => lines.push(String(line));
		try {
			expect(await runStorageCommand(["clean", "--dry-run", "--json"])).toBe(0);
		} finally {
			console.log = original;
		}
		expect(JSON.parse(lines.join("\n"))).toMatchObject({
			dryRun: true,
			expiredRuns: 1,
			rotatedFiles: logs.length,
			rotatedBytes: backupBytes,
		});
		expect(readFileSync(payload, "utf8")).toBe("expired run data");
		for (const log of logs) {
			expect(readFileSync(log, "utf8")).toBe(contents);
			expect(readFileSync(`${log}.1`, "utf8")).toBe("old");
		}
	});
});
