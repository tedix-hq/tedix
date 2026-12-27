import {
	durableObjectIdFromString,
	durableObjectNamespace,
} from "@tedix/worker-kit/durable-objects";
import {
	type BillingReadPage,
	type BillingReadPosition,
	type BillingReadSlice,
	countInStores,
	tableNames,
} from "@tedix/api-contract/utils/billing-read-counts";
import type { WorkspaceEnv } from "./env";

type StoreCensus = ReturnType<typeof storeCensus>;

/** Rows per table. */
export function storeCensus(sql: SqlStorage) {
	return {
		tables: tableNames(sql).map((name) => ({
			name,
			rows: sql
				.exec<{ total: number }>(`SELECT count(*) AS total FROM "${name}"`)
				.one().total,
		})),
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

export type CountedStore =
	| "WORKSPACE"
	| "ORGANIZATION_INTERACTIONS"
	| "ORGANIZATION_LOG";

/** Rows that name a billing read, in each store that holds data. */
export function readBillingReadCounts(
	env: WorkspaceEnv,
	name: CountedStore,
	objectIds: string[],
	from?: BillingReadPosition,
): Promise<BillingReadPage> {
	return countInStores(objectIds, from, async (objectId, at) => {
		const [slice] = await readStores(env, name, [objectId], (store) =>
			(
				store as {
					billingReadCounts(
						from?: BillingReadPosition,
					): Promise<BillingReadSlice>;
				}
			).billingReadCounts(at),
		);
		if (!slice || "error" in slice) throw new Error("Store unavailable");
		return slice;
	});
}

export function readStores<T>(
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
