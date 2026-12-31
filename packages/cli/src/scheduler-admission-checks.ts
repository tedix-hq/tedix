import { dirname } from "node:path";
import { readComputerLimits } from "./computer-limits";
import { statfsFreeBytes } from "./lane-retention-disk";
import type { MachineMemory } from "./machine-memory";

export interface MachineAdmissionSettings {
	maxRuns: number;
	minAvailableMemoryBytes: number;
	minAvailableDiskBytes: number;
	checkoutReserveBytes: number;
}

/** The limits the organization's runner policy sets for this computer. */
export function machineAdmissionSettings(
	store: string,
): MachineAdmissionSettings {
	const limits = readComputerLimits(store);
	return {
		maxRuns: limits.maxRuns,
		minAvailableMemoryBytes: Math.round(limits.minFreeMemoryGiB * 1024 ** 3),
		minAvailableDiskBytes: Math.round(limits.minFreeDiskGB * 1e9),
		checkoutReserveBytes: Math.round(limits.checkoutRoomGB * 1e9),
	};
}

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

/** Why the memory available now cannot take one more run. */
export function memoryHoldReason(
	settings: MachineAdmissionSettings,
	sample: MachineMemory,
) {
	const floorGiB = (settings.minAvailableMemoryBytes / 1024 ** 3).toFixed(1);
	const freeGiB = (sample.availableBytes / 1024 ** 3).toFixed(1);
	if (sample.availableBytes < settings.minAvailableMemoryBytes)
		return `Free RAM ${freeGiB} GiB is below the ${floorGiB} GiB floor; new runs are held`;
	if (sample.pressure === "critical")
		return `macOS memory pressure is critical (free RAM ${freeGiB} GiB, floor ${floorGiB} GiB); new runs are held`;
	return null;
}

export function checkMachineAdmission(
	settings: MachineAdmissionSettings,
	sample: MachineMemory,
	availableDiskBytes: number,
	{
		count,
		held,
		alreadyReserved,
		preparing,
		alreadyRunning = false,
	}: {
		count: number;
		held: number;
		alreadyReserved: boolean;
		preparing: number;
		/** The turn this run joins already uses its memory. */
		alreadyRunning?: boolean;
	},
) {
	const diskFloorGB = settings.minAvailableDiskBytes / 1e9;
	const freeDiskGB = (availableDiskBytes / 1e9).toFixed(1);
	const needed = alreadyReserved
		? 0
		: (preparing + 1) * settings.checkoutReserveBytes;
	const holdReason =
		availableDiskBytes < settings.minAvailableDiskBytes
			? `Free disk space ${freeDiskGB} GB is below the ${diskFloorGB} GB floor; new runs are held`
			: availableDiskBytes - settings.minAvailableDiskBytes < needed
				? `Free disk space ${freeDiskGB} GB cannot cover the ${diskFloorGB} GB floor and ${(needed / 1e9).toFixed(1)} GB for ${preparing + 1} checkout preparations; new runs are held`
				: (!alreadyRunning && memoryHoldReason(settings, sample)) ||
					(count + held >= settings.maxRuns + (alreadyReserved ? 1 : 0)
						? `${MACHINE_RUN_CAP_REACHED} (${count}/${settings.maxRuns}${held ? `, ${held} kept for paused and urgent runs` : ""}); new runs are held`
						: null);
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
