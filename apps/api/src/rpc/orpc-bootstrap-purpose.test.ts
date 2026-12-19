import { DatabaseSync } from "node:sqlite";
import { call, os } from "@orpc/server";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createApiKey } from "@tedix/db/queries/api-keys/lifecycle";
import { apiKeys } from "@tedix/db/schema/api-keys";
import * as agentTables from "@tedix/db/schema/external-agent-identity";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { type BaseContext } from "./orpc";
import { withAuth } from "./orpc-forwarded-identity";
import { workItemsContractRouter } from "./routers/work-items";

const ORG = "00000000-0000-4000-8000-000000000001";
let sqlite: DatabaseSync;
let db: ReturnType<typeof createDbClient>;
let pending: Promise<unknown>[];
beforeEach(() => {
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		[apiKeys, ...Object.values(agentTables)].flatMap(tableDdl).join(";"),
	);
	db = createDbClient(createD1Facade(sqlite));
	pending = [];
});
afterEach(async () => {
	await Promise.all(pending);
	sqlite.close();
});
function context(rawKey: string, path: string): BaseContext {
	return {
		db,
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers({ "X-API-Key": rawKey }),
		url: new URL(`https://api${path}`),
		waitUntil: (promise) => {
			pending.push(promise);
		},
	} as BaseContext;
}
// No bootstrap key is issued any more; this stands in for one left in D1.
async function strayBootstrap() {
	const created = await createApiKey(db, {
		organizationId: ORG,
		name: "Cloud bootstrap",
		expiresAt: "2099-01-01T00:00:00.000Z",
	});
	sqlite
		.prepare(
			"UPDATE api_keys SET purpose = 'external_agent_bootstrap', scopes = '[]' WHERE id = ?",
		)
		.run(created.apiKey.id);
	return created;
}

describe("withdrawn bootstrap credentials", () => {
	it("are refused on the real Work list REST handler", async () => {
		const { rawKey } = await strayBootstrap();
		const ctx = context(rawKey, "/v1/work-items");
		const handler = new OpenAPIHandler({ workItems: workItemsContractRouter });
		const result = await handler.handle(
			new Request(ctx.url, { headers: ctx.headers }),
			{ prefix: "/v1", context: ctx },
		);
		expect(result.matched).toBe(true);
		expect(result.response?.status).toBeGreaterThanOrEqual(400);
		expect(result.response?.status).toBeLessThan(500);
	});
	it("are refused when already on the context, while general keys still work", async () => {
		const guarded = os
			.$context<BaseContext>()
			.use(withAuth)
			.handler(({ context }) => context.apiKey?.purpose);
		const { rawKey, apiKey } = await strayBootstrap();
		const cached = context(rawKey, "/rpc/workItems/list");
		cached.apiKey = {
			id: apiKey.id,
			organizationId: ORG,
			name: apiKey.name,
			purpose: "external_agent_bootstrap",
			scopes: ["*"],
		};
		await expect(
			call(guarded, undefined, { context: cached }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const general = await createApiKey(db, {
			organizationId: ORG,
			name: "Existing integration",
		});
		await expect(
			call(guarded, undefined, {
				context: context(general.rawKey, "/rpc/workItems/list"),
			}),
		).resolves.toBe("general");
	});
});
