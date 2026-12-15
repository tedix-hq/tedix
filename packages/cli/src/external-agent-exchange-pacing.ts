import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { credentialDirectory } from "./credential-store";
import type { StoredExternalAgentProfile } from "./external-agent-store";
import { beginFileLock } from "./local-file-lock";

// The API allows 30 exchanges per principal per UTC minute. Leave room for
// timing variation and callers outside this CLI.
const exchangeSpacingMs = 2_500;

export async function pacedExternalAgentExchange<T>(
	profile: StoredExternalAgentProfile,
	signal: AbortSignal,
	send: () => Promise<{ result: T; retryAt?: number }>,
): Promise<T> {
	const key = createHash("sha256")
		.update(JSON.stringify([profile.organizationId, profile.principalId]))
		.digest("hex");
	const directory = join(credentialDirectory(), "locks", `exchange-${key}`);
	const path = join(directory, "next-at");
	// Serialize slot reservations, never the request. A late 429 can extend
	// the shared cooldown while other runs wait for their next slot.
	const reserve = async (retryAt?: number) => {
		const lock = beginFileLock(directory);
		try {
			while (!lock.ready()) await sleep(100, undefined, { signal });
			signal.throwIfAborted();
			let nextAt = 0;
			try {
				nextAt = Number(readFileSync(path, "utf8"));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			const now = Date.now();
			if (retryAt === undefined && nextAt > now) return nextAt - now;
			const temp = join(directory, `next-at-${randomUUID()}.tmp`);
			try {
				const until =
					retryAt === undefined
						? now + exchangeSpacingMs
						: Math.max(nextAt, retryAt);
				writeFileSync(temp, String(until), { mode: 0o600 });
				renameSync(temp, path);
			} finally {
				rmSync(temp, { force: true });
			}
			return 0;
		} finally {
			lock.release();
		}
	};
	for (;;) {
		const delay = await reserve();
		if (!delay) break;
		await sleep(delay, undefined, { signal });
	}
	signal.throwIfAborted();
	const { result, retryAt } = await send();
	if (retryAt !== undefined) await reserve(retryAt);
	return result;
}
