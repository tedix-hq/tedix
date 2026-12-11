import { isD1CoreStore } from "@tedix/db/core-store/scope";
import { createDbSession, type D1SessionConstraint } from "@tedix/db/client";
import { resolveUserTenantIdentityContext } from "@tedix/db/queries/principal-identities";
import type { BaseContext } from "./context";

type IdentityInput = Parameters<typeof resolveUserTenantIdentityContext>[1];

/** A primary read still open after this long gets a replica read alongside it. */
export const PRIMARY_IDENTITY_HEDGE_MS = 1_500;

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
