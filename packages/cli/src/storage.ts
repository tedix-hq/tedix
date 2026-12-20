import {
	readRetentionConfig,
	REGENERABLE_DIRECTORIES,
	tedixConfigDir,
} from "./lane-retention-config";
import { diskShort } from "./lane-retention-disk";
import { capServiceLogs } from "./lane-retention-logs";
import type { HeldReason, RetentionReport } from "./lane-retention-report";
import { nextRetentionDeadline } from "./lane-retention-runs";
import { runRetention } from "./lane-retention";
import { measureStorage, quickStorage } from "./storage-blocks";
import { supervisorLog } from "./supervise-runtime";

export const storageUsage = `Show what Tedix uses on disk, or reclaim it now

  tedix storage              Disk use by area under ~/.tedix
  tedix storage --full       Walk everything and count shared APFS extents once (slow)
  tedix storage clean        Run compaction, expiry and log rotation now
  tedix storage clean --dry-run   Report what clean would reclaim, change nothing
  tedix storage clean --cache-only   Clean dependency caches and verified backup dependencies only

Disk use counts allocated blocks. By default regenerable folders
(node_modules, dist, build, …) are counted but not walked, APFS clones count
once per copy, and measuring stops after 40 s. --full walks everything with
no time limit and counts shared APFS extents once.
Clean reports the observed change in filesystem-available bytes; --dry-run
estimates it from private blocks and hardlinks. Shared extents and concurrent
disk activity can make the actual change differ. Clean stops starting new work
after 6 minutes and leaves the rest to the next pass. --json prints the same data
as JSON.

Automatic cleanup runs at supervisor start, hourly and at settlement deadlines;
each pass stops starting new work after 20 minutes. While a pass runs, the
supervisor log gets a progress line every 10 minutes. Regenerable folders
(node_modules, dist, build, …) can be removed from quiet, clean worktrees
after an hour. Ordinary runs and caches expire after 14 days; archived run
diagnostics after 7 days. Unique restore points, dirty worktrees, active
processes and live Attempts are protected. Logs rotate at 10 MiB with 10 backups.

Below the low free-space watermark (100 GB by default), cleanup works toward
the high watermark (125 GiB by default). It removes cache entries and verified
backup dependencies first, then regenerable files in quiet deferred runs
and eligible settled checkouts (oldest first).
A bounded preflight can remove one cache entry; the supervisor repeats
pressured passes every 10 minutes. A pass that cannot reach the target
logs what the run folders it kept hold, by reason (live, protected,
no settled receipt, error, not reached), with the largest of them; a pass
that frees nothing and finds the same folders logs nothing new.

Thresholds: ~/.tedix/retention.json — compactAfterHours, expireAfterDays,
idleDays, restoreKeepDays (landed Git refs only), logMaxMB, logKeepFiles,
archiveDays, freeDiskLowGiB, freeDiskHighGiB, dependencySpareBudgetGiB
(default 20 GiB across all keys, at most two spares per key), maxItemsPerPass
(default 64).`;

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

const HELD_LABELS: [HeldReason, string][] = [
	["live", "live"],
	["protected", "protected"],
	["unsettled", "no settled receipt"],
	["error", "error"],
	["deferred", "not reached"],
];
/** Largest kept run folders the held summary names. */
const HELD_LARGEST = 5;

/**
 * One line naming what keeps disk pressure from its target: bytes per reason
 * the pass kept run folders for, then the largest of them.
 */
function heldLine(
	pressure: NonNullable<RetentionReport["pressure"]>,
): string | undefined {
	const held = pressure.held;
	if (!held) return;
	const sum = (folders: typeof held) =>
		folders.reduce((total, folder) => total + folder.bytes, 0);
	const groups: string[] = [];
	for (const [reason, label] of HELD_LABELS) {
		const folders = held.filter((folder) => folder.reason === reason);
		if (!folders.length) continue;
		const why = new Map<string, number>();
		for (const { detail } of folders)
			if (detail) why.set(detail, (why.get(detail) ?? 0) + 1);
		const details = [...why]
			.map(([detail, count]) => (count > 1 ? `${count}x ${detail}` : detail))
			.join("; ");
		groups.push(
			`${label} ${folders.length} (${formatBytes(sum(folders))}${details ? `: ${details}` : ""})`,
		);
	}
	const largest = held
		.slice(0, HELD_LARGEST)
		.map(
			(folder) =>
				`${folder.runner}/${folder.name} ${formatBytes(folder.bytes)} ${folder.reason}${folder.detail ? ` (${folder.detail})` : ""}`,
		);
	const short = formatBytes(Math.max(0, pressure.target - pressure.freeAfter));
	const regenerable = held.reduce(
		(total, folder) => total + (folder.regenerableBytes ?? 0),
		0,
	);
	return `disk pressure: ${short} short of the target; kept run folders hold ${pressure.heldPartial ? "at least " : ""}${formatBytes(sum(held))}${regenerable ? ` (${formatBytes(regenerable)} in node_modules, dist and the like)` : ""}${groups.length ? `: ${groups.join(", ")}` : ""}${largest.length ? `; largest: ${largest.join(", ")}` : ""}`;
}

/** Lines that stay identical while a pressured pass changes nothing. */
function pressureKey(
	pressure: NonNullable<RetentionReport["pressure"]>,
): string {
	return [
		pressureLine(pressure),
		...(pressure.held ?? []).map(
			(folder) =>
				`${folder.runner}/${folder.name} ${folder.reason} ${folder.detail ?? ""}`,
		),
	].join("\n");
}

function reportLines(report: RetentionReport): string[] {
	const lines = [
		`compacted ${report.compactedDirs} regenerable folder${report.compactedDirs === 1 ? "" : "s"} (${formatBytes(report.compactedBytes)})`,
		`expired ${report.expiredRuns} run folder${report.expiredRuns === 1 ? "" : "s"} (${formatBytes(report.expiredBytes)})`,
		`kept ${report.restorePoints} restore point${report.restorePoints === 1 ? "" : "s"} for unpushed work`,
		`rotated ${report.rotatedFiles} log${report.rotatedFiles === 1 ? "" : "s"} (${formatBytes(report.rotatedBytes)} freed)`,
		`deleted ${report.archivesDeleted} archive${report.archivesDeleted === 1 ? "" : "s"} older than the window (${formatBytes(report.archivesBytes)})`,
		`compacted ${report.restoreDependenciesCompacted} verified dependency folders in restore points (${formatBytes(report.restorePointsBytes)})`,
		`pruned ${report.dependencyCachePruned} dependency cache entries (${formatBytes(report.dependencyCacheBytes)})`,
		`pruned ${report.evictedRefsPruned} old evicted-work refs already on origin/main`,
		`filesystem available: ${formatBytes(report.freeBefore)} -> ${formatBytes(report.freeAfter)}`,
	];
	if (report.unverifiedBackupDependencies)
		lines.push(
			`kept ${report.unverifiedBackupDependencies} backup dependency folders that could not be verified`,
		);
	if (report.skipped) lines.push(`skipped: ${report.skipped}`);
	if (report.pressure) {
		lines.push(pressureLine(report.pressure));
		const held = heldLine(report.pressure);
		if (held) lines.push(held);
	}
	if (report.deferred)
		lines.push(
			`left ${report.deferred} folder${report.deferred === 1 ? "" : "s"} for the next pass (time budget reached)`,
		);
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
		report.restorePointsBytes +
		report.dependencyCacheBytes
	);
}

export async function cleanStorage(
	env: NodeJS.ProcessEnv,
	configDir: string,
	dryRun = false,
	cacheOnly = false,
) {
	const report = await runRetention({
		env,
		configDir,
		apply: !dryRun,
		mode: cacheOnly ? "cache-only" : undefined,
		deadline: Date.now() + CLEAN_BUDGET_MS,
	});
	if (!dryRun)
		supervisorLog(env, `storage: tedix storage clean ${summaryLine(report)}`);
	const freeDeltaBytes = report.freeAfter - report.freeBefore;
	return {
		...report,
		dryRun,
		freeDeltaBytes,
		reclaimedBytes: dryRun
			? reclaimedBytes(report)
			: Math.max(0, freeDeltaBytes),
	};
}

export async function readStorage(
	env: NodeJS.ProcessEnv,
	configDir: string,
	full = false,
) {
	const { areas, total, unwalked, partial } = full
		? measureStorage(configDir)
		: await quickStorage(configDir, {
				unwalked: REGENERABLE_DIRECTORIES,
				deadline: Date.now() + REPORT_BUDGET_MS,
			});
	return {
		root: configDir,
		total,
		areas,
		unwalkedRegenerable: unwalked,
		partial,
		retention: readRetentionConfig(env, configDir),
	};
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
		const report = await cleanStorage(
			env,
			configDir,
			dryRun,
			args.includes("--cache-only"),
		);
		if (json) {
			console.log(JSON.stringify(report, null, 2));
		} else {
			for (const line of reportLines(report)) console.log(line);
			console.log(
				`${dryRun ? "would reclaim" : "reclaimed"} ${formatBytes(report.reclaimedBytes)}`,
			);
		}
		return report.errors.length ? 1 : 0;
	}
	const full = args.includes("--full");
	const report = await readStorage(env, configDir, full);
	if (json) {
		console.log(JSON.stringify(report, null, 2));
		return 0;
	}
	const { areas, total, unwalkedRegenerable: unwalked, partial } = report;
	console.log(`Tedix storage under ${configDir}`);
	console.log(
		full
			? "  measured as allocated blocks; shared APFS extents count once"
			: "  measured as allocated blocks; APFS clones count per copy (--full counts shared extents once)",
	);
	for (const area of areas) {
		const counted = `${area.files} files, ${area.dirs} dirs`;
		const detail = !area.partial
			? counted
			: area.files || area.dirs
				? `partly measured, ${counted}`
				: "not measured";
		console.log(
			`  ${formatBytes(area.bytes).padStart(10)}  ${area.name}  (${detail})`,
		);
	}
	console.log(
		`  ${formatBytes(total.bytes).padStart(10)}  total${partial ? " (at least; the 40 s measuring budget ran out)" : ""}`,
	);
	if (unwalked)
		console.log(
			`  ${unwalked} regenerable folder${unwalked === 1 ? "" : "s"} (node_modules, dist, …) counted but not walked; --full walks them`,
		);
	console.log("clean now: tedix storage clean");
	return 0;
}

function summaryLine(report: RetentionReport): string {
	return `free ${formatBytes(report.freeBefore)} -> ${formatBytes(report.freeAfter)}; ${report.compactedDirs} run folders compacted, ${report.restoreDependenciesCompacted} backup dependency folders compacted, ${report.restorePointsPruned} restore points pruned, ${report.dependencyCachePruned} cache entries pruned, ${report.expiredRuns} runs expired, ${report.rotatedFiles} logs rotated${report.evictedRefsPruned ? `, ${report.evictedRefsPruned} evicted refs pruned` : ""}${report.deferred ? `; ${report.deferred} left for the next pass` : ""}${report.errors.length ? `; ${report.errors.length} errors` : ""}`;
}

/** `tedix storage clean` stops starting new work after this long. */
// A run folder already started can take about two more minutes to remove.
const CLEAN_BUDGET_MS = 6 * 60_000;
/** `tedix storage` stops measuring after this long. */
const REPORT_BUDGET_MS = 40_000;
/** A supervisor pass stops starting new work after this long. */
const PASS_BUDGET_MS = 20 * 60_000;
/** A running pass logs where it is this often. */
const PROGRESS_INTERVAL_MS = 10 * 60_000;

/** What the last pass logged, so an unchanged pass stays quiet. */
interface PassLog {
	summary?: string;
	pressure?: string;
}

/** True when disk pressure remains after the pass. */
async function runRetentionQuietly(
	env: NodeJS.ProcessEnv,
	last: PassLog = {},
	continuePressure = false,
): Promise<boolean> {
	const started = Date.now();
	let step = "starting";
	const progress = setInterval(
		() =>
			supervisorLog(
				env,
				`storage: pass running for ${Math.round((Date.now() - started) / 60_000)} min; now ${step}`,
			),
		PROGRESS_INTERVAL_MS,
	);
	try {
		const report = await runRetention({
			env,
			continuePressure,
			deadline: started + PASS_BUDGET_MS,
			progress: (next) => {
				step = next;
			},
			// Measuring kept run folders walks them; only for a line it logs.
			measureHeld: (pressure) =>
				pressure.expiredRuns > 0 || pressureKey(pressure) !== last.pressure,
		});
		if (report.skipped) return continuePressure || (await diskShort(env));
		const freed =
			report.freeAfter > report.freeBefore || report.expiredRuns > 0;
		const summary = summaryLine(report);
		if (
			(report.compactedDirs ||
				report.expiredRuns ||
				report.rotatedFiles ||
				report.archivesDeleted ||
				report.restoreDependenciesCompacted ||
				report.restorePointsPruned ||
				report.dependencyCachePruned ||
				report.evictedRefsPruned ||
				report.deferred ||
				report.errors.length) &&
			(freed || summary !== last.summary)
		)
			supervisorLog(env, `storage: ${summary}`);
		last.summary = summary;
		const pressure = report.pressure;
		const key = pressure && pressureKey(pressure);
		if (pressure) {
			// Every pass under pressure logs its free-space line, so a quiet log
			// never reads as a stopped timer. The long held-folder line stays deduped.
			supervisorLog(env, `storage: ${pressureLine(pressure)}`);
			if (pressure.expiredRuns || key !== last.pressure) {
				const held = heldLine(pressure);
				if (held) supervisorLog(env, `storage: ${held}`);
			}
		}
		last.pressure = key;
		return (
			report.pressure !== undefined &&
			report.pressure.freeAfter < report.pressure.target
		);
	} catch (error) {
		supervisorLog(
			env,
			`storage: retention pass failed: ${(error as Error).message?.slice(0, 200)}`,
		);
		return diskShort(env);
	} finally {
		clearInterval(progress);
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
	const logged: PassLog = {};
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
			pressured = await runRetentionQuietly(env, logged, pressured);
		} finally {
			running = false;
			schedule();
		}
	};
	const discovery = setInterval(() => {
		// Free disk can fall back into the headroom between hourly passes.
		if (!pressured)
			void diskShort(env).then((short) => {
				if (!short || pressured) return;
				pressured = true;
				schedule();
			});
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
