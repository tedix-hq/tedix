/**
 * updateTediProcedure capability-mutation gate — unit tests for the pure
 * predicate. Capability-tier fields are writable only by `user` and `apikey`
 * callers; every other `authType`, including an unresolved one, is refused.
 */

import { DatabaseSync } from "node:sqlite";
import { call } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import { tediRoleAssignments } from "@tedix/db/schema/earned-delegation-roles";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, vi } from "vite-plus/test";
import { apiKeyContext, userContext } from "../../test-context";
import { listTedis } from "./crud";
import { agentUnreachableCapabilityFieldsTouched } from "./update";
import {
	resolveNewTediCapabilityProfile,
	resolveNewTediBudgets,
	resolveNewTediDefaultPolicyPack,
	resolveTediCreateOrg,
} from "./create";
import { deleteTediProcedure } from "./delete";
import updateSource from "./update.ts?raw";
import deleteSource from "./delete.ts?raw";
import decommissionSource from "./decommission.ts?raw";

vi.mock("@tedix/auth/client", async (original) => ({
	...(await original<typeof import("@tedix/auth/client")>()),
	getManagementClient: () => ({}),
}));
vi.mock("@tedix/auth/fga", async (original) => ({
	...(await original<typeof import("@tedix/auth/fga")>()),
	getAssignedAppRoles: async () => ({}),
}));
vi.mock("@tedix/auth/tedi-identity", async (original) => ({
	...(await original<typeof import("@tedix/auth/tedi-identity")>()),
	deleteTediIdentity: async () => {
		throw new Error("Descope unavailable");
	},
}));
vi.mock("@tedix/db/queries/apps", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/apps")>()),
	getAppsByOrganization: async () => [],
}));
vi.mock("@tedix/db/queries/audit", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/audit")>()),
	insertAuditEvent: vi.fn(async () => undefined),
}));
vi.mock("../../row-dependents", async (original) => ({
	...(await original<typeof import("../../row-dependents")>()),
	assertRowDependentsClear: async () => {},
}));

it("lists tedis using only the first six words of a 20-word search", async () => {
	const sqlite = new DatabaseSync(":memory:");
	try {
		sqlite.exec("PRAGMA foreign_keys=OFF");
		sqlite.exec(schemaDdl(tedis, tediRoleAssignments));
		const db = createDbClient(createD1Facade(sqlite));
		const organizationId = "33333333-3333-4333-8333-333333333333";
		const matchingId = "11111111-1111-4111-8111-111111111111";
		await db.insert(tedis).values([
			{
				id: matchingId,
				organizationId,
				name: "Alpha Bravo Charlie Delta Echo Foxtrot",
				slug: "matching-tedi",
			},
			{
				id: "22222222-2222-4222-8222-222222222222",
				organizationId,
				name: "Alpha Bravo Charlie Delta Echo Golf",
				slug: "other-tedi",
			},
		]);

		const result = await call(
			listTedis,
			{
				search:
					"  alpha bravo charlie delta echo\tfoxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango  ",
			},
			{
				context: apiKeyContext({
					db,
					organizationId,
					scopes: ["apps:read"],
				}),
			},
		);
		expect(result.data.map((tedi) => tedi.id)).toEqual([matchingId]);
		expect(result.pagination.total).toBe(1);
	} finally {
		sqlite.close();
	}
});

describe("agentUnreachableCapabilityFieldsTouched", () => {
	const profile = { mcpCapabilityProfile: "platform_admin" };
	const policy = { toolPolicy: { deploy: "always-approve" } };
	const repo = { repoConfig: { repoUrl: "https://github.com/tedix-hq/tedix" } };

	// A forwarded call can lack a tedi id. Only an affirmative operator identity may change capabilities.
	it.each(["tedi", "m2m", undefined])(
		"blocks profile escalation by %s",
		(caller) => {
			expect(agentUnreachableCapabilityFieldsTouched(caller, profile)).toEqual([
				"mcpCapabilityProfile",
			]);
		},
	);

	it.each(["tedi", "service-binding"])(
		"blocks tool and repository grants by %s",
		(caller) => {
			expect(agentUnreachableCapabilityFieldsTouched(caller, policy)).toEqual([
				"toolPolicy",
			]);
			expect(agentUnreachableCapabilityFieldsTouched(caller, repo)).toEqual([
				"repoConfig",
			]);
		},
	);

	it("treats explicitly clearing capabilities as a mutation", () => {
		expect(
			agentUnreachableCapabilityFieldsTouched("tedi", {
				mcpCapabilityProfile: null,
			}),
		).toEqual(["mcpCapabilityProfile"]);
		expect(
			agentUnreachableCapabilityFieldsTouched("tedi", { repoConfig: null }),
		).toEqual(["repoConfig"]);
	});

	it("allows capability edits by humans and operator API keys", () => {
		expect(
			agentUnreachableCapabilityFieldsTouched("user", {
				...profile,
				...policy,
			}),
		).toEqual([]);
		expect(agentUnreachableCapabilityFieldsTouched("user", repo)).toEqual([]);
		expect(agentUnreachableCapabilityFieldsTouched("apikey", profile)).toEqual(
			[],
		);
	});

	it("does NOT block a tedi-authenticated caller updating unrelated fields (name, avatar, timezone)", () => {
		expect(
			agentUnreachableCapabilityFieldsTouched("tedi", {
				name: "New Name",
				avatar: "https://example.com/a.png",
				timezone: "Europe/Berlin",
			}),
		).toEqual([]);
	});

	it("keeps personality and channels writable but prevents self-raised budgets", () => {
		expect(
			agentUnreachableCapabilityFieldsTouched("tedi", {
				personality: "# SOUL.md",
				budgets: { monthlyUsd: 100 },
				channels: { telegram: { enabled: true } },
			}),
		).toEqual(["budgets"]);
	});
});

describe("resolveTediCreateOrg", () => {
	const CALLER = "11111111-1111-4111-8111-111111111111";
	const OTHER = "22222222-2222-4222-8222-222222222222";

	// This is what makes tenant onboarding automatable: a platform admin can give a
	// freshly provisioned customer org its first tedi without logging into that
	// customer's workspace.
	it("lets a platform principal create in another org", () => {
		expect(
			resolveTediCreateOrg({
				callerOrgId: CALLER,
				requestedOrgId: OTHER,
				isPlatformPrincipal: true,
			}),
		).toEqual({ orgId: OTHER, forbidden: false });
	});

	it("refuses a non-platform caller naming another org", () => {
		expect(
			resolveTediCreateOrg({
				callerOrgId: CALLER,
				requestedOrgId: OTHER,
				isPlatformPrincipal: false,
			}),
		).toEqual({ orgId: OTHER, forbidden: true });
	});
});

describe("tedi delete access", () => {
	it("returns the same not-found error for foreign and missing IDs", async () => {
		const tediId = "11111111-1111-4111-8111-111111111111";
		const missingId = "22222222-2222-4222-8222-222222222222";
		const sqlite = new DatabaseSync(":memory:");
		try {
			sqlite.exec("PRAGMA foreign_keys=OFF");
			sqlite.exec(schemaDdl(tedis));
			sqlite
				.prepare(
					"INSERT INTO tedis (id, organization_id, name, slug, retired_at) VALUES (?, ?, ?, ?, ?)",
				)
				.run(tediId, "org-other", "Retired tedi", "retired-tedi", "2026-01-01");
			const db = createDbClient(createD1Facade(sqlite));
			const remove = (id: string, organizationId: string, scopes: string[]) =>
				call(
					deleteTediProcedure,
					{ tediId: id },
					{
						context: apiKeyContext({ db, organizationId, scopes }),
					},
				);

			for (const id of [tediId, missingId]) {
				await expect(
					remove(id, "org-caller", ["apps:delete"]),
				).rejects.toMatchObject({
					code: "NOT_FOUND",
					message: "Tedi not found",
				});
			}

			// An already-retired row tests access without invoking external cleanup.
			await expect(
				remove(tediId, "org-other", ["apps:delete"]),
			).resolves.toMatchObject({
				success: true,
			});
			await expect(
				remove(tediId, "org-caller", ["apps:delete", "platform:admin"]),
			).resolves.toMatchObject({
				success: true,
			});
		} finally {
			sqlite.close();
		}
	});
});

describe("resolveNewTediCapabilityProfile", () => {
	// The first tedi in an org is its operator — it must be able to run the org
	// (install MCP apps, manage connections) so the human never opens the
	// dashboard. org_admin still has no platform:admin, so it stays own-org only.
	it("gives the first tedi in an org the org_admin profile", () => {
		expect(resolveNewTediCapabilityProfile({ existingTediCount: 0 })).toBe(
			"org_admin",
		);
	});

	it("gives every subsequent tedi the standard profile", () => {
		expect(resolveNewTediCapabilityProfile({ existingTediCount: 1 })).toBe(
			"standard",
		);
	});

	it("honors an explicit requested profile over the first-tedi default", () => {
		expect(
			resolveNewTediCapabilityProfile({
				existingTediCount: 0,
				requestedProfile: "standard",
			}),
		).toBe("standard");
	});
});

/**
 * Wiring guard for the non-destructive delete path.
 *
 * `DELETE /tedis/{tediId}` used to call `deleteTedi`, whose D1 cascade destroys
 * this worker's memory_facts, tedi_rationale_records, tedi_artifacts,
 * tedi_runtime_events, skill_entries/skill_runs, tedi_expertise,
 * tedi_growth_snapshots and tedi_entrustment_grants. The retention behavior is
 * proven against real SQLite in
 * `packages/db/src/queries/tedi-retirement.test.ts`; what that suite cannot see
 * is which primitive this handler reaches for. Without this guard, reinstating
 * `deleteTedi` here would silently restore the cascade with every retention
 * test still green.
 *
 * Scoped to the single export, matching the convention in
 * `apps/api/src/rpc/step-up.test.ts` — a whole-file assertion would pass on
 * `decommissionTediProcedure`'s legitimate hard-purge call.
 */
function procedureSource(source: string, exportName: string): string {
	const start = source.indexOf(`export const ${exportName}`);
	if (start === -1) {
		throw new Error(`export ${exportName} not found — the guard is stale`);
	}
	const next = source.indexOf("\nexport ", start + 1);
	return source.slice(start, next === -1 ? source.length : next);
}

/**
 * Wiring guard for the fail-closed capability-DOWNGRADE re-sync (audit CC-2).
 *
 * The AIH M2M re-sync after a capability-profile change is DIRECTIONAL: an
 * upgrade/no-op stays best-effort (`waitUntil`), but a DOWNGRADE must propagate
 * the reduced scopes or surface the failure — a best-effort waitUntil that
 * swallows the error would silently leave the managed Descope client holding the
 * OLD, broader scopes. This guard asserts the handler still branches on
 * `isTediCapabilityDowngrade`, awaits the re-sync synchronously on the downgrade
 * path, and throws on failure rather than swallowing it. A regression that
 * reverts the whole block back to a single `waitUntil` would otherwise pass
 * every other test in this file.
 */
describe("updateTediProcedure fails closed on a capability downgrade", () => {
	const handler = procedureSource(updateSource, "updateTediProcedure");

	it("branches the AIH re-sync on isTediCapabilityDowngrade", () => {
		expect(handler).toContain("isTediCapabilityDowngrade(");
	});

	it("awaits the re-sync synchronously on the downgrade path", () => {
		expect(handler).toContain(
			"await materializeManagedAppAssignments(context, tedi)",
		);
	});

	it("surfaces (throws) a downgrade re-sync failure instead of swallowing it", () => {
		// The downgrade branch must createError on failure; the catch must not be a
		// bare best-effort swallow.
		expect(handler).toContain("DOWNGRADE failed");
		expect(handler).toContain("ErrorCodes.INTERNAL_SERVER_ERROR");
	});
});

describe("updateTediProcedure keeps inference admission authoritative", () => {
	const handler = procedureSource(updateSource, "updateTediProcedure");

	it("synchronizes an explicit AI Gateway policy after the tedi row update", () => {
		expect(
			handler.indexOf("await updateTedi(context.db, tediId, updateData)"),
		).toBeLessThan(
			handler.indexOf("await upsertTediInferencePolicy(context.db"),
		);
		expect(handler).toContain("data.budgets?.aiGatewayPolicy !== undefined");
		expect(handler).toContain("organizationId: existingTedi.organizationId");
	});
});

describe("deleteTediProcedure does not destroy the tedi's memory", () => {
	const handler = procedureSource(deleteSource, "deleteTediProcedure");

	it("retires the tedi instead of deleting the row", () => {
		expect(handler).toContain("retireTedi(context.db,");
	});

	it("never calls the cascade-triggering deleteTedi primitive", () => {
		expect(handler).not.toContain("deleteTedi(");
	});

	it("reports a failed Descope identity delete in the retirement audit and response", async () => {
		const tediId = "11111111-1111-4111-8111-111111111111";
		const sqlite = new DatabaseSync(":memory:");
		try {
			sqlite.exec("PRAGMA foreign_keys=OFF");
			sqlite.exec(schemaDdl(tedis));
			sqlite
				.prepare(
					"INSERT INTO tedis (id, organization_id, name, slug, descope_user_id) VALUES (?, ?, ?, ?, ?)",
				)
				.run(tediId, "org-1", "Test tedi", "test-tedi", "test-user");
			const db = createDbClient(createD1Facade(sqlite));
			const context = userContext({
				db,
				env: { DESCOPE_MANAGEMENT_KEY: "test-key" } as CloudflareEnv,
				permissions: ["tedis:delete"],
			});
			const result = await call(deleteTediProcedure, { tediId }, { context });

			expect(insertAuditEvent).toHaveBeenCalledWith(
				db,
				expect.objectContaining({
					action: "tedi.retire",
					resourceId: tediId,
					metadata: expect.objectContaining({
						cleanupFailures: ["descope_identity_delete"],
					}),
				}),
			);
			expect(result).toMatchObject({
				success: true,
				message: expect.stringContaining("descope_identity_delete"),
			});
		} finally {
			sqlite.close();
		}
	});

	it("keeps the irreversible cascade reachable only through decommission", () => {
		// The purge primitive must still exist for the platform-admin
		// confirmSlug-gated hard purge — retirement replaces the default path,
		// it does not remove the ability to truly erase a worker.
		expect(
			procedureSource(decommissionSource, "decommissionTediProcedure"),
		).toContain("deleteTedi(context.db, tedi.id)");
	});
});

describe("new tedi entitlement budgets", () => {
	const limits = {
		includedMonthlyCredits: 15_000,
		maxTedis: 1,
		maxCronJobsPerTedi: 2,
		maxIterationsPerTask: 8,
	};
	it("draws from the credit pool while preserving the plan cron limit", () => {
		expect(resolveNewTediBudgets(limits)).toEqual({
			maxCronJobs: 2,
			maxIterationsPerTask: -1,
		});
		expect(
			resolveNewTediBudgets({ ...limits, maxCronJobsPerTedi: 4 }),
		).toMatchObject({ maxCronJobs: 4, maxIterationsPerTask: -1 });
	});
});

describe("new tedi default policy", () => {
	const current = {
		id: "current",
		scope: "system",
		slug: "system-default",
		version: 27,
		status: "active",
		publishedAt: "2026-08-29",
		target: "shared",
		definition: {
			cronPolicy: { disableCognitiveDefaults: true, cronTemplates: [] },
		},
	};
	const heads = (values: unknown[]) =>
		values as Parameters<typeof resolveNewTediDefaultPolicyPack>[0];
	it("selects newest active publication, ignoring later drafts and preserving disablement", () => {
		expect(
			resolveNewTediDefaultPolicyPack(
				heads([
					{ ...current, id: "old", version: 26 },
					{ ...current, id: "draft", version: 28, status: "draft" },
					current,
				]),
			),
		).toEqual(current);
	});
	it.each(
		[
			[],
			[{ ...current, status: "draft" }],
			[{ ...current, target: "app" }],
			[{ ...current, scope: "organization" }],
			[current, current],
		].map((values) => ({ values })),
	)(
		"fails closed for an unavailable or ambiguous default: %j",
		({ values }) => {
			expect(() => resolveNewTediDefaultPolicyPack(heads(values))).toThrow();
		},
	);
});
