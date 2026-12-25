import { createHash, randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { beginFileLock } from "./local-file-lock";
import {
	type CachedAgentCredential,
	type ExternalAgentStoreOptions,
	resolveStoreDir,
	type StoredExternalAgentProfile,
	type StoredExternalAgentSession,
} from "./external-agent-store";
import {
	credentialBinding,
	credentialPath,
	readCredential,
	readStoredCredential,
	writeCredential,
} from "./external-agent-credentials-store";
import { storedSessionByKey } from "./external-agent-profile-slots";
import { mutateStore, readStore } from "./external-agent-store-io";

/**
 * Forget the cached MCP credential for a workspace after the gateway rejected
 * it, so the next request runs a fresh exchange for the same session.
 */
export function discardExternalAgentCredential(
	workspace: string,
	options?: ExternalAgentStoreOptions,
	externalSessionKey?: string,
): void {
	mutateStore(options, (store) => {
		const profile = store.workspaces[workspace];
		const session =
			externalSessionKey && profile
				? storedSessionByKey(profile, externalSessionKey)
				: undefined;
		if (profile && session)
			rmSync(
				credentialPath(workspace, credentialBinding(profile, session), options),
				{ force: true },
			);
		// A key that is no longer stored has no file of its own; keep the peers'.
		else if (externalSessionKey === undefined) {
			const dir = dirname(credentialPath(workspace, "unused", options));
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

/**
 * Hold only this credential binding during network I/O; other sessions stay
 * independent. A waiter returns whatever `adopt` finds, such as a credential
 * the holder cached, instead of waiting for the lock. The operation may pass
 * `hold` an exchange that outlives it; the lock stays held until it settles.
 *
 * The lock only saves a duplicate exchange; the server accepts two for one
 * session. From `proceedAt` a waiter runs the operation without it, because
 * the holder may be a process that is alive but stuck.
 */
export async function withExternalAgentCredentialLock<T>(
	workspace: string,
	profile: StoredExternalAgentProfile,
	session: StoredExternalAgentSession,
	deadline: number,
	operation: (hold: (pending: Promise<unknown>) => void) => Promise<T>,
	adopt?: () => T | undefined,
	proceedAt = Number.POSITIVE_INFINITY,
): Promise<T> {
	const key = createHash("sha256")
		.update(JSON.stringify([workspace, credentialBinding(profile, session)]))
		.digest("hex");
	const lock = beginFileLock(
		join(resolveStoreDir(), "locks", `external-agent-exchange-${key}`),
	);
	let held: Promise<unknown> | undefined;
	let adoptAt = 0;
	try {
		while (!lock.ready()) {
			const now = Date.now();
			if (adopt && (now >= adoptAt || now >= deadline)) {
				adoptAt = now + 250;
				const adopted = adopt();
				if (adopted !== undefined) return adopted;
			}
			if (now >= deadline)
				throw new Error(
					"Timed out waiting for this session's credential exchange; retry shortly. No credentials were issued by this waiting command.",
				);
			if (now >= proceedAt) break;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		return await operation((pending) => {
			held = pending.catch(() => {});
		});
	} finally {
		if (held) void held.finally(() => lock.release());
		else lock.release();
	}
}

export function readExternalAgentCredential(
	workspace: string,
	profile: StoredExternalAgentProfile,
	session: StoredExternalAgentSession,
	options?: ExternalAgentStoreOptions,
): string | undefined {
	const cached = readExternalAgentCredentialEntry(
		workspace,
		profile,
		session,
		options,
	);
	return cached && cached.expiresAt > Date.now()
		? cached.accessToken
		: undefined;
}

/** A cached credential the gateway still honors, possibly past its `expiresAt` renewal point. */
export function readExternalAgentCredentialEntry(
	workspace: string,
	profile: StoredExternalAgentProfile,
	session: StoredExternalAgentSession,
	options?: ExternalAgentStoreOptions,
): CachedAgentCredential | undefined {
	const store = readStore(options);
	const binding = credentialBinding(profile, session);
	const cached = readCredential(workspace, binding, options);
	const current = store.workspaces[workspace];
	const currentSession =
		current && storedSessionByKey(current, session.externalSessionKey);
	return cached &&
		current &&
		currentSession &&
		credentialBinding(current, currentSession) ===
			credentialBinding(profile, session) &&
		cached.validUntil > Date.now() &&
		cached.binding === credentialBinding(profile, session)
		? cached
		: undefined;
}

/** When this session's stored credential stopped being usable, even if long past. */
export function readExternalAgentCredentialUsableUntil(
	workspace: string,
	profile: StoredExternalAgentProfile,
	session: StoredExternalAgentSession,
	options?: ExternalAgentStoreOptions,
): number | undefined {
	const cached = readStoredCredential(
		workspace,
		credentialBinding(profile, session),
		options,
	);
	return cached?.validUntil;
}

const LANE_RENEWAL_ATTEMPT_FILE = "lane-renewal-attempted-at";

/**
 * The dispatcher records each renewal it starts for a lane, even one that
 * fails, so the lane can tell a renewal delayed by a slow exchange from a
 * run the dispatcher stopped.
 */
export function markLaneRenewalAttempt(storeDir: string, at = Date.now()) {
	mkdirSync(storeDir, { recursive: true, mode: 0o700 });
	const path = join(storeDir, LANE_RENEWAL_ATTEMPT_FILE);
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, String(at), { mode: 0o600, flag: "wx" });
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

export function readLaneRenewalAttemptAt(
	options?: ExternalAgentStoreOptions,
): number | undefined {
	try {
		const at = Number(
			readFileSync(
				join(resolveStoreDir(options), LANE_RENEWAL_ATTEMPT_FILE),
				"utf8",
			),
		);
		return Number.isFinite(at) && at > 0 ? at : undefined;
	} catch {
		return undefined;
	}
}

export function writeExternalAgentCredential(
	workspace: string,
	profile: StoredExternalAgentProfile,
	session: StoredExternalAgentSession,
	accessToken: string,
	expiresAt: number,
	options?: ExternalAgentStoreOptions & { validUntil?: number },
): void {
	// Renewal never takes the shared store lock: the credential lives in its own
	// file named by its binding, and readers check that binding against the
	// current profile and session, so a concurrent profile change leaves this
	// file unused rather than wrong.
	const store = readStore(options);
	const current = store.workspaces[workspace];
	const currentSession =
		current && storedSessionByKey(current, session.externalSessionKey);
	const binding = credentialBinding(profile, session);
	// Do not cache against a profile or session changed during the exchange.
	if (
		!current ||
		!currentSession ||
		credentialBinding(current, currentSession) !== binding
	)
		return;
	writeCredential(
		workspace,
		{
			binding,
			accessToken,
			expiresAt,
			validUntil: options?.validUntil ?? expiresAt,
		},
		options,
	);
}
