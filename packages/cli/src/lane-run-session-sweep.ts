import {
	pruneOpenCodeSessions,
	sharedOpenCodeDatabase,
} from "./opencode-session-prune";
import type { Receipt } from "./lane-receipts";
import type { RunnerDeps } from "./runner-deps";
import type { RunnerLog } from "./runner-log";
import {
	archiveEndedT3Threads,
	deleteAgedT3Threads,
	pruneArchivedT3Checkpoints,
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
	private readonly t3DeletesRefused = new Set<string>();
	private readonly openCodeRefused = new Set<string>();

	constructor(
		private readonly directory: string,
		private readonly repo: string,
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
	 * Archive the T3 threads of ended runs, so the T3 host's store stops growing
	 * with every run. Runs after a run ends, and in batches for an older backlog.
	 * Archiving keeps each transcript; the T3 host hides the thread from its list.
	 * The same sweep removes projects an older runner registered for run folders.
	 */
	afterPickup(retained: Receipt[]) {
		if (this.t3ThreadSweep || this.runs.stopping()) return;
		// A runner whose runs never used a T3 thread has none of its own to archive.
		if (!retained.some((row) => row.session?.startsWith("t3:"))) return;
		const since = Date.now() - this.t3ThreadsSweptAt;
		if (!this.t3ThreadSweepDue && since < T3_THREAD_SWEEP_INTERVAL_MS) return;
		this.t3ThreadSweepDue = false;
		const holdsWork = (itemId: string) =>
			this.runs.running.has(itemId) || this.runs.preparing.has(itemId);
		const context = {
			directory: this.directory,
			receipts: retained,
			holdsWork,
		};
		this.t3ThreadSweep = archiveEndedT3Threads(this.t3Threads, {
			...context,
			refused: this.t3ThreadsRefused,
		})
			.then(async ({ archived, remaining: threadsLeft }) => {
				if (archived)
					this.log(
						"t3-threads-archived",
						undefined,
						`${archived} ended runs' threads archived; ${threadsLeft} remain`,
					);
				const pruned = await pruneArchivedT3Checkpoints(
					this.repo,
					this.t3Threads,
					context,
				);
				if (pruned)
					this.log(
						"t3-checkpoints-pruned",
						undefined,
						`${pruned} checkpoint refs removed`,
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
				// Deleting rewrites the stores that live runs write to, so only
				// an idle runner does it.
				let aged = 0;
				if (!this.runs.running.size && !this.runs.preparing.size) {
					const deleted = await deleteAgedT3Threads(this.t3Threads, {
						...context,
						refused: this.t3DeletesRefused,
					});
					if (deleted.deleted)
						this.log(
							"t3-threads-deleted",
							undefined,
							`${deleted.deleted} archived runs' threads deleted; ${deleted.remaining} remain`,
						);
					const sessions = await pruneOpenCodeSessions(
						sharedOpenCodeDatabase(),
						{ ...context, refused: this.openCodeRefused },
					).catch((error) => {
						this.log("opencode-sessions-deferred", undefined, String(error));
						return { deleted: 0, remaining: 0 };
					});
					if (sessions.deleted)
						this.log(
							"opencode-sessions-deleted",
							undefined,
							`${sessions.deleted} ended runs' OpenCode sessions deleted; ${sessions.remaining} remain`,
						);
					aged = deleted.remaining + sessions.remaining;
				}
				return threadsLeft + projects.remaining + aged;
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
