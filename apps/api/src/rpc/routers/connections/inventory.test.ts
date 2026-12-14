import { call } from "@orpc/server";
import { ConnectionInventoryInputSchema } from "@tedix/api-contract/schemas/connections";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { apiKeyContext, userContext } from "../../test-context";
import {
	foldDefaultAccounts,
	getConnectionsOverview,
	readGoogleAccountEmail,
} from "./inventory";

const mocks = vi.hoisted(() => ({
	fetchToken: vi.fn(),
	instances: vi.fn(),
	apiKeyProvider: false,
	personalPins: new Map<string, Set<string | null>>(),
	upstreamHealth: [] as Array<[string, unknown]>,
}));

vi.mock("../../../lib/descope-management", () => ({
	getDescopeManagement: () => ({
		management: {
			outboundApplication: {
				fetchToken: mocks.fetchToken,
				fetchTenantToken: mocks.fetchToken,
			},
		},
	}),
}));
vi.mock("@tedix/db/queries/organizations", () => ({
	getOrganizationById: vi.fn(async () => ({ descopeTenantId: "tenant-1" })),
}));
vi.mock("@tedix/db/queries/connection-providers", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/connection-providers")
	>()),
	listConnectionProviders: vi.fn(async () => []),
}));
vi.mock("@tedix/db/queries/connection-instances", () => ({
	listConnectionInstances: mocks.instances,
}));
vi.mock("@tedix/db/queries/organization-members", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/organization-members")
	>()),
	getUserOrganizationMemberships: vi.fn(async () => [
		{
			organizationId: "org-1",
			organizationSlug: "first",
			descopeTenantId: "tenant-1",
		},
		{
			organizationId: "org-2",
			organizationSlug: "second",
			descopeTenantId: "tenant-2",
		},
		{
			organizationId: "org-3",
			organizationSlug: "excluded",
			descopeTenantId: "tenant-3",
		},
	]),
}));
vi.mock("@tedix/db/queries/personal-connection-grants", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/personal-connection-grants")
	>()),
	readPersonalConnectionPolicies: vi.fn(
		async () => (organizationId: string) =>
			organizationId === "org-1" ? { mode: "all" } : null,
	),
}));
vi.mock(
	"@tedix/db/queries/personal-resource-delegations",
	async (original) => ({
		...(await original<
			typeof import("@tedix/db/queries/personal-resource-delegations")
		>()),
		listPersonalResourceDelegations: vi.fn(async () => []),
	}),
);
vi.mock("@tedix/db/queries/mcp-upstream-health", () => ({
	listUpstreamHealthByApp: vi.fn(async () => new Map(mocks.upstreamHealth)),
}));
vi.mock("./connection-providers-read", () => ({
	readConnectionProviders: vi.fn(async () => ({
		data: ["present", "missing", "expired", "restricted", "unknown"].map(
			(state) => ({
				appId: state,
				name: state,
				description: null,
				enabled: true,
				availableScopes: [],
				logoUrl: null,
				connectionType:
					mocks.apiKeyProvider && state === "present" ? "api_key" : "oauth",
				registrationMode: "pre_registered",
				tokenScope: "tenant",
				supportedScopes: ["tenant", "user"],
				recommendedScope: "tenant",
				accountMode: "multiple",
				availableAccountModes: ["single", "multiple"],
			}),
		),
	})),
}));
vi.mock("./provider-registration", () => ({
	collectReferencedProviders: vi.fn(
		async (_db: unknown, organizationId: string) => ({
			references: new Map(
				["present", "missing", "expired", "restricted", "unknown"].map(
					(state) => [
						state,
						[{ appId: "app-1", appSlug: "example", source: "app" }],
					],
				),
			),
			complete: true,
			personalAccountReferences:
				organizationId === "org-1" ? mocks.personalPins : new Map(),
			toolCapabilities: new Map(),
			toolCapabilitiesComplete: new Map(),
		}),
	),
}));

beforeEach(() => {
	vi.clearAllMocks();
	mocks.apiKeyProvider = false;
	mocks.upstreamHealth = [];
	mocks.personalPins = new Map(
		["present", "missing", "expired", "restricted", "unknown"].map((state) => [
			state,
			new Set([null]),
		]),
	);
	mocks.instances.mockResolvedValue([]);
	mocks.fetchToken.mockImplementation(async (providerId: string) => {
		switch (providerId) {
			case "present":
				return { ok: true, data: { accessToken: "test-token" } };
			case "expired":
				return {
					ok: true,
					data: { accessToken: "test-token", reconnectNeeded: true },
				};
			case "missing":
				return { ok: false, code: 404 };
			case "restricted":
				return { ok: false, code: 403 };
			default:
				throw new Error("Provider unavailable");
		}
	});
});

it("marks unused accounts and reports personal usage only for selected organizations", async () => {
	mocks.personalPins.delete("expired");
	const context = userContext({
		userId: "owner",
		permissions: ["apps:read"],
		claims: { tedixSelectedOrganizations: ["tenant-1", "tenant-2"] },
	});
	context.serviceBindingPrincipal = "mcp-edge";
	const overview = await call(
		getConnectionsOverview,
		ConnectionInventoryInputSchema.parse({
			scope: "personal",
			providerId: "expired",
		}),
		{ context },
	);
	expect(overview.rows[0]?.personalUsage).toBe("not_used_here");
	const myAccounts = await call(
		getConnectionsOverview,
		ConnectionInventoryInputSchema.parse({
			scope: "my_accounts",
			providerId: "present",
		}),
		{ context },
	);
	expect(myAccounts.rows[0]?.organizationUsage).toMatchObject([
		{
			organizationId: "org-1",
			usage: "referenced",
			providerGrant: { mode: "all" },
		},
		{ organizationId: "org-2", usage: "not_used_here", providerGrant: null },
	]);
});

describe("one row per account", () => {
	const provider = { appId: "google-gmail", name: "Google Gmail" };
	const ref = (appId: string) => ({
		appId,
		appSlug: appId,
		source: "app" as const,
	});
	const row = (extra: Record<string, unknown>) =>
		({
			provider,
			scope: "user",
			accountState: "present",
			accountLabel: null,
			connection: null,
			references: [],
			referencesComplete: true,
			access: "not_evaluated",
			health: "not_checked",
			...extra,
		}) as unknown as Parameters<typeof foldDefaultAccounts>[0][number];

	it("folds the default login into the named slot that adopted it", () => {
		const rows = foldDefaultAccounts(
			[
				row({
					isDefault: true,
					accountEmail: "owner@example.com",
					references: [ref("gmail"), ref("gmail-tedix")],
				}),
				row({
					connectionInstanceId: "slot-default",
					instanceLabel: "Gmail (default)",
					isDefault: false,
				}),
				row({
					connectionInstanceId: "slot-second",
					instanceLabel: "Account",
					isDefault: false,
					references: [ref("gmail-tedix")],
				}),
			],
			{
				instances: [
					{ id: "slot-default", providerId: "google-gmail", tokenIds: ["t1"] },
					{ id: "slot-second", providerId: "google-gmail", tokenIds: ["t2"] },
				],
				defaultTokenIds: new Map([["google-gmail", "t1"]]),
				pins: new Map([
					[
						"gmail-tedix",
						{ providerId: "google-gmail", connectionInstanceId: "slot-second" },
					],
				]),
			},
		);
		expect(
			rows.map((account) => ({
				id: account.connectionInstanceId,
				isDefault: account.isDefault,
				email: account.accountEmail,
				apps: account.references.map((reference) => reference.appId),
			})),
		).toEqual([
			{
				id: "slot-default",
				isDefault: true,
				email: "owner@example.com",
				apps: ["gmail"],
			},
			{
				id: "slot-second",
				isDefault: false,
				email: undefined,
				apps: ["gmail-tedix"],
			},
		]);
	});
});

describe("readGoogleAccountEmail", () => {
	it("never sends a non-Google token to Google", async () => {
		const fetcher = vi.fn();
		await expect(
			readGoogleAccountEmail("token", ["email", "Mail.Read"], fetcher),
		).resolves.toBeNull();
		expect(fetcher).not.toHaveBeenCalled();
	});
});

describe("safe default API-key reference inventory", () => {
	const overview = async (
		scope: "organization" | "personal" = "organization",
	) => {
		const context =
			scope === "personal"
				? userContext({ permissions: ["apps:read"] })
				: apiKeyContext({ scopes: ["apps:read"] });
		context.env.SECRETS_MASTER_KEY = "fictional-master";
		return call(
			getConnectionsOverview,
			ConnectionInventoryInputSchema.parse({ scope, providerId: "present" }),
			{ context },
		);
	};
	it("returns a revision selector without the PAT or vault ID", async () => {
		mocks.apiKeyProvider = true;
		mocks.fetchToken.mockResolvedValue({
			ok: true,
			data: { id: "private-vault-id", accessToken: "fictional-opaque-pat" },
		});
		const result = await overview();
		expect(result.rows[0]?.selectedCredential).toEqual({
			organizationId: "org-1",
			providerId: "present",
			scope: "tenant",
			accountRevisionDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
		});
		expect(JSON.stringify(result)).not.toContain("private-vault-id");
		expect(JSON.stringify(result)).not.toContain("fictional-opaque-pat");
	});
	it.each(["oauth", "personal", "missing-id", "unknown"])(
		"omits unsupported or unverified reference %s without changing state",
		async (kind) => {
			mocks.apiKeyProvider = kind !== "oauth";
			if (kind === "unknown")
				mocks.fetchToken.mockRejectedValue(new Error("upstream unavailable"));
			else
				mocks.fetchToken.mockResolvedValue({
					ok: true,
					data: {
						...(kind === "missing-id" ? {} : { id: "private-vault-id" }),
						accessToken: "fictional-opaque-pat",
					},
				});
			const result = await overview(
				kind === "personal" ? "personal" : "organization",
			);
			expect(result.rows[0]?.selectedCredential).toBeUndefined();
			expect(result.rows[0]?.accountState).toBe(
				kind === "unknown" ? "unknown" : "present",
			);
		},
	);
});
