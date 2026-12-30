import { tedis } from "@tedix/db/schema-pg/tables/tedis";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../../test/core-postgres";
import { call } from "@orpc/server";
import { insertAuditEvent } from "@tedix/db/queries/audit/write";
import { inferencePolicyQuery } from "@tedix/db/queries/billing/inference-policies";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import { describe, expect, it, vi } from "vite-plus/test";
import { apiKeyContext, userContext } from "../../test-context";
import { agentUnreachableCapabilityFieldsTouched } from "./capability-fields";
import { listTedis } from "./crud";
import { updateTediProcedure } from "./update";
import {
	resolveNewTediCapabilityProfile,
	resolveNewTediBudgets,
	resolveNewTediDefaultPolicyPack,
	resolveTediCreateOrg,
} from "./create";
import { deleteTediProcedure } from "./delete";
import { materializeManagedAppAssignments } from "./identity-provisioning";

const access = vi.hoisted(() => ({
	validate: vi.fn(),
	sync: vi.fn(),
}));
vi.mock("../../../lib/tedi-aih-client-sync", async (original) => ({
	...(await original<typeof import("../../../lib/tedi-aih-client-sync")>()),
	attestTediDescopeSubject: async () => ({ verified: true }),
	validateTediAihClientForApp: access.validate,
	ensureTediAihClientForApp: access.sync,
}));

vi.mock("./identity-provisioning", async (original) => ({
	...(await original<typeof import("./identity-provisioning")>()),
	materializeManagedAppAssignments: vi.fn(),
}));

vi.mock("@tedix/auth/client", async (original) => ({
	...(await original<typeof import("@tedix/auth/client")>()),
	getManagementClient: () => ({}),
}));
vi.mock("@tedix/auth/fga", async (original) => ({
	...(await original<typeof import("@tedix/auth/fga")>()),
	getAssignedAppRoles: async () => ({}),
	getAssignedAppRolesOrThrow: async () => ({ gateway: "operator" }),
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
vi.mock("@tedix/db/queries/audit/write", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/audit/write")>()),
	insertAuditEvent: vi.fn(async () => undefined),
}));
vi.mock("../../row-dependents", async (original) => ({
	...(await original<typeof import("../../row-dependents")>()),
	assertRowDependentsClear: async () => {},
}));

const tediId = "11111111-1111-4111-8111-111111111111";
const secondId = "22222222-2222-4222-8222-222222222222";
const organizationId = "33333333-3333-4333-8333-333333333333";
const foreignOrgId = "44444444-4444-4444-8444-444444444444";

async function tediDb() {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, organizationId, foreignOrgId);

	return core.db;
}

const tedi = {
	runtimeProfileId: "fixture-runtime",
	id: tediId,
	organizationId,
	name: "Test tedi",
	slug: "test-tedi",
};

it("lists tedis using only the first six words of a long search", async () => {
	const db = await tediDb();
	await db.insert(tedis).values([
		{ ...tedi, name: "Alpha Bravo Charlie Delta Echo Foxtrot" },
		{
			...tedi,
			id: secondId,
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
		{ context: apiKeyContext({ db, organizationId, scopes: ["apps:read"] }) },
	);
	expect(result.data.map(({ id }) => id)).toEqual([tediId]);
});

it("blocks changing or clearing capabilities while allowing ordinary tedi edits", () => {
	expect(
		agentUnreachableCapabilityFieldsTouched("tedi", {
			mcpCapabilityProfile: "platform_admin",
			toolPolicy: { deploy: "always-approve" },
			repoConfig: null,
			name: "New Name",
			avatar: "https://example.com/a.png",
			timezone: "Europe/Berlin",
			personality: "# SOUL.md",
			channels: { telegram: { enabled: true } },
		}),
	).toEqual(["mcpCapabilityProfile", "toolPolicy", "repoConfig"]);
});

it.each([
	{ actor: "platform", isPlatformPrincipal: true, forbidden: false },
	{ actor: "tenant", isPlatformPrincipal: false, forbidden: true },
])(
	"resolves a foreign creation target for a $actor caller",
	({ isPlatformPrincipal, forbidden }) => {
		expect(
			resolveTediCreateOrg({
				callerOrgId: organizationId,
				requestedOrgId: foreignOrgId,
				isPlatformPrincipal,
			}),
		).toEqual({ orgId: foreignOrgId, forbidden });
	},
);

describe("tedi delete access", () => {
	it("returns the same not-found error for foreign and missing IDs", async () => {
		const db = await tediDb();
		await db.insert(tedis).values({ ...tedi, retiredAt: "2026-01-01" });
		const remove = (id: string, organizationId: string, scopes: string[]) =>
			call(
				deleteTediProcedure,
				{ tediId: id },
				{
					context: apiKeyContext({ db, organizationId, scopes }),
				},
			);

		for (const id of [tediId, secondId]) {
			await expect(
				remove(id, foreignOrgId, ["apps:delete"]),
			).rejects.toMatchObject({
				code: "NOT_FOUND",
				message: "Tedi not found",
			});
		}
		await expect(
			remove(tediId, organizationId, ["apps:delete"]),
		).resolves.toMatchObject({
			success: true,
		});
		await expect(
			remove(tediId, foreignOrgId, ["apps:delete", "platform:admin"]),
		).resolves.toMatchObject({ success: true });
	});
});

it.each([
	{ existingTediCount: 0, expected: "org_admin" },
	{ existingTediCount: 1, expected: "standard" },
	{
		existingTediCount: 0,
		requestedProfile: "standard" as const,
		expected: "standard",
	},
])("assigns $expected to a new tedi (%j)", ({ expected, ...params }) => {
	expect(resolveNewTediCapabilityProfile(params)).toBe(expected);
});

it("reports stale gateway permissions and verifies a same-profile retry after repair", async () => {
	const db = await tediDb();
	await db
		.insert(tedis)
		.values({
			...tedi,
			descopeUserId: "fictional-user",
			mcpCapabilityProfile: "standard",
		});
	const context = apiKeyContext({ db, organizationId, scopes: ["apps:write"] });
	Object.assign(context.env, {
		DESCOPE_PROJECT_ID: "fictional",
		DESCOPE_MANAGEMENT_KEY: "fictional",
		SECRETS_MASTER_KEY: "fictional",
	});
	const gateway = {
		id: "gateway",
		slug: "fictional-unified",
		organizationId,
		metadata: {
			mcpConfig: {
				descopeResourceId: "fictional-server",
				toolScopes: { work: ["mcp:work.read", "mcp:work.write"] },
				aggregateTedis: [{ slug: tedi.slug }],
			},
		},
	};
	vi.mocked(materializeManagedAppAssignments).mockResolvedValue([
		gateway as never,
	]);
	const stale = {
		status: "invalid",
		ok: false,
		role: "operator",
		missingScopes: ["connections.admin"],
	};
	access.sync.mockResolvedValue({ status: "updated" });
	access.validate
		.mockResolvedValueOnce(stale)
		.mockResolvedValueOnce(stale)
		.mockResolvedValueOnce(stale)
		.mockResolvedValueOnce({
			status: "valid",
			ok: true,
			role: "operator",
			clientScopes: [
				"connections.read",
				"connections.execute",
				"connections.admin",
				"mcp:work.read",
				"mcp:work.write",
			],
		});
	const update = () =>
		call(
			updateTediProcedure,
			{ tediId, mcpCapabilityProfile: "org_admin" },
			{ context },
		);
	await expect(update()).rejects.toThrow(
		/permission sync is incomplete.*repairMcpAccessBatch/,
	);
	expect((await getTediById(db, tediId))?.mcpCapabilityProfile).toBe(
		"org_admin",
	);
	await expect(update()).resolves.toMatchObject({
		mcpCapabilityProfile: "org_admin",
	});
	expect(access.sync).toHaveBeenCalledWith(
		expect.objectContaining({
			tedi: expect.objectContaining({
				id: tediId,
				mcpCapabilityProfile: "org_admin",
			}),
			app: gateway,
			role: "operator",
		}),
	);
	access.validate.mockResolvedValueOnce({
		status: "valid",
		ok: true,
		role: "operator",
		clientScopes: [
			"connections.read",
			"connections.execute",
			"mcp:work.read",
			"mcp:work.write",
		],
	});
	await expect(update()).rejects.toThrow(/permission sync is incomplete/);
	vi.mocked(materializeManagedAppAssignments).mockResolvedValueOnce([]);
	await expect(update()).rejects.toThrow(/permission sync is incomplete/);
});

it("rejects a capability downgrade when reduced scopes cannot be propagated", async () => {
	const db = await tediDb();
	await db.insert(tedis).values({ ...tedi, mcpCapabilityProfile: "org_admin" });
	vi.mocked(materializeManagedAppAssignments).mockRejectedValueOnce(
		new Error("Descope unavailable"),
	);
	const context = apiKeyContext({ db, organizationId, scopes: ["apps:write"] });
	await expect(
		call(
			updateTediProcedure,
			{ tediId, mcpCapabilityProfile: "standard" },
			{ context },
		),
	).rejects.toMatchObject({
		code: "INTERNAL_SERVER_ERROR",
		message: expect.stringContaining("propagating the reduced scopes"),
	});
});

it("stores an explicit AI Gateway budget policy under the tedi's organization", async () => {
	const db = await tediDb();
	await db.insert(tedis).values(tedi);
	const context = apiKeyContext({
		db,
		organizationId: foreignOrgId,
		scopes: ["apps:write", "platform:admin"],
	});
	await call(
		updateTediProcedure,
		{
			tediId,
			budgets: { aiGatewayPolicy: { allowedModelTiers: ["economy"] } },
		},
		{ context },
	);
	const [policy] = await inferencePolicyQuery(
		db,
		organizationId,
		"tedi",
		tediId,
	);
	expect(policy?.allowedModelTiers).toEqual(["economy"]);
});

it("retires the row and reports failed Descope cleanup in the audit and response", async () => {
	const db = await tediDb();
	await db.insert(tedis).values({ ...tedi, descopeUserId: "test-user" });
	const context = userContext({
		db,
		organizationId,
		env: { DESCOPE_MANAGEMENT_KEY: "test-key" } as CloudflareEnv,
		permissions: ["tedis:delete"],
	});
	const result = await call(deleteTediProcedure, { tediId }, { context });

	expect(await getTediById(db, tediId)).toMatchObject({
		retiredAt: expect.any(String),
	});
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
});

it("draws from the credit pool while preserving the plan cron limit", () => {
	expect(
		resolveNewTediBudgets({
			includedMonthlyCredits: 15_000,
			maxTedis: 1,
			maxCronJobsPerTedi: 2,
			maxIterationsPerTask: 8,
		}),
	).toEqual({ maxCronJobs: 2, maxIterationsPerTask: -1 });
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
