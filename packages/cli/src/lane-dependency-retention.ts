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

const SEED_NAME = /^[a-f0-9]{32}$/;
export const SPARE_NAME = /^([a-f0-9]{32})\.spare-[a-f0-9-]{36}$/;
const TRASH_NAME = /^\.gc-[a-f0-9-]{36}$/;
const TEMP_SPARE_NAME =
	/^[a-f0-9]{32}\.spare-[a-f0-9-]{36}\.(?:claimed|staging)-(\d+)$/;
/** Many runs end within minutes of each other; a spare they cannot leave is
 * deleted file by file. The space budget is the real limit. */
export const SPARES_PER_SEED = 8;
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

/**
 * Waits up to `waitMs` for the cache lock. It keeps one ticket throughout, so
 * waiting jobs are served in order: taking a new ticket for every try made ten
 * waiting jobs block each other until all of them gave up. It blocks its
 * thread, so only a separate job process may call it, never the dispatcher.
 */
export function waitForDependencyCacheLock(configDir: string, waitMs: number) {
	const until = Date.now() + waitMs;
	const lock = beginFileLock(join(configDir, "dependency-seed-lock"));
	try {
		while (!lock.ready()) {
			if (Date.now() >= until) {
				lock.release();
				return;
			}
			Bun.sleepSync(50);
		}
		return lock;
	} catch (error) {
		lock.release();
		throw error;
	}
}

/**
 * Takes a cache entry out of use with one rename. Call it with the cache lock
 * held; the sweep deletes the files later.
 */
export function retireCacheEntry(configDir: string, path: string): string {
	const trash = join(dependencySeedsDir(configDir), `.gc-${randomUUID()}`);
	renameSync(path, trash);
	return trash;
}

export function spareAllocatedBytes(path: string): number | undefined {
	try {
		const bytes = Number(readFileSync(join(path, SIZE_FILE), "utf8"));
		if (Number.isSafeInteger(bytes) && bytes > 0) return bytes;
	} catch {
		// Without its size a spare cannot be budgeted, so the sweep removes it.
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
			// Deleting takes minutes on a busy Mac. One sweep deletes at a time, and
			// it holds the cache lock only for the rename, so runs that start or end
			// meanwhile can still take and leave spares.
			const deleting = beginFileLock(join(configDir, "dependency-trash-lock"));
			try {
				if (!deleting.ready()) return false;
				const lock = tryDependencyCacheLock(configDir);
				if (!lock) return false;
				let trash = entry.path;
				try {
					const stat = lstatSync(entry.path, { throwIfNoEntry: false });
					if (!stat?.isDirectory() || stat.mtimeMs !== entry.mtime)
						return false;
					if (entry.deadJob && !abandonedJob(entry.name)) return false;
					if (!entry.trash) trash = retireCacheEntry(configDir, entry.path);
				} finally {
					lock.release();
				}
				report.dependencyCacheBytes += await disk.reclaim(trash, () =>
					rm(trash, { recursive: true, force: true }),
				);
			} finally {
				deleting.release();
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
		const bytes = spareAllocatedBytes(entry.path);
		if (bytes === undefined) {
			await remove(entry);
			continue;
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
