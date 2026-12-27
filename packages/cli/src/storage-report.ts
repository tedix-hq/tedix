import type { HeldReason, RetentionReport } from "./lane-retention-report";

export function formatBytes(bytes: number): string {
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

export function pressureLine(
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
export function heldLine(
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
export function pressureKey(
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

export function reportLines(report: RetentionReport): string[] {
	const lines = [
		`compacted ${report.compactedDirs} regenerable folder${report.compactedDirs === 1 ? "" : "s"} (${formatBytes(report.compactedBytes)})`,
		`expired ${report.expiredRuns} run folder${report.expiredRuns === 1 ? "" : "s"} (${formatBytes(report.expiredBytes)})`,
		`removed ${report.sessionTempFolders} temp folder${report.sessionTempFolders === 1 ? "" : "s"} of finished runner sessions (${formatBytes(report.sessionTempBytes)})`,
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

export function reclaimedBytes(report: RetentionReport): number {
	return (
		report.compactedBytes +
		report.expiredBytes +
		report.sessionTempBytes +
		report.rotatedBytes +
		report.archivesBytes +
		report.restorePointsBytes +
		report.dependencyCacheBytes
	);
}

export function summaryLine(report: RetentionReport): string {
	return `free ${formatBytes(report.freeBefore)} -> ${formatBytes(report.freeAfter)}; ${report.compactedDirs} run folders compacted, ${report.restoreDependenciesCompacted} backup dependency folders compacted, ${report.restorePointsPruned} restore points pruned, ${report.dependencyCachePruned} cache entries pruned, ${report.expiredRuns} runs expired, ${report.sessionTempFolders} session temp folders removed, ${report.rotatedFiles} logs rotated${report.evictedRefsPruned ? `, ${report.evictedRefsPruned} evicted refs pruned` : ""}${report.deferred ? `; ${report.deferred} left for the next pass` : ""}${report.errors.length ? `; ${report.errors.length} errors` : ""}`;
}
