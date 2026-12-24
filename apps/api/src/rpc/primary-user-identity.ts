import type { resolveUserTenantIdentityContext } from "@tedix/db/queries/principal-identities";

type IdentityInput = Parameters<typeof resolveUserTenantIdentityContext>[1];
type Identity = Awaited<ReturnType<typeof resolveUserTenantIdentityContext>>;

/** Retry budget for the request's primary identity read. */
export const IDENTITY_READ_BUDGET = {
	attempts: 5,
	delayMs: 1_000,
	timeoutMs: 5_000,
	attemptTimeoutMs: 2_000,
} as const;

/** How long a resolved identity may stand in for a timed-out read. */
export const LAST_IDENTITY_MAX_AGE_MS = 5 * 60_000;
const LAST_IDENTITY_MAX_ENTRIES = 1_000;
const lastIdentities = new Map<string, { identity: Identity; at: number }>();

/**
 * Remember an identity this isolate just read, so a later request for the same
 * user and tenant can be served it if the primary read times out. Every request
 * still reads first; this only replaces a timeout with a recent answer.
 */
export function rememberIdentity(input: IdentityInput, identity: Identity) {
	const key = JSON.stringify(input);
	lastIdentities.delete(key);
	if (!identity) return;
	lastIdentities.set(key, { identity, at: Date.now() });
	if (lastIdentities.size > LAST_IDENTITY_MAX_ENTRIES)
		lastIdentities.delete(lastIdentities.keys().next().value!);
}

export function recallIdentity(input: IdentityInput): Identity {
	const key = JSON.stringify(input);
	const entry = lastIdentities.get(key);
	if (!entry) return undefined;
	if (Date.now() - entry.at > LAST_IDENTITY_MAX_AGE_MS) {
		lastIdentities.delete(key);
		return undefined;
	}
	return entry.identity;
}
