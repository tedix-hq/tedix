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
const exchangeSlotMs = 250;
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
 * Every other slot is only for urgent callers, so other traffic never holds
 * up a run's heartbeat or settlement.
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
		const slot = Math.floor(now / exchangeSlotMs);
		if (
			cooldownUntil <= now &&
			(urgent || slot % 2 === 0) &&
			claimSlot(directory, slot)
		)
			break;
		const step = urgent || slot % 2 === 1 ? 1 : 2;
		const readyAt = Math.max(cooldownUntil, (slot + step) * exchangeSlotMs);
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
function claimSlot(directory: string, slot: number): boolean {
	try {
		closeSync(openSync(join(directory, `slot-${slot}`), "wx", 0o600));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
	for (const name of readdirSync(directory))
		if (name.startsWith("slot-") && Number(name.slice(5)) < slot)
			rmSync(join(directory, name), { force: true });
	return true;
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
