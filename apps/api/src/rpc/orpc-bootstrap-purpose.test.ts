import { call, os } from "@orpc/server";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { createApiKey } from "@tedix/db/queries/api-keys/lifecycle";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { type BaseContext } from "./orpc";
import { withAuth } from "./orpc-forwarded-identity";
import { workItemsContractRouter } from "./routers/work-items";

const ORG = "00000000-0000-4000-8000-000000000001";
let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
let env: CloudflareEnv;
let pending: Promise<unknown>[];
beforeEach(async () => {
	core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, ORG);
	env = {
		ENVIRONMENT: "test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: core.url,
	} as CloudflareEnv;
	pending = [];
});
afterEach(async () => {
	await Promise.all(pending);
});
function context(rawKey: string, path: string): BaseContext {
	return {
		db: core.db,
		env,
		headers: new Headers({ "X-API-Key": rawKey }),
		url: new URL(`https://api${path}`),
		waitUntil: (promise) => {
			pending.push(promise);
		},
	} as BaseContext;
}
// No bootstrap key is issued any more; this stands in for one left in the store.
async function strayBootstrap() {
	const created = await createApiKey(core.db, {
		organizationId: ORG,
		name: "Cloud bootstrap",
		expiresAt: "2099-01-01T00:00:00.000Z",
	});
	await core.engine.query(
		"UPDATE api_keys SET purpose = 'external_agent_bootstrap', scopes = '[]' WHERE id = $1",
		[created.apiKey.id],
	);
	return created;
}

describe("withdrawn bootstrap credentials", () => {
	it("are refused on the real Work list REST handler", async () => {
		const { rawKey } = await strayBootstrap();
		const ctx = context(rawKey, "/v1/work-items");
		const handler = new OpenAPIHandler({ workItems: workItemsContractRouter });
		const result = await withCoreStore(env, () =>
			handler.handle(new Request(ctx.url, { headers: ctx.headers }), {
				prefix: "/v1",
				context: ctx,
			}),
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
			withCoreStore(env, () => call(guarded, undefined, { context: cached })),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const general = await createApiKey(core.db, {
			organizationId: ORG,
			name: "Existing integration",
		});
		await expect(
			withCoreStore(env, () =>
				call(guarded, undefined, {
					context: context(general.rawKey, "/rpc/workItems/list"),
				}),
			),
		).resolves.toBe("general");
	});
});
