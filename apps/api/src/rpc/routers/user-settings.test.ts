/**
 * Per-user OS settings router: preference persistence under optimistic
 * concurrency, and the read-only operational context projection.
 *
 * Exercised against a real D1 facade so every write assertion can read the ROW
 * back, not just the wire. That distinction is load-bearing here: the contract
 * output schema strips unknown keys, so a wire-only assertion cannot see what a
 * handler actually persisted.
 */

import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { DEFAULT_OS_USER_PREFERENCES } from "@tedix/api-contract/schemas/user-settings";
import type { OsUserPreferences } from "@tedix/api-contract/schemas/user-settings";
import { organizationPurposeCharters } from "@tedix/db/schema/organization-purpose";
import { organizations } from "@tedix/db/schema/organizations";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { userConfigs } from "@tedix/db/schema/user-configs";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { bindTestContexts } from "../test-context";
import { userSettingsContractRouter } from "./user-settings";

const ORG_1 = "00000000-0000-4000-8000-000000000001";
const ORG_2 = "00000000-0000-4000-8000-000000000002";
const CHARTER_1 = "00000000-0000-4000-8000-0000000000c1";

function createEnv(): { env: CloudflareEnv; sqlite: DatabaseSync } {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		schemaDdl(
			userConfigs,
			organizations,
			organizationMembers,
			organizationPurposeCharters,
		),
	);
	const insertOrg = sqlite.prepare(
		`INSERT INTO organizations (id, name, slug, type, descope_tenant_id) VALUES (?,?,?,?,?)`,
	);
	insertOrg.run(ORG_1, "First Org", "first-org", "organization", "org_first");
	insertOrg.run(
		ORG_2,
		"Second Org",
		"second-org",
		"personal",
		"personal_second",
	);
	return {
		sqlite,
		env: {
			ENVIRONMENT: "test",
			DB: createD1Facade(sqlite),
		} as unknown as CloudflareEnv,
	};
}

function seedActiveCharter(sqlite: DatabaseSync, orgId: string): void {
	sqlite
		.prepare(
			`INSERT INTO organization_purpose_charters
			 (id, org_id, version, status, purpose, principles, strategic_theses,
			  non_goals, evidence_refs, review_cadence_days, revision_reason,
			  created_at, activated_at)
			 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		)
		.run(
			CHARTER_1,
			orgId,
			2,
			"active",
			"Serve Mexican auto-repair shops end to end.",
			"[]",
			"[]",
			"[]",
			"[]",
			30,
			"initial",
			"2026-08-01T00:00:00.000Z",
			"2026-08-01T00:00:00.000Z",
		);
}

const { userContext, apiKeyContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/userSettings",
	user: {
		permissions: ["settings:manage"],
		sub: "descope-user-1",
		userId: "tedix-user-1",
	},
});

function client(context: BaseContext) {
	return createRouterClient(userSettingsContractRouter, { context });
}

function storedRows(
	sqlite: DatabaseSync,
	userId = "tedix-user-1",
): { key: string; value: string; revision: number }[] {
	return sqlite
		.prepare(
			`SELECT key, value, revision FROM user_configs
			 WHERE user_id = ? AND namespace = 'os.preferences' ORDER BY key`,
		)
		.all(userId) as unknown as {
		key: string;
		value: string;
		revision: number;
	}[];
}

const CUSTOM: OsUserPreferences = {
	theme: "dark",
	density: "compact",
	locale: "es-MX",
	timezone: "America/Mexico_City",
	accessibility: { motion: "reduced", contrast: "high" },
	notifications: { approvals: true, runFailures: false, budgetAlerts: true },
	conversationModelRef: "azure-openai/gpt-5.6-terra",
};

describe("preferences", () => {
	let env: CloudflareEnv;
	let sqlite: DatabaseSync;
	beforeEach(() => {
		({ env, sqlite } = createEnv());
		for (const organizationId of [ORG_1, ORG_2]) {
			for (const userId of ["tedix-user-1", "pine", "birch"]) {
				sqlite
					.prepare(
						"INSERT INTO organization_members (id, organization_id, descope_user_id, user_id, email, kind, status) VALUES (?, ?, ?, ?, ?, 'human', 'active')",
					)
					.run(
						crypto.randomUUID(),
						organizationId,
						`subject-${userId}`,
						userId,
						`${userId}@example.test`,
					);
			}
		}
	});

	const as = (organizationId: string, userId = "tedix-user-1") =>
		client(
			userContext({ env, organizationId, userId, sub: `subject-${userId}` }),
		);

	it("reloads and resets autonomy only for the opted-in member and organization", async () => {
		const owner = as(ORG_1, "pine");
		const initial = await owner.getPreferences({});
		const preferences: OsUserPreferences = {
			...initial.preferences,
			autonomy: {
				routineChat: true,
				backgroundWork: true,
				privateLearning: true,
			},
		};
		const update = {
			preferences,
			expectedScope: initial.scope,
			expectedRevision: 0,
		};
		await owner.updatePreferences(update);
		for (const other of [
			as(ORG_2, "pine"),
			as(ORG_1, "birch"),
			as(ORG_2, "birch"),
		]) {
			await expect(other.updatePreferences(update)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			expect(await other.getPreferences({})).toMatchObject({
				preferences: DEFAULT_OS_USER_PREFERENCES,
				revision: 0,
			});
		}
		expect(storedRows(sqlite, "birch")).toHaveLength(0);
		expect(storedRows(sqlite, "pine").map((row) => row.key)).toEqual([ORG_1]);
		const reload = await as(ORG_1, "pine").getPreferences({});
		expect(reload.preferences).toEqual(preferences);
		await owner.updatePreferences({
			expectedScope: reload.scope,
			expectedRevision: reload.revision,
			preferences: initial.preferences,
		});
		expect((await as(ORG_1, "pine").getPreferences({})).preferences).toEqual(
			initial.preferences,
		);
		await expect(
			as(ORG_1, "non-member").updatePreferences(update),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("persists the exact preference object and reads it back as `stored`", async () => {
		const c = as(ORG_1);
		await expect(
			c.updatePreferences({ preferences: CUSTOM, expectedRevision: 0 }),
		).resolves.toMatchObject({ source: "stored", revision: 1 });

		const rows = storedRows(sqlite);
		expect(rows).toHaveLength(1);
		// The ROW, not the wire: the response schema would strip a stray key,
		// so only the persisted JSON proves what was written.
		expect(JSON.parse(rows[0]?.value ?? "null")).toEqual(CUSTOM);
		expect(rows[0]?.key).toBe(ORG_1);

		await expect(c.getPreferences({})).resolves.toMatchObject({
			preferences: CUSTOM,
			source: "stored",
			revision: 1,
		});
	});

	it("keeps preferences private to the person and organization", async () => {
		// The row key is the credential-resolved organization, never input, so
		// the same human in two tenants cannot read or clobber across them.
		const preferences: OsUserPreferences = {
			...CUSTOM,
			conversationTediId: crypto.randomUUID(),
			activityFeed: {
				projectIds: [CHARTER_1],
				mutedClasses: ["supplier:result"],
				preferredClasses: [],
				lastSeenAt: "2026-10-17T12:00:00.000Z",
			},
		};
		await as(ORG_1, "pine").updatePreferences({
			preferences,
			expectedRevision: 0,
		});

		// A second session for the same person shares nothing but the store.
		await expect(as(ORG_1, "pine").getPreferences({})).resolves.toMatchObject({
			preferences,
			source: "stored",
		});
		for (const stranger of [as(ORG_1, "birch"), as(ORG_2, "pine")]) {
			const result = await stranger.getPreferences({});
			expect(result.preferences).toEqual(DEFAULT_OS_USER_PREFERENCES);
			expect(result).toMatchObject({ source: "default", revision: 0 });
		}

		await as(ORG_2, "pine").updatePreferences({
			preferences: { ...CUSTOM, theme: "light" },
			expectedRevision: 0,
		});
		const rows = storedRows(sqlite, "pine");
		expect(rows.map((row) => row.key)).toEqual([ORG_1, ORG_2]);
		expect(JSON.parse(rows[0]?.value ?? "null")).toEqual(preferences);
	});

	it("fails a stale write with CONFLICT and leaves the stored row intact", async () => {
		const c = as(ORG_1);
		await c.updatePreferences({ preferences: CUSTOM, expectedRevision: 0 });
		await c.updatePreferences({
			preferences: { ...CUSTOM, theme: "light" },
			expectedRevision: 1,
		});

		await expect(
			c.updatePreferences({
				preferences: { ...CUSTOM, theme: "system" },
				expectedRevision: 1,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 1, currentRevision: 2 },
		});

		const rows = storedRows(sqlite);
		expect(rows[0]?.revision).toBe(2);
		expect(JSON.parse(rows[0]?.value ?? "null")).toMatchObject({
			theme: "light",
		});
	});

	it("falls back to defaults, without deleting it, when the stored row is unreadable", async () => {
		sqlite
			.prepare(
				`INSERT INTO user_configs (id, user_id, namespace, key, value, revision)
				 VALUES (?,?,?,?,?,3)`,
			)
			.run(
				"legacy",
				"tedix-user-1",
				"os.preferences",
				ORG_1,
				'{"theme":"neon"}',
			);

		// `default` is the honest source — nothing usable is stored — but the
		// revision is still the row's, so the next save is a real CAS against it.
		await expect(as(ORG_1).getPreferences({})).resolves.toMatchObject({
			preferences: DEFAULT_OS_USER_PREFERENCES,
			source: "default",
			revision: 3,
		});
		expect(storedRows(sqlite)).toHaveLength(1);
	});

	it("refuses a machine principal that resolves no Tedix user identity", async () => {
		const machine = client(
			apiKeyContext({ env, organizationId: ORG_1, scopes: ["apps:read"] }),
		);
		await expect(machine.getPreferences({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			machine.updatePreferences({ preferences: CUSTOM, expectedRevision: 0 }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(storedRows(sqlite)).toHaveLength(0);
	});

	it("rejects invalid preferences at the contract boundary without writing", async () => {
		const c = as(ORG_1);
		for (const invalid of [
			{ conversationModelRef: "acme-labs/whatever" },
			{ timezone: "Mars/Olympus" },
			{ locale: "not a locale" },
		]) {
			await expect(
				c.updatePreferences({
					preferences: { ...CUSTOM, ...invalid } as OsUserPreferences,
					expectedRevision: 0,
				}),
			).rejects.toBeTruthy();
		}
		expect(storedRows(sqlite)).toHaveLength(0);
	});
});

describe("operational context", () => {
	let env: CloudflareEnv;
	let sqlite: DatabaseSync;
	beforeEach(() => {
		({ env, sqlite } = createEnv());
	});

	async function authorityOf(context: BaseContext) {
		const c = client(context);
		const [{ authority }, { scopes }] = await Promise.all([
			c.getContext({}),
			c.getBrowserMcpAuthorization({}),
		]);
		return { ...authority, browserScopes: scopes };
	}

	it("projects the credential's organization, not a hostname's", async () => {
		const result = await client(
			userContext({ env, organizationId: ORG_2 }),
		).getContext({});
		expect(result.organization).toMatchObject({
			id: ORG_2,
			slug: "second-org",
			descopeTenantId: "personal_second",
		});
	});

	it("projects private panel access independently of billing administrator permissions", async () => {
		const member = userContext({
			env: {
				...env,
				TEDIX_BILLING_SETTLEMENT_MODE: "managed",
				TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			},
			organizationId: ORG_1,
			permissions: ["os:read"],
			userRole: "viewer",
		});
		const getPanelAccess = async (overrides: Partial<BaseContext>) =>
			(await client({ ...member, ...overrides }).getContext({})).panelAccess;

		expect(await getPanelAccess({})).toEqual({
			myCredits: true,
			agentSessions: true,
		});
		expect(await getPanelAccess({ oidcScopes: ["apps:read"] })).toEqual({
			myCredits: false,
			agentSessions: false,
		});
		expect(await getPanelAccess({ userId: undefined })).toEqual({
			myCredits: true,
			agentSessions: false,
		});
		expect(
			await getPanelAccess({
				env: { ...member.env, TEDIX_BILLING_SETTLEMENT_MODE: "disabled" },
			}),
		).toEqual({ myCredits: false, agentSessions: true });
	});

	it("reports the caller's effective permissions, not the raw token claims", async () => {
		// `member` implies more than the token lists; the projection must match
		// what the guards actually admit, which is the union.
		const authority = await authorityOf(
			userContext({
				env,
				organizationId: ORG_1,
				permissions: ["apps:read"],
				userRole: "member",
			}),
		);
		expect(authority).toMatchObject({
			role: "member",
			machineScopes: [],
			crossTenantOverrideActive: false,
		});
		expect(authority.permissions).toContain("os:run");
		expect(authority.permissions).not.toContain("settings:manage");
		expect(authority.browserScopes).toEqual(
			expect.arrayContaining(["mcp:apps.read", "mcp:work.write"]),
		);
		expect(authority.browserScopes).not.toContain("mcp:settings.read");
	});

	it("ignores token claims under a cross-tenant override", async () => {
		// The token's claims belong to a different tenant; only the membership
		// role may authorize, and the projection must say the same.
		const authority = await authorityOf(
			userContext({
				env,
				organizationId: ORG_1,
				permissions: ["settings:manage", "platform:admin"],
				userRole: "viewer",
				crossTenantOverrideActive: true,
			}),
		);
		expect(authority.crossTenantOverrideActive).toBe(true);
		expect(authority.permissions).toContain("os:read");
		expect(authority.permissions).not.toContain("settings:manage");
		expect(authority.permissions).not.toContain("platform:admin");
		expect(authority.browserScopes).toContain("mcp:work.read");
		expect(authority.browserScopes).not.toContain("mcp:settings.read");
	});

	it("drops admin authority from a stale token once the member is demoted", async () => {
		// Two stale shapes: a JWT still naming the old built-in role, and one
		// carrying only a custom role's admin-tier permissions. The projection
		// must agree with the guards for both.
		for (const roles of [["admin", "Admin"], ["operations"]]) {
			const authority = await authorityOf(
				userContext({
					env,
					organizationId: ORG_1,
					permissions: ["settings:manage", "team:manage", "os:approve"],
					roles,
					userRole: "member",
				}),
			);
			expect(authority.role).toBe("member");
			expect(authority.permissions).toContain("os:author");
			for (const admin of ["settings:manage", "team:manage", "os:approve"]) {
				expect(authority.permissions).not.toContain(admin);
			}
			expect(authority.browserScopes).toContain("mcp:work.write");
			expect(authority.browserScopes).not.toContain("mcp:settings.read");
			expect(authority.browserScopes).not.toContain("mcp:work.admin");
		}
	});

	it("reports machine scopes on the machine plane and no permissions", async () => {
		const result = await client(
			apiKeyContext({
				env,
				organizationId: ORG_1,
				scopes: ["apps:read", "tools:read"],
			}),
		).getContext({});
		expect(result.authority).toMatchObject({
			authType: "apikey",
			permissions: [],
			machineScopes: ["apps:read", "tools:read"],
			role: null,
		});
		expect(result.panelAccess).toEqual({
			myCredits: false,
			agentSessions: false,
		});
	});

	it("distinguishes an unauthored charter from one the caller may not read", async () => {
		seedActiveCharter(sqlite, ORG_1);
		const purposeOf = async (context: Parameters<typeof userContext>[0]) =>
			(await client(userContext({ env, ...context })).getContext({})).purpose;

		expect(
			await purposeOf({
				organizationId: ORG_1,
				permissions: ["settings:manage"],
			}),
		).toMatchObject({
			access: "granted",
			charter: {
				id: CHARTER_1,
				version: 2,
				// activatedAt 2026-08-01 + 30 days.
				reviewDueAt: "2026-08-31T00:00:00.000Z",
			},
		});
		expect(
			await purposeOf({
				organizationId: ORG_1,
				permissions: ["apps:read"],
				userRole: "member",
			}),
		).toEqual({ access: "restricted", charter: null });
		expect(
			await purposeOf({
				organizationId: ORG_2,
				permissions: ["settings:manage"],
			}),
		).toEqual({ access: "granted", charter: null });
	});
});
