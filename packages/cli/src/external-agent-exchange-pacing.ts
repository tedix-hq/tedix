import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { credentialDirectory } from "./credential-store";
import type { StoredExternalAgentProfile } from "./external-agent-store";

// The API allows 300 exchanges per principal per UTC minute
// (EXTERNAL_AGENT_EXCHANGES_PER_MINUTE). At most 240 slots fit in a minute,
// which leaves room for callers outside this CLI.
const exchangeWindowMs = 10_000;
const slotsPerWindow = 40;
const reservedSlots = 8;
const maxCooldownMs = 15 * 60_000;

/** The principal's next free slot is past this caller's deadline. */
export class ExchangeSlotUnavailableError extends Error {
	constructor(readonly queuedMs: number) {
		super(
			`The principal's next credential exchange slot is ${Math.round(queuedMs / 1_000)}s away, past this caller's deadline`,
		);
		this.name = "ExchangeSlotUnavailableError";
	}
}

/**
 * Sends one exchange in a free time slot of the principal, shared by every
 * process on this machine. A caller takes the current slot at the moment it
 * sends and holds nothing while it waits. With a queue of waiting callers,
 * one runner whose event loop stood still for minutes kept its place at the
 * head, and every other process timed out behind it.
 *
 * Thirty runners can wake together. Let them use the current window's
 * allowance immediately, with places reserved for heartbeats and settlements.
 */
export async function pacedExternalAgentExchange<T>(
	profile: Pick<StoredExternalAgentProfile, "organizationId" | "principalId">,
	signal: AbortSignal,
	send: () => Promise<{ result: T; retryAt?: number }>,
	options: { deadline?: number; urgent?: boolean } = {},
): Promise<T> {
	const { deadline = Number.POSITIVE_INFINITY, urgent = false } = options;
	const key = createHash("sha256")
		.update(JSON.stringify([profile.organizationId, profile.principalId]))
		.digest("hex");
	const directory = join(credentialDirectory(), "locks", `exchange-${key}`);
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	for (;;) {
		signal.throwIfAborted();
		const now = Date.now();
		const cooldownUntil = readCooldown(directory, now);
		const window = Math.floor(now / exchangeWindowMs);
		if (cooldownUntil <= now && claimSlot(directory, window, urgent)) break;
		const readyAt =
			cooldownUntil > now ? cooldownUntil : (window + 1) * exchangeWindowMs;
		if (readyAt > deadline)
			throw new ExchangeSlotUnavailableError(readyAt - now);
		await sleep(readyAt - now, undefined, { signal });
	}
	const { result, retryAt } = await send();
	// A refusal holds back every caller of this principal.
	if (retryAt !== undefined) extendCooldown(directory, retryAt);
	return result;
}

/** Creating the slot's file is atomic, so one caller on this machine gets it. */
function claimSlot(
	directory: string,
	window: number,
	urgent: boolean,
): boolean {
	const first = window * slotsPerWindow;
	const names = new Set(readdirSync(directory));
	for (const name of names)
		if (name.startsWith("burst-") && Number(name.slice(6)) < first)
			rmSync(join(directory, name), { force: true });
	for (let i = urgent ? 0 : reservedSlots; i < slotsPerWindow; i++) {
		const name = `burst-${first + i}`;
		if (names.has(name)) continue;
		try {
			closeSync(openSync(join(directory, name), "wx", 0o600));
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	return false;
}

function readCooldown(directory: string, now: number): number {
	try {
		const until = Number(
			readFileSync(join(directory, "cooldown-until"), "utf8"),
		);
		// A time past the cap comes from a skewed clock.
		return until >= 0 && until <= now + maxCooldownMs ? until : 0;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return 0;
	}
}

function extendCooldown(directory: string, retryAt: number) {
	const now = Date.now();
	const until = Math.max(
		readCooldown(directory, now),
		Math.min(retryAt, now + maxCooldownMs),
	);
	const temp = join(directory, `${randomUUID()}.tmp`);
	try {
		writeFileSync(temp, String(until), { mode: 0o600 });
		renameSync(temp, join(directory, "cooldown-until"));
	} finally {
		rmSync(temp, { force: true });
	}
}
