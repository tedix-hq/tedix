import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RetentionConfig } from "./lane-retention-config";
import type { readRetentionLiveness } from "./lane-retention-liveness";
import type { HeldReason } from "./lane-retention-report";
import {
	alive,
	EXPIRED_SUFFIX,
	newestActivity,
	planRunner,
	pressureSettledTime,
	runDirectories,
	settledTime,
	type RunnerPlan,
} from "./lane-retention-runs";
import { INTERRUPTED_REMOVAL } from "./lane-worktree-folder";
import { UUID_RE } from "./work-identity";

type Liveness = Awaited<ReturnType<typeof readRetentionLiveness>>;

export function inspectPressureRuns(
	runners: string[],
	busy: Liveness["busy"],
	endedTime: Liveness["endedTime"],
) {
	const pressureCandidates: {
		runsDir: string;
		name: string;
		runDir: string;
		settledAt: number;
	}[] = [];
	const deferredRuns: {
		runDir: string;
		dispatcherDir: string;
		name: string;
	}[] = [];
	/** Run folders the pressure pass keeps, by path, and why. */
	const pressureKept = new Map<
		string,
		{ runsDir: string; name: string; reason: HeldReason; detail?: string }
	>();
	for (const dispatcherDir of runners) {
		const plan = planRunner(dispatcherDir, endedTime);
		for (const name of runDirectories(plan.runsDir)) {
			const runDir = join(plan.runsDir, name);
			if (EXPIRED_SUFFIX.test(name)) continue;
			const receipt = plan.receipts.get(name);
			const keep = (reason: HeldReason, detail?: string) =>
				pressureKept.set(runDir, {
					runsDir: plan.runsDir,
					name,
					reason,
					detail,
				});
			if (
				busy(runDir, receipt) ||
				plan.liveNames.has(name) ||
				plan.liveRunDirs.has(resolve(runDir))
			) {
				keep(
					"live",
					[
						busy(runDir, receipt) && "host thread busy",
						receipt?.phase && `phase ${receipt.phase}`,
						receipt?.pid !== undefined &&
							(alive(receipt.pid) ? "process running" : "process gone"),
					]
						.filter(Boolean)
						.join(", ") || undefined,
				);
				continue;
			}
			const settledAt = pressureSettledTime(receipt);
			if (settledAt !== undefined)
				pressureCandidates.push({
					runsDir: plan.runsDir,
					name,
					runDir,
					settledAt,
				});
			else {
				if (receipt?.phase === "deferred")
					deferredRuns.push({ runDir, dispatcherDir, name });
				keep(
					"unsettled",
					receipt
						? `phase ${receipt.phase ?? "unknown"}${receipt.outcome ? `, outcome ${receipt.outcome}` : ""}`
						: "no receipt",
				);
			}
		}
	}
	return { pressureCandidates, deferredRuns, pressureKept };
}

export function inspectRunAge(
	plan: RunnerPlan,
	name: string,
	runDir: string,
	busy: Liveness["busy"],
	now: number,
	config: RetentionConfig,
) {
	if (plan.liveNames.has(name) || plan.liveRunDirs.has(resolve(runDir))) return;
	const receipt = plan.receipts.get(name);
	if (!receipt || busy(runDir, receipt)) return;
	const settledAt = settledTime(receipt);
	const endedAt = pressureSettledTime(receipt);
	const activity =
		settledAt ?? Math.max(newestActivity(runDir), endedAt ?? receipt.mtimeMs);
	const compact = now - activity >= config.compactAfterMs;
	const expire =
		settledAt !== undefined
			? now - settledAt >= config.expireAfterMs
			: now - activity >= config.idleMs;
	const dirs = runDirectories(runDir);
	const interrupted = dirs.some((child) => INTERRUPTED_REMOVAL.test(child));
	return { compact, expire, dirs, interrupted };
}

export function inspectArchiveAge(
	plan: RunnerPlan,
	name: string,
	path: string,
	archiveMaxAgeMs: number,
) {
	const separator = UUID_RE.test(name) ? -1 : name.lastIndexOf("-");
	const stamp = separator < 0 ? 0 : Number(name.slice(separator + 1));
	const runName = separator < 0 ? name : name.slice(0, separator);
	const receipt = plan.receipts.get(runName);
	const settledAt = settledTime(receipt);
	const expiresAt =
		(settledAt ?? (stamp > 0 ? stamp : statSync(path).mtimeMs)) +
		archiveMaxAgeMs;
	return { runName, receipt, expiresAt };
}
