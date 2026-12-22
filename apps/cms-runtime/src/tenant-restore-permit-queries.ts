import type { DbQueryClient } from "@tedix/db/query-client";
import {
	enterCmsRestorePermit,
	leaveCmsRestorePermit,
	type CmsRestorePermitParams,
} from "@tedix/db/queries/cms-restore-fences/permits";
import {
	cmsRestoreLeasePermit,
	renewCmsRestorePermitLease,
} from "@tedix/db/queries/cms-restore-fences/leases";
import type { WithCmsQueryDb } from "./core-store";
import {
	startRestorePermitLease,
	type RestoreLeaseContext,
} from "./restore-permit-lease";

export class CmsRestoreFenceUnavailableError extends Error {
	constructor() {
		super("CMS restore fence unavailable");
		this.name = "CmsRestoreFenceUnavailableError";
	}
}

export interface CmsRestoreFenceIdentity {
	siteId: string;
	slug: string;
	restoreEpoch: number;
}

export interface CmsRestorePermitQueries {
	enter: typeof enterCmsRestorePermit;
	leave: typeof leaveCmsRestorePermit;
}

/** Exact holders must stop executing before the durable lease can be swept. */
export function leasedCmsRestorePermitQueries(
	context: RestoreLeaseContext & { withDb: WithCmsQueryDb },
): CmsRestorePermitQueries {
	const leases = new Map<string, ReturnType<typeof startRestorePermitLease>>();
	return {
		async enter(db, input) {
			const permit = cmsRestoreLeasePermit(input);
			const startedAt = Date.now();
			if (!(await enterCmsRestorePermit(db, permit))) return false;
			const lease = startRestorePermitLease(
				context,
				() => context.withDb((db) => renewCmsRestorePermitLease(db, permit)),
				startedAt,
			);
			leases.set(input.permitId, lease);
			lease.assertActive();
			return true;
		},
		async leave(db, input) {
			const lease = leases.get(input.permitId);
			leases.delete(input.permitId);
			lease?.stop();
			const removed = await leaveCmsRestorePermit(
				db,
				cmsRestoreLeasePermit(input),
			);
			lease?.assertActive();
			return removed;
		},
	};
}

export async function enterPermit(
	db: DbQueryClient,
	permit: CmsRestorePermitParams,
	queries: CmsRestorePermitQueries,
): Promise<boolean> {
	try {
		return await queries.enter(db, permit);
	} catch {
		// No tenant work began, even if D1 committed before losing its response.
		await queries.leave(db, permit).catch(() => false);
		throw new CmsRestoreFenceUnavailableError();
	}
}

export async function leavePermit(
	db: DbQueryClient,
	permit: CmsRestorePermitParams,
	queries: CmsRestorePermitQueries,
): Promise<void> {
	try {
		if (await queries.leave(db, permit)) return;
	} catch {
		// A failed or missing ledger release cannot be treated as success.
	}
	throw new CmsRestoreFenceUnavailableError();
}
