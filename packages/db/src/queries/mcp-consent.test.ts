import { createMigratedPostgres } from "../test/test-postgres";
import { coreTable } from "../core-store/client";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { appCatalog } from "../schema/catalog";
import { apps } from "../schema/apps";
import { organizationMembers } from "../schema/organization-members";
import { organizations } from "../schema/organizations";
import {
	mcpConsentGrants,
	mcpConsentSelections,
	mcpConsentPending,
} from "../schema/mcp-consent";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	MAX_MCP_CONSENT_GRANTS_PER_CLIENT,
	getMcpConsentGrant,
	finalizeMcpConsentGrant,
	revokeMcpConsentGrant,
	listMcpConsentGrants,
	isMcpConsentAppInUse,
} from "./mcp-consent/grants";
import {
	disableMcpConsentSelection,
	listMcpConsentSelections,
	getMcpConsentSelection,
	replaceMcpConsentSelection,
} from "./mcp-consent/selections";
import {
	getMcpConsentResource,
	getMcpConsentVerificationState,
} from "./mcp-consent/verification";
import {
	getMcpConsentPending,
	promoteMcpConsentPending,
	stageMcpConsentPending,
} from "./mcp-consent-pending";

const GRANTS_MIGRATION = readFileSync(
	new URL(
		"../../drizzle/20261009141430_mcp_consent_grants/migration.sql",
		import.meta.url,
	),
	"utf8",
).replaceAll("--> statement-breakpoint", "");

function d1Fixture(options: { grants?: boolean } = {}) {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(schemaDdl(mcpConsentSelections));
	if (options.grants !== false) sqlite.exec(schemaDdl(mcpConsentGrants));
	sqlite.exec(schemaDdl(mcpConsentPending));
	sqlite.exec(schemaDdl(organizations));
	sqlite.exec(schemaDdl(organizationMembers));
	sqlite.exec(schemaDdl(appCatalog));
	sqlite.exec(schemaDdl({ expressionIndexes: true }, apps));
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)) };
}

async function fixture() {
	const result = await createMigratedPostgres();
	onTestFinished(result.close);
	return result;
}

function freezeDate(value: string) {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(value));
	onTestFinished(() => {
		vi.useRealTimers();
	});
}

describe("current MCP consent selection", () => {
	it("atomically replaces the old revision and authority set without crossing clients", async () => {
		const { db } = await fixture();
		const key = {
			descopeUserId: "user-1",
			mcpServerId: "connect-resource",
			clientId: "client-1",
		};
		const first = {
			...key,
			appId: "app-1",
			revision: "revision-1",
			status: "active" as const,
			selectedTenantIds: ["org_tedix", "org_sample"],
			approvedScopes: ["mcp:apps.read", "mcp:work.read"],
		};
		await replaceMcpConsentSelection(db, first);
		await replaceMcpConsentSelection(db, {
			...first,
			clientId: "client-2",
			revision: "other-client",
		});
		await replaceMcpConsentSelection(db, {
			...first,
			revision: "revision-2",
			selectedTenantIds: ["org_tedix"],
			approvedScopes: ["mcp:apps.read"],
		});
		expect(await getMcpConsentSelection(db, key)).toMatchObject({
			revision: "revision-2",
			selectedTenantIds: ["org_tedix"],
			approvedScopes: ["mcp:apps.read"],
		});
		expect(
			await getMcpConsentSelection(db, { ...key, clientId: "client-2" }),
		).toMatchObject({ revision: "other-client" });
		expect(await listMcpConsentGrants(db, key)).toMatchObject([
			{ revision: "revision-2", approvedScopes: ["mcp:apps.read"] },
		]);
	});
});

it("isolates subject/resource pagination and current revision disable", async () => {
	const { db } = await fixture();
	const key = {
		descopeUserId: "owner",
		mcpServerId: "connect",
		clientId: "one",
	};
	const row = {
		...key,
		appId: "app",
		revision: "r1",
		status: "active" as const,
		selectedTenantIds: ["tenant"],
		approvedScopes: ["mcp:work.read"],
	};
	for (const other of [
		row,
		{ ...row, clientId: "two" },
		{ ...row, descopeUserId: "other" },
		{ ...row, mcpServerId: "other" },
	])
		await replaceMcpConsentSelection(db, other);
	expect(
		(await listMcpConsentSelections(db, { ...key, limit: 1, offset: 0 })).map(
			(item) => item.clientId,
		),
	).toEqual(["one"]);
	expect(
		(await listMcpConsentSelections(db, { ...key, limit: 1, offset: 1 })).map(
			(item) => item.clientId,
		),
	).toEqual(["two"]);
	expect(
		await disableMcpConsentSelection(db, {
			...key,
			descopeUserId: "stranger",
			expectedRevision: "r1",
			revision: "r2",
		}),
	).toBeNull();
	expect(
		await disableMcpConsentSelection(db, {
			...key,
			expectedRevision: "r1",
			revision: "r2",
		}),
	).toMatchObject({
		revision: "r2",
		status: "revoked",
		selectedTenantIds: [],
		approvedScopes: [],
	});
	expect(
		await getMcpConsentSelection(db, { ...key, clientId: "two" }),
	).toMatchObject({ status: "active", revision: "r1" });
});

it("resolves exact configured audience and owning tenant, rejecting unknown and duplicate resources", async () => {
	const { db } = await fixture();
	await db.insert(coreTable(db, organizations)).values({
		id: "org",
		name: "One",
		slug: "one",
		descopeTenantId: "tenant-one",
	});
	const app = {
		id: "app",
		organizationId: "org",
		name: "One app",
		slug: "one",
		metadata: {
			mcpConfig: {
				descopeResourceId: "resource-one",
				expectedAudience: "https://configured.example/mcp",
			},
		},
	};
	await db.insert(coreTable(db, apps)).values(app);
	expect(
		await getMcpConsentResource(db, {
			resourceUrl: "https://configured.example/mcp",
		}),
	).toMatchObject({
		appId: "app",
		organizationId: "org",
		descopeTenantId: "tenant-one",
	});
	expect(
		await getMcpConsentResource(db, {
			resourceUrl: "https://one.mcp.tedix.dev/mcp",
		}),
	).toBeNull();
	expect(
		await getMcpConsentResource(db, { mcpServerId: "unknown" }),
	).toBeNull();
	await db.insert(coreTable(db, apps)).values({
		...app,
		id: "duplicate",
		name: "Duplicate",
		slug: "duplicate",
	});
	expect(
		await getMcpConsentResource(db, {
			resourceUrl: "https://configured.example/mcp",
		}),
	).toBeNull();
	expect(
		await getMcpConsentResource(db, { mcpServerId: "resource-one" }),
	).toBeNull();
});

describe("pending MCP consent activation on migrated Postgres", () => {
	const key = {
		descopeUserId: "owner",
		mcpServerId: "resource",
		clientId: "client",
	};
	const authority = {
		...key,
		appId: "app",
		selectedTenantIds: ["tenant"],
		approvedScopes: ["mcp:apps.read", "mcp:work.read"],
	};
	const pending = {
		...authority,
		revision: "candidate",
		expectedActiveRevision: "old",
		expiresAt: "2999-01-01T00:00:00.000Z",
	};
	const active = {
		...authority,
		revision: "old",
		status: "active" as const,
	};
	it("does not authorize or resurrect selection-only or idle grants", async () => {
		const { db } = await fixture();
		await db.insert(coreTable(db, mcpConsentSelections)).values(active);
		expect(await getMcpConsentGrant(db, active)).toBeNull();
		const staged = await stageMcpConsentPending(db, {
			...pending,
			approvedScopes: ["mcp:work.write"],
		});
		expect(await promoteMcpConsentPending(db, staged)).toBe(true);
		expect(await getMcpConsentGrant(db, staged)).toMatchObject({
			approvedScopes: ["mcp:work.write"],
		});

		await db
			.update(coreTable(db, mcpConsentGrants))
			.set({ createdAt: "2000-01-01T00:00:00.000Z" });
		expect(await getMcpConsentGrant(db, staged)).toBeNull();
		expect(await finalizeMcpConsentGrant(db, staged, true)).toBeNull();
		const next = await stageMcpConsentPending(db, {
			...pending,
			revision: "next",
			expectedActiveRevision: staged.revision,
			approvedScopes: ["mcp:apps.read"],
		});
		expect(await promoteMcpConsentPending(db, next)).toBe(true);
		expect(await getMcpConsentGrant(db, next)).toMatchObject({
			approvedScopes: ["mcp:apps.read"],
		});
	});

	it("counts a person's staged and live installs as using an app until revoked", async () => {
		const { db } = await fixture();
		const app = { descopeUserId: key.descopeUserId, appId: authority.appId };
		await db.insert(coreTable(db, mcpConsentGrants)).values([
			{ ...active, revision: "idle", createdAt: "2000-01-01T00:00:00.000Z" },
			{ ...active, descopeUserId: "someone-else", revision: "other" },
		]);
		await db
			.insert(coreTable(db, mcpConsentPending))
			.values({ ...pending, expiresAt: "2000-01-01T00:00:00.000Z" });
		expect(await isMcpConsentAppInUse(db, app)).toBe(false);
		const staged = await stageMcpConsentPending(db, {
			...pending,
			clientId: "other-client",
			expectedActiveRevision: null,
		});
		expect(await isMcpConsentAppInUse(db, app)).toBe(true);
		expect(await promoteMcpConsentPending(db, staged)).toBe(true);
		expect(await getMcpConsentPending(db, staged)).toBeNull();
		expect(await isMcpConsentAppInUse(db, app)).toBe(true);
		await revokeMcpConsentGrant(db, staged);
		expect(await isMcpConsentAppInUse(db, app)).toBe(false);
	});

	it("adds step-up permissions only within the same tenant and leaves earlier grants intact", async () => {
		const { db } = await fixture();
		await replaceMcpConsentSelection(db, active);
		const secondInstall = await stageMcpConsentPending(db, {
			...pending,
			revision: "second-install",
			selectedTenantIds: ["other-tenant"],
			approvedScopes: ["mcp:apps.write"],
		});
		expect(await promoteMcpConsentPending(db, secondInstall)).toBe(true);
		const staged = await stageMcpConsentPending(db, {
			...pending,
			expectedActiveRevision: secondInstall.revision,
			approvedScopes: ["mcp:work.write"],
		});
		expect(await promoteMcpConsentPending(db, staged)).toBe(true);
		expect(await getMcpConsentGrant(db, staged)).toMatchObject({
			approvedScopes: ["mcp:apps.read", "mcp:work.read", "mcp:work.write"],
		});
		expect(await getMcpConsentGrant(db, active)).toMatchObject({
			approvedScopes: active.approvedScopes,
		});
		expect(await getMcpConsentGrant(db, secondInstall)).toMatchObject({
			approvedScopes: ["mcp:apps.write"],
		});
	});

	it("keeps the active grant while pending and lets concurrent installs each activate", async () => {
		const { db } = await fixture();
		await replaceMcpConsentSelection(db, active);
		const first = await stageMcpConsentPending(db, pending);
		const second = await stageMcpConsentPending(db, {
			...pending,
			revision: "second-install",
			selectedTenantIds: ["other-tenant"],
		});
		expect(await getMcpConsentSelection(db, key)).toMatchObject({
			revision: "old",
		});
		const results = await Promise.all([
			promoteMcpConsentPending(db, first),
			promoteMcpConsentPending(db, second),
		]);
		expect(results).toEqual([true, true]);
		const grants = await listMcpConsentGrants(db, key);
		expect(
			Object.fromEntries(
				grants.map((grant) => [grant.revision, grant.selectedTenantIds]),
			),
		).toEqual({
			old: ["tenant"],
			candidate: ["tenant"],
			"second-install": ["other-tenant"],
		});
	});

	it.each(["disable", "replace"])(
		"%s removes all client grants and fences stale candidates",
		async (revoke) => {
			const { db } = await fixture();
			await replaceMcpConsentSelection(db, active);
			const staged = await stageMcpConsentPending(db, pending);
			expect(await promoteMcpConsentPending(db, staged)).toBe(true);
			const stale = await stageMcpConsentPending(db, {
				...pending,
				revision: "stale",
			});
			if (revoke === "disable") {
				expect(
					await disableMcpConsentSelection(db, {
						...key,
						expectedRevision: active.revision,
						revision: "revoked",
					}),
				).toBeNull();
				expect(await listMcpConsentGrants(db, key)).toHaveLength(2);
				await disableMcpConsentSelection(db, {
					...key,
					expectedRevision: staged.revision,
					revision: "revoked",
				});
			} else {
				await replaceMcpConsentSelection(db, {
					...active,
					revision: "revoked",
					status: "revoked",
					selectedTenantIds: [],
					approvedScopes: [],
				});
			}
			expect(await promoteMcpConsentPending(db, stale)).toBe(false);
			expect(await listMcpConsentGrants(db, key)).toEqual([]);
			expect(await getMcpConsentSelection(db, key)).toMatchObject({
				revision: "revoked",
				status: "revoked",
			});
			const reconnect = await stageMcpConsentPending(db, {
				...pending,
				revision: "reconnect",
				expectedActiveRevision: "revoked",
				approvedScopes: ["mcp:apps.write"],
			});
			expect(reconnect.approvedScopes).toEqual(["mcp:apps.write"]);
		},
	);

	it("keeps live grants beyond the warning threshold and expires only idle grants", async () => {
		freezeDate("2026-10-01T00:00:00.000Z");
		const { db } = await fixture();
		await replaceMcpConsentSelection(db, active);
		let expected = "old";
		for (
			let index = 0;
			index < MAX_MCP_CONSENT_GRANTS_PER_CLIENT + 2;
			index++
		) {
			const revision = `r${String(index).padStart(2, "0")}`;
			const staged = await stageMcpConsentPending(db, {
				...pending,
				revision,
				expectedActiveRevision: expected,
			});
			expect(await promoteMcpConsentPending(db, staged)).toBe(true);
			expected = revision;
			// Distinct creation timestamps order the grants deterministically.
			vi.setSystemTime(Date.now() + 1);
		}
		const grants = await listMcpConsentGrants(db, key);
		expect(grants).toHaveLength(MAX_MCP_CONSENT_GRANTS_PER_CLIENT + 3);
		expect(grants[0]!.revision).toBe(
			`r${MAX_MCP_CONSENT_GRANTS_PER_CLIENT + 1}`,
		);
		expect(
			await getMcpConsentGrant(db, { ...key, revision: "old" }),
		).not.toBeNull();
		await db
			.update(coreTable(db, mcpConsentGrants))
			.set({ lastUsedAt: "2026-12-31T00:00:00.000Z" });
		vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
		await db.insert(coreTable(db, mcpConsentGrants)).values({
			...active,
			revision: "idle",
			createdAt: "2026-10-01T00:00:00.000Z",
		});
		const next = await stageMcpConsentPending(db, {
			...pending,
			revision: "next",
			expectedActiveRevision: expected,
		});
		expect(await promoteMcpConsentPending(db, next)).toBe(true);
		expect(await listMcpConsentGrants(db, key)).toHaveLength(
			MAX_MCP_CONSENT_GRANTS_PER_CLIENT + 4,
		);
		expect(
			await getMcpConsentGrant(db, { ...key, revision: "r00" }),
		).not.toBeNull();
		expect(
			await getMcpConsentGrant(db, { ...key, revision: "idle" }),
		).toBeNull();
	});

	it("D1 migration keeps an existing active selection valid and the next install additive", async () => {
		freezeDate("2026-10-02T00:00:00.000Z");
		const { sqlite, db } = d1Fixture({ grants: false });
		await db.insert(coreTable(db, mcpConsentSelections)).values([
			{ ...active, updatedAt: "2026-10-01T00:00:00.000Z" },
			{
				...active,
				clientId: "revoked-client",
				revision: "gone",
				status: "revoked",
			},
		]);
		sqlite.exec(GRANTS_MIGRATION);
		// The other fixture tables already have these current columns.
		for (const migration of [
			"20261126002804_mcp-consent-sign-in-labels",
			"20261201100034_mcp-consent-selected-tools",
		]) {
			const statements = readFileSync(
				new URL(`../../drizzle/${migration}/migration.sql`, import.meta.url),
				"utf8",
			);
			sqlite.exec(
				statements
					.split("--> statement-breakpoint")
					.filter((statement) => statement.includes("`mcp_consent_grants`"))
					.join("\n"),
			);
		}
		expect(await listMcpConsentGrants(db, key)).toMatchObject([
			{
				revision: "old",
				appId: "app",
				selectedTenantIds: ["tenant"],
				approvedScopes: active.approvedScopes,
				createdAt: "2026-10-01T00:00:00.000Z",
			},
		]);
		expect(
			await listMcpConsentGrants(db, { ...key, clientId: "revoked-client" }),
		).toEqual([]);
		await stageMcpConsentPending(db, pending);
		expect(await promoteMcpConsentPending(db, pending)).toBe(true);
		expect(await getMcpConsentGrant(db, active)).not.toBeNull();
		expect(await getMcpConsentGrant(db, pending)).not.toBeNull();
	});

	it("serializes activation against a concurrent revoke and blocks later replay", async () => {
		const { db } = await fixture();
		await replaceMcpConsentSelection(db, active);
		await stageMcpConsentPending(db, pending);
		const [promoted, revoked] = await Promise.all([
			promoteMcpConsentPending(db, pending),
			disableMcpConsentSelection(db, {
				...key,
				expectedRevision: "old",
				revision: "revoked",
			}),
		]);
		expect(Number(promoted) + Number(Boolean(revoked))).toBe(1);
		const current = await getMcpConsentSelection(db, key);
		if (current?.status === "active") {
			await disableMcpConsentSelection(db, {
				...key,
				expectedRevision: current.revision,
				revision: "revoked-after-activation",
			});
		}
		expect(await promoteMcpConsentPending(db, pending)).toBe(false);
		expect(await getMcpConsentSelection(db, key)).toMatchObject({
			status: "revoked",
		});
	});

	it("allows first-use activation only while the exact active key is absent", async () => {
		const { db } = await fixture();
		const first = { ...pending, expectedActiveRevision: null };
		await stageMcpConsentPending(db, first);
		expect(await promoteMcpConsentPending(db, first)).toBe(true);
		const other = { ...first, revision: "late" };
		await stageMcpConsentPending(db, other);
		expect(await promoteMcpConsentPending(db, other)).toBe(false);
	});
	it("a first-use candidate cannot overwrite a later revocation tombstone", async () => {
		const { db } = await fixture();
		const first = { ...pending, expectedActiveRevision: null };
		await stageMcpConsentPending(db, first);
		await replaceMcpConsentSelection(db, {
			...active,
			revision: "revoked",
			status: "revoked",
			approvedScopes: [],
			selectedTenantIds: [],
		});
		expect(await promoteMcpConsentPending(db, first)).toBe(false);
	});
	it.each([
		{ descopeUserId: "other" },
		{ mcpServerId: "other" },
		{ clientId: "other" },
		{ appId: "other" },
		{ revision: "other" },
		{ expectedActiveRevision: "other" },
		{ approvedScopes: ["mcp:apps.write"] },
		{ selectedTenantIds: ["other"] },
	])("atomically rejects changed identity or authority %#", async (change) => {
		const { db } = await fixture();
		await replaceMcpConsentSelection(db, active);
		await stageMcpConsentPending(db, pending);
		expect(await promoteMcpConsentPending(db, { ...pending, ...change })).toBe(
			false,
		);
		expect(await getMcpConsentSelection(db, key)).toMatchObject({
			revision: "old",
		});
	});
	it("checks expiration inside the promotion statement", async () => {
		const { db } = await fixture();
		await replaceMcpConsentSelection(db, active);
		await stageMcpConsentPending(db, {
			...pending,
			expiresAt: "2000-01-01T00:00:00.000Z",
		});
		expect(await promoteMcpConsentPending(db, pending)).toBe(false);
		expect(await getMcpConsentSelection(db, key)).toMatchObject({
			revision: "old",
		});
	});
});

const verificationKey = {
	descopeUserId: "person",
	mcpServerId: "resource",
	clientId: "agent",
	revision: "install",
};

async function seedGateway(
	db: ReturnType<typeof createDbQueryClient>,
	index: number,
) {
	const organizationId = `org-${index}`;
	const slug = `example-${index}`;
	await db.insert(coreTable(db, organizations)).values({
		id: organizationId,
		name: "Example",
		slug,
		descopeTenantId: `tenant-${index}`,
		metadata: { mcpInboundClientPolicy: { mode: "audit", entries: [] } },
	});
	await db.insert(coreTable(db, organizationMembers)).values({
		id: `member-${index}`,
		organizationId,
		descopeUserId: verificationKey.descopeUserId,
		email: "person@example.test",
		status: "active",
	});
	await db.insert(coreTable(db, apps)).values({
		id: `app-${index}`,
		organizationId,
		name: "Example",
		slug: `${slug}-unified`,
		metadata: {
			mcpConfig: {
				descopeResourceId:
					index === 0 ? verificationKey.mcpServerId : `other-${index}`,
				authMode: "authenticated",
				codeMode: true,
				multiOrgConsent: true,
			},
		},
	});
}

function measureQueries(sqlite: DatabaseSync) {
	const statements: string[] = [];
	const measured = createDbQueryClient(
		createD1Facade(sqlite, {
			maxBoundParams: 100,
			onPrepare: (query) => statements.push(query),
		}),
	);
	return { measured, statements };
}

function queryPlan(sqlite: DatabaseSync, statement: string) {
	const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${statement}`).all() as {
		detail: string;
	}[];
	return rows.map((row) => row.detail).join("\n");
}

it("verifies a live sign-in in two D1 statements and rejects it after revocation", async () => {
	const { sqlite, db } = d1Fixture();
	await seedGateway(db, 0);
	const input = { ...verificationKey, selectedTenantIds: ["tenant-0"] };
	await replaceMcpConsentSelection(db, {
		...input,
		appId: "oauth-app",
		status: "active",
		approvedScopes: ["mcp:apps.read"],
	});
	const { measured, statements } = measureQueries(sqlite);
	const state = await getMcpConsentVerificationState(measured, input);
	expect(state).toMatchObject({
		current: { revision: "install", approvedScopes: ["mcp:apps.read"] },
		pending: null,
		memberships: [
			{
				organizationId: "org-0",
				descopeTenantId: "tenant-0",
				status: "active",
				inboundClientPolicyJson: JSON.stringify({ mode: "audit", entries: [] }),
				gatewaySlug: "example-0-unified",
			},
		],
		resourceOwner: {
			resourceUrl: "https://example-0-unified.mcp.tedix.dev/mcp",
			resourceUrlOwners: 1,
		},
		touchDue: true,
	});
	expect(await finalizeMcpConsentGrant(measured, input, true)).toMatchObject({
		revision: "install",
	});
	expect(statements).toHaveLength(2);
	const plan = queryPlan(sqlite, statements[0]!);
	expect(plan).toContain("idx_app_mcp_descope_resource");
	expect(plan).toContain("idx_app_mcp_audience");
	expect(plan).not.toMatch(/SCAN (apps|audience_owner|owner_org)/);

	statements.length = 0;
	expect(await getMcpConsentVerificationState(measured, input)).toMatchObject({
		touchDue: false,
	});
	expect(await finalizeMcpConsentGrant(measured, input, false)).not.toBeNull();
	expect(statements).toHaveLength(2);

	await revokeMcpConsentGrant(db, input);
	expect(await getMcpConsentVerificationState(db, input)).toMatchObject({
		current: null,
	});
	expect(await finalizeMcpConsentGrant(db, input, false)).toBeNull();
});

it("loads only the selected organization matched by an explicit target", async () => {
	const { sqlite, db } = d1Fixture();
	for (const index of [0, 1, 2]) await seedGateway(db, index);
	await db.insert(coreTable(db, apps)).values([
		{
			id: "unrelated-app",
			organizationId: "org-1",
			name: "Unrelated app",
			slug: "example-0",
		},
		{
			id: "non-default-gateway",
			organizationId: "org-2",
			name: "Non-default gateway",
			slug: "example-0",
			metadata: {
				mcpConfig: {
					authMode: "authenticated",
					codeMode: true,
					aggregateApps: [{ slug: "some-app" }],
				},
			},
		},
	]);
	const { measured, statements } = measureQueries(sqlite);
	for (const targetOrganization of [
		"tenant-0",
		"org-0",
		"example-0-unified",
		"example-0",
	]) {
		statements.length = 0;
		const state = await getMcpConsentVerificationState(measured, {
			...verificationKey,
			selectedTenantIds: ["tenant-0", "tenant-1", "tenant-2"],
			targetOrganization,
		});
		expect(state?.memberships.map((member) => member.organizationId)).toEqual([
			"org-0",
		]);
		expect(state?.gateways.get("org-0")?.slug).toBe("example-0-unified");
		expect(statements).toHaveLength(1);
	}
	expect(queryPlan(sqlite, statements[0]!)).not.toMatch(
		/SCAN (apps|target_gateway)/,
	);
	expect(
		await getMcpConsentVerificationState(db, {
			...verificationKey,
			selectedTenantIds: ["tenant-0"],
			targetOrganization: "org-2",
		}),
	).toMatchObject({ memberships: [] });
});
