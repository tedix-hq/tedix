import { RPCHandler } from "@orpc/server/fetch";
import { generatePersonalAgentSigningKey } from "@tedix/auth/personal-agent-client";
import { POPPY_AGENT_SIGNING_KEY_SECRET } from "@tedix/api-contract/schemas/poppy-agent";
import { createCoreStore } from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { readAuthContextCacheVersion } from "@tedix/db/queries/auth-context-cache";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { encryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import { generateMasterKey } from "@tedix/db/utils/secrets-key-derivation";
import { Hono } from "hono";
import { expect, it, vi } from "vite-plus/test";
import { createContext } from "../rpc/context";
import { withD1ReadRouting } from "../rpc/d1-read-routing";
import { getRunnerPolicy } from "../rpc/routers/runner-policy-procedures";
import { bindMcpServicePrincipal } from "../service-principal";
import { apiKeyContext, userContext } from "../rpc/test-context";
import { registerOsSharedRoutes } from "./os-shared-routes";
import { registerPoppyAgentRoutes } from "./poppy-agent-routes";

vi.mock("@tedix/db/core-store/client", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: vi.fn(),
}));

it.each(["postgres", "d1"] as const)(
	"authorizes runner policy from current %s membership without the KV deletion ledger",
	async (dialect) => {
		const pg =
			dialect === "postgres" ? await createMigratedPostgres() : undefined;
		const sqlite = pg ? undefined : createMigratedSqlite();
		const statements: string[] = [];
		const kv = { get: vi.fn(), put: vi.fn() };
		const env = {
			CORE_STORE: dialect,
			DB:
				sqlite &&
				createD1Facade(sqlite, { onPrepare: (sql) => statements.push(sql) }),
			IDENTITY_ROUTING_KV: kv,
			DESCOPE_PROJECT_ID: "P2fictional",
		} as unknown as CloudflareEnv;
		if (pg)
			vi.mocked(createCoreStore).mockResolvedValue({
				db: pg.db,
				close: async () => {},
			});
		const execute = (sql: string) =>
			pg ? pg.engine.exec(sql) : sqlite!.exec(sql);
		const handler = new RPCHandler(
			{ dispatcherHealth: { getRunnerPolicy } },
			{
				clientInterceptors: [withD1ReadRouting],
			},
		);
		const read = () =>
			withCoreStore(env, async () => {
				const claims = {
					sub: "caller",
					iss: "https://api.descope.com/P2fictional",
					exp: 4_000_000_000,
				};
				const request = new Request(
					"https://api.test/rpc/dispatcherHealth/getRunnerPolicy",
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Service-Binding": "true",
							"X-Tedix-Caller-Type": "mcp-edge-user",
							"X-Forwarded-Authorization": `Bearer e30.${btoa(JSON.stringify(claims))}.signature`,
							"X-Tedix-Org-Id": "org_example",
						},
						body: "{}",
					},
				);
				bindMcpServicePrincipal(request);
				const result = await handler.handle(request, {
					prefix: "/rpc",
					context: createContext(request, env),
				});
				return result.response?.status;
			});
		try {
			await execute(`INSERT INTO organizations (id, name, slug, descope_tenant_id) VALUES ('org-one','One','one','org_example');
				INSERT INTO organization_members (id, organization_id, descope_user_id, email, role) VALUES ('member-one','org-one','caller','caller@example.test','member')`);
			expect(await read()).toBe(200);
			if (sqlite) {
				const membership = statements.filter((sql) =>
					sql.includes('from "organization_members"'),
				);
				expect(membership).toHaveLength(1);
				const query = membership[0]!;
				const plan = sqlite
					.prepare(`EXPLAIN QUERY PLAN ${query}`)
					.all(...Array((query.match(/\?/g) ?? []).length).fill(null));
				expect(plan.map((row) => row.detail)).toContainEqual(
					expect.stringMatching(
						/SEARCH .*organization_id=\? AND descope_user_id=\?/,
					),
				);
			}
			await execute("DELETE FROM organization_members WHERE id = 'member-one'");
			expect(await read()).toBe(403);
			expect(kv.get).not.toHaveBeenCalled();
		} finally {
			vi.mocked(createCoreStore).mockReset();
			await pg?.close();
		}
	},
);

it("leaves retired OS share links and viewer assets unmatched", async () => {
	const app = new Hono<{ Bindings: CloudflareEnv }>();
	app.notFound((c) => c.text("unmatched", 404));
	registerOsSharedRoutes(app);

	for (const path of [
		"/os-shared",
		`/os-shared/${"a".repeat(43)}`,
		"/os-shared/viewer.js",
		"/os-shared/viewer.css",
	]) {
		const response = await app.request(path);
		expect(response.status).toBe(404);
		expect(await response.text()).toBe("unmatched");
	}
});

it.each(["d1", "postgres"] as const)(
	"serves public branding, identity documents and RPC contexts from %s",
	async (dialect) => {
		const sqlite = dialect === "d1" ? createMigratedSqlite() : undefined;
		const pg =
			dialect === "postgres" ? await createMigratedPostgres() : undefined;
		const execute = async (ddl: string) => {
			if (pg) await pg.engine.exec(ddl);
			else sqlite!.exec(ddl);
		};
		vi.stubGlobal("caches", { default: undefined });
		try {
			if (pg) {
				vi.mocked(createCoreStore).mockResolvedValue({
					db: pg.db,
					close: async () => {},
				});
			}
			await execute(`
INSERT INTO organizations (id, name, slug) VALUES ('org-example', 'Example', 'example');
UPDATE organizations SET metadata = '{"tediWidget":{"title":"Example assistant","version":1}}' WHERE id = 'org-example';
INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi-example', 'org-example', 'Example', 'example-agent');
INSERT INTO auth_context_cache_state (id, version) VALUES (1, 'selected-store') ON CONFLICT (id) DO UPDATE SET version = 'selected-store';
`);
			const master = await generateMasterKey();
			const encrypted = await encryptTediSecret(
				master,
				"tedi-example",
				JSON.stringify(await generatePersonalAgentSigningKey()),
			);
			await execute(`INSERT INTO tedi_secrets (id, tedi_id, name, encrypted_value, created_at, updated_at)
VALUES ('secret-example', 'tedi-example', '${POPPY_AGENT_SIGNING_KEY_SECRET}', '${encrypted}', '2026-11-01', '2026-11-01')`);
			const env = {
				CORE_STORE: dialect,
				DB: sqlite ? createD1Facade(sqlite) : undefined,
				ENVIRONMENT: "production",
				API_URL: "https://api.example.test",
				SECRETS_MASTER_KEY: master,
				API_RATE_LIMITER: { limit: async () => ({ success: true }) },
			} as CloudflareEnv;
			const app = new Hono<{ Bindings: CloudflareEnv }>();
			registerPoppyAgentRoutes(app);
			registerOsSharedRoutes(app);
			await withCoreStore(env, async () => {
				const context = createContext(
					new Request("https://api.example.test/rpc/read"),
					env,
				);
				for (const db of [
					context.db,
					userContext({ env }).db,
					apiKeyContext({ env }).db,
				])
					expect(await readAuthContextCacheVersion(db)).toBe("selected-store");
				if (pg) {
					expect(context.db).toBe(pg.db);
					expect(context.dbMetrics).toBeUndefined();
					expect(context.dbBookmark?.()).toBeNull();
				}
				const client = await app.request(
					"/poppy-agent/example-agent/client.json",
					{},
					env,
				);
				expect(client.status).toBe(200);
				expect(await client.json()).toMatchObject({
					client_id:
						"https://api.example.test/poppy-agent/example-agent/client.json",
				});
				const jwks = await app.request(
					"/poppy-agent/example-agent/jwks.json",
					{},
					env,
				);
				expect(jwks.status).toBe(200);
				expect(await jwks.json()).toMatchObject({
					keys: [expect.objectContaining({ kty: "EC" })],
				});
				expect(
					(await app.request("/poppy-agent/missing/client.json", {}, env))
						.status,
				).toBe(404);
				const branding = await app.request("/widget/branding/example", {}, env);
				expect(branding.status).toBe(200);
				expect(await branding.json()).toMatchObject({
					branding: { title: "Example assistant" },
					version: 1,
				});
			});
		} finally {
			vi.mocked(createCoreStore).mockReset();
			vi.unstubAllGlobals();
			sqlite?.close();
			await pg?.close();
		}
	},
);
