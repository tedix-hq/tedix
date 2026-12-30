import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpathSync } from "node:fs";
import { dirname, sep } from "node:path";
import { kernelProcessCwd, kernelProcessTable } from "./process-facts";

export const alive = (pid: number) => {
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

export async function laneWorktreeInUse(
	destination: string,
	scope: "run" | "checkout" = "run",
): Promise<boolean> {
	try {
		const path = scope === "checkout" ? destination : dirname(destination);
		const root = realpathSync(path);
		// A known cwd match is enough to retain the checkout. Missing kernel
		// facts still need the complete lsof/ps probes before allowing removal.
		for (const row of kernelProcessTable() ?? []) {
			try {
				const cwd = kernelProcessCwd(row.pid);
				if (cwd === root || cwd?.startsWith(`${root}${sep}`)) return true;
			} catch {}
		}
		const options = {
			encoding: "utf8" as const,
			timeout: 5000,
			maxBuffer: 16 * 1024 * 1024,
		};
		const processes = await promisify(execFile)(
			"ps",
			["-axo", "pid=,ppid=,command="],
			options,
		).catch(() => undefined);
		if (!processes) return true;
		if (processes.stdout.includes(root) || processes.stdout.includes(path))
			return true;
		const rows = processes.stdout
			.split("\n")
			.map((line) => line.match(/^\s*(\d+)\s+(\d+)\s/))
			.filter((row): row is RegExpMatchArray => Boolean(row));
		// A global cwd scan can exceed the cleanup test's entire five-second
		// budget on a busy runner. Lane children stay in this process tree.
		const descendants = new Set([process.pid]);
		for (let added = true; added;) {
			added = false;
			for (const row of rows) {
				const pid = Number(row[1]);
				if (!descendants.has(pid) && descendants.has(Number(row[2]))) {
					descendants.add(pid);
					added = true;
				}
			}
		}
		const cwds = await promisify(execFile)(
			"lsof",
			["-a", "-p", [...descendants].join(","), "-d", "cwd", "-Fn"],
			options,
		).catch((error: { stdout?: unknown }) =>
			// lsof exits nonzero when a snapshotted child ended, but its output for
			// the remaining live processes is still complete and usable.
			typeof error.stdout === "string" ? { stdout: error.stdout } : undefined,
		);
		if (!cwds?.stdout) return true;
		return cwds.stdout
			.split("\n")
			.some((line) => line === `n${root}` || line.startsWith(`n${root}${sep}`));
	} catch {
		return true;
	}
}
