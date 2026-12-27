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
	checkoutReserveBytes: z
		.number()
		.int()
		.nonnegative()
		.default(4 * 1024 ** 3),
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
/** Holds only this Work: the runner that started first prepares it. */
export const PREPARING_ELSEWHERE =
	"Another runner on this computer is preparing this Work";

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
		preparing,
		fileEventsHold,
	}: {
		count: number;
		held: number;
		alreadyReserved: boolean;
		preparing: number;
		fileEventsHold?: string;
	},
) {
	const floorGiB = (settings.minAvailableMemoryBytes / 1024 ** 3).toFixed(1);
	const freeGiB = (sample.availableBytes / 1024 ** 3).toFixed(1);
	const diskFloorGB = settings.minAvailableDiskBytes / 1e9;
	const freeDiskGB = (availableDiskBytes / 1e9).toFixed(1);
	const needed = alreadyReserved
		? 0
		: (preparing + 1) * settings.checkoutReserveBytes;
	const holdReason = fileEventsHold
		? fileEventsHold
		: availableDiskBytes < settings.minAvailableDiskBytes
			? `Free disk space ${freeDiskGB} GB is below the ${diskFloorGB} GB floor; new runs are held`
			: availableDiskBytes - settings.minAvailableDiskBytes < needed
				? `Free disk space ${freeDiskGB} GB cannot cover the ${diskFloorGB} GB floor and ${(needed / 1e9).toFixed(1)} GB for ${preparing + 1} checkout preparations; new runs are held`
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
