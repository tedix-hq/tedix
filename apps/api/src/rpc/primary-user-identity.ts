import { isD1CoreStore } from "@tedix/db/core-store/scope";
import type { D1SessionConstraint } from "@tedix/db/d1-client-factory";
import { resolveUserTenantIdentityContext } from "@tedix/db/queries/principal-identities";
import type { BaseContext } from "./context";

type IdentityInput = Parameters<typeof resolveUserTenantIdentityContext>[1];
type Identity = Awaited<ReturnType<typeof resolveUserTenantIdentityContext>>;

/** A primary read still open after this long gets a replica read alongside it. */
export const PRIMARY_IDENTITY_HEDGE_MS = 1_500;

/**
 * Retry budget for the request's identity read. D1 answers "overloaded" while
 * a heavy statement runs, for several seconds at a time, so the tries spread
 * across the budget instead of giving up after 350 ms. A read still open after
 * 2 s gets a fresh one alongside it (18 Dec 2026: one stalled read used the
 * whole 5 s and failed the request with a 503).
 */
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
 * user and tenant can be served it if the D1 read times out. Every request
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

export async function resolvePrimaryUserIdentity(
	context: BaseContext,
	input: IdentityInput,
) {
	if (!isD1CoreStore(context.env) || context.env.ENVIRONMENT !== "production")
		return resolveUserTenantIdentityContext(context.db, input);
	// Authorization reads current membership from the primary, regardless of read routing or
	// caller bookmarks; only a stalled primary falls back to a replica (see hedgeIdentityRead).
	// Identity and review policy share one batch; a fenced cache adds serialized primary reads.
	return hedgeIdentityRead(
		readIdentity(context, "first-primary", input),
		() => readIdentity(context, "first-unconstrained", input),
		() => {
			console.warn({ event: "auth.identity_replica_fallback" });
			(context.serverTiming ??= []).push('auth-identity-source;desc="replica"');
		},
	);
}

/**
 * The D1 primary queues every read behind a heavy statement for seconds at a
 * time, which failed whole OS requests with 503s. When the primary stalls, a
 * replica may answer instead: a found identity is used (it can lag the primary
 * by replication delay), but a missing one still waits for the primary. A fast
 * primary failure goes straight back to the caller's retry.
 */
export function hedgeIdentityRead<T>(
	primary: Promise<T | undefined>,
	replica: () => Promise<T | undefined>,
	onReplicaAnswer?: () => void,
): Promise<T | undefined> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let replicaPending = false;
		let primaryFailed = false;
		let primaryError: unknown;
		const finish = (settle: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(hedge);
			settle();
		};
		const replicaGaveNothing = () => {
			replicaPending = false;
			if (primaryFailed) finish(() => reject(primaryError));
		};
		const hedge = setTimeout(() => {
			if (settled) return;
			replicaPending = true;
			replica().then((value) => {
				if (value === undefined) return replicaGaveNothing();
				finish(() => {
					onReplicaAnswer?.();
					resolve(value);
				});
			}, replicaGaveNothing);
		}, PRIMARY_IDENTITY_HEDGE_MS);
		primary.then(
			(value) => finish(() => resolve(value)),
			(error) => {
				primaryFailed = true;
				primaryError = error;
				if (!replicaPending) finish(() => reject(error));
			},
		);
	});
}

async function readIdentity(
	context: BaseContext,
	constraint: D1SessionConstraint,
	input: IdentityInput,
) {
	const { createDbSession } = await import("@tedix/db/client");
	const session = createDbSession(context.env.DB, undefined, constraint);
	try {
		return await resolveUserTenantIdentityContext(session.db, input);
	} finally {
		if (context.dbMetrics) {
			context.dbMetrics.queries += session.metrics.queries;
			context.dbMetrics.rowsRead += session.metrics.rowsRead;
			context.dbMetrics.rowsWritten += session.metrics.rowsWritten;
			context.dbMetrics.withoutMeta += session.metrics.withoutMeta;
		}
	}
}
