import {
	darwinCpuTime,
	darwinCwd,
	darwinFacts,
	darwinTable,
} from "./process-facts-darwin";
import {
	linuxCpuTime,
	linuxCwd,
	linuxFacts,
	linuxTable,
} from "./process-facts-linux";

/**
 * Kernel process facts without `ps`/`lsof` subprocesses: /proc on Linux,
 * libSystem proc_pidinfo/sysctl on macOS. Returns undefined for a process or
 * field the platform cannot report (denied sysctl, missing proc entry); the
 * caller decides whether to fall back to spawning.
 */
export interface KernelProcessFacts {
	pid: number;
	ppid: number;
	pgid: number;
	/** Opaque per-instance start tokens (sec/usec or boot ticks). */
	start: string[];
	comm: string;
	argv: string[];
	cwd?: string;
}

export interface KernelProcessRow {
	pid: number;
	ppid: number;
	pgid?: number;
	comm: string;
	args: string;
}

export function kernelProcessFacts(
	pid: number,
): KernelProcessFacts | undefined {
	if (process.platform === "linux") return linuxFacts(pid);
	if (process.platform === "darwin") return darwinFacts(pid);
}

export function kernelProcessTable(): KernelProcessRow[] | undefined {
	if (process.platform === "linux") return linuxTable();
	if (process.platform === "darwin") return darwinTable();
}

const BUSY_WINDOW_MS = 10_000;
/** 1% of one core over the window. An idle Bun helper spends about 0.01%. */
const BUSY_CPU_NS = BUSY_WINDOW_MS * 1_000_000 * 0.01;

/**
 * Whether the turn's helpers (its process group and descendants, not the
 * agent process itself) are working: a helper started since the last sample,
 * or the helpers together spent at least 1% of a core over the last 10 s.
 * Mere existence of an idle shell, MCP server or pipe watcher is not work.
 */
export function turnProcessBusy(
	pid: () => number | undefined,
	now: () => number = Date.now,
) {
	let previous = new Map<number, number>();
	let recent: { at: number; cpu: number }[] = [];
	return () => {
		const root = pid();
		const table =
			root &&
			(process.platform === "linux" ? linuxTable(false) : kernelProcessTable());
		if (!root || !table || !table.some((row) => row.pid === root)) return;

		const members = new Set([root]);
		const children = new Map<number, number[]>();
		for (const row of table) {
			const siblings = children.get(row.ppid) ?? [];
			siblings.push(row.pid);
			children.set(row.ppid, siblings);
			if (row.pgid === root) members.add(row.pid);
		}
		for (const member of members)
			for (const child of children.get(member) ?? []) members.add(child);

		const current = new Map<number, number>();
		let started = false;
		let spent = 0;
		let unknown = false;
		members.delete(root);
		for (const member of members) {
			const activity = processCpuTime(member);
			if (activity === "exited") continue;
			if (activity === undefined) {
				unknown = true;
				continue;
			}
			current.set(member, activity);
			const prior = previous.get(member);
			if (prior === undefined) started = true;
			else spent += Math.max(0, activity - prior);
		}
		previous = current;
		const at = now();
		recent = recent.filter((sample) => at - sample.at < BUSY_WINDOW_MS);
		recent.push({ at, cpu: spent });
		const windowCpu = recent.reduce((sum, sample) => sum + sample.cpu, 0);
		return started || windowCpu >= BUSY_CPU_NS || (unknown ? undefined : false);
	};
}

function processCpuTime(pid: number): number | "exited" | undefined {
	if (process.platform === "linux") return linuxCpuTime(pid);
	if (process.platform === "darwin") return darwinCpuTime(pid);
}

export function kernelProcessCwd(pid: number): string | undefined {
	if (process.platform === "linux") return linuxCwd(pid);
	if (process.platform === "darwin") return darwinCwd(pid);
}
