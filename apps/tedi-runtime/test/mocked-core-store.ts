/**
 * The core store double for plain-bun test scripts, the counterpart of
 * `@tedix/db/test/register-mocked-d1-client` for Vitest: `env.DB` is the core
 * database. Scripts call Durable Object internals without the entrypoint that
 * opens a scope, so `coreDb` also answers outside one. Import this first.
 */
import { createDbClient } from "@tedix/db/client";
import type { CoreStoreEnv as StoreEnv } from "@tedix/db/core-store/client";

type CoreStoreEnv = StoreEnv & { DB?: D1Database };

const bunTestModule = "bun:test";
const { mock } = await import(bunTestModule);
const client = { ...(await import("@tedix/db/core-store/client")) };
const scope = { ...(await import("@tedix/db/core-store/scope")) };

const open = (env: CoreStoreEnv) => createDbClient(env.DB as D1Database);
const core = (env: CoreStoreEnv) => scope.scopedCoreQueryDb() ?? open(env);

mock.module("@tedix/db/core-store/client", () => ({
	...client,
	createCoreStore: async (env: CoreStoreEnv) => ({
		db: open(env),
		close: async () => {},
	}),
}));
mock.module("@tedix/db/core-store/scope", () => ({
	...scope,
	// Fake Durable Object contexts have no waitUntil for a real scope to close on.
	withCoreStore: async (_env: CoreStoreEnv, fn: () => unknown) => fn(),
	coreDb: core,
	coreQueryDb: core,
}));
