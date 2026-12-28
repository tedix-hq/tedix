import {
	closeSync,
	constants,
	fstatSync,
	ftruncateSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	type RetentionConfig,
	readRetentionConfig,
	tedixConfigDir,
} from "./lane-retention-config";
import { StorageBlocks } from "./storage-blocks";

export const LANE_LOG = /^(?:stdout|stderr)-\d+\.log$/;

/* Log rotation */

export interface Rotation {
	rotated: boolean;
	freed: number;
}

function logGenerations(path: string): string[] {
	const prefix = basename(path) + ".";
	try {
		return readdirSync(dirname(path))
			.filter(
				(name) =>
					name.startsWith(prefix) &&
					/^[1-9]\d*$/.test(name.slice(prefix.length)),
			)
			.map((name) => join(dirname(path), name));
	} catch {
		return [];
	}
}

/** Keep the tail without allocating a buffer the size of an oversized log. */
function logTail(fd: number, size: number, limit: number): Buffer {
	const length = Math.min(size, limit);
	const tail = Buffer.alloc(length);
	const read = readSync(fd, tail, 0, length, size - length);
	return tail.subarray(0, read);
}

function logStat(path: string) {
	try {
		const stat = lstatSync(path);
		if (stat.isFile() && stat.nlink === 1) return stat;
	} catch {}
}

/**
 * Copy the tail before truncating. An inherited append descriptor (launchd
 * or a dispatcher) must keep writing to the active path's inode.
 */
export function rotateLogFile(
	path: string,
	maxBytes: number,
	keepFiles: number,
	apply = true,
): Rotation {
	maxBytes = Math.max(1, Math.floor(maxBytes));
	const reclaim = new StorageBlocks(true);
	const active = logStat(path);
	const rotate = active !== undefined && active.size > maxBytes;
	let rotated = rotate;
	let freed = 0;
	for (const generation of logGenerations(path)) {
		const stat = logStat(generation);
		if (!stat) continue;
		const index = Number(generation.slice(path.length + 1));
		if (index > keepFiles || (rotate && index === keepFiles)) {
			freed += reclaim.bytes(generation, stat);
			if (apply) rmSync(generation);
			rotated = true;
		} else if (stat.size > maxBytes) {
			const bytes = reclaim.bytes(generation, stat);
			const limit = Math.max(1, Math.floor(maxBytes / 2));
			if (apply) {
				const fd = openSync(
					generation,
					constants.O_RDWR | constants.O_NOFOLLOW,
				);
				try {
					const tail = logTail(fd, fstatSync(fd).size, limit);
					// Over the cap only after the cap was lowered. Keep the inode for
					// a writer that still has this generation open.
					writeFileSync(fd, tail);
					ftruncateSync(fd, tail.length);
				} finally {
					closeSync(fd);
				}
			}
			freed += bytes - Math.ceil(limit / stat.blksize) * stat.blksize;
			rotated = true;
		}
	}
	if (rotate) {
		const bytes = reclaim.bytes(path, active);
		freed += bytes - Math.ceil(maxBytes / active.blksize) * active.blksize;
		if (apply) {
			const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
			try {
				const tail = logTail(fd, fstatSync(fd).size, maxBytes);
				for (let i = keepFiles - 1; i >= 1; i--) {
					const from = `${path}.${i}`;
					if (logStat(from)) renameSync(from, `${path}.${i + 1}`);
				}
				const backup = openSync(
					`${path}.1`,
					constants.O_WRONLY |
						constants.O_CREAT |
						constants.O_EXCL |
						constants.O_NOFOLLOW,
					0o600,
				);
				try {
					writeFileSync(backup, tail);
				} finally {
					closeSync(backup);
				}
				ftruncateSync(fd, 0);
			} finally {
				closeSync(fd);
			}
		}
	}
	return { rotated, freed: Math.max(0, freed) };
}

export function rotateLogs(
	dir: string,
	match: RegExp,
	config: RetentionConfig,
	apply: boolean,
) {
	const rotations: Rotation[] = [];
	const bases = new Set<string>();
	try {
		for (const name of readdirSync(dir)) {
			const base = name.replace(/(\.log)\.\d+$/, "$1");
			if (match.test(base)) bases.add(base);
		}
	} catch {
		return rotations;
	}
	for (const base of bases)
		rotations.push(
			rotateLogFile(
				join(dir, base),
				config.logMaxBytes,
				config.logKeepFiles,
				apply,
			),
		);
	return rotations;
}

export const SERVICE_LOG =
	/^(?:supervisor(?:\.(?:app|launchd))?|dev\.tedix\.lane-serve\..*)\.log$/;

export function capServiceLogs(env: NodeJS.ProcessEnv) {
	const dir = tedixConfigDir(env);
	rotateLogs(dir, SERVICE_LOG, readRetentionConfig(env, dir), true);
}
