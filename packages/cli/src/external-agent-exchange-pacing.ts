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
const maxExchangeWaitMs = 15 * 60_000;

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
	const cooldownPath = join(directory, "cooldown-until");
	const sentPath = join(directory, "sent-at");
	const read = (path: string, latest: number) => {
		try {
			const value = Number(readFileSync(path, "utf8"));
			return value >= 0 && value <= latest ? value : 0;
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
	const updatePacing = async <R>(update: () => R): Promise<R> => {
		const lock = beginFileLock(directory);
		try {
			while (!lock.ready()) await sleep(100, undefined, { signal });
			signal.throwIfAborted();
			return update();
		} finally {
			lock.release();
		}
	};
	// Keep the caller's place until it sends or leaves. Reserving future
	// timestamps let abandoned reservations delay the next caller, and after
	// a stall the old reservations competed again for each actual send.
	const dispatch = async () => {
		const turn = beginFileLock(join(directory, "queue"));
		try {
			while (!turn.ready()) {
				const remaining = deadline - Date.now();
				if (remaining <= 0) throw new ExchangeSlotUnavailableError(0);
				await sleep(Math.min(250, remaining), undefined, { signal });
			}
			for (;;) {
				const next = await updatePacing(() => {
					const now = Date.now();
					const latest = now + maxExchangeWaitMs;
					const readyAt = Math.max(
						now,
						read(cooldownPath, latest),
						read(sentPath, latest) + exchangeSpacingMs,
					);
					if (readyAt > deadline)
						throw new ExchangeSlotUnavailableError(readyAt - now);
					if (readyAt > now) return readyAt;
					write(sentPath, now);
					return { response: send() };
				});
				if (typeof next !== "number") return next;
				await sleep(Math.max(0, next - Date.now()), undefined, { signal });
			}
		} finally {
			turn.release();
		}
	};
	const { response } = await dispatch();
	const { result, retryAt } = await response;
	if (retryAt !== undefined)
		await updatePacing(() => {
			// A refusal holds back the head of the queue and later callers.
			const latest = Date.now() + maxExchangeWaitMs;
			write(
				cooldownPath,
				Math.max(read(cooldownPath, latest), Math.min(retryAt, latest)),
			);
		});
	return result;
}
