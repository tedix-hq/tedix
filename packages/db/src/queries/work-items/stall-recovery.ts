import {
	alias as sqliteAlias,
	type SQLiteTable,
} from "drizzle-orm/sqlite-core";
import { alias as pgAlias, type PgTable } from "drizzle-orm/pg-core";
import { coreStore } from "../../core-store/dialect";

export const CONTINUITY_SCOPE_BATCH_SIZE = 100;

export interface ContinuityScope {
	key: string;
	id: string;
	orgId: string;
	kind: "project" | "objective";
	name: string;
	policy: string | null;
	createdAt: string;
	tediId: string | null;
	slug: string | null;
	hasOwner: number;
	lastActivityAt: string;
	pendingCount: number;
	failedCount: number;
}

/**
 * How much one inventory statement may read. A statement that walked a whole
 * page of 100 scopes and all their Work read about 127,000 rows and held the
 * main database for about 1.5 s (query insights, 15 to 16 Nov 2026). Each
 * statement now covers at most this many scopes and this many Work Items, so
 * the first read of a scope takes WORK_ITEMS / SCOPES of its Work Items.
 * Agent sessions, gadget executions and tedi tasks have no per-statement
 * limit; `readContinuityHistory` reads them in a statement of their own.
 */
export const CONTINUITY_SCOPES_PER_STATEMENT = 10;
export const CONTINUITY_WORK_ITEMS_PER_STATEMENT = 2_000;

/** One statement's rows: the public scope plus where its Work slice ended. */
export type ContinuityScopeSlice = ContinuityScope & {
	workEnd: number | string | null;
	/** The objective whose tedi tasks count as this scope's activity. */
	objectiveId: string | null;
};

export interface ContinuitySliceParams {
	after: string;
	orgId: string | undefined;
	environment: string;
	scopeLimit: number;
	/** Read only this scope, to continue its Work past `workAfter`. */
	only?: string;
	/** D1 uses rowids; Postgres uses text IDs. Null starts from the first. */
	workAfter: number | string | null;
	workLimit: number;
	/** Cron can omit empty, unconfigured scopes; interactive inventory cannot. */
	recoveryOnly?: boolean;
}

export function stallAlias<T extends SQLiteTable>(
	db: object,
	table: T,
	name: string,
): T {
	return (coreStore(db) === "d1"
		? sqliteAlias(table, name)
		: pgAlias(table as unknown as PgTable, name)) as unknown as T;
}
