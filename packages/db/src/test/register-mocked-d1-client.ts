import { vi } from "vite-plus/test";
import { createDbClient } from "../client";
import type { CoreStoreEnv } from "../core-store/client";

// Route unit tests supply a client double and invoke handlers outside a Worker.
vi.mock("../core-store/scope", async (original) => {
	const scope = await original<typeof import("../core-store/scope")>();
	const client = (env: CoreStoreEnv) => createDbClient(env.DB as D1Database);
	return {
		...scope,
		// Their fake contexts have no waitUntil for a real scope to close on.
		withCoreStore: async (_env: CoreStoreEnv, fn: () => unknown) => fn(),
		coreDb: client,
		coreQueryDb: client,
		scopedCoreQueryDb: vi.fn(() => client({})),
	};
});

vi.mock("../core-store/client", async (original) => ({
	...(await original<typeof import("../core-store/client")>()),
	createCoreStore: async (env: CoreStoreEnv) => ({
		db: createDbClient(env.DB as D1Database),
		close: async () => {},
	}),
}));
