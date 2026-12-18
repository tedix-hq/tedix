import { dirname } from "node:path";
import * as z from "zod";
import { statfsFreeBytes } from "./lane-retention-disk";
import type { MachineMemory } from "./machine-memory";

export const MachineAdmissionSettings = z.object({
	maxRuns: z.number().int().positive().default(10),
	minAvailableMemoryBytes: z
		.number()
		.int()
		.positive()
		.default(5 * 1024 ** 3),
	minAvailableDiskBytes: z.number().int().positive().default(100_000_000_000),
});

export interface MachineAdmissionStatus {
	count: number | null;
	cap: number | null;
	holdReason: string | null;
	availableMemoryBytes?: number;
	minAvailableMemoryBytes?: number;
	memoryPressure?: MachineMemory["pressure"];
	availableDiskBytes?: number;
	minAvailableDiskBytes?: number;
}

export const MACHINE_RUN_CAP_REACHED = "Machine run cap reached";

export function readAvailableDisk(path: string): number {
	try {
		return statfsFreeBytes(path);
	} catch (error) {
		// A new runner may not have a dispatchers directory yet.
		const parent = dirname(path);
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path)
			throw error;
		return readAvailableDisk(parent);
	}
}

export function checkMachineAdmission(
	settings: z.infer<typeof MachineAdmissionSettings>,
	sample: MachineMemory,
	availableDiskBytes: number,
	{
		count,
		held,
		alreadyReserved,
	}: {
		count: number;
		held: number;
		alreadyReserved: boolean;
	},
) {
	const floorGiB = (settings.minAvailableMemoryBytes / 1024 ** 3).toFixed(1);
	const freeGiB = (sample.availableBytes / 1024 ** 3).toFixed(1);
	const diskFloorGB = settings.minAvailableDiskBytes / 1e9;
	const freeDiskGB = (availableDiskBytes / 1e9).toFixed(1);
	const holdReason =
		availableDiskBytes < settings.minAvailableDiskBytes
			? `Free disk space ${freeDiskGB} GB is below the ${diskFloorGB} GB floor; new runs are held`
			: sample.availableBytes < settings.minAvailableMemoryBytes
				? `Free RAM ${freeGiB} GiB is below the ${floorGiB} GiB floor; new runs are held`
				: sample.pressure === "critical"
					? `macOS memory pressure is critical (free RAM ${freeGiB} GiB, floor ${floorGiB} GiB); new runs are held`
					: count + held >= settings.maxRuns + (alreadyReserved ? 1 : 0)
						? `${MACHINE_RUN_CAP_REACHED} (${count}/${settings.maxRuns}${held ? `, ${held} kept for paused and urgent runs` : ""}); new runs are held`
						: null;
	return {
		count,
		cap: settings.maxRuns,
		holdReason,
		availableMemoryBytes: sample.availableBytes,
		minAvailableMemoryBytes: settings.minAvailableMemoryBytes,
		memoryPressure: sample.pressure,
		availableDiskBytes,
		minAvailableDiskBytes: settings.minAvailableDiskBytes,
	} satisfies MachineAdmissionStatus;
}
