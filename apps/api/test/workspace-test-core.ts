import type {
	AnySchema,
	ErrorMap,
	ProcedureClientInterceptor,
} from "@orpc/server";
import { env as workerEnv } from "cloudflare:workers";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import type { BaseContext } from "../src/rpc/orpc";
import { onTestFinished } from "vite-plus/test";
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
	// Storage writes outside a request scope open the deletion ledger from the Worker's own env.
	const bindings = workerEnv as CoreStoreEnv;
	const previousUrl = bindings.CORE_DATABASE_URL;
	bindings.CORE_DATABASE_URL = store.url;
	onTestFinished(() => {
		bindings.CORE_DATABASE_URL = previousUrl;
	});
	if (organizationIds.length)
		await seedCoreOrganizations(store.db, ...organizationIds);
	return { ...store, queries };
}
