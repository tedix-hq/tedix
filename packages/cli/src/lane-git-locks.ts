import { isRecord } from "@tedix/api-contract/utils/is-record";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { beginFileLock } from "./local-file-lock";
import {
	gitCommonDir,
	publishTimeLeft,
	waitWithinPublishBudget,
} from "./lane-git";

const LOCK_HOLDER_FILE = "holder";

/** Who holds a Git directory lock, as written by the holder. */
interface LockHolder {
	pid: number;
	operation: string;
	startedAt: string;
}

function readLockHolder(lockDir: string): LockHolder | undefined {
	try {
		const holder = JSON.parse(
			readFileSync(join(lockDir, LOCK_HOLDER_FILE), "utf8"),
		);
		return isRecord(holder) &&
			typeof holder.pid === "number" &&
			typeof holder.operation === "string" &&
			typeof holder.startedAt === "string"
			? (holder as unknown as LockHolder)
			: undefined;
	} catch {
		return undefined;
	}
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function describeLockHolder(holder: LockHolder): string {
	return `pid ${holder.pid} ${holder.operation} since ${holder.startedAt}`;
}

/** Reports a lock wait and, if another process held it, the longest holder seen. */
export type LockWaited = (ms: number, holder?: string) => void;

/** Holds at least this long are logged with the operation that held it. */
const LONG_LOCK_HOLD_MS = 2_000;

/** The last in-process waiter for each Git directory lock. */
const inProcessGitDirLocks = new Map<string, Promise<void>>();

async function withGitDirLock<T>(
	source: string,
	name: string,
	operationName: string,
	operation: () => Promise<T>,
	waited?: LockWaited,
): Promise<T> {
	const started = Date.now();
	const lockDir = join(await gitCommonDir(source), name);
	// Waiters in one process queue here, so only one of them polls the file
	// lock. Each poll reads every claim synchronously; 38 polling waiters in
	// one dispatcher starved its event loop, and the holder's finished git
	// stayed unreaped for minutes, stretching lock waits past 50 minutes.
	const previous = inProcessGitDirLocks.get(lockDir) ?? Promise.resolve();
	let finished!: () => void;
	const turn = new Promise<void>((resolve) => {
		finished = resolve;
	});
	const tail = previous.then(() => turn);
	inProcessGitDirLocks.set(lockDir, tail);
	let lock: ReturnType<typeof beginFileLock> | undefined;
	let blocker: LockHolder | undefined;
	let queuedAhead: number | undefined;
	const holderPath = join(lockDir, LOCK_HOLDER_FILE);
	let record: string | undefined;
	let acquired: number | undefined;
	try {
		await waitWithinPublishBudget(operationName, previous);
		lock = beginFileLock(lockDir);
		while (!lock.ready()) {
			const holder = readLockHolder(lockDir);
			// A record left by a crashed holder names nobody.
			if (
				holder &&
				(!blocker || holder.startedAt < blocker.startedAt) &&
				processAlive(holder.pid)
			)
				blocker = holder;
			// With no holder record, the turn belongs to a process whose event
			// loop has not yet noticed it; name that process instead.
			else if (!holder) queuedAhead ??= lock.blockingPids()[0];
			await sleep(Math.min(50, publishTimeLeft(operationName)));
		}
		acquired = Date.now();
		record = JSON.stringify({
			pid: process.pid,
			operation: operationName,
			startedAt: new Date().toISOString(),
		} satisfies LockHolder);
		writeFileSync(holderPath, `${record}\n`, { mode: 0o600 });
		waited?.(
			acquired - started,
			blocker
				? describeLockHolder(blocker)
				: queuedAhead !== undefined
					? `pid ${queuedAhead}, queued ahead`
					: undefined,
		);
		return await operation();
	} finally {
		// The hold includes any time this process's event loop was busy
		// elsewhere before it could release: that delay blocks every waiter.
		const heldMs = acquired === undefined ? 0 : Date.now() - acquired;
		if (heldMs >= LONG_LOCK_HOLD_MS)
			console.error(
				`${new Date().toISOString()} tedix: pid ${process.pid} held ${name} for ${(heldMs / 1000).toFixed(1)} s (${operationName}) in ${source}`,
			);
		try {
			if (record && readFileSync(holderPath, "utf8").trim() === record)
				rmSync(holderPath, { force: true });
		} catch {
			// A missing holder record needs no cleanup.
		}
		lock?.release();
		finished();
		void tail.then(() => {
			if (inProcessGitDirLocks.get(lockDir) === tail)
				inProcessGitDirLocks.delete(lockDir);
		});
	}
}

// Git creates a metadata directory before writing its initialization lock.
// Coordinate add and prune across dispatcher processes sharing one repository.
export function withLaneWorktreeLock<T>(
	source: string,
	operationName: string,
	operation: () => Promise<T>,
	waited?: LockWaited,
): Promise<T> {
	return withGitDirLock(
		source,
		"tedix-worktree-lock",
		operationName,
		operation,
		waited,
	);
}

// Refreshing the shared checkout rewrites its index under index.lock; an
// admission racing that merge failed on "File exists" and deferred ready
// Work. Serialize fetch and merge across dispatcher processes so a peer
// waits its turn; a real Git error or someone else's index.lock still fails.
export function withLaneSourceLock<T>(
	source: string,
	operationName: string,
	operation: () => Promise<T>,
	waited?: LockWaited,
): Promise<T> {
	return withGitDirLock(
		source,
		"tedix-source-lock",
		operationName,
		operation,
		waited,
	);
}
