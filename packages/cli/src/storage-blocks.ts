import {
	constants,
	closeSync,
	lstatSync,
	openSync,
	readdirSync,
	type Stats,
} from "node:fs";
import { join } from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";

export interface DiskUsage {
	bytes: number;
	files: number;
	dirs: number;
}

const darwin =
	process.platform === "darwin"
		? dlopen("libSystem.B.dylib", {
				getattrlist: {
					args: [
						FFIType.ptr,
						FFIType.ptr,
						FFIType.ptr,
						FFIType.u64,
						FFIType.u64,
					],
					returns: FFIType.i32,
				},
				// Darwin's ARM64 ABI passes the variadic pointer on the stack. Supply
				// padding through the fixed-register argument positions on that platform.
				fcntl: {
					args:
						process.arch === "arm64"
							? [
									FFIType.i32,
									FFIType.i32,
									FFIType.u64,
									FFIType.u64,
									FFIType.u64,
									FFIType.u64,
									FFIType.u64,
									FFIType.u64,
									FFIType.ptr,
								]
							: [FFIType.i32, FFIType.i32, FFIType.ptr],
					returns: FFIType.i32,
				},
			}).symbols
		: undefined;

const ATTR_CMNEXT_PRIVATESIZE = 0x8;
const attributes = Buffer.alloc(24);
attributes.writeUInt16LE(5, 0); // ATTR_BIT_MAP_COUNT
attributes.writeUInt32LE(0x8000_0000, 4); // ATTR_CMN_RETURNED_ATTRS
attributes.writeUInt32LE(ATTR_CMNEXT_PRIVATESIZE, 20);

function privateBytes(path: string): number | undefined {
	if (!darwin) return;
	const out = Buffer.alloc(32);
	const name = Buffer.from(path + "\0");
	// FSOPT_NOFOLLOW | FSOPT_PACK_INVAL_ATTRS | FSOPT_ATTR_CMN_EXTENDED
	if (
		darwin.getattrlist(ptr(name), ptr(attributes), ptr(out), 32n, 0x29n) !== 0
	)
		return;
	if ((out.readUInt32LE(20) & ATTR_CMNEXT_PRIVATESIZE) !== 0)
		return Number(out.readBigUInt64LE(24));
}

const BLOCK = 4096; // Minimum APFS allocation block size.
const GROUP = 256; // Represent a MiB of device space as one bitmap.
const F_LOG2PHYS_EXT = 65;

function extents(path: string, stat: Stats): [number, number][] | undefined {
	if (!darwin) return;
	try {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const ranges: [number, number][] = [];
			const mapping = Buffer.alloc(20); // Darwin's 4-byte-packed log2phys
			for (let offset = 0; offset < stat.size;) {
				mapping.writeBigInt64LE(BigInt(stat.size - offset), 4);
				mapping.writeBigInt64LE(BigInt(offset), 12);
				const result =
					process.arch === "arm64"
						? darwin.fcntl(
								fd,
								F_LOG2PHYS_EXT,
								0n,
								0n,
								0n,
								0n,
								0n,
								0n,
								ptr(mapping),
							)
						: Reflect.apply(darwin.fcntl, undefined, [
								fd,
								F_LOG2PHYS_EXT,
								ptr(mapping),
							]);
				if (result !== 0) return;
				const length = Number(mapping.readBigInt64LE(4));
				const physical = Number(mapping.readBigInt64LE(12));
				if (length <= 0) return;
				if (physical >= 0) {
					if (physical % BLOCK !== 0) return;
					ranges.push([
						physical / BLOCK,
						Math.ceil(Math.min(length, stat.size - offset) / BLOCK),
					]);
				}
				offset += length;
			}
			return ranges;
		} finally {
			closeSync(fd);
		}
	} catch {
		// The file may have moved during the scan.
	}
}

function countBits(bits: bigint): number {
	let count = 0;
	while (bits) {
		bits &= bits - 1n;
		count++;
	}
	return count;
}

function uniqueBlocks(
	groups: Map<number, bigint>,
	first: number,
	count: number,
): number {
	let added = 0;
	while (count > 0) {
		const group = Math.floor(first / GROUP);
		const start = first % GROUP;
		const length = Math.min(count, GROUP - start);
		const mask = ((1n << BigInt(length)) - 1n) << BigInt(start);
		const seen = groups.get(group) ?? 0n;
		added += seen === 0n ? length : countBits(mask & ~seen);
		groups.set(group, seen | mask);
		first += length;
		count -= length;
	}
	return added;
}

export class StorageBlocks {
	private readonly links = new Map<string, { total: number; seen: number }>();
	private readonly shared = new Map<number, Map<number, bigint>>();

	constructor(private readonly reclaiming = false) {}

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
		if (!stat.isFile()) return allocated;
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
 * This scan hands the event loop back every few milliseconds.
 */
export async function diskUsageYielding(
	root: string,
	blocks = new StorageBlocks(),
	skip?: ReadonlySet<string>,
	includeRoot = false,
): Promise<DiskUsage> {
	const usage: DiskUsage = { bytes: 0, files: 0, dirs: 0 };
	let slice = Date.now();
	for (const _ of walkDiskUsage(usage, root, blocks, skip, includeRoot)) {
		if (Date.now() - slice < SCAN_SLICE_MS) continue;
		await new Promise((resolve) => setImmediate(resolve));
		slice = Date.now();
	}
	return usage;
}

export interface StorageArea extends DiskUsage {
	name: string;
}

export function measureStorage(root: string): {
	areas: StorageArea[];
	total: DiskUsage;
} {
	const total: DiskUsage = { bytes: 0, files: 0, dirs: 0 };
	let names: string[];
	try {
		names = readdirSync(root);
	} catch {
		return { areas: [], total };
	}
	const blocks = new StorageBlocks();
	const areas = names.map((name) => {
		const usage = diskUsage(join(root, name), blocks, undefined, true);
		total.bytes += usage.bytes;
		total.files += usage.files;
		total.dirs += usage.dirs;
		return { name, ...usage };
	});
	return { areas: areas.sort((a, b) => b.bytes - a.bytes), total };
}
