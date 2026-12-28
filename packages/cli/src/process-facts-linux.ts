import { readdirSync, readFileSync, realpathSync } from "node:fs";
import type { KernelProcessFacts, KernelProcessRow } from "./process-facts";

export function linuxZombie(pid: number) {
	try {
		return linuxStatFields(pid)?.fields[0] === "Z";
	} catch {
		return false;
	}
}
function linuxStatFields(pid: number) {
	const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
	const close = stat.lastIndexOf(")");
	if (close < 0) return;
	const comm = stat.slice(stat.indexOf("(") + 1, close);
	return {
		comm,
		fields: stat
			.slice(close + 2)
			.trim()
			.split(/\s+/),
	};
}

export function linuxFacts(pid: number): KernelProcessFacts | undefined {
	try {
		const stat = linuxStatFields(pid);
		if (!stat) return;
		const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8")
			.split("\0")
			.filter(Boolean);
		return {
			pid,
			ppid: Number(stat.fields[1]),
			pgid: Number(stat.fields[2]),
			start: [stat.fields[19]!],
			comm: stat.comm,
			argv,
			cwd: linuxCwd(pid),
		};
	} catch {
		return;
	}
}

export function linuxTable(includeArgs = true): KernelProcessRow[] | undefined {
	try {
		return readdirSync("/proc").flatMap((name) => {
			const pid = Number(name);
			if (!Number.isInteger(pid) || pid <= 0) return [];
			try {
				const stat = linuxStatFields(pid);
				if (!stat) return [];
				let args = "";
				try {
					if (includeArgs)
						args = readFileSync(`/proc/${pid}/cmdline`, "utf8")
							.split("\0")
							.filter(Boolean)
							.join(" ");
				} catch {}
				return [
					{
						pid,
						ppid: Number(stat.fields[1]),
						pgid: Number(stat.fields[2]),
						comm: stat.comm,
						args,
					},
				];
			} catch {
				return [];
			}
		});
	} catch {
		return;
	}
}

export function linuxCwd(pid: number): string | undefined {
	try {
		return realpathSync(`/proc/${pid}/cwd`);
	} catch {
		return;
	}
}

/** Cumulative user+system CPU time in nanoseconds. */
export function linuxCpuTime(pid: number): number | "exited" | undefined {
	try {
		const fields = linuxStatFields(pid)?.fields;
		if (fields?.[0] === "Z") return "exited";
		const ticks = Number(fields?.[11]) + Number(fields?.[12]);
		// USER_HZ is 100 on every supported Linux ABI.
		if (Number.isFinite(ticks)) return ticks * 10_000_000;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "exited";
	}
}
