import { readFileSync } from "node:fs";

export function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

export function readJson(path: string, fallback: unknown): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
		throw error;
	}
}

/** Whether a receipt's run holds one of this Mac's run slots. */
export function slotUse(
	row: { phase?: string; attemptId?: string; pid?: number } | null,
) {
	const terminal = ["settled", "failed", "deferred"].includes(row?.phase ?? "");
	const liveProcess = !terminal && !!row?.pid && alive(row.pid);
	const unsettledAttempt =
		!!row?.attemptId &&
		["admitted", "running", "settling"].includes(row.phase ?? "");
	// Legacy and native-session receipts can have no local child PID. A
	// recorded PID that is gone, however, needs a live runner reservation.
	const liveAttempt =
		unsettledAttempt && (row?.pid === undefined || liveProcess);
	return { liveProcess, liveAttempt, unsettledAttempt };
}

export function readReceipt(path: string) {
	const row = readJson(path, null) as {
		phase?: string;
		attemptId?: string;
		pid?: number;
		machineReservation?: string;
		sharedAccountSlot?: string;
		routing?: { executor?: string };
		session?: string;
		itemId?: string;
		title?: string;
		priority?: string;
		startedAt?: number;
		pausable?: boolean;
		outcome?: string;
		repo?: string;
		liveCheckouts?: { repo: string; retryRepo?: string }[];
	} | null;
	return { row, ...slotUse(row) };
}
