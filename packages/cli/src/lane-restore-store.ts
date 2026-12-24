import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock } from "./local-file-lock";
import { diskUsageYielding, StorageBlocks } from "./storage-blocks";

export const RESTORE_MAX_BYTES = 10 * 1024 ** 3;

export function restoreStageDir(configDir: string): string {
	return join(configDir, "restore-points-staging");
}

export function restorePointsDir(configDir: string): string {
	return join(configDir, "restore-points");
}

export function withRestoreStore<T>(
	configDir: string,
	mode: "wait" | "skip-if-busy",
	operation: () => Promise<T>,
) {
	return withFileLock(
		join(configDir, "restore-points-lock"),
		operation,
		"restore points",
		mode,
	);
}

interface Checkpoint {
	checkout: string;
	createdAt?: string;
	source?: string;
	head?: string;
}

interface RestorePoint {
	stem: string;
	run?: string;
	paths: string[];
	bytes: number;
	time: number;
	bundle?: string;
	checkpoint?: Checkpoint;
}

// After the first suffix separator, only dots split segments; hyphens stay inside them.
const managedName =
	/^([a-f0-9-]{36}(?:-\d+)?)-(?:repo|task|lane-[a-f0-9-]{36})(?:[.-][A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/;
const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

function checkpoint(path: string, run: string): Checkpoint | undefined {
	try {
		const row = JSON.parse(readFileSync(path, "utf8"));
		if (
			row.version !== 1 ||
			row.run !== run ||
			typeof row.checkout !== "string"
		)
			return;
		const head = row.unpushedCommits?.[0];
		return {
			checkout: row.checkout,
			createdAt: typeof row.createdAt === "string" ? row.createdAt : undefined,
			source: typeof row.source === "string" ? row.source : undefined,
			head: typeof head === "string" && sha.test(head) ? head : undefined,
		};
	} catch {
		// A crash before the manifest was published can leave loose artifacts.
	}
}

export async function restoreStoreEntries(
	dir: string,
	measureDirectories = true,
): Promise<RestorePoint[]> {
	if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
	const points = new Map<string, RestorePoint>();
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		const stat = lstatSync(path, { throwIfNoEntry: false });
		if (!stat) continue;
		const suffix = name.match(/(?:\.json|\.bundle|\.patch|-files)$/)?.[0];
		const stem = suffix ? name.slice(0, -suffix.length) : name;
		const run =
			suffix || stat.isDirectory() ? managedName.exec(stem)?.[1] : undefined;
		const key = run ? stem : name;
		const point = points.get(key) ?? {
			stem: key,
			run,
			time: 0,
			bytes: 0,
			paths: [],
		};
		point.time = Math.max(point.time, stat.mtimeMs);
		point.bytes +=
			measureDirectories && stat.isDirectory()
				? (
						await diskUsageYielding(
							path,
							new StorageBlocks(false, true),
							undefined,
							true,
						)
					).bytes
				: stat.blocks * 512;
		point.paths.push(path);
		if (run && stat.isFile()) {
			if (suffix === ".bundle") point.bundle = path;
			if (suffix === ".json") point.checkpoint = checkpoint(path, run);
		}
		points.set(key, point);
	}
	return [...points.values()].sort(
		(a, b) => a.time - b.time || a.stem.localeCompare(b.stem),
	);
}

export async function removeRestorePoint(point: RestorePoint) {
	for (const path of point.paths)
		await rm(path, { recursive: true, force: true });
}

/** Count foreign files against the cap, but only evict Tedix restore points. */
export async function trimRestoreStore(
	points: RestorePoint[],
	limit: number,
	remove: (point: RestorePoint) => Promise<void>,
) {
	const foreignBytes = points.reduce(
		(total, point) => total + (point.run ? 0 : point.bytes),
		0,
	);
	if (foreignBytes > limit)
		throw new Error(
			"Unrecognized files leave insufficient space in the restore store",
		);
	let bytes = points.reduce((total, point) => total + point.bytes, 0);
	for (const point of points) {
		if (bytes <= limit) break;
		if (!point.run) continue;
		await remove(point);
		bytes -= point.bytes;
	}
}
