import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pruneEvictedRefs } from "./lane-retention-git";
import {
	createRunEntryPruner,
	type PruningOptions,
} from "./lane-retention-prune-entries";
import { runnerSources } from "./lane-retention-runs";
import { withLaneWorktreeLock } from "./lane-git-locks";
import { pruneLaneWorktrees } from "./lane-worktree-registration";

export function createRetentionPruner(options: PruningOptions) {
	const { apply, configDir, now, report } = options;
	const sources = new Set(
		runnerSources(configDir).map((repo) => resolve(repo)),
	);
	const runEntries = createRunEntryPruner(options, sources);

	async function pruneSourceRepositories(
		keepMs: number,
		outOfTime: () => boolean,
		progress: (step: string) => void,
		reportEntryError: (name: string, error: unknown) => void,
	) {
		const repos = new Set<string>();
		for (const source of sources) {
			try {
				repos.add(realpathSync(source));
			} catch {}
		}
		for (const source of repos) {
			if (outOfTime()) continue;
			if (apply) {
				progress(`pruning worktree metadata in ${source}`);
				try {
					await withLaneWorktreeLock(source, "worktree prune", () =>
						pruneLaneWorktrees(source),
					);
				} catch (error) {
					reportEntryError(source, error);
				}
			}
			progress(`evicted refs ${source}`);
			report.evictedRefsPruned += await pruneEvictedRefs(
				source,
				now,
				keepMs,
				apply,
			);
		}
	}

	return { ...runEntries, pruneSourceRepositories };
}

export type RetentionPruner = ReturnType<typeof createRetentionPruner>;
