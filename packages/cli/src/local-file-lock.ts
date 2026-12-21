import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";

export interface LocalFileLock {
	release: () => void;
}
interface Claim {
	pid: number;
	ticket: number;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function parseClaim(text: string): Claim {
	const claim: Claim = JSON.parse(text);
	if (
		!Number.isSafeInteger(claim.pid) ||
		claim.pid <= 0 ||
		!Number.isSafeInteger(claim.ticket) ||
		claim.ticket < 0
	)
		throw new Error("Invalid credential lock claim");
	return claim;
}

/** Whether another contender's claim is ahead of ours in the bakery order. */
function blocks(
	{ name, claim }: { name: string; claim: Claim },
	id: string,
	ticket: number,
): boolean {
	return (
		name !== `${id}.json` &&
		(claim.ticket === 0 ||
			claim.ticket < ticket ||
			(claim.ticket === ticket && name < `${id}.json`))
	);
}

function readClaims(directory: string): Array<{ name: string; claim: Claim }> {
	const result: Array<{ name: string; claim: Claim }> = [];
	for (const name of readdirSync(directory)) {
		if (!name.endsWith(".json")) continue;
		const claimPath = join(directory, name);
		let claim: Claim;
		try {
			claim = parseClaim(readFileSync(claimPath, "utf8"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		if (!alive(claim.pid)) {
			rmSync(claimPath, { force: true });
			continue;
		}
		result.push({ name, claim });
	}
	return result;
}

/** The live owner of a settled lock queue, if one can be established. */
export function fileLockOwnerPid(directory: string): number | undefined {
	try {
		const claims = readClaims(directory);
		if (claims.some(({ claim }) => claim.ticket === 0)) return;
		return claims.sort(
			(a, b) => a.claim.ticket - b.claim.ticket || (a.name < b.name ? -1 : 1),
		)[0]?.claim.pid;
	} catch {
		// Missing or unreadable claims cannot establish ownership.
	}
}

/** Removes a lock folder nobody holds. Dead claims are cleared first; a folder
 * with a live claim is not empty, so it stays. Safe against a contender that
 * is just joining: beginFileLock recreates the folder if this wins the race.
 */
export function removeIdleFileLock(directory: string): void {
	try {
		readClaims(directory);
		rmdirSync(directory);
	} catch {
		// Missing, in use or unreadable: leave it.
	}
}

/** Lamport bakery mutex: every contender owns a unique claim, so neither
 * crash recovery nor release can unlink a successor's lock. Ticket zero marks
 * choosing; contenders wait until that owner publishes its ordered ticket.
 * PID reuse conservatively blocks instead of stealing a potentially live lock.
 */
export function beginFileLock(directory: string): {
	ready: () => boolean;
	blockingPids: () => number[];
	release: () => void;
} {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const id = `${process.pid}-${randomUUID()}`;
	const path = join(directory, `${id}.json`);
	const publish = (ticket: number) => {
		const temp = `${path}.tmp`;
		try {
			writeFileSync(temp, JSON.stringify({ pid: process.pid, ticket }), {
				mode: 0o600,
				flag: "wx",
			});
			renameSync(temp, path);
		} finally {
			rmSync(temp, { force: true });
		}
	};
	let released = false;
	const release = () => {
		if (!released) {
			released = true;
			rmSync(path, { force: true });
		}
	};
	try {
		for (let attempt = 0; ; attempt++) {
			try {
				publish(0);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt >= 5)
					throw error;
				// An idle-lock cleanup removed the folder just after mkdir.
				mkdirSync(directory, { recursive: true, mode: 0o700 });
			}
		}
		const ticket =
			Math.max(0, ...readClaims(directory).map(({ claim }) => claim.ticket)) +
			1;
		publish(ticket);
		const blockers = () =>
			readClaims(directory).filter((entry) => blocks(entry, id, ticket));
		return {
			release,
			ready: () => !released && blockers().length === 0,
			blockingPids: () => blockers().map(({ claim }) => claim.pid),
		};
	} catch (error) {
		release();
		throw error;
	}
}

export function withFileLockSync<T>(
	directory: string,
	operation: () => T,
	label = "credential storage",
): T {
	const lock = beginFileLock(directory);
	const deadline = Date.now() + 10_000;
	const sleeper = new Int32Array(new SharedArrayBuffer(4));
	try {
		while (!lock.ready()) {
			if (Date.now() >= deadline)
				throw new Error(
					`Timed out waiting for ${label} lock; retry the command.`,
				);
			// Short writes need prompt handoff: a 10ms wait can oversleep by hundreds
			// of ms on macOS, serializing that delay for every ticket.
			Atomics.wait(sleeper, 0, 0, 0.1);
		}
		return operation();
	} finally {
		lock.release();
	}
}

async function readClaimsAsync(
	directory: string,
): Promise<Array<{ name: string; claim: Claim }>> {
	const result: Array<{ name: string; claim: Claim }> = [];
	for (const name of await readdir(directory)) {
		if (!name.endsWith(".json")) continue;
		const claimPath = join(directory, name);
		let claim: Claim;
		try {
			claim = parseClaim(await readFile(claimPath, "utf8"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		if (!alive(claim.pid)) {
			await rm(claimPath, { force: true });
			continue;
		}
		result.push({ name, claim });
	}
	return result;
}

export class FileLockBusyError extends Error {}

/**
 * The same lock as withFileLockSync, for a process whose event loop must stay
 * responsive: file operations run off the main thread and the wait yields.
 * On a loaded disk one rename can take seconds; the lease worker renewing
 * every run's lease cannot block on that.
 */
export async function withFileLock<T>(
	directory: string,
	operation: () => Promise<T>,
	label = "credential storage",
	mode: "wait" | "skip-if-busy" = "wait",
): Promise<T> {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const id = `${process.pid}-${randomUUID()}`;
	const path = join(directory, `${id}.json`);
	const publish = async (ticket: number) => {
		const temp = `${path}.tmp`;
		try {
			await writeFile(temp, JSON.stringify({ pid: process.pid, ticket }), {
				mode: 0o600,
				flag: "wx",
			});
			await rename(temp, path);
		} finally {
			await rm(temp, { force: true });
		}
	};
	try {
		for (let attempt = 0; ; attempt++) {
			try {
				await publish(0);
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt >= 5)
					throw error;
				// An idle-lock cleanup removed the folder just after mkdir.
				await mkdir(directory, { recursive: true, mode: 0o700 });
			}
		}
		const ticket =
			Math.max(
				0,
				...(await readClaimsAsync(directory)).map(({ claim }) => claim.ticket),
			) + 1;
		await publish(ticket);
		const deadline = Date.now() + 10_000;
		while (
			(await readClaimsAsync(directory)).some((entry) =>
				blocks(entry, id, ticket),
			)
		) {
			if (mode === "skip-if-busy")
				throw new FileLockBusyError(`Another process holds the ${label} lock`);
			if (Date.now() >= deadline)
				throw new Error(
					`Timed out waiting for ${label} lock; retry the command.`,
				);
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		return await operation();
	} finally {
		await rm(path, { force: true });
	}
}
