import {
	capServiceLogs,
	nextRetentionDeadline,
	readRetentionConfig,
	runRetention,
	tedixConfigDir,
	type RetentionReport,
} from "./lane-retention";
import { measureStorage } from "./storage-blocks";
import { supervisorLog } from "./supervise-drivers";

export const storageUsage = `Show what Tedix uses on disk, or reclaim it now

  tedix storage              Disk use by area under ~/.tedix
  tedix storage clean        Run compaction, expiry and log rotation now
  tedix storage clean --dry-run   Report what clean would reclaim, change nothing

Disk use counts allocated blocks with shared APFS extents counted once.
Clean estimates what it can reclaim from private blocks and hardlinks.
Shared APFS blocks can also be freed if every copy is removed. --json prints
the same data as JSON.

Automatic cleanup runs at supervisor start and at settlement deadlines. Regenerable folders
(node_modules, dist, build, …) leave a settled run's worktree an hour after it
settles; a settled run folder expires after 3 days, or after 7 idle days
for a deferred run whose Attempt ended. Unpushed commits are kept as a restore point for 90 days; logs
rotate at 10 MiB keeping 10 backups. Archives without a settlement time
expire after 14 days. A live Attempt or a live process keeps its folder.
When free disk falls within 50 GB of the 150 GB runner floor, settled run
folders expire early, oldest first, until that headroom is back; unpushed
work is kept as a restore point the same way.

Thresholds: ~/.tedix/retention.json — compactAfterHours, expireAfterDays,
idleDays, restoreKeepDays, logMaxMB, logKeepFiles, archiveDays.`;

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KiB", "MiB", "GiB", "TiB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function pressureLine(
	pressure: NonNullable<RetentionReport["pressure"]>,
): string {
	return `disk pressure: expired ${pressure.expiredRuns} settled run folder${pressure.expiredRuns === 1 ? "" : "s"} early (${formatBytes(pressure.expiredBytes)}); free ${formatBytes(pressure.freeBefore)} -> ${formatBytes(pressure.freeAfter)}, target ${formatBytes(pressure.target)}`;
}

function reportLines(report: RetentionReport): string[] {
	const lines = [
		`compacted ${report.compactedDirs} regenerable folder${report.compactedDirs === 1 ? "" : "s"} (${formatBytes(report.compactedBytes)})`,
		`expired ${report.expiredRuns} run folder${report.expiredRuns === 1 ? "" : "s"} (${formatBytes(report.expiredBytes)})`,
		`kept ${report.restorePoints} restore point${report.restorePoints === 1 ? "" : "s"} for unpushed work`,
		`rotated ${report.rotatedFiles} log${report.rotatedFiles === 1 ? "" : "s"} (${formatBytes(report.rotatedBytes)} freed)`,
		`deleted ${report.archivesDeleted} archive${report.archivesDeleted === 1 ? "" : "s"} older than the window (${formatBytes(report.archivesBytes)})`,
		`pruned ${report.restorePointsPruned} expired restore point${report.restorePointsPruned === 1 ? "" : "s"}`,
	];
	if (report.pressure) lines.push(pressureLine(report.pressure));
	for (const run of report.protectedRuns) lines.push(`kept ${run}`);
	for (const error of report.errors) lines.push(`error: ${error}`);
	return lines;
}

function reclaimedBytes(report: RetentionReport): number {
	return (
		report.compactedBytes +
		report.expiredBytes +
		report.rotatedBytes +
		report.archivesBytes +
		report.restorePointsBytes
	);
}

export async function runStorageCommand(args: string[]): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		console.log(storageUsage);
		return 0;
	}
	const json = args.includes("--json");
	const positional = args.filter(
		(arg, index) =>
			!arg.startsWith("-") &&
			args[index - 1] !== "--workspace" &&
			args[index - 1] !== "--organization",
	);
	const clean = positional[0] === "clean";
	if (
		(positional[0] && positional[0] !== "clean") ||
		(clean && positional.length > 1)
	) {
		console.error(
			`Unknown storage argument "${positional.find((arg) => arg !== "clean") ?? positional[0]}". Run tedix storage --help.`,
		);
		return 1;
	}
	const dryRun = args.includes("--dry-run");
	const env = { ...process.env };
	const configDir = tedixConfigDir(env);
	if (clean) {
		const report = await runRetention({ env, configDir, apply: !dryRun });
		if (json) {
			console.log(
				JSON.stringify(
					{
						...report,
						dryRun,
						reclaimedBytes: reclaimedBytes(report),
					},
					null,
					2,
				),
			);
		} else {
			for (const line of reportLines(report)) console.log(line);
			console.log(
				`${dryRun ? "would reclaim" : "reclaimed"} ${formatBytes(reclaimedBytes(report))}`,
			);
		}
		return report.errors.length ? 1 : 0;
	}
	const { areas, total } = measureStorage(configDir);
	const config = readRetentionConfig(env, configDir);
	if (json) {
		console.log(
			JSON.stringify(
				{
					root: configDir,
					total,
					areas,
					retention: config,
				},
				null,
				2,
			),
		);
		return 0;
	}
	console.log(`Tedix storage under ${configDir}`);
	console.log("  measured as allocated blocks; shared APFS extents count once");
	for (const area of areas)
		console.log(
			`  ${formatBytes(area.bytes).padStart(10)}  ${area.name}  (${area.files} files, ${area.dirs} dirs)`,
		);
	console.log(`  ${formatBytes(total.bytes).padStart(10)}  total`);
	console.log("clean now: tedix storage clean");
	return 0;
}

/** True when disk pressure remains after the pass. */
async function runRetentionQuietly(env: NodeJS.ProcessEnv): Promise<boolean> {
	try {
		const report = await runRetention({ env });
		const reclaimed = reclaimedBytes(report);
		if (
			report.compactedDirs ||
			report.expiredRuns ||
			report.rotatedFiles ||
			report.archivesDeleted ||
			report.restorePointsPruned ||
			report.errors.length
		)
			supervisorLog(
				env,
				`storage: reclaimed ${formatBytes(reclaimed)}; ${report.compactedDirs} compacted, ${report.expiredRuns} expired, ${report.rotatedFiles} logs rotated${report.errors.length ? `; ${report.errors.length} errors` : ""}`,
			);
		if (report.pressure)
			supervisorLog(env, `storage: ${pressureLine(report.pressure)}`);
		return (
			report.pressure !== undefined &&
			report.pressure.freeAfter < report.pressure.target
		);
	} catch (error) {
		supervisorLog(
			env,
			`storage: retention pass failed: ${(error as Error).message?.slice(0, 200)}`,
		);
		return false;
	}
}

const RETENTION_INTERVAL_MS = 60 * 60_000;
/** While free disk stays short of the target, passes repeat this often. */
const PRESSURE_INTERVAL_MS = 10 * 60_000;

/** Keep one pass in flight and move its next start to newly discovered deadlines. */
export function startRetention(
	env: NodeJS.ProcessEnv,
	discoveryMs: number,
): () => void {
	let timer: ReturnType<typeof setTimeout>;
	let stopped = false;
	let running = false;
	let lastStart = 0;
	let pressured = false;
	const schedule = () => {
		if (running || stopped) return;
		clearTimeout(timer);
		const next = nextRetentionDeadline(
			env,
			lastStart,
			lastStart + (pressured ? PRESSURE_INTERVAL_MS : RETENTION_INTERVAL_MS),
		);
		timer = setTimeout(pass, Math.max(0, Math.ceil(next - Date.now())));
	};
	const pass = async () => {
		running = true;
		lastStart = Date.now();
		try {
			pressured = await runRetentionQuietly(env);
		} finally {
			running = false;
			schedule();
		}
	};
	const discovery = setInterval(() => {
		schedule();
		try {
			capServiceLogs(env);
		} catch (error) {
			supervisorLog(
				env,
				`storage: log rotation failed: ${(error as Error).message.slice(0, 200)}`,
			);
		}
	}, discoveryMs);
	void pass();
	return () => {
		stopped = true;
		clearTimeout(timer);
		clearInterval(discovery);
	};
}
