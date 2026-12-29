import { spawn } from "node:child_process";
import { availableParallelism, loadavg } from "node:os";

/** How long nothing may move before a start counts as stuck. */
const STUCK_AFTER_MS = 120_000;
/** Idle servers use about 4 seconds of processor time in STUCK_AFTER_MS. */
const WORK_SECONDS = 10;
const SAY_BUSY_EVERY_MS = 20_000;

/**
 * The part of the processors a program can count on: 1 when they are free,
 * less when more programs want them than there are processors.
 */
function processorShare(): number {
	const [wanting = 0] = loadavg();
	return Math.min(1, availableParallelism() / Math.max(wanting, 1));
}

/** `ps` prints `[[days-]hours:]minutes:seconds`. */
function seconds(time: string): number {
	const [clock = "", days = "0"] = time.split("-").reverse();
	return clock
		.split(":")
		.reduce((sum, part) => sum * 60 + Number(part), (Number(days) * 24) / 60);
}

/**
 * Adds up the processor time that process groups use, also of processes that
 * have ended since. On a busy computer a start is slow, but this still grows;
 * once every server hangs or only waits, it hardly does. Each call returns the
 * sum so far and asks for a new one.
 */
export function processorTime(groups: () => number[]): () => number {
	const seen = new Map<string, number>();
	const ask = () => {
		const ps = spawn("ps", ["-Ao", "pid=,pgid=,time="], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		ps.once("error", () => undefined);
		let output = "";
		ps.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		// Not its exit: on an overloaded Mac that can take minutes longer.
		ps.stdout.once("close", () => {
			const wanted = new Set(groups().map(String));
			for (const line of output.split("\n")) {
				const [pid, group, time] = line.trim().split(/\s+/);
				if (pid && group && time && wanted.has(group))
					seen.set(pid, Math.max(seen.get(pid) ?? 0, seconds(time)));
			}
		});
	};
	return () => {
		ask();
		return [...seen.values()].reduce((sum, time) => sum + time, 0);
	};
}

export interface StartWatch {
	/** Seconds of processor time the servers have used. */
	used: () => number;
	/** Ends the wait, for a server that stopped or a person who quit. */
	signal: AbortSignal;
	stuckAfterMs?: number;
}

/** Waits as long as the servers still work on starting. */
export async function waitUntilReady(
	isReady: (signal: AbortSignal) => Promise<boolean>,
	label: string | (() => string),
	{ used, signal, stuckAfterMs = STUCK_AFTER_MS }: StartWatch,
): Promise<void> {
	const failed = (why: string) =>
		new Error(
			`Could not start ${typeof label === "string" ? label : label()}: ${why}`,
		);
	let moved = Date.now();
	let usedThen = used();
	let looked = moved;
	let patience = 5_000;
	let pause = 250;
	const busy = setInterval(() => {
		// The Mac app looks for this line; see its local-service.ts.
		if (processorShare() < 1)
			console.log("  This computer is busy. Tedix is still starting…");
	}, SAY_BUSY_EVERY_MS);
	try {
		while (!signal.aborted) {
			const probe = AbortSignal.timeout(Math.min(patience, stuckAfterMs));
			if (await isReady(AbortSignal.any([signal, probe]))) return;
			// A busy computer can need longer for every answer.
			if (probe.aborted) patience = Math.min(patience * 2, 30_000);
			const now = Date.now();
			if (now - looked >= Math.min(5_000, stuckAfterMs / 2)) {
				looked = now;
				const usedNow = used();
				// On a busy computer the same work gets less processor time.
				if (usedNow - usedThen >= WORK_SECONDS * processorShare()) {
					moved = now;
					usedThen = usedNow;
				}
			}
			if (now - moved >= stuckAfterMs)
				throw failed(
					`nothing moved for ${Math.round(stuckAfterMs / 1000)} seconds`,
				);
			// Asking less often over time keeps the questions from counting as work.
			pause = Math.min(pause * 1.1, 5_000);
			await Bun.sleep(Math.min(pause, stuckAfterMs));
		}
	} finally {
		clearInterval(busy);
	}
	throw failed((signal.reason as Error).message);
}
