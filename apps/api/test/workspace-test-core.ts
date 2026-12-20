import type {
	AnySchema,
	ErrorMap,
	ProcedureClientInterceptor,
} from "@orpc/server";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import type { BaseContext } from "../src/rpc/orpc";
import { migratedCoreFixture, seedCoreOrganizations } from "./core-postgres";

export const workspaceTestRequest: ProcedureClientInterceptor<
	BaseContext,
	AnySchema,
	ErrorMap
> = ({ next, ...request }) => {
	const { env } = request.context;
	return withCoreStore(env, () =>
		next({ ...request, context: { ...request.context, db: coreDb(env) } }),
	);
};

export async function createWorkspaceTestCore(...organizationIds: string[]) {
	const queries: string[] = [];
	const store = await migratedCoreFixture((query) => queries.push(query));
	if (organizationIds.length)
		await seedCoreOrganizations(store.db, ...organizationIds);
	return { ...store, queries };
}
