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

async function fixture(store: "d1" | "postgres"): Promise<DbClient> {
	let db: DbClient;
	if (store === "d1") {
		const sqlite = createMigratedSqlite();
		onTestFinished(() => sqlite.close());
		db = createDbClient(createD1Facade(sqlite));
	} else {
		const pg = await createPGliteFacade();
		onTestFinished(pg.close);
		for (const migration of readMigrationFiles({
			migrationsFolder: fileURLToPath(
				new URL("../../drizzle-pg", import.meta.url),
			),
		}))
			for (const ddl of migration.sql) await pg.engine.exec(ddl);
		db = pg.db;
	}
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
	return db;
}

const key = {
	descopeUserId: "person",
	mcpServerId: "resource",
	clientId: "agent",
};
const install = { ...key, revision: "install" };
const tenantSelection = { appId: "oauth-app", selectedTenantIds: ["tenant"] };
const activeInstall = {
	...install,
	...tenantSelection,
	status: "active" as const,
	approvedScopes: ["mcp:apps.read"],
};
const verifyInstall = { ...install, selectedTenantIds: ["tenant"] };

describe.each(["d1", "postgres"] as const)("MCP consent (%s)", (store) => {
	it("reads grant, membership, gateway and audience state and stamps use", async () => {
		const db = await fixture(store);
		await replaceMcpConsentSelection(db, {
			...activeInstall,
			clientName: "Agent",
			device: "laptop",
		});
		const state = await getMcpConsentVerificationState(db, verifyInstall);
		expect(state).toMatchObject({
			current: {
				appId: "oauth-app",
				revision: "install",
				clientName: "Agent",
				device: "laptop",
				selectedTenantIds: ["tenant"],
				approvedScopes: ["mcp:apps.read"],
			},
			pending: null,
			resource: { appId: "app", descopeTenantId: "tenant" },
			resourceOwner: {
				resourceUrl: "https://example-unified.mcp.tedix.dev/mcp",
				resourceUrlOwners: 1,
			},
			touchDue: true,
		});
		expect(state?.memberships).toMatchObject([
			{ organizationId: "org", descopeTenantId: "tenant", status: "active" },
		]);
		expect(JSON.parse(state!.memberships[0]!.inboundClientPolicyJson!)).toEqual(
			{
				mode: "audit",
				entries: [],
			},
		);
		await finalizeMcpConsentGrant(db, install, true);
		expect(
			await getMcpConsentVerificationState(db, verifyInstall),
		).toMatchObject({ touchDue: false });
		expect(
			await getMcpConsentVerificationState(db, {
				...verifyInstall,
				mcpServerId: "unknown",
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

		const page = { limit: 10, offset: 0 };
		expect(
			await listMcpConsentSignInsForTenant(db, "tenant", page),
		).toMatchObject([
			{ revision: "install", memberEmail: "person@example.test" },
		]);
		expect(
			await listMcpConsentSignInsForTenant(db, "other-tenant", page),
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
		const state = await getMcpConsentVerificationState(db, {
			...verifyInstall,
			mcpServerId: "single-resource",
		});
		expect(state?.memberships).toMatchObject([
			{ organizationId: "org", gatewaySlug: null },
		]);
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
		const input = {
			...install,
			selectedTenantIds: ["tenant", "tenant-b"],
		};
		const state = await getMcpConsentVerificationState(db, input);
		expect(
			state?.memberships.map((member) => member.organizationId).sort(),
		).toEqual(["org", "org-b"]);
		expect(state?.gateways).toEqual(
			new Map([["org", expect.objectContaining({ slug: "example-unified" })]]),
		);
		const targeted = await getMcpConsentVerificationState(db, {
			...input,
			targetOrganization: "example",
		});
		expect(targeted?.memberships).toMatchObject([
			{ organizationId: "org", gatewaySlug: "example-unified" },
		]);
	});

	it("adds a step-up install, expires idle sign-ins and fences a disable", async () => {
		const db = await fixture(store);
		await replaceMcpConsentSelection(db, activeInstall);
		// Idle past the TTL in both stored text formats.
		await db.insert(coreTable(db, mcpConsentGrants)).values(
			[
				{ revision: "idle-iso", createdAt: "2020-01-01T00:00:00.000Z" },
				{ revision: "idle-sqlite", createdAt: "2020-01-01 00:00:00" },
			].map((idle) => ({
				...key,
				...tenantSelection,
				...idle,
				approvedScopes: [],
			})),
		);
		expect(
			(await listMcpConsentSignIns(db, "person", { limit: 10, offset: 0 })).map(
				(grant) => grant.revision,
			),
		).toEqual(["install"]);

		const selectedTools = ["list_apps", "list_work_items"];
		const stepUp = {
			...key,
			...tenantSelection,
			revision: "step-up",
			expectedActiveRevision: "install",
		};
		await stageMcpConsentPending(db, {
			...stepUp,
			approvedScopes: ["mcp:work.read"],
			selectedTools,
			expiresAt: "2999-01-01T00:00:00.000Z",
		});
		expect(await getMcpConsentVerificationState(db, stepUp)).toMatchObject({
			current: null,
			pending: {
				revision: "step-up",
				approvedScopes: ["mcp:apps.read", "mcp:work.read"],
			},
		});
		const promotion = {
			...stepUp,
			approvedScopes: ["mcp:apps.read", "mcp:work.read"],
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
			approvedScopes: ["mcp:apps.read"],
			selectedTools: null,
		});

		// A first-use candidate needs an absent key.
		const firstUse = {
			...promotion,
			revision: "first-use",
			expectedActiveRevision: null,
		};
		await stageMcpConsentPending(db, {
			...firstUse,
			expiresAt: "2999-01-01T00:00:00.000Z",
		});
		expect(await promoteMcpConsentPending(db, firstUse)).toBe(false);

		expect(
			await disableMcpConsentSelection(db, {
				...key,
				expectedRevision: "stale",
				revision: "off",
			}),
		).toBeNull();
		expect(
			(await listMcpConsentGrants(db, key))
				.map((grant) => grant.revision)
				.sort(),
		).toEqual(["install", "step-up"]);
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
