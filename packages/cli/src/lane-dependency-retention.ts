import { randomUUID } from "node:crypto";
import {
	lstatSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { beginFileLock } from "./local-file-lock";
import type { RetentionConfig } from "./lane-retention-config";
import type { RetentionDisk } from "./lane-retention-disk";
import type { RetentionReport } from "./lane-retention-report";
import { diskUsageYielding, StorageBlocks } from "./storage-blocks";

const SEED_NAME = /^[a-f0-9]{32}$/;
export const SPARE_NAME = /^([a-f0-9]{32})\.spare-[a-f0-9-]{36}$/;
const TRASH_NAME = /^\.gc-[a-f0-9-]{36}$/;
const TEMP_SPARE_NAME =
	/^[a-f0-9]{32}\.spare-[a-f0-9-]{36}\.(?:claimed|staging)-(\d+)$/;
export const SPARES_PER_SEED = 2;
const SIZE_FILE = ".tedix-spare-allocated-bytes";

export function dependencySeedsDir(configDir: string): string {
	return join(configDir, "dependency-seeds");
}

export function tryDependencyCacheLock(configDir: string) {
	const lock = beginFileLock(join(configDir, "dependency-seed-lock"));
	try {
		if (lock.ready()) return lock;
	} catch (error) {
		lock.release();
		throw error;
	}
	lock.release();
}

export function spareAllocatedBytes(path: string): number | undefined {
	try {
		const bytes = Number(readFileSync(join(path, SIZE_FILE), "utf8"));
		if (Number.isSafeInteger(bytes) && bytes > 0) return bytes;
	} catch {
		// Legacy spares are measured before being admitted to the budget.
	}
}

export function recordSpareSize(path: string, bytes: number) {
	const temporary = join(path, `${SIZE_FILE}-${randomUUID()}`);
	writeFileSync(temporary, String(Math.max(4096, bytes)), {
		mode: 0o600,
		flag: "wx",
	});
	renameSync(temporary, join(path, SIZE_FILE));
}

function abandonedJob(name: string) {
	const pid = Number(TEMP_SPARE_NAME.exec(name)?.[1]);
	if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fff_ffff) return false;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

export function dependencyCacheEntries(configDir: string) {
	const root = dependencySeedsDir(configDir);
	let names: string[];
	try {
		names = readdirSync(root);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return names
		.flatMap((name) => {
			const key = SPARE_NAME.exec(name)?.[1];
			const seed = SEED_NAME.test(name);
			const trash = TRASH_NAME.test(name);
			const deadJob = abandonedJob(name);
			// Active jobs and unfamiliar files stay, even under pressure.
			if (!(key || seed || trash || deadJob)) return [];
			const path = join(root, name);
			const stat = lstatSync(path, { throwIfNoEntry: false });
			return stat?.isDirectory()
				? [{ name, path, key, seed, trash, deadJob, mtime: stat.mtimeMs }]
				: [];
		})
		.sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
}

export async function pruneDependencyCache({
	configDir,
	config,
	apply,
	now,
	deadline,
	disk,
	report,
	takeItem,
	needsSpace,
	phase,
}: {
	configDir: string;
	config: RetentionConfig;
	apply: boolean;
	now: number;
	deadline: number;
	disk: RetentionDisk;
	report: RetentionReport;
	takeItem: () => boolean;
	needsSpace: (seed?: boolean) => boolean;
	phase: "caches" | "pressure-seeds" | "preflight";
}) {
	const entries = dependencyCacheEntries(configDir);
	const sparesPerKey = new Map<string, number>();
	const kept = new Map<string, number>();
	const removed = new Set<string>();
	const remove = async (entry: (typeof entries)[number]) => {
		if (!takeItem()) return false;
		if (apply) {
			const lock = tryDependencyCacheLock(configDir);
			if (!lock) return false;
			try {
				const stat = lstatSync(entry.path, { throwIfNoEntry: false });
				if (!stat?.isDirectory() || stat.mtimeMs !== entry.mtime) return false;
				if (entry.deadJob && !abandonedJob(entry.name)) return false;
				const trash = entry.trash
					? entry.path
					: join(dependencySeedsDir(configDir), `.gc-${randomUUID()}`);
				// Hold the lock through deletion so another pass cannot pick up this trash.
				report.dependencyCacheBytes += await disk.reclaim(entry.path, () => {
					if (!entry.trash) renameSync(entry.path, trash);
					return rm(trash, { recursive: true, force: true });
				});
			} finally {
				lock.release();
			}
		} else {
			report.dependencyCacheBytes += await disk.measure(entry.path);
		}
		removed.add(entry.path);
		report.dependencyCachePruned++;
		return true;
	};
	if (phase === "pressure-seeds") {
		for (const entry of entries) {
			if (!needsSpace(true) || Date.now() >= deadline) return;
			if (entry.seed && now - entry.mtime < config.expireAfterMs)
				await remove(entry);
		}
		return;
	}
	for (const entry of entries)
		if (entry.key)
			sparesPerKey.set(entry.key, (sparesPerKey.get(entry.key) ?? 0) + 1);
	// Cheap policies first: abandoned GC trash, stale caches and surplus spares.
	// Preserve the base seed until the eligible spares have been considered.
	for (const entry of [
		...entries.filter((entry) => !entry.seed),
		...entries.filter((entry) => entry.seed),
	]) {
		const count = entry.key ? sparesPerKey.get(entry.key)! : 0;
		if (
			entry.trash ||
			(entry.deadJob && now - entry.mtime >= 15 * 60_000) ||
			now - entry.mtime >= config.expireAfterMs ||
			count > SPARES_PER_SEED ||
			(entry.key && needsSpace())
		) {
			if ((await remove(entry)) && entry.key)
				sparesPerKey.set(entry.key, count - 1);
		}
		if (Date.now() >= deadline) return;
	}
	if (phase === "preflight") {
		for (const entry of entries) {
			if (!needsSpace(true) || Date.now() >= deadline) return;
			if (entry.seed && !removed.has(entry.path)) await remove(entry);
		}
		return;
	}
	// Budget by allocated bytes per copy, even on APFS. That conservative
	// accounting is for cache policy, never a claim about bytes reclaimed.
	let allocated = 0;
	for (const entry of entries) {
		if (!entry.key || removed.has(entry.path)) continue;
		let bytes = spareAllocatedBytes(entry.path);
		if (bytes === undefined) {
			const measured = await diskUsageYielding(
				entry.path,
				new StorageBlocks(false, true),
				undefined,
				true,
				deadline,
			);
			if (Date.now() >= deadline) return;
			bytes = Math.max(4096, measured.bytes);
			if (apply) {
				const lock = tryDependencyCacheLock(configDir);
				if (lock) {
					try {
						if (
							lstatSync(entry.path, { throwIfNoEntry: false })?.mtimeMs ===
							entry.mtime
						) {
							recordSpareSize(entry.path, bytes);
							entry.mtime = lstatSync(entry.path).mtimeMs;
						}
					} finally {
						lock.release();
					}
				}
			}
		}
		allocated += bytes;
		kept.set(entry.path, bytes);
	}
	for (const entry of entries) {
		if (allocated <= config.dependencySpareBudgetBytes) break;
		const bytes = kept.get(entry.path);
		if (bytes !== undefined && (await remove(entry))) allocated -= bytes;
		if (Date.now() >= deadline) return;
	}
}
