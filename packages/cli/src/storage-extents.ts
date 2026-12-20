import { constants, closeSync, openSync, type Stats } from "node:fs";
import { dlopen, FFIType, ptr } from "bun:ffi";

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

export function privateBytes(path: string): number | undefined {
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

export const BLOCK = 4096; // Minimum APFS allocation block size.
const GROUP = 256; // Represent a MiB of device space as one bitmap.
const F_LOG2PHYS_EXT = 65;

export function extents(
	path: string,
	stat: Stats,
): [number, number][] | undefined {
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

export function uniqueBlocks(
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
