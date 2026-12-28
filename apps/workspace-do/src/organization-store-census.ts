import {
	durableObjectIdFromString,
	durableObjectNamespace,
} from "@tedix/worker-kit/durable-objects";
import {
	type BillingReadPage,
	type BillingReadPosition,
	type BillingReadSlice,
	countInStores,
} from "@tedix/api-contract/utils/billing-read-counts";
import type { WorkspaceEnv } from "./env";

type Unavailable = { error: "unavailable" };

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
