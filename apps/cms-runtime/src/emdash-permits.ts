import {
	cmsQueryDb,
	freshCmsQueryDb,
	withFreshCmsCoreStore,
} from "./core-store";
import { durableObjectIdFromName } from "@tedix/worker-kit/durable-objects";
import type { PublicRestorePermits } from "./public-restore-permits";
import { withCmsRestorePermit } from "./tenant-restore-fence";
import {
	CmsRestoreFenceUnavailableError,
	type CmsRestoreFenceIdentity,
} from "./tenant-restore-permit-queries";
import type {
	CollectionDeletionGuardInput,
	CollectionDeletionGuardResult,
} from "emdash";
import { checkCmsRestoreWriteAdmission } from "@tedix/db/queries/cms-restore-fences/permits";
import type { EmDashContext } from "./emdash-site-drill-identity";
import {
	PLAIN_SELECT_PATTERN,
	type EmDashDBStub,
	type DoQueryStatement,
	type DoQueryResult,
} from "./emdash-db-sql";

export interface PermitContext extends EmDashContext {
	databasePermits: PublicRestorePermits;
	state: {
		databaseAdmission: Promise<void>;
		activeWrites: Set<Promise<void>>;
		closingRestore?: { key: string; result: Promise<boolean> };
	};
}

export async function withDatabasePermit<T>(
	object: PermitContext,
	identity: CmsRestoreFenceIdentity,
	run: () => Promise<T>,
	write = true,
): Promise<T> {
	if (!write) return await runWithDatabasePermit(object, identity, run, false);
	if (object.state.closingRestore) throw new CmsRestoreFenceUnavailableError();
	const finished = Promise.withResolvers<void>();
	object.state.activeWrites.add(finished.promise);
	try {
		return await runWithDatabasePermit(object, identity, run, true);
	} finally {
		object.state.activeWrites.delete(finished.promise);
		finished.resolve();
	}
}

async function runWithDatabasePermit<T>(
	object: PermitContext,
	identity: CmsRestoreFenceIdentity,
	run: () => Promise<T>,
	write: boolean,
): Promise<T> {
	return withFreshCmsCoreStore(
		object.env,
		async () => {
			const env = object.env;
			if (
				object.ctx.id.toString() !==
				durableObjectIdFromName(env.DB_DO, env, identity.slug).toString()
			)
				throw new CmsRestoreFenceUnavailableError();
			const db = cmsQueryDb(env);
			const queries = object.databasePermits.forRequest(
				freshCmsQueryDb(env),
				(promise) => object.ctx.waitUntil(promise),
				false,
				(error) => object.ctx.abort(error.message),
			);
			const result = await withCmsRestorePermit(
				db,
				identity,
				async () => {
					if (
						write &&
						!(await checkCmsRestoreWriteAdmission(db, identity).catch(
							() => false,
						))
					)
						throw new CmsRestoreFenceUnavailableError();
					return run();
				},
				{
					enter: async (db, permit) => {
						// Publish admission before the next borrower enters, without
						// holding the input gate or serializing SQL execution.
						const previous = object.state.databaseAdmission;
						const finished = Promise.withResolvers<void>();
						object.state.databaseAdmission = finished.promise;
						await previous;
						try {
							return await queries.enter(db, permit);
						} finally {
							finished.resolve();
						}
					},
					leave: queries.leave,
				},
			);
			if (!result.admitted) throw new CmsRestoreFenceUnavailableError();
			return result.value;
		},
		(promise) => object.ctx.waitUntil(promise),
	);
}

/** Tenant storage, session and egress operations run in the caller's
 * isolate but borrow this object's shared nested reservation. The borrower
 * lasts until the caller's callback settles or its isolate disconnects. */
export async function runWithRestorePermit(
	object: PermitContext,
	identity: CmsRestoreFenceIdentity,
	run: () => Promise<void>,
): Promise<void> {
	const primary = (
		object.ctx.storage as DurableObjectStorage & { primary?: EmDashDBStub }
	).primary;
	if (primary) return await primary.runWithRestorePermit(identity, run);
	await withDatabasePermit(object, identity, run);
}

export async function executeCollectionDeletionGuardWithRestorePermit(
	object: PermitContext,
	identity: CmsRestoreFenceIdentity,
	input: CollectionDeletionGuardInput,
	run: () => Promise<CollectionDeletionGuardResult>,
): Promise<CollectionDeletionGuardResult> {
	const primary = (
		object.ctx.storage as DurableObjectStorage & { primary?: EmDashDBStub }
	).primary;
	if (primary)
		return await primary.executeCollectionDeletionGuardWithRestorePermit(
			identity,
			input,
		);
	return await withDatabasePermit(object, identity, run);
}

export async function queryWithRestorePermit(
	object: PermitContext,
	identity: CmsRestoreFenceIdentity,
	sql: string,
	params: unknown[] | undefined,
	opts: { bookmark?: string } | undefined,
	run: () => Promise<DoQueryResult>,
): Promise<DoQueryResult> {
	const primary = (
		object.ctx.storage as DurableObjectStorage & { primary?: EmDashDBStub }
	).primary;
	if (primary)
		return await primary.queryWithRestorePermit(identity, sql, params, opts);
	return await withDatabasePermit(
		object,
		identity,
		run,
		!(PLAIN_SELECT_PATTERN.test(sql) && !sql.includes(";")),
	);
}

export async function batchQueryWithRestorePermit(
	object: PermitContext,
	identity: CmsRestoreFenceIdentity,
	statements: DoQueryStatement[],
	opts: { bookmark?: string } | undefined,
	run: () => Promise<DoQueryResult[]>,
): Promise<DoQueryResult[]> {
	const primary = (
		object.ctx.storage as DurableObjectStorage & { primary?: EmDashDBStub }
	).primary;
	if (primary)
		return await primary.batchQueryWithRestorePermit(
			identity,
			statements,
			opts,
		);
	return await withDatabasePermit(
		object,
		identity,
		run,
		!statements.every(
			({ sql }) => PLAIN_SELECT_PATTERN.test(sql) && !sql.includes(";"),
		),
	);
}
