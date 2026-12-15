import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import {
	kernelProcessCwd,
	kernelProcessFacts,
	kernelProcessTable,
} from "./process-facts";

export interface StoppedRunProcess {
	pid: number;
	command: string;
}

const GRACE_MS = 5000;
const POLL_MS = 250;

function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function signal(pid: number, name: NodeJS.Signals) {
	try {
		process.kill(pid, name);
	} catch {}
}

/**
 * Stops what an ended run left running in its own run folder: dev servers and
 * file watchers started by the agent or by a session the dispatcher did not
 * launch. They outlive the run, are re-parented to init, and keep watching a
 * folder nobody uses. A process belongs to the run when its working directory
 * or its executable is inside the folder. The caller must already know the
 * run is settled. The dispatcher and its ancestors are never stopped, and
 * nothing outside the folder is touched. Sends SIGTERM, then SIGKILL to what
 * is still running after a grace period, and returns what it stopped.
 */
export async function stopRunFolderProcesses(
	runDir: string,
	grace = GRACE_MS,
): Promise<StoppedRunProcess[]> {
	const table = kernelProcessTable();
	if (!table) return [];
	const roots = new Set([resolve(runDir)]);
	try {
		roots.add(realpathSync(runDir));
	} catch {}
	const inside = (path: string | undefined) =>
		!!path &&
		[...roots].some((root) => path === root || path.startsWith(root + sep));

	const protectedPids = new Set<number>();
	const parents = new Map(table.map((row) => [row.pid, row.ppid]));
	for (
		let pid: number | undefined = process.pid;
		pid && pid > 1 && !protectedPids.has(pid);
		pid = parents.get(pid)
	)
		protectedPids.add(pid);

	const found: StoppedRunProcess[] = [];
	for (const row of table) {
		if (row.pid <= 1 || protectedPids.has(row.pid)) continue;
		let match = false;
		let command = row.comm;
		try {
			match = inside(kernelProcessCwd(row.pid));
			if (!match) {
				const argv = kernelProcessFacts(row.pid)?.argv;
				match = inside(argv?.[0]);
			}
			if (match)
				command =
					kernelProcessFacts(row.pid)?.argv.join(" ").slice(0, 200) || command;
		} catch {}
		if (match) found.push({ pid: row.pid, command });
	}
	if (!found.length) return [];

	for (const { pid } of found) signal(pid, "SIGTERM");
	for (
		let waited = 0;
		waited < grace && found.some(({ pid }) => running(pid));
		waited += POLL_MS
	)
		await new Promise((done) => setTimeout(done, POLL_MS));
	for (const { pid } of found) if (running(pid)) signal(pid, "SIGKILL");
	return found;
}
