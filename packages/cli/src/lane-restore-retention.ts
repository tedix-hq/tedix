import { lstatSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { WorkCheckpointProjectionSchema } from "@tedix/api-contract/schemas/work-cli-projections";
import { serialCalls } from "./lane-dispatch-calls";
import { createLaneReporter } from "./lane-reporter";
import { git } from "./lane-retention-git";
import type { RetentionOptions } from "./lane-retention-report";
import {
	RESTORE_MAX_BYTES,
	removeRestorePoint,
	restorePointsDir,
	restoreStageDir,
	restoreStoreEntries,
	trimRestoreStore,
	withRestoreStore,
} from "./lane-restore-store";
import { FileLockBusyError } from "./local-file-lock";
import { readRunnerDuties } from "./supervise-runner-records";
import { runnerKey } from "./supervise-runner-schema";

export async function pruneRestorePoints({
	configDir,
	env,
	apply,
	deadline,
	readWork,
}: {
	configDir: string;
	env: NodeJS.ProcessEnv;
	apply: boolean;
	deadline: number;
	readWork?: NonNullable<RetentionOptions["readers"]>["restoreWork"];
}) {
	const dir = restorePointsDir(configDir);
	if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
		return { bytes: 0, count: 0, deferred: false };

	let bytes = 0;
	let count = 0;
	let deferred = false;
	const removed = new Set<string>();
	const remove: typeof removeRestorePoint = async (point) => {
		if (apply) await removeRestorePoint(point);
		removed.add(point.stem);
		count++;
		bytes += point.bytes;
	};
	async function locked<T>(operation: () => Promise<T>) {
		if (!apply) return operation();
		try {
			return await withRestoreStore(configDir, "skip-if-busy", operation);
		} catch (error) {
			if (!(error instanceof FileLockBusyError)) throw error;
			deferred = true;
		}
	}
	// A stop between saving a point and removing the one it replaces leaves
	// both. Keep the newest, and hold the cap, before any remote read.
	const points = await locked(async () => {
		if (apply)
			await rm(restoreStageDir(configDir), { recursive: true, force: true });
		const entries = await restoreStoreEntries(dir);
		const newest = new Set<string>();
		for (const point of [...entries].reverse()) {
			if (!point.run || !point.bundle || !point.checkpoint) continue;
			if (newest.has(point.run)) await remove(point);
			else newest.add(point.run);
		}
		const remaining = entries.filter((point) => !removed.has(point.stem));
		await trimRestoreStore(remaining, RESTORE_MAX_BYTES, remove);
		return remaining.filter((point) => !removed.has(point.stem));
	});
	if (!points) return { bytes, count, deferred };

	const runners = new Map<
		string,
		ReturnType<typeof readRunnerDuties>[number]
	>();
	try {
		for (const duty of readRunnerDuties(env))
			runners.set(runnerKey(duty), duty);
	} catch {
		// Without enrollment, an old backup has no implicit organization scope.
	}
	const reporters = new Map<string, ReturnType<typeof createLaneReporter>>();
	const settledReads = new Map<string, Promise<boolean>>();
	const queue = serialCalls(() => 4);
	async function settled(
		id: string,
		organization?: string,
		workspace?: string,
	) {
		if (!organization || !workspace) return readWork?.(id);
		if (readWork) return readWork(id);
		const scope = ["--workspace", workspace, "--organization", organization];
		const key = JSON.stringify(scope);
		let reporter = reporters.get(key);
		if (!reporter) {
			reporter = createLaneReporter("work.get_work_item_checkpoint", {
				timeoutMs: 5_000,
			});
			reporters.set(key, reporter);
		}
		const item = WorkCheckpointProjectionSchema.parse(
			await reporter.report({ id }, scope),
		);
		return (
			item.id === id &&
			(item.disposition === "completed" || item.disposition === "cancelled")
		);
	}
	const obsolete = new Map<string, object>();
	try {
		await Promise.all(
			points.map((point) =>
				queue(async () => {
					if (Date.now() >= deadline || !point.checkpoint || !point.run) return;
					const { checkout, head } = point.checkpoint;
					const location = relative(
						join(configDir, "dispatchers"),
						checkout,
					).split(sep);
					const duty =
						location[1] === "runs" && location[2] === point.run
							? runners.get(location[0]!)
							: undefined;
					const source = point.checkpoint.source ?? duty?.repo ?? checkout;
					const containsWorktreeFiles = point.paths.some((path) =>
						/(?:\.patch|-files)$/.test(path),
					);
					const landed =
						point.bundle &&
						head &&
						!containsWorktreeFiles &&
						lstatSync(join(source, ".git"), { throwIfNoEntry: false }) &&
						(
							await git(source, [
								"merge-base",
								"--is-ancestor",
								head,
								"refs/remotes/origin/main",
							])
						).ok;
					const id = point.run.slice(0, 36);
					const organization = duty?.organization ?? env.TEDIX_ORGANIZATION;
					const workspace = duty?.workspace ?? env.TEDIX_WORKSPACE;
					const key = JSON.stringify([organization, workspace, id]);
					if (!landed && !settledReads.has(key) && Date.now() < deadline)
						settledReads.set(
							key,
							settled(id, organization, workspace).then(Boolean, () => false),
						);
					if (landed || (await settledReads.get(key)))
						obsolete.set(point.stem, point.checkpoint);
				}),
			),
		);
	} finally {
		await Promise.allSettled(
			[...reporters.values()].map((reporter) => reporter.close()),
		);
	}
	if (obsolete.size)
		await locked(async () => {
			for (const point of await restoreStoreEntries(dir)) {
				// Network and Git checks run outside the store lock. A replaced
				// checkpoint needs its own proof before the sweep may delete it.
				if (
					obsolete.has(point.stem) &&
					JSON.stringify(obsolete.get(point.stem)) ===
						JSON.stringify(point.checkpoint)
				)
					await remove(point);
			}
		});
	return { bytes, count, deferred };
}
