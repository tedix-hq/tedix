import {
	durableObjectIdFromString,
	durableObjectNamespace,
} from "@tedix/worker-kit/durable-objects";
import type {
	BillingReadCount,
	BillingReadPosition,
	BillingReadSlice,
} from "./billing-read-counts";
import type { WorkspaceEnv } from "./env";

type StoreCensus = ReturnType<typeof storeCensus>;

export function tableNames(sql: SqlStorage) {
	return sql
		.exec<{ name: string }>(
			`SELECT name FROM sqlite_master WHERE type = 'table'
				AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name`,
		)
		.toArray()
		.map((row) => row.name);
}

/** Rows per table, plus the IDs whose state only this store may know. */
export function storeCensus(sql: SqlStorage) {
	const names = tableNames(sql);
	const ids = (table: string, query: string) =>
		names.includes(table)
			? sql
					.exec<{ id: string }>(query)
					.toArray()
					.map((row) => row.id)
			: [];
	return {
		tables: names.map((name) => ({
			name,
			rows: sql
				.exec<{ total: number }>(`SELECT count(*) AS total FROM "${name}"`)
				.one().total,
		})),
		closedSessionIds: ids(
			"agent_sessions",
			"SELECT session_id AS id FROM agent_sessions WHERE state != 'active'",
		),
		waitingResponseIds: ids(
			"pending_mirrors",
			"SELECT response_id AS id FROM pending_mirrors",
		),
	};
}

type Unavailable = { error: "unavailable" };

/** Reads each named organization store; the IDs come from the provider's inventory. */
export function readOrganizationStoreCensus(
	env: WorkspaceEnv,
	objectIds: string[],
): Promise<Array<StoreCensus | Unavailable>> {
	return readStores(env, "ORGANIZATION_INTERACTIONS", objectIds, (store) =>
		(store as { census(): Promise<StoreCensus> }).census(),
	);
}

/** Table names of each organization log store. Opening one applies its schema. */
export function readOrganizationLogCensus(
	env: WorkspaceEnv,
	objectIds: string[],
): Promise<Array<{ tables: string[] } | Unavailable>> {
	return readStores(env, "ORGANIZATION_LOG", objectIds, (store) =>
		(store as { census(): Promise<{ tables: string[] }> }).census(),
	);
}

export type CountedStore =
	| "WORKSPACE"
	| "ORGANIZATION_INTERACTIONS"
	| "ORGANIZATION_LOG";

/** Leaves room for one more slice before the caller stops waiting. */
const COUNT_BUDGET_MS = 3_000;

export interface BillingReadPage {
	/** One entry per store read, in the order asked for. */
	stores: Array<{ counts: BillingReadCount[] } | Unavailable>;
	/** The store that is not read to its end yet, and where it goes on. */
	next?: { store: number; from: BillingReadPosition | null };
}

/**
 * Rows that name a billing read, in each store that holds data. A large store
 * is read in slices, so its other callers never wait for the whole count.
 */
export async function readBillingReadCounts(
	env: WorkspaceEnv,
	name: CountedStore,
	objectIds: string[],
	from?: BillingReadPosition,
): Promise<BillingReadPage> {
	const deadline = Date.now() + COUNT_BUDGET_MS;
	const stores: BillingReadPage["stores"] = [];
	for (const [index, objectId] of objectIds.entries()) {
		const counts: BillingReadCount[] = [];
		let at = index === 0 ? from : undefined;
		do {
			if (Date.now() > deadline)
				return {
					stores: counts.length ? [...stores, { counts }] : stores,
					next: { store: index, from: at ?? null },
				};
			const [slice] = await readStores(env, name, [objectId], (store) =>
				(
					store as {
						billingReadCounts(
							from?: BillingReadPosition,
						): Promise<BillingReadSlice>;
					}
				).billingReadCounts(at),
			);
			if (!slice || "error" in slice) {
				stores.push({ error: "unavailable" });
				counts.length = 0;
				break;
			}
			counts.push(...slice.counts);
			at = slice.next;
			if (!at) stores.push({ counts });
		} while (at);
	}
	return { stores };
}

function readStores<T>(
	env: WorkspaceEnv,
	name: CountedStore,
	objectIds: string[],
	read: (store: unknown) => Promise<T>,
): Promise<Array<T | Unavailable>> {
	if (objectIds.length > 100)
		throw new Error("The store census accepts at most 100 object IDs");
	const binding = (env as Partial<Record<typeof name, DurableObjectNamespace>>)[
		name
	];
	if (!binding) throw new Error(`${name} is unavailable`);
	const namespace = durableObjectNamespace(binding, env);
	return Promise.all(
		objectIds.map(async (objectId) => {
			try {
				return await read(
					namespace.get(durableObjectIdFromString(binding, env, objectId)),
				);
			} catch {
				return { error: "unavailable" as const };
			}
		}),
	);
}
