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
	const lock = beginFileLock(directory);
	const temp = join(directory, `next-at-${randomUUID()}.tmp`);
	const save = (nextAt: number) => {
		writeFileSync(temp, String(nextAt), { mode: 0o600 });
		renameSync(temp, path);
	};
	try {
		while (!lock.ready()) await sleep(100, undefined, { signal });
		let nextAt = 0;
		try {
			nextAt = Number(readFileSync(path, "utf8"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		while (nextAt > Date.now())
			await sleep(nextAt - Date.now(), undefined, { signal });
		signal.throwIfAborted();
		// Record the slot before sending, even if the caller exits during the POST.
		const spacedUntil = Date.now() + exchangeSpacingMs;
		save(spacedUntil);
		const { result, retryAt } = await send();
		if (retryAt !== undefined) save(Math.max(spacedUntil, retryAt));
		return result;
	} finally {
		lock.release();
		rmSync(temp, { force: true });
	}
}
