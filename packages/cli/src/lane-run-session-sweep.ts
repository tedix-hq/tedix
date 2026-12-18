import type { Receipt } from "./lane-receipts";
import {
	claimSessionArchive,
	deliveredOneOffSession,
} from "./lane-session-archive";
import type { RunnerDeps } from "./runner-deps";
import type { RunnerLog } from "./runner-log";
import {
	archiveEndedT3Threads,
	removeRunT3Projects,
} from "./t3-thread-archive";

/**
 * How often a runner archives ended runs' T3 threads when no run has
 * settled since; a backlog larger than one batch is worked off every minute.
 */
const T3_THREAD_SWEEP_INTERVAL_MS = 10 * 60_000;
const T3_THREAD_BACKLOG_INTERVAL_MS = 60_000;

export class RunSessionSweep {
	private t3ThreadsSweptAt = 0;
	private t3ThreadSweepDue = true;
	private t3ThreadSweep: Promise<void> | undefined;
	private readonly t3ThreadsRefused = new Set<string>();
	private readonly t3ProjectsRefused = new Set<string>();

	constructor(
		private readonly directory: string,
		private readonly t3Threads: RunnerDeps["t3Threads"],
		private readonly log: RunnerLog["log"],
		private readonly runs: {
			running: ReadonlyMap<string, Promise<void>>;
			preparing: ReadonlySet<string>;
			stopping: () => boolean;
		},
	) {}

	markDue() {
		this.t3ThreadSweepDue = true;
	}

	/**
	 * Hide delivered one-off T3 threads from the active list. The host keeps
	 * their history and restore controls.
	 */
	afterPickup(retained: Receipt[], blockers: ReadonlyMap<string, string>) {
		if (this.t3ThreadSweep || this.runs.stopping()) return;
		// A runner whose runs never used a T3 thread has none of its own to archive.
		if (!retained.some((row) => row.session?.startsWith("t3:"))) return;
		const since = Date.now() - this.t3ThreadsSweptAt;
		if (!this.t3ThreadSweepDue && since < T3_THREAD_SWEEP_INTERVAL_MS) return;
		this.t3ThreadSweepDue = false;
		const holdsWork = (itemId: string) =>
			this.runs.running.has(itemId) ||
			this.runs.preparing.has(itemId) ||
			blockers.has(itemId);
		const context = {
			directory: this.directory,
			receipts: retained,
			holdsWork,
		};
		const archive = retained.some(deliveredOneOffSession)
			? archiveEndedT3Threads(this.t3Threads, {
					...context,
					refused: this.t3ThreadsRefused,
					claim: (row) => claimSessionArchive(this.directory, row, holdsWork),
				})
			: Promise.resolve({ archived: 0, remaining: 0 });
		this.t3ThreadSweep = archive
			.then(async ({ archived, remaining: threadsLeft }) => {
				if (archived)
					this.log(
						"t3-threads-archived",
						undefined,
						`${archived} ended runs' threads archived; ${threadsLeft} remain`,
					);
				const projects = await removeRunT3Projects(this.t3Threads, {
					directory: this.directory,
					holdsWork,
					refused: this.t3ProjectsRefused,
				});
				if (projects.removed)
					this.log(
						"t3-projects-removed",
						undefined,
						`${projects.removed} ended run folders' projects removed; ${projects.remaining} remain`,
					);
				return threadsLeft + projects.remaining;
			})
			.then((remaining) => {
				// Work off a backlog a batch a minute instead of every ten.
				if (remaining)
					this.t3ThreadsSweptAt =
						Date.now() -
						T3_THREAD_SWEEP_INTERVAL_MS +
						T3_THREAD_BACKLOG_INTERVAL_MS;
				else this.t3ThreadsSweptAt = Date.now();
			})
			.catch((error) => {
				this.t3ThreadsSweptAt = Date.now();
				this.log("t3-threads-archive-deferred", undefined, String(error));
			})
			.finally(() => {
				this.t3ThreadSweep = undefined;
			});
	}
}
