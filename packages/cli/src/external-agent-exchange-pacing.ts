import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { credentialDirectory } from "./credential-store";
import type { StoredExternalAgentProfile } from "./external-agent-store";
import { beginFileLock } from "./local-file-lock";

// The API allows 30 exchanges per principal per UTC minute. At most 28 slots
// fit in a minute, which leaves room for callers outside this CLI.
const exchangeSpacingMs = 2_200;

/** The principal's next free slot is past this caller's deadline. */
export class ExchangeSlotUnavailableError extends Error {
	constructor(readonly queuedMs: number) {
		super(
			`The principal's credential exchange queue is ${Math.round(queuedMs / 1_000)}s long, past this caller's deadline`,
		);
		this.name = "ExchangeSlotUnavailableError";
	}
}

export async function pacedExternalAgentExchange<T>(
	profile: StoredExternalAgentProfile,
	signal: AbortSignal,
	send: () => Promise<{ result: T; retryAt?: number }>,
	deadline = Number.POSITIVE_INFINITY,
): Promise<T> {
	const key = createHash("sha256")
		.update(JSON.stringify([profile.organizationId, profile.principalId]))
		.digest("hex");
	const directory = join(credentialDirectory(), "locks", `exchange-${key}`);
	const nextPath = join(directory, "next-at");
	const cooldownPath = join(directory, "cooldown-until");
	const sentPath = join(directory, "sent-at");
	const read = (path: string) => {
		try {
			return Number(readFileSync(path, "utf8")) || 0;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return 0;
		}
	};
	const write = (path: string, value: number) => {
		const temp = join(directory, `${randomUUID()}.tmp`);
		try {
			writeFileSync(temp, String(value), { mode: 0o600 });
			renameSync(temp, path);
		} finally {
			rmSync(temp, { force: true });
		}
	};
	// Serialize slot reservations, never the request. Each caller takes the
	// next slot in arrival order and sleeps until it, so its wait is bounded by
	// the queue ahead of it. Polling for "the next free slot" let every waiter
	// race on each slot and starved some for minutes while the principal was
	// busy. A slot past the caller's deadline is never taken: an abandoned slot
	// would push every later caller further out.
	const reserve = async (retryAt?: number) => {
		const lock = beginFileLock(directory);
		try {
			while (!lock.ready()) await sleep(100, undefined, { signal });
			signal.throwIfAborted();
			const nextAt = read(nextPath);
			if (retryAt !== undefined) {
				// A 429 holds back queued callers as well as later ones.
				write(cooldownPath, Math.max(read(cooldownPath), retryAt));
				write(nextPath, Math.max(nextAt, retryAt));
				return retryAt;
			}
			const now = Date.now();
			const slot = Math.max(now, nextAt, read(cooldownPath));
			if (slot > deadline) throw new ExchangeSlotUnavailableError(slot - now);
			write(nextPath, slot + exchangeSpacingMs);
			return slot;
		} finally {
			lock.release();
		}
	};
	// Slots alone do not space sends: when the event loop stalls or the machine
	// sleeps, every overdue waiter wakes together. On 16 Dec 2026 twenty
	// renewals reached the API within one second and the rest of that minute
	// was refused. The last send time is the actual guard.
	const claimSend = async (): Promise<number | true> => {
		const lock = beginFileLock(directory);
		try {
			while (!lock.ready()) await sleep(100, undefined, { signal });
			signal.throwIfAborted();
			const now = Date.now();
			const readyAt = Math.max(
				read(cooldownPath),
				read(sentPath) + exchangeSpacingMs,
			);
			if (readyAt > now) return readyAt;
			write(sentPath, now);
			return true;
		} finally {
			lock.release();
		}
	};
	let slot = await reserve();
	for (;;) {
		// Timers may fire a little early; never send before the slot.
		while (Date.now() < slot)
			await sleep(slot - Date.now(), undefined, { signal });
		signal.throwIfAborted();
		const claimed = await claimSend();
		if (claimed === true) break;
		// A cooldown recorded after this caller queued, or a send another
		// waiter just made, holds this caller back without losing its place.
		if (claimed > deadline)
			throw new ExchangeSlotUnavailableError(claimed - Date.now());
		slot = claimed + Math.random() * 250;
	}
	const { result, retryAt } = await send();
	if (retryAt !== undefined) await reserve(retryAt);
	return result;
}
