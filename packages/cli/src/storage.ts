import {
	readRetentionConfig,
	REGENERABLE_DIRECTORIES,
	tedixConfigDir,
} from "./lane-retention-config";
import { diskShort } from "./lane-retention-disk";
import { capServiceLogs } from "./lane-retention-logs";
import { nextRetentionDeadline } from "./lane-retention-runs";
import { runRetention } from "./lane-retention";
import { measureStorage, quickStorage } from "./storage-blocks";
import {
	formatBytes,
	heldLine,
	pressureKey,
	pressureLine,
	reclaimedBytes,
	reportLines,
	summaryLine,
} from "./storage-report";
import { supervisorLog } from "./supervise-runtime";
import { storageUsage } from "./host-usage";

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

/** `tedix storage clean` stops starting new work after this long. */
// A run folder already started can take about two more minutes to remove.
const CLEAN_BUDGET_MS = 6 * 60_000;
/** `tedix storage` stops measuring after this long. */
const REPORT_BUDGET_MS = 40_000;
/** A supervisor pass stops starting new work after this long. */
const PASS_BUDGET_MS = 20 * 60_000;
/**
 * Sizing the run folders a pressured pass kept walks all of them. Under
 * steady disk pressure passes follow each other within minutes, and doing it
 * in each one kept several cores busy without a break.
 */
const HELD_REPORT_INTERVAL_MS = 60 * 60_000;
/** A running pass logs where it is this often. */
const PROGRESS_INTERVAL_MS = 10 * 60_000;

/** What the last pass logged, so an unchanged pass stays quiet. */
interface PassLog {
	summary?: string;
	/** The kept run folders the last held-folder line named, and when. */
	held?: { key: string; at: number };
}

/** True when disk pressure remains after the pass. */
async function runRetentionQuietly(
	env: NodeJS.ProcessEnv,
	last: PassLog = {},
	continuePressure = false,
): Promise<boolean> {
	const started = Date.now();
	let step = "starting";
	let measured = false;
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
			measureHeld: (pressure) => {
				const key = pressureKey(pressure);
				if (
					last.held &&
					(started - last.held.at < HELD_REPORT_INTERVAL_MS ||
						(!pressure.expiredRuns && key === last.held.key))
				)
					return false;
				last.held = { key, at: started };
				measured = true;
				return true;
			},
		});
		if (report.skipped) return continuePressure || (await diskShort(env));
		const freed =
			report.freeAfter > report.freeBefore || report.expiredRuns > 0;
		const summary = summaryLine(report);
		if (
			(report.compactedDirs ||
				report.expiredRuns ||
				report.sessionTempFolders ||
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
		if (pressure) {
			// Every pass under pressure logs its free-space line, so a quiet log
			// never reads as a stopped timer. The long held-folder line stays deduped.
			supervisorLog(env, `storage: ${pressureLine(pressure)}`);
			const held = measured && heldLine(pressure);
			if (held) supervisorLog(env, `storage: ${held}`);
		}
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
/**
 * Every run that settles sets a deadline. With dozens of runs an hour, one
 * pass per deadline meant a pass was almost always running.
 */
const MIN_PASS_GAP_MS = 5 * 60_000;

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
		const start = Math.max(next, lastStart + MIN_PASS_GAP_MS);
		timer = setTimeout(pass, Math.max(0, Math.ceil(start - Date.now())));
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
