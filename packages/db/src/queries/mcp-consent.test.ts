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

function fixture(options: { grants?: boolean } = {}) {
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

describe("current MCP consent selection", () => {
	it("atomically replaces the old revision and authority set without crossing clients", async () => {
		const { db } = fixture();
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
		await replaceMcpConsentSelection(db, {
			...first,
			revision: "revision-3",
			status: "revoked",
			selectedTenantIds: [],
			approvedScopes: [],
		});
		expect(await getMcpConsentSelection(db, key)).toMatchObject({
			revision: "revision-3",
			status: "revoked",
			selectedTenantIds: [],
			approvedScopes: [],
		});
	});
});

it("isolates subject/resource pagination and current revision disable", async () => {
	const { db } = fixture();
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
			expectedRevision: "old",
			revision: "r2",
		}),
	).toBeNull();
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
	const { db } = fixture();
	await db.insert(organizations).values({
		id: "org",
		name: "One",
		slug: "one",
		descopeTenantId: "tenant-one",
	});
	await db.insert(apps).values({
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
	});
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
	await db.insert(apps).values({
		id: "duplicate",
		organizationId: "org",
		name: "Duplicate",
		slug: "duplicate",
		metadata: {
			mcpConfig: {
				descopeResourceId: "resource-one",
				expectedAudience: "https://configured.example/mcp",
			},
		},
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

describe("pending MCP consent activation on real D1 SQL", () => {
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
		approvedScopes: ["mcp:apps.read", "mcp:work.read"],
	};
	it("does not authorize or resurrect selection-only or idle grants", async () => {
		const { db } = fixture();
		await db.insert(mcpConsentSelections).values(active);
		expect(
			await getMcpConsentGrant(db, { ...key, revision: "old" }),
		).toBeNull();
		const staged = await stageMcpConsentPending(db, {
			...pending,
			approvedScopes: ["mcp:work.write"],
		});
		expect(staged.approvedScopes).toEqual(["mcp:work.write"]);
		expect(await promoteMcpConsentPending(db, staged)).toBe(true);
		expect(
			await getMcpConsentGrant(db, { ...key, revision: "old" }),
		).toBeNull();
		expect(
			await getMcpConsentGrant(db, { ...key, revision: staged.revision }),
		).toMatchObject({ approvedScopes: ["mcp:work.write"] });

		await db
			.update(mcpConsentGrants)
			.set({ createdAt: "2000-01-01T00:00:00.000Z" });
		expect(
			await getMcpConsentGrant(db, { ...key, revision: staged.revision }),
		).toBeNull();
		expect(
			await finalizeMcpConsentGrant(
				db,
				{ ...key, revision: staged.revision },
				true,
			),
		).toBeNull();
		const next = await stageMcpConsentPending(db, {
			...pending,
			revision: "next",
			expectedActiveRevision: staged.revision,
			approvedScopes: ["mcp:apps.read"],
		});
		expect(next.approvedScopes).toEqual(["mcp:apps.read"]);
		expect(await promoteMcpConsentPending(db, next)).toBe(true);
		expect(
			await getMcpConsentGrant(db, { ...key, revision: staged.revision }),
		).toBeNull();
	});

	it("counts only a person's live grants and unexpired staged consents as using an app", async () => {
		const { db } = fixture();
		const app = { descopeUserId: key.descopeUserId, appId: authority.appId };
		await db.insert(mcpConsentGrants).values([
			{ ...active, revision: "idle", createdAt: "2000-01-01T00:00:00.000Z" },
			{ ...active, descopeUserId: "someone-else", revision: "other" },
		]);
		await db
			.insert(mcpConsentPending)
			.values({ ...pending, expiresAt: "2000-01-01T00:00:00.000Z" });
		expect(await isMcpConsentAppInUse(db, app)).toBe(false);
		await stageMcpConsentPending(db, { ...pending, revision: "in-flight" });
		expect(await isMcpConsentAppInUse(db, app)).toBe(true);
		await db.delete(mcpConsentPending);
		await db
			.insert(mcpConsentGrants)
			.values({ ...active, clientId: "other-client", revision: "live" });
		expect(await isMcpConsentAppInUse(db, app)).toBe(true);
	});

	it("stops counting a promoted consent once its sign-in is revoked", async () => {
		const { db } = fixture();
		const app = { descopeUserId: key.descopeUserId, appId: authority.appId };
		const staged = await stageMcpConsentPending(db, {
			...pending,
			expectedActiveRevision: null,
		});
		expect(await promoteMcpConsentPending(db, staged)).toBe(true);
		expect(await getMcpConsentPending(db, staged)).toBeNull();
		await revokeMcpConsentGrant(db, staged);
		expect(await isMcpConsentAppInUse(db, app)).toBe(false);
	});

	it("adds a step-up permission while keeping the earlier installation signed in", async () => {
		const { db } = fixture();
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
		const union = ["mcp:apps.read", "mcp:work.read", "mcp:work.write"];
		expect(staged.approvedScopes).toEqual(union);
		expect(await promoteMcpConsentPending(db, staged)).toBe(true);
		expect(await getMcpConsentSelection(db, key)).toMatchObject({
			revision: staged.revision,
			approvedScopes: union,
		});
		expect(
			await getMcpConsentGrant(db, { ...key, revision: staged.revision }),
		).toMatchObject({ approvedScopes: union });
		expect(
			await getMcpConsentGrant(db, { ...key, revision: active.revision }),
		).toMatchObject({ approvedScopes: active.approvedScopes });
	});

	it("does not carry permissions to another organization or through revocation", async () => {
		const { db } = fixture();
		await replaceMcpConsentSelection(db, active);
		const other = await stageMcpConsentPending(db, {
			...pending,
			selectedTenantIds: ["other-tenant"],
			approvedScopes: ["mcp:work.write"],
		});
		expect(other.approvedScopes).toEqual(["mcp:work.write"]);
		await disableMcpConsentSelection(db, {
			...key,
			expectedRevision: active.revision,
			revision: "revoked",
		});
		const afterRevoke = await stageMcpConsentPending(db, {
			...pending,
			revision: "after-revoke",
			approvedScopes: ["mcp:work.write"],
		});
		expect(afterRevoke.approvedScopes).toEqual(["mcp:work.write"]);
		expect(await promoteMcpConsentPending(db, afterRevoke)).toBe(false);
	});

	it("keeps the active grant while pending and lets concurrent installs each activate", async () => {
		const { db } = fixture();
		await replaceMcpConsentSelection(db, active);
		await stageMcpConsentPending(db, pending);
		await stageMcpConsentPending(db, {
			...pending,
			revision: "second-install",
			selectedTenantIds: ["other-tenant"],
		});
		expect(await getMcpConsentSelection(db, key)).toMatchObject({
			revision: "old",
		});
		expect(
			await getMcpConsentPending(db, { ...key, revision: "candidate" }),
		).toMatchObject({ expectedActiveRevision: "old" });
		const results = await Promise.all([
			promoteMcpConsentPending(db, pending),
			promoteMcpConsentPending(db, {
				...pending,
				revision: "second-install",
				selectedTenantIds: ["other-tenant"],
			}),
		]);
		expect(results).toEqual([true, true]);
		expect(await getMcpConsentSelection(db, key)).toMatchObject({
			status: "active",
		});
		// Every install keeps exactly its own authority.
		expect(
			await getMcpConsentGrant(db, { ...key, revision: "old" }),
		).toMatchObject({ approvedScopes: active.approvedScopes });
		expect(
			await getMcpConsentGrant(db, { ...key, revision: "candidate" }),
		).toMatchObject({ selectedTenantIds: ["tenant"] });
		expect(
			await getMcpConsentGrant(db, { ...key, revision: "second-install" }),
		).toMatchObject({ selectedTenantIds: ["other-tenant"] });
		expect(
			(await listMcpConsentGrants(db, key)).map((grant) => grant.revision),
		).toHaveLength(3);
	});

	it("revoking or disabling the client removes every grant and fences stale candidates", async () => {
		for (const revoke of ["disable", "replace"] as const) {
			const { db } = fixture();
			await replaceMcpConsentSelection(db, active);
			for (const revision of ["one", "two"]) {
				await stageMcpConsentPending(db, { ...pending, revision });
				expect(
					await promoteMcpConsentPending(db, { ...pending, revision }),
				).toBe(true);
			}
			await stageMcpConsentPending(db, { ...pending, revision: "stale" });
			const latest = await getMcpConsentSelection(db, key);
			if (revoke === "disable")
				expect(
					await disableMcpConsentSelection(db, {
						...key,
						expectedRevision: latest!.revision,
						revision: "revoked",
					}),
				).toMatchObject({ status: "revoked" });
			else
				await replaceMcpConsentSelection(db, {
					...active,
					revision: "revoked",
					status: "revoked",
					selectedTenantIds: [],
					approvedScopes: [],
				});
			expect(await listMcpConsentGrants(db, key)).toEqual([]);
			for (const revision of ["old", "one", "two"])
				expect(await getMcpConsentGrant(db, { ...key, revision })).toBeNull();
			expect(
				await promoteMcpConsentPending(db, { ...pending, revision: "stale" }),
			).toBe(false);
		}
	});

	it("a disable fenced on a stale revision removes no grant", async () => {
		const { db } = fixture();
		await replaceMcpConsentSelection(db, active);
		await stageMcpConsentPending(db, pending);
		await promoteMcpConsentPending(db, pending);
		expect(
			await disableMcpConsentSelection(db, {
				...key,
				expectedRevision: "old",
				revision: "revoked",
			}),
		).toBeNull();
		expect(await listMcpConsentGrants(db, key)).toHaveLength(2);
	});

	it("keeps live grants beyond the warning threshold and expires only idle grants", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-10-01T00:00:00.000Z"));
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const { db } = fixture();
		await replaceMcpConsentSelection(db, active);
		let expected = "old";
		for (
			let index = 0;
			index < MAX_MCP_CONSENT_GRANTS_PER_CLIENT + 2;
			index++
		) {
			const revision = `r${String(index).padStart(2, "0")}`;
			await stageMcpConsentPending(db, {
				...pending,
				revision,
				expectedActiveRevision: expected,
			});
			expect(
				await promoteMcpConsentPending(db, {
					...pending,
					revision,
					expectedActiveRevision: expected,
				}),
			).toBe(true);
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
			.update(mcpConsentGrants)
			.set({ lastUsedAt: "2026-12-31T00:00:00.000Z" });
		vi.setSystemTime(new Date("2027-01-01T00:00:00.000Z"));
		await db.insert(mcpConsentGrants).values({
			...active,
			revision: "idle",
			createdAt: "2026-10-01T00:00:00.000Z",
		});
		const next = {
			...pending,
			revision: "next",
			expectedActiveRevision: expected,
		};
		await stageMcpConsentPending(db, next);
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

	it("migration keeps an existing active selection valid and the next install additive", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const { sqlite, db } = fixture({ grants: false });
		await db.insert(mcpConsentSelections).values([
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
		expect(
			await getMcpConsentGrant(db, { ...key, revision: "old" }),
		).toMatchObject({ revision: "old" });
		await stageMcpConsentPending(db, pending);
		expect(await promoteMcpConsentPending(db, pending)).toBe(true);
		expect(
			await getMcpConsentGrant(db, { ...key, revision: "old" }),
		).not.toBeNull();
		expect(
			await getMcpConsentGrant(db, { ...key, revision: "candidate" }),
		).not.toBeNull();
	});

	it("serializes activation against a concurrent revoke and blocks later replay", async () => {
		const { db } = fixture();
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
		const { db } = fixture();
		const first = { ...pending, expectedActiveRevision: null };
		await stageMcpConsentPending(db, first);
		expect(await promoteMcpConsentPending(db, first)).toBe(true);
		const other = { ...first, revision: "late" };
		await stageMcpConsentPending(db, other);
		expect(await promoteMcpConsentPending(db, other)).toBe(false);
	});
	it("revocation wins against a pending activation and replay cannot resurrect", async () => {
		const { db } = fixture();
		await replaceMcpConsentSelection(db, active);
		await stageMcpConsentPending(db, pending);
		await disableMcpConsentSelection(db, {
			...key,
			expectedRevision: "old",
			revision: "revoked",
		});
		expect(await promoteMcpConsentPending(db, pending)).toBe(false);
		expect(await getMcpConsentSelection(db, key)).toMatchObject({
			status: "revoked",
			revision: "revoked",
		});
	});
	it("a first-use candidate cannot overwrite a later revocation tombstone", async () => {
		const { db } = fixture();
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
		const { db } = fixture();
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
		const { db } = fixture();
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

it("reads live grant, membership and gateway state in two statements, including a due touch, and refuses a removed installation", async () => {
	const { sqlite, db } = fixture();
	const key = {
		descopeUserId: "person",
		mcpServerId: "resource",
		clientId: "agent",
		revision: "install",
	};
	await db.insert(organizations).values({
		id: "org",
		name: "Example",
		slug: "example",
		descopeTenantId: "tenant",
		metadata: { mcpInboundClientPolicy: { mode: "audit", entries: [] } },
	});
	await db.insert(organizationMembers).values({
		id: "member",
		organizationId: "org",
		descopeUserId: key.descopeUserId,
		email: "person@example.test",
		status: "active",
	});
	await db.insert(apps).values({
		id: "app",
		organizationId: "org",
		name: "Example",
		slug: "example-unified",
		metadata: {
			mcpConfig: {
				descopeResourceId: key.mcpServerId,
				authMode: "authenticated",
				codeMode: true,
				multiOrgConsent: true,
			},
		},
	});
	await replaceMcpConsentSelection(db, {
		...key,
		appId: "oauth-app",
		status: "active",
		selectedTenantIds: ["tenant"],
		approvedScopes: ["mcp:apps.read"],
	});
	const statements: string[] = [];
	const measured = createDbQueryClient(
		createD1Facade(sqlite, {
			maxBoundParams: 100,
			onPrepare: (query) => statements.push(query),
		}),
	);
	for (const touchDue of [true, false]) {
		statements.length = 0;
		const state = await getMcpConsentVerificationState(measured, {
			...key,
			selectedTenantIds: ["tenant"],
		});
		expect(state?.current).toMatchObject({
			revision: key.revision,
			approvedScopes: ["mcp:apps.read"],
		});
		expect(state?.pending).toBeNull();
		expect(state?.memberships).toEqual([
			{
				organizationId: "org",
				descopeTenantId: "tenant",
				status: "active",
				inboundClientPolicyJson: JSON.stringify({ mode: "audit", entries: [] }),
				gatewaySlug: "example-unified",
			},
		]);
		expect(state?.resourceOwner).toEqual({
			resourceUrl: "https://example-unified.mcp.tedix.dev/mcp",
			resourceUrlOwners: 1,
		});
		expect(state?.touchDue).toBe(touchDue);
		expect(
			await finalizeMcpConsentGrant(measured, key, state!.touchDue),
		).toMatchObject({ revision: key.revision });
		expect(statements).toHaveLength(2);
		// The grant check must resolve the resource and its audience owners
		// through the apps expression indexes, not scan every app row.
		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${statements[0]}`)
			.all() as { detail: string }[];
		const planText = plan.map((row) => row.detail).join("\n");
		expect(planText).toContain("idx_app_mcp_descope_resource");
		expect(planText).toContain("idx_app_mcp_audience");
		expect(planText).not.toMatch(/SCAN (apps|audience_owner|owner_org)/);
	}
	await revokeMcpConsentGrant(db, key);
	statements.length = 0;
	expect(
		(
			await getMcpConsentVerificationState(measured, {
				...key,
				selectedTenantIds: ["tenant"],
			})
		)?.current,
	).toBeNull();
	expect(await finalizeMcpConsentGrant(measured, key, false)).toBeNull();
	expect(statements).toHaveLength(2);
});

it("loads memberships for the explicit target only, whatever the selection size", async () => {
	const { sqlite, db } = fixture();
	const key = {
		descopeUserId: "person",
		mcpServerId: "resource",
		clientId: "agent",
		revision: "install",
	};
	const tenants = Array.from({ length: 10 }, (_, i) => `tenant-${i}`);
	for (const [i, tenant] of tenants.entries()) {
		await db.insert(organizations).values({
			id: `org-${i}`,
			name: `Example ${i}`,
			slug: `example-${i}`,
			descopeTenantId: tenant,
		});
		await db.insert(organizationMembers).values({
			id: `member-${i}`,
			organizationId: `org-${i}`,
			descopeUserId: key.descopeUserId,
			email: "person@example.test",
			status: "active",
		});
		await db.insert(apps).values({
			id: `app-${i}`,
			organizationId: `org-${i}`,
			name: `Example ${i}`,
			slug: `example-${i}-unified`,
			metadata: {
				mcpConfig: {
					descopeResourceId: i === 0 ? key.mcpServerId : `other-${i}`,
					authMode: "authenticated",
					codeMode: true,
					multiOrgConsent: true,
				},
			},
		});
	}
	await db.insert(apps).values([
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
	for (const selectedTenantIds of [tenants.slice(0, 1), tenants]) {
		const base = { ...key, selectedTenantIds };
		expect(
			(await getMcpConsentVerificationState(db, base))?.memberships,
		).toHaveLength(selectedTenantIds.length);
		for (const targetOrganization of [
			"tenant-0",
			"org-0",
			"example-0",
			"example-0-unified",
		]) {
			const state = await getMcpConsentVerificationState(db, {
				...base,
				targetOrganization,
			});
			expect(state?.memberships.map((m) => m.organizationId)).toEqual([
				"org-0",
			]);
			expect(state?.gateways.get("org-0")?.slug).toBe("example-0-unified");
		}
	}
	const statements: string[] = [];
	await getMcpConsentVerificationState(
		createDbQueryClient(
			createD1Facade(sqlite, {
				maxBoundParams: 100,
				onPrepare: (query) => statements.push(query),
			}),
		),
		{ ...key, selectedTenantIds: tenants, targetOrganization: "example-0" },
	);
	expect(statements).toHaveLength(1);
	const plan = (
		sqlite.prepare(`EXPLAIN QUERY PLAN ${statements[0]}`).all() as {
			detail: string;
		}[]
	)
		.map((row) => row.detail)
		.join("\n");
	expect(plan).not.toMatch(/SCAN (apps|target_gateway)/);
	// A target outside the selection loads nothing; the caller decides.
	expect(
		(
			await getMcpConsentVerificationState(db, {
				...key,
				selectedTenantIds: tenants.slice(0, 1),
				targetOrganization: "org-5",
			})
		)?.memberships,
	).toEqual([]);
});
