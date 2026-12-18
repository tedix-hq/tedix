import { execFileSync } from "node:child_process";
import { freemem } from "node:os";

export interface MachineMemory {
	availableBytes: number;
	pressure: "normal" | "warning" | "critical";
}

/** macOS free pages alone exclude reclaimable inactive and speculative pages. */
export function parseMacMemory(stats: string) {
	const pageSize = Number(stats.match(/page size of (\d+) bytes/)?.[1]);
	const bytes = (name: string) =>
		Number(stats.match(new RegExp(`Pages ${name}:\\s+(\\d+)`))?.[1]) * pageSize;
	const freeBytes = bytes("free");
	const inactiveBytes = bytes("inactive");
	const speculativeBytes = bytes("speculative");
	const availableBytes = freeBytes + inactiveBytes + speculativeBytes;
	if (!pageSize || !Number.isFinite(availableBytes)) return undefined;
	return { freeBytes, inactiveBytes, speculativeBytes, availableBytes };
}

export function readMachineMemory(): MachineMemory {
	if (process.platform !== "darwin")
		return { availableBytes: freemem(), pressure: "normal" };
	const run = (command: string, args: string[]) =>
		execFileSync(command, args, { encoding: "utf8", timeout: 2000 });
	const pressure = Number(
		run("/usr/sbin/sysctl", [
			"-n",
			"kern.memorystatus_vm_pressure_level",
		]).trim(),
	);
	const memory = parseMacMemory(run("/usr/bin/vm_stat", []));
	if (![1, 2, 4].includes(pressure) || !memory)
		throw new Error("Could not read macOS memory pressure and available pages");
	return {
		availableBytes: memory.availableBytes,
		pressure:
			pressure === 1 ? "normal" : pressure === 2 ? "warning" : "critical",
	};
}
