import { realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { RetentionDisk } from "./lane-retention-disk";
import { noEmbeddedGit } from "./lane-retention-generated";
import type { RetentionReport } from "./lane-retention-report";
import { newestActivity, runDirectories } from "./lane-retention-runs";

/** Claude Code names a session's temp folder after its working directory. */
const folderName = (path: string) => path.replace(/[^a-zA-Z0-9]/g, "-");
const RUN_SESSION = /-runs-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-\d+-/;

/**
 * Claude Code keeps each session's scratch files and task output under
 * `/tmp/claude-<uid>`, outside the run folder that started it, and leaves them
 * there. Removes the folders of runner sessions whose run folder is gone,
 * except those holding a Git checkout. Every other folder there belongs to
 * someone else and is left alone.
 */
export async function pruneSessionTemp({
	configDir,
	env,
	now,
	quietMs,
	deadline,
	disk: { reclaim },
	report,
	outOfTime,
	progress,
	reportEntryError,
}: {
	configDir: string;
	env: NodeJS.ProcessEnv;
	now: number;
	quietMs: number;
	deadline: number;
	disk: RetentionDisk;
	report: RetentionReport;
	outOfTime: () => boolean;
	progress: (step: string) => void;
	reportEntryError: (name: string, error: unknown) => void;
}) {
	const uid = process.getuid?.();
	if (uid === undefined) return;
	let dispatchers: string;
	try {
		dispatchers = realpathSync(join(configDir, "dispatchers"));
	} catch {
		return;
	}
	const root = join(env.CLAUDE_CODE_TMPDIR || "/tmp", `claude-${uid}`);
	const prefix = `${folderName(dispatchers)}-`;
	const present = runDirectories(dispatchers).flatMap((runner) => {
		const runs = join(dispatchers, runner, "runs");
		return runDirectories(runs).map((run) => `${folderName(join(runs, run))}-`);
	});
	for (const name of runDirectories(root)) {
		if (
			!name.startsWith(prefix) ||
			!RUN_SESSION.test(name) ||
			present.some((run) => name.startsWith(run))
		)
			continue;
		if (outOfTime()) return;
		const path = join(root, name);
		try {
			if (now - newestActivity(path) < quietMs) continue;
			// A clone made in a scratch folder can hold the only copy of commits.
			if (!(await noEmbeddedGit(path, deadline))) continue;
			progress(`session temp folder ${name}`);
			report.sessionTempBytes += await reclaim(path, () =>
				rm(path, { recursive: true, force: true }),
			);
			report.sessionTempFolders++;
		} catch (error) {
			reportEntryError(name, error);
		}
	}
}
