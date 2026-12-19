import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { apps } from "../schema/apps";
import { mcpConsentGrants } from "../schema/mcp-consent";
import { organizationMembers } from "../schema/organization-members";
import { organizations } from "../schema/organizations";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import {
	finalizeMcpConsentGrant,
	getMcpConsentGrant,
	listMcpConsentGrantClientsForTenant,
	listMcpConsentGrants,
	listMcpConsentSignIns,
	listMcpConsentSignInsForTenant,
} from "./mcp-consent/grants";
import {
	disableMcpConsentSelection,
	replaceMcpConsentSelection,
} from "./mcp-consent/selections";
import {
	getMcpConsentResource,
	getMcpConsentVerificationState,
} from "./mcp-consent/verification";
import {
	promoteMcpConsentPending,
	stageMcpConsentPending,
} from "./mcp-consent-pending";
import {
	listMcpInboundClientAttempts,
	recordMcpInboundClientAttempt,
} from "./mcp-inbound-client-attempts";

async function createPostgres() {
	const pg = await createPGliteFacade();
	onTestFinished(pg.close);
	for (const migration of readMigrationFiles({
		migrationsFolder: fileURLToPath(
			new URL("../../drizzle-pg", import.meta.url),
		),
	}))
		for (const ddl of migration.sql) await pg.engine.exec(ddl);
	return pg;
}

async function seed(db: DbClient) {
	await db.insert(coreTable(db, organizations)).values({
		id: "org",
		name: "Example",
		slug: "example",
		descopeTenantId: "tenant",
		metadata: { mcpInboundClientPolicy: { mode: "audit", entries: [] } },
	});
	await db.insert(coreTable(db, organizationMembers)).values({
		id: "member",
		organizationId: "org",
		descopeUserId: "person",
		email: "person@example.test",
		status: "active",
	});
	await db.insert(coreTable(db, apps)).values({
		id: "app",
		organizationId: "org",
		name: "Example",
		slug: "example-unified",
		metadata: {
			mcpConfig: {
				descopeResourceId: "resource",
				authMode: "authenticated",
				codeMode: true,
				multiOrgConsent: true,
			},
		},
	});
}

async function fixture(store: "d1" | "postgres"): Promise<DbClient> {
	let db: DbClient;
	if (store === "d1") {
		const sqlite = createMigratedSqlite();
		onTestFinished(() => sqlite.close());
		db = createDbClient(createD1Facade(sqlite));
	} else {
		db = (await createPostgres()).db;
	}
	await seed(db);
	return db;
}

const key = {
	descopeUserId: "person",
	mcpServerId: "resource",
	clientId: "agent",
};
const install = { ...key, revision: "install" };

describe.each(["d1", "postgres"] as const)("MCP consent (%s)", (store) => {
	it("reads grant, membership, gateway and audience state and stamps use", async () => {
		const db = await fixture(store);
		await replaceMcpConsentSelection(db, {
			...install,
			appId: "oauth-app",
			status: "active",
			clientName: "Agent",
			device: "laptop",
			selectedTenantIds: ["tenant"],
			approvedScopes: ["mcp:apps.read"],
		});
		const state = await getMcpConsentVerificationState(db, {
			...install,
			selectedTenantIds: ["tenant"],
		});
		expect(state?.current).toEqual({
			appId: "oauth-app",
			revision: "install",
			clientName: "Agent",
			device: "laptop",
			selectedTenantIds: ["tenant"],
			approvedScopes: ["mcp:apps.read"],
			selectedTools: null,
		});
		expect(state?.pending).toBeNull();
		expect(state?.resource).toMatchObject({
			appId: "app",
			descopeTenantId: "tenant",
		});
		expect(state?.resourceOwner).toEqual({
			resourceUrl: "https://example-unified.mcp.tedix.dev/mcp",
			resourceUrlOwners: 1,
		});
		const [membership] = state!.memberships;
		expect({
			...membership,
			inboundClientPolicyJson: JSON.parse(membership!.inboundClientPolicyJson!),
		}).toEqual({
			organizationId: "org",
			descopeTenantId: "tenant",
			status: "active",
			inboundClientPolicyJson: { mode: "audit", entries: [] },
			gatewaySlug: "example-unified",
		});
		expect(state?.gateways.get("org")?.slug).toBe("example-unified");
		expect(state?.touchDue).toBe(true);
		expect(await finalizeMcpConsentGrant(db, install, true)).toMatchObject({
			revision: "install",
		});
		expect(
			(
				await getMcpConsentVerificationState(db, {
					...install,
					selectedTenantIds: ["tenant"],
				})
			)?.touchDue,
		).toBe(false);
		expect(
			await getMcpConsentVerificationState(db, {
				...install,
				mcpServerId: "unknown",
				selectedTenantIds: ["tenant"],
			}),
		).toBeNull();

		expect(
			await getMcpConsentResource(db, { mcpServerId: "resource" }),
		).toMatchObject({ appId: "app", organizationId: "org" });
		expect(
			await getMcpConsentResource(db, {
				resourceUrl: "https://example-unified.mcp.tedix.dev/mcp",
			}),
		).toMatchObject({ appId: "app" });
		expect(
			await getMcpConsentResource(db, { resourceUrl: "https://elsewhere/mcp" }),
		).toBeNull();

		const [signIn] = await listMcpConsentSignInsForTenant(db, "tenant", {
			limit: 10,
			offset: 0,
		});
		expect(signIn).toMatchObject({
			revision: "install",
			clientName: "Agent",
			memberEmail: "person@example.test",
		});
		expect(
			await listMcpConsentSignInsForTenant(db, "other-tenant", {
				limit: 10,
				offset: 0,
			}),
		).toEqual([]);
		expect(await listMcpConsentGrantClientsForTenant(db, "tenant")).toEqual([
			{
				mcpServerId: "resource",
				clientId: "agent",
				people: 1,
				lastGrantedAt: expect.any(String),
			},
		]);
	});

	it("leaves member gateways unresolved for a single-tenant resource", async () => {
		const db = await fixture(store);
		// example-unified would answer the member org's gateway probe; a
		// resource without multiOrgConsent must not evaluate it.
		await db.insert(coreTable(db, apps)).values({
			id: "single-app",
			organizationId: "org",
			name: "Single",
			slug: "single",
			metadata: {
				mcpConfig: {
					descopeResourceId: "single-resource",
					authMode: "authenticated",
				},
			},
		});
		const single = {
			...key,
			mcpServerId: "single-resource",
			revision: "install",
		};
		await replaceMcpConsentSelection(db, {
			...single,
			appId: "oauth-app",
			status: "active",
			selectedTenantIds: ["tenant"],
			approvedScopes: ["mcp:apps.read"],
		});
		await stageMcpConsentPending(db, {
			...key,
			mcpServerId: "single-resource",
			appId: "oauth-app",
			revision: "step-up",
			expectedActiveRevision: "install",
			selectedTenantIds: ["tenant"],
			approvedScopes: ["mcp:work.read"],
			expiresAt: "2999-01-01T00:00:00.000Z",
		});
		const state = await getMcpConsentVerificationState(db, {
			...single,
			selectedTenantIds: ["tenant"],
		});
		expect(state?.current).toMatchObject({ revision: "install" });
		expect(state?.memberships).toEqual([
			expect.objectContaining({
				organizationId: "org",
				descopeTenantId: "tenant",
				status: "active",
				gatewaySlug: null,
			}),
		]);
		expect(state?.gateways.size).toBe(0);
		const pending = await getMcpConsentVerificationState(db, {
			...single,
			revision: "step-up",
			selectedTenantIds: ["tenant"],
		});
		expect(pending?.current).toBeNull();
		expect(pending?.pending).toMatchObject({ revision: "step-up" });
		expect(pending?.memberships).toEqual([
			expect.objectContaining({ gatewaySlug: null }),
		]);
		expect(pending?.gateways.size).toBe(0);
	});

	it("resolves the gateway per membership for a multi-org resource", async () => {
		const db = await fixture(store);
		// A selected organization without any gateway app keeps a null slug
		// while a sibling membership still resolves its own.
		await db.insert(coreTable(db, organizations)).values({
			id: "org-b",
			name: "Other",
			slug: "other",
			descopeTenantId: "tenant-b",
		});
		await db.insert(coreTable(db, organizationMembers)).values({
			id: "member-b",
			organizationId: "org-b",
			descopeUserId: "person",
			email: "person@example.test",
			status: "active",
		});
		const state = await getMcpConsentVerificationState(db, {
			...install,
			selectedTenantIds: ["tenant", "tenant-b"],
		});
		expect(state?.memberships).toHaveLength(2);
		expect(state?.memberships).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					organizationId: "org",
					gatewaySlug: "example-unified",
				}),
				expect.objectContaining({
					organizationId: "org-b",
					gatewaySlug: null,
				}),
			]),
		);
		expect(state?.gateways.get("org")?.slug).toBe("example-unified");
		expect(state?.gateways.has("org-b")).toBe(false);
	});

	it("adds a step-up install, expires idle sign-ins and fences a disable", async () => {
		const db = await fixture(store);
		await replaceMcpConsentSelection(db, {
			...install,
			appId: "oauth-app",
			status: "active",
			selectedTenantIds: ["tenant"],
			approvedScopes: ["mcp:apps.read"],
		});
		// Idle past the TTL in both stored text formats.
		await db.insert(coreTable(db, mcpConsentGrants)).values([
			{
				...key,
				revision: "idle-iso",
				appId: "oauth-app",
				selectedTenantIds: ["tenant"],
				approvedScopes: [],
				createdAt: "2020-01-01T00:00:00.000Z",
			},
			{
				...key,
				revision: "idle-sqlite",
				appId: "oauth-app",
				selectedTenantIds: ["tenant"],
				approvedScopes: [],
				createdAt: "2020-01-01 00:00:00",
			},
		]);
		expect(
			(await listMcpConsentSignIns(db, "person", { limit: 10, offset: 0 })).map(
				(grant) => grant.revision,
			),
		).toEqual(["install"]);

		const selectedTools = ["list_apps", "list_work_items"];
		const pending = await stageMcpConsentPending(db, {
			...key,
			appId: "oauth-app",
			revision: "step-up",
			expectedActiveRevision: "install",
			selectedTenantIds: ["tenant"],
			approvedScopes: ["mcp:work.read"],
			selectedTools,
			expiresAt: "2999-01-01T00:00:00.000Z",
		});
		expect(pending.approvedScopes).toEqual(["mcp:apps.read", "mcp:work.read"]);
		const promotion = {
			...key,
			appId: "oauth-app",
			revision: "step-up",
			expectedActiveRevision: "install",
			selectedTenantIds: ["tenant"],
			approvedScopes: pending.approvedScopes,
		};
		expect(
			await promoteMcpConsentPending(db, {
				...promotion,
				approvedScopes: ["x"],
			}),
		).toBe(false);
		expect(await promoteMcpConsentPending(db, promotion)).toBe(true);
		expect(await finalizeMcpConsentGrant(db, promotion, false)).toMatchObject({
			selectedTools,
		});
		expect(await getMcpConsentGrant(db, install)).toMatchObject({
			selectedTools: null,
		});
		expect(
			(await listMcpConsentGrants(db, key))
				.map((grant) => grant.revision)
				.sort(),
		).toEqual(["install", "step-up"]);
		expect(
			await getMcpConsentGrant(db, { ...key, revision: "idle-iso" }),
		).toBeNull();

		// A first-use candidate needs an absent key.
		await stageMcpConsentPending(db, {
			...key,
			appId: "oauth-app",
			revision: "first-use",
			expectedActiveRevision: null,
			selectedTenantIds: ["tenant"],
			approvedScopes: ["mcp:apps.read"],
			expiresAt: "2999-01-01T00:00:00.000Z",
		});
		expect(
			await promoteMcpConsentPending(db, {
				...promotion,
				revision: "first-use",
				expectedActiveRevision: null,
				approvedScopes: ["mcp:apps.read", "mcp:work.read"],
			}),
		).toBe(false);

		expect(
			await disableMcpConsentSelection(db, {
				...key,
				expectedRevision: "stale",
				revision: "off",
			}),
		).toBeNull();
		expect(await listMcpConsentGrants(db, key)).toHaveLength(2);
		expect(
			await disableMcpConsentSelection(db, {
				...key,
				expectedRevision: "step-up",
				revision: "off",
			}),
		).toMatchObject({ status: "revoked", revision: "off" });
		expect(await listMcpConsentGrants(db, key)).toEqual([]);
	});

	it("skips an identical inbound decision inside the interval and records a changed one", async () => {
		const db = await fixture(store);
		const base = {
			organizationId: "org",
			mcpServerId: "resource",
			clientId: "agent",
			clientName: "Agent",
			stage: "consent" as const,
			mode: "audit" as const,
			listed: false,
			allowed: true,
			at: "2026-10-26T10:00:00.000Z",
			minIntervalSeconds: 300,
		};
		await recordMcpInboundClientAttempt(db, base);
		await recordMcpInboundClientAttempt(db, {
			...base,
			at: "2026-10-26T10:01:00.000Z",
		});
		await recordMcpInboundClientAttempt(db, {
			...base,
			clientName: null,
			stage: "grant",
			mode: "enforce",
			allowed: false,
			at: "2026-10-26T10:02:00.000Z",
		});
		expect(await listMcpInboundClientAttempts(db, "org")).toEqual([
			expect.objectContaining({
				clientName: "Agent",
				lastListed: false,
				lastStage: "grant",
				lastMode: "enforce",
				lastAllowed: false,
				attemptCount: 2,
				deniedCount: 1,
				firstSeenAt: base.at,
				lastSeenAt: "2026-10-26T10:02:00.000Z",
			}),
		]);
		await recordMcpInboundClientAttempt(db, {
			...base,
			stage: "grant",
			mode: "enforce",
			allowed: false,
			at: "2026-10-26T10:20:00.000Z",
		});
		expect(await listMcpInboundClientAttempts(db, "org")).toEqual([
			expect.objectContaining({ attemptCount: 3, deniedCount: 2 }),
		]);
	});
});

describe("MCP consent verification plan (postgres)", () => {
	it("executes the member gateway probe only for a multi-org resource", async () => {
		const pg = await createPostgres();
		const db = pg.db;
		await seed(db);
		await db.insert(coreTable(db, apps)).values({
			id: "single-app",
			organizationId: "org",
			name: "Single",
			slug: "single",
			metadata: {
				mcpConfig: {
					descopeResourceId: "single-resource",
					authMode: "authenticated",
				},
			},
		});
		const statements: { sql: string; params: unknown[] }[] = [];
		const engineQuery = pg.engine.query.bind(pg.engine);
		pg.engine.query = (async (
			sqlText: string,
			params: unknown[] = [],
			options?: unknown,
		) => {
			if (sqlText.includes('"member_org"'))
				statements.push({ sql: sqlText, params });
			return engineQuery(sqlText, params, options as never);
		}) as typeof pg.engine.query;
		const literal = (value: unknown) =>
			typeof value === "number" || typeof value === "bigint"
				? String(value)
				: value === null || value === undefined
					? "NULL"
					: `'${String(value).replaceAll("'", "''")}'`;
		const plan = async (
			input: Parameters<typeof getMcpConsentVerificationState>[1],
		) => {
			statements.length = 0;
			await getMcpConsentVerificationState(db, input);
			const [statement] = statements;
			expect(statement).toBeDefined();
			await pg.engine.exec(`PREPARE consent_plan AS ${statement!.sql}`);
			try {
				const { rows } = await pg.engine.query<{
					"QUERY PLAN": string;
				}>(
					`EXPLAIN ANALYZE EXECUTE consent_plan(${statement!.params
						.map(literal)
						.join(", ")})`,
				);
				return rows.map((row) => row["QUERY PLAN"]).join("\n");
			} finally {
				await pg.engine.exec("DEALLOCATE consent_plan");
			}
		};
		const multiOrg = await plan({ ...install, selectedTenantIds: ["tenant"] });
		expect(multiOrg).toMatch(/Index Scan using uniq_app_org_slug/);
		expect(multiOrg).not.toMatch(/uniq_app_org_slug[^\n]*never executed/);
		const targeted = await getMcpConsentVerificationState(db, {
			...install,
			selectedTenantIds: ["tenant"],
			targetOrganization: "example",
		});
		expect(targeted?.memberships.map((member) => member.gatewaySlug)).toEqual([
			"example-unified",
		]);
		const singleTenant = await plan({
			...install,
			mcpServerId: "single-resource",
			selectedTenantIds: ["tenant"],
		});
		expect(singleTenant).toMatch(/uniq_app_org_slug[^\n]*\(never executed\)/);
	});
});
