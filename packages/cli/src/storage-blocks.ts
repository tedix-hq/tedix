import { lstatSync, readdirSync, type Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { BLOCK, extents, privateBytes, uniqueBlocks } from "./storage-extents";

export interface DiskUsage {
	bytes: number;
	files: number;
	dirs: number;
}

export class StorageBlocks {
	private readonly links = new Map<string, { total: number; seen: number }>();
	private readonly shared = new Map<number, Map<number, bigint>>();

	constructor(
		private readonly reclaiming = false,
		private readonly allocatedOnly = false,
	) {}

	bytes(path: string, stat: Stats): number {
		const allocated = stat.blocks * 512;
		if (!allocated) return 0;
		if (!stat.isDirectory()) {
			const key = `${stat.dev}:${stat.ino}`;
			let links = this.links.get(key);
			if (!links && stat.nlink > 1) {
				links = { total: stat.nlink, seen: 0 };
				this.links.set(key, links);
			}
			// Earlier deletions can lower st_nlink during an applied pass.
			if (links && ++links.seen !== (this.reclaiming ? links.total : 1))
				return 0;
		}
		if (this.allocatedOnly || !stat.isFile()) return allocated;
		const exclusive = Math.min(privateBytes(path) ?? allocated, allocated);
		// APFS can have references outside the measured tree, including
		// partially rewritten clones with a different clone ID. Only claim
		// bytes APFS confirms are exclusive when estimating a removal.
		if (this.reclaiming || exclusive === allocated) return exclusive;
		const ranges = extents(path, stat);
		if (!ranges) return allocated;
		const mapped = ranges.reduce((sum, [, count]) => sum + count * BLOCK, 0);
		if (mapped > allocated) return allocated;
		let groups = this.shared.get(stat.dev);
		if (!groups) this.shared.set(stat.dev, (groups = new Map()));
		let bytes = allocated - mapped;
		for (const [first, count] of ranges)
			bytes += uniqueBlocks(groups, first, count) * BLOCK;
		return bytes;
	}
}

function* walkDiskUsage(
	usage: DiskUsage,
	root: string,
	blocks: StorageBlocks,
	skip: ReadonlySet<string> | undefined,
	includeRoot: boolean,
): Generator<void> {
	const pending: string[] = [];
	const visit = (path: string) => {
		if (skip?.has(path)) return;
		let stat: Stats;
		try {
			stat = lstatSync(path);
		} catch {
			return;
		}
		usage.bytes += blocks.bytes(path, stat);
		if (stat.isDirectory()) {
			usage.dirs++;
			pending.push(path);
		} else usage.files++;
	};
	if (includeRoot) visit(root);
	else pending.push(root);
	while (pending.length) {
		const dir = pending.pop()!;
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			// A directory may disappear during the scan.
			continue;
		}
		for (const name of names) {
			visit(join(dir, name));
			yield;
		}
	}
}

export function diskUsage(
	root: string,
	blocks = new StorageBlocks(),
	skip?: ReadonlySet<string>,
	includeRoot = false,
): DiskUsage {
	const usage: DiskUsage = { bytes: 0, files: 0, dirs: 0 };
	for (const _ of walkDiskUsage(usage, root, blocks, skip, includeRoot));
	return usage;
}

/** Longest stretch a yielding scan keeps the event loop. */
const SCAN_SLICE_MS = 20;

/**
 * `diskUsage` for long-lived processes. A run folder with its dependencies
 * holds hundreds of thousands of files; scanned in one piece it kept a
 * dispatcher's event loop for minutes, and a Git directory lock that process
 * held or was next in line for stayed taken while every other lane waited.
 * This scan hands the event loop back every few milliseconds. Past
 * `deadline` it stops and returns what it counted so far.
 */
export async function diskUsageYielding(
	root: string,
	blocks = new StorageBlocks(),
	skip?: ReadonlySet<string>,
	includeRoot = false,
	deadline = Number.POSITIVE_INFINITY,
): Promise<DiskUsage> {
	const usage: DiskUsage = { bytes: 0, files: 0, dirs: 0 };
	let slice = Date.now();
	for (const _ of walkDiskUsage(usage, root, blocks, skip, includeRoot)) {
		if (Date.now() - slice < SCAN_SLICE_MS) continue;
		if (slice >= deadline) break;
		await new Promise((resolve) => setImmediate(resolve));
		slice = Date.now();
	}
	return usage;
}

export interface StorageArea extends DiskUsage {
	name: string;
	/** The time budget ran out before this area was fully walked. */
	partial?: boolean;
}

export interface StorageMeasurement {
	areas: StorageArea[];
	total: DiskUsage;
	/** Regenerable folders counted but not walked. */
	unwalked: number;
	/** The time budget ran out; partial areas undercount. */
	partial: boolean;
}

function measurement(areas: StorageArea[]): StorageMeasurement {
	const total: DiskUsage = { bytes: 0, files: 0, dirs: 0 };
	for (const area of areas) {
		total.bytes += area.bytes;
		total.files += area.files;
		total.dirs += area.dirs;
	}
	areas.sort((a, b) => b.bytes - a.bytes);
	return { areas, total, unwalked: 0, partial: false };
}

/** Every file walked, shared APFS extents counted once. No time limit. */
export function measureStorage(root: string): StorageMeasurement {
	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		return measurement([]);
	}
	const blocks = new StorageBlocks();
	return measurement(
		names.map((name) => ({
			name,
			...diskUsage(join(root, name), blocks, undefined, true),
		})),
	);
}

interface QuickArea extends StorageArea {
	/** Directories queued or being read. */
	pending: number;
}

/**
 * A report that finishes on a busy runner. A full walk of ~/.tedix with 144
 * run folders did not print within 100 s: run checkouts hold hundreds of
 * thousands of dependency files, and one APFS attribute call per file cost
 * several times the walk itself. This walk counts allocated blocks (hardlinks
 * once, APFS clones once per copy), counts folders named in `unwalked`
 * without walking them, keeps `width` directory reads in flight across all
 * areas, and stops at `deadline`, marking the areas it did not finish.
 */
export async function quickStorage(
	root: string,
	{
		unwalked,
		deadline,
		width = 32,
		statsPerRead = Number.POSITIVE_INFINITY,
		only,
	}: {
		unwalked: ReadonlySet<string>;
		deadline: number;
		width?: number;
		/** Files each directory read looks up at once. */
		statsPerRead?: number;
		/** Measure only these entries of `root`. */
		only?: ReadonlySet<string>;
	},
): Promise<StorageMeasurement> {
	let names: string[];
	try {
		names = await readdir(root);
		if (only) names = names.filter((name) => only.has(name));
	} catch {
		return measurement([]);
	}
	const links = new Set<string>();
	let skipped = 0;
	const queue: { area: QuickArea; path: string }[] = [];
	const count = (area: QuickArea, path: string, stat: Stats, name?: string) => {
		if (!stat.isDirectory()) {
			area.files++;
			if (stat.nlink > 1) {
				const key = `${stat.dev}:${stat.ino}`;
				if (links.has(key)) return;
				links.add(key);
			}
			area.bytes += stat.blocks * 512;
			return;
		}
		area.dirs++;
		area.bytes += stat.blocks * 512;
		if (name !== undefined && unwalked.has(name)) {
			skipped++;
			return;
		}
		area.pending++;
		queue.push({ area, path });
	};
	const areas: QuickArea[] = [];
	await Promise.all(
		names.map(async (name) => {
			const area: QuickArea = { name, bytes: 0, files: 0, dirs: 0, pending: 0 };
			areas.push(area);
			const path = join(root, name);
			const stat = await lstat(path).catch(() => undefined);
			if (stat) count(area, path, stat);
		}),
	);
	let active = 0;
	let partial = false;
	const worker = async () => {
		for (;;) {
			if (Date.now() >= deadline) {
				partial ||= queue.length > 0 || active > 0;
				return;
			}
			const job = queue.pop();
			if (!job) {
				if (!active) return;
				await new Promise((resolve) => setTimeout(resolve, 2));
				continue;
			}
			active++;
			try {
				const children = await readdir(job.path).catch(() => []);
				for (let at = 0; at < children.length; at += statsPerRead) {
					const batch = children.slice(at, at + statsPerRead);
					const stats = await Promise.all(
						batch.map((child) =>
							lstat(join(job.path, child)).catch(() => undefined),
						),
					);
					stats.forEach((stat, index) => {
						const child = batch[index]!;
						if (stat) count(job.area, join(job.path, child), stat, child);
					});
				}
			} finally {
				job.area.pending--;
				active--;
			}
		}
	};
	await Promise.all(Array.from({ length: width }, worker));
	const result = measurement(
		areas.map(({ pending, ...area }) =>
			pending > 0 ? { ...area, partial: true } : area,
		),
	);
	result.unwalked = skipped;
	result.partial = partial;
	return result;
}
