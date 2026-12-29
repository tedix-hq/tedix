import { call } from "@orpc/server";
import {
	ConnectionInventoryInputSchema,
	type ConnectionInventoryInput,
} from "@tedix/api-contract/schemas/connection-inventory";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import { LOCAL_DEMO_PROJECT_ID } from "@tedix/auth/local-demo";
import type { BaseContext } from "../../orpc";
import { apiKeyContext, userContext } from "../../test-context";
import * as connectionCandidates from "./connection-candidates";
import { readConnectionProviders } from "./provider-read";
import { getConnectionsOverview } from "./inventory";
import { foldDefaultAccounts } from "./inventory-accounts";
import {
	checkPersonalAccounts,
	pacedLookups,
} from "./personal-account-problems";
import { readGoogleAccountEmail } from "./personal-account-usage";
import { readConnectionsOverview } from "./read-connections-overview";

const mocks = vi.hoisted(() => ({
	fetchToken: vi.fn(),
	connectedApps: vi.fn(),
	instances: vi.fn(),
	recorded: vi.fn(),
	createRecord: vi.fn(),
	updateRecord: vi.fn(),
	personalRecord: vi.fn(),
	createPersonal: vi.fn(),
	updatePersonal: vi.fn(),
	problems: vi.fn(),
	sharedWith: vi.fn(),
	recordChecks: vi.fn(),
	recordShared: vi.fn(),
	limited: vi.fn(),
	refused: vi.fn(),
	recordMarks: vi.fn(),
	apiKeyProvider: false,
	providers: ["present", "unused"],
}));

vi.mock("../../../lib/descope-management", async (original) => {
	const real =
		await original<typeof import("../../../lib/descope-management")>();
	return {
		...real,
		// A local install keeps the real missing-key check.
		getDescopeManagement: (
			env: Parameters<typeof real.getDescopeManagement>[0] & {
				ENVIRONMENT?: string;
			},
			required?: boolean,
		) =>
			env.ENVIRONMENT === "development"
				? real.getDescopeManagement(env, required as false)
				: {
						management: {
							outboundApplication: {
								fetchToken: mocks.fetchToken,
								fetchTenantToken: mocks.fetchToken,
								listAppsWithUserToken: mocks.connectedApps,
							},
						},
					},
	};
});
vi.mock("@tedix/db/queries/organizations/records", () => ({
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
	recordSharedAccountChecks: mocks.recordShared,
}));
vi.mock("@tedix/db/queries/shared-connection-records", () => ({
	readSharedConnections: mocks.recorded,
	createSharedConnections: mocks.createRecord,
	updateSharedConnections: mocks.updateRecord,
}));
vi.mock("@tedix/db/queries/personal-connection-records", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/personal-connection-records")
	>()),
	readPersonalConnections: mocks.personalRecord,
	createPersonalConnections: mocks.createPersonal,
	updatePersonalConnections: mocks.updatePersonal,
	readPersonalAccountOutcomes: async () => ({
		problems: (await mocks.problems()) ?? new Map(),
		sharedWith: (await mocks.sharedWith()) ?? new Map(),
	}),
	recordPersonalAccountChecks: mocks.recordChecks,
}));
vi.mock("@tedix/db/queries/connection-account-marks", () => ({
	readAccountMarks: (_db: unknown, kind: "limited" | "refused") =>
		mocks[kind](),
	recordAccountMarks: mocks.recordMarks,
}));
vi.mock("@tedix/db/queries/app-records", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/app-records")>()),
	getAppByIdForOrganization: async () => undefined,
}));
vi.mock("@tedix/db/queries/member-memberships", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/member-memberships")>()),
	getUserOrganizationMemberships: async () =>
		[1, 2, 3].map((id) => ({
			organizationId: `org-${id}`,
			organizationSlug: `org-${id}`,
			descopeTenantId: `tenant-${id}`,
		})),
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
	listUpstreamHealthByApp: async () => new Map(),
}));
vi.mock("./provider-read", () => ({
	readConnectionProviders: vi.fn(async () => ({
		data: mocks.providers.map((appId) => ({
			appId,
			name: appId,
			description: null,
			enabled: true,
			availableScopes: [],
			logoUrl: null,
			connectionType: mocks.apiKeyProvider ? "api_key" : "oauth",
			registrationMode: "pre_registered",
			tokenScope: "tenant",
			supportedScopes: ["tenant", "user"],
			recommendedScope: "tenant",
			accountMode: "multiple",
			availableAccountModes: ["single", "multiple"],
		})),
	})),
}));
vi.mock("./provider-references", () => ({
	collectReferencedProviders: vi.fn(
		async (_db: unknown, organizationId: string) => ({
			references: new Map(
				mocks.providers.map((id) => [
					id,
					[
						{ appId: "app-1", appSlug: "example", source: "app" },
						{ appId: "app-2", appSlug: "shared-example", source: "app" },
					],
				]),
			),
			personalOnlyApps: new Map(
				mocks.providers.map((id) => [
					id,
					new Map([["app-1", new Set([null])]]),
				]),
			),
			accountScopes: new Map(
				mocks.providers.map((id) => [
					id,
					new Map([["app-1", new Set(["user"])]]),
				]),
			),
			complete: true,
			appPins: new Map(),
			personalAccountReferences:
				organizationId === "org-1"
					? new Map([["present", new Set([null])]])
					: new Map(),
			toolCapabilities: new Map(),
			toolCapabilitiesComplete: new Map(),
		}),
	),
}));

beforeEach(() => {
	vi.clearAllMocks();
	mocks.apiKeyProvider = false;
	mocks.instances.mockResolvedValue([]);
	mocks.recorded.mockResolvedValue(null);
	mocks.personalRecord.mockResolvedValue(new Set());
	mocks.problems.mockResolvedValue(null);
	mocks.sharedWith.mockResolvedValue(null);
	mocks.limited.mockResolvedValue(new Map());
	mocks.refused.mockResolvedValue(new Map());
	mocks.connectedApps.mockResolvedValue({ ok: true, data: [] });
	mocks.fetchToken.mockResolvedValue({
		ok: true,
		data: { id: "private-vault-id", accessToken: "fictional-opaque-pat" },
	});
});

function inventory(
	context: BaseContext,
	scope: ConnectionInventoryInput["scope"],
	providerId?: string,
) {
	return call(
		getConnectionsOverview,
		ConnectionInventoryInputSchema.parse({ scope, providerId }),
		{ context },
	);
}

it("marks unused accounts and reports personal usage only for selected organizations", async () => {
	const context = userContext({
		userId: "owner",
		permissions: ["apps:read"],
		claims: { tedixSelectedOrganizations: ["tenant-1", "tenant-2"] },
	});
	context.serviceBindingPrincipal = "mcp-edge";
	const overview = await inventory(context, "personal", "unused");
	expect(overview.rows[0]?.personalUsage).toBe("not_used_here");
	const myAccounts = await inventory(context, "my_accounts", "present");
	expect(myAccounts.rows[0]?.organizationUsage).toMatchObject([
		{
			organizationId: "org-1",
			usage: "referenced",
			providerGrant: { mode: "all" },
		},
		{ organizationId: "org-2", usage: "not_used_here", providerGrant: null },
	]);
});

it("lists a personal API key only for its vault tenant, even when the unscoped index is empty", async () => {
	mocks.apiKeyProvider = true;
	mocks.fetchToken.mockResolvedValue({
		ok: true,
		data: { tenantId: "tenant-1", accessToken: "fictional-personal-key" },
	});
	const context = userContext({
		userId: "owner",
		permissions: ["apps:read"],
		claims: { tedixSelectedOrganizations: ["tenant-1", "tenant-2"] },
	});
	context.serviceBindingPrincipal = "mcp-edge";
	const overview = await inventory(context, "personal", "present");
	expect(overview.rows).toMatchObject([
		{
			accountState: "present",
			connection: { tokenScope: "user", connectedByUserId: "user-1" },
		},
	]);
	expect(mocks.fetchToken).toHaveBeenCalledWith(
		"present",
		"user-1",
		"tenant-1",
		{ forceRefresh: false },
	);
	const mine = await inventory(context, "my_accounts", "present");
	expect(mine.rows[0]?.organizationUsage).toMatchObject([
		{ organizationId: "org-1" },
	]);
	mocks.fetchToken.mockResolvedValue({
		ok: true,
		data: { tenantId: "another-tenant", accessToken: "fictional-foreign-key" },
	});
	const foreign = await inventory(context, "personal", "present");
	expect(foreign.rows).toEqual([]);
});

it("checks no account of a provider the asked app does not use", async () => {
	const rows = async (appId: string) =>
		(
			await readConnectionsOverview(
				userContext({ userId: "user-1", permissions: ["apps:read"] }),
				ConnectionInventoryInputSchema.parse({ appId }),
			)
		).rows.length;
	expect(await rows("app-3")).toBe(0);
	expect(mocks.fetchToken).not.toHaveBeenCalled();
	expect(await rows("app-2")).toBe(2);
});

it("refuses personal scope with 403 when no member is forwarded", async () => {
	const context = userContext({ permissions: ["apps:read"] });
	delete context.user;
	context.authType = "service-binding";
	context.serviceBindingPrincipal = "mcp-edge";
	await expect(
		readConnectionsOverview(
			context,
			ConnectionInventoryInputSchema.parse({ scope: "personal" }),
		),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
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
					isDefault: false,
				}),
				row({
					connectionInstanceId: "slot-second",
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
		expect(rows).toMatchObject([
			{
				connectionInstanceId: "slot-default",
				isDefault: true,
				accountEmail: "owner@example.com",
				references: [ref("gmail")],
			},
			{
				connectionInstanceId: "slot-second",
				isDefault: false,
				references: [ref("gmail-tedix")],
			},
		]);
		expect(rows[1]?.accountEmail).toBeUndefined();
	});
});

it("never sends a non-Google token to Google", async () => {
	const fetcher = vi.fn();
	await readGoogleAccountEmail("token", ["email", "Mail.Read"], fetcher);
	expect(fetcher).not.toHaveBeenCalled();
});

it("reports stored grants without checking the sign-in provider", async () => {
	mocks.limited.mockResolvedValue(
		new Map([["00000000-0000-4000-8000-000000000001", true]]),
	);
	mocks.refused.mockResolvedValue(
		new Map([["present", { since: "2026-12-01T00:00:00.000Z" }]]),
	);
	mocks.instances.mockResolvedValue([
		{
			id: "00000000-0000-4000-8000-000000000001",
			providerId: "present",
			label: "Work",
			tokenIds: ["fictional-grant"],
		},
		{
			id: "00000000-0000-4000-8000-000000000002",
			providerId: "present",
			label: "Spare",
			tokenIds: [],
		},
	]);
	const overview = await readConnectionsOverview(
		userContext({ permissions: ["apps:read"] }),
		ConnectionInventoryInputSchema.parse({
			scope: "personal",
			providerId: "present",
			accountChecks: "later",
		}),
	);
	expect(overview.rows).toMatchObject([
		{
			isDefault: true,
			accountState: "unknown",
			connection: null,
			refusedAt: "2026-12-01T00:00:00.000Z",
		},
		{
			instanceLabel: "Work",
			hasStoredGrant: true,
			limitedAccess: true,
			accountState: "unknown",
			connection: null,
		},
		{
			instanceLabel: "Spare",
			hasStoredGrant: false,
			accountState: "unknown",
			connection: null,
		},
	]);
	expect(mocks.fetchToken).not.toHaveBeenCalled();
	expect(mocks.connectedApps).not.toHaveBeenCalled();
});

it("checks only the selected shared account at the provider", async () => {
	const context = userContext({ permissions: ["apps:read"] });
	const first = "00000000-0000-4000-8000-000000000001";
	const second = "00000000-0000-4000-8000-000000000002";
	mocks.instances.mockResolvedValue(
		[first, second].map((id) => ({
			id,
			providerId: "present",
			label: id,
			tokenIds: ["fictional-grant"],
		})),
	);
	const fetchNamed = vi
		.spyOn(connectionCandidates, "fetchNamedConnection")
		.mockResolvedValue(null);
	onTestFinished(() => fetchNamed.mockRestore());

	const check = (connectionInstanceId: string | null) =>
		call(
			getConnectionsOverview,
			ConnectionInventoryInputSchema.parse({
				scope: "organization",
				providerId: "present",
				connectionInstanceId,
			}),
			{ context },
		);

	const defaultAccount = await check(null);
	expect(defaultAccount.rows.map((row) => row.connectionInstanceId)).toEqual([
		undefined,
	]);
	expect(mocks.fetchToken).toHaveBeenCalledExactlyOnceWith(
		"present",
		"tenant-1",
		{ forceRefresh: false },
	);
	expect(fetchNamed).not.toHaveBeenCalled();

	mocks.fetchToken.mockClear();
	const namedAccount = await check(first);
	expect(namedAccount.rows.map((row) => row.connectionInstanceId)).toEqual([
		first,
	]);
	expect(mocks.fetchToken).not.toHaveBeenCalled();
	expect(fetchNamed).toHaveBeenCalledExactlyOnceWith(
		expect.anything(),
		{ organizationId: "org-1", tenantId: "tenant-1" },
		"present",
		first,
		undefined,
		"inventory",
	);
});

it("lists unnamed personal sign-ins from the record, asking once to start it", async () => {
	const context = userContext({ permissions: ["apps:read"] });
	const listed = async (connectionInstanceId?: string | null) =>
		(
			await readConnectionsOverview(
				context,
				ConnectionInventoryInputSchema.parse({
					scope: "personal",
					accountChecks: "later",
					connectionInstanceId,
				}),
			)
		).rows.map((row) => [
			row.provider.appId,
			row.connectionInstanceId,
			row.hasStoredGrant,
		]);
	const named = (tokenIds: string[]) => ({
		id: "00000000-0000-4000-8000-000000000001",
		providerId: "present",
		label: "Work",
		tokenIds,
	});

	// The sign-in list also names apps whose sign-in is a named account's.
	mocks.personalRecord.mockResolvedValue(null);
	mocks.instances.mockResolvedValue([named(["fictional-grant"])]);
	mocks.connectedApps.mockResolvedValue({
		ok: true,
		data: ["present", "unused"],
	});
	expect(await listed()).toEqual([
		["present", undefined, undefined],
		["present", named([]).id, true],
		["unused", undefined, true],
	]);
	expect(mocks.createPersonal).toHaveBeenCalledExactlyOnceWith(
		context.db,
		"user-1",
		["unused"],
	);

	// An unfinished named account does not hide the sign-in beside it.
	mocks.connectedApps.mockClear();
	mocks.personalRecord.mockResolvedValue(new Set(["present"]));
	mocks.instances.mockResolvedValue([named([])]);
	expect(await listed()).toEqual([
		["present", undefined, true],
		["present", named([]).id, false],
		["unused", undefined, false],
	]);
	expect(mocks.connectedApps).not.toHaveBeenCalled();
	expect(mocks.fetchToken).not.toHaveBeenCalled();
	expect(await listed(named([]).id)).toEqual([
		["present", named([]).id, false],
	]);
	expect((await listed(null)).every(([, id]) => id === undefined)).toBe(true);

	// A failed list says nothing, so the next read asks again.
	mocks.createPersonal.mockClear();
	mocks.personalRecord.mockResolvedValue(null);
	mocks.connectedApps.mockResolvedValue({ ok: false });
	await listed();
	expect(mocks.createPersonal).not.toHaveBeenCalled();
});

it("keeps the account an app without a chosen one uses, beside a named account", async () => {
	const named = (tokenIds: string[]) => ({
		id: "00000000-0000-4000-8000-000000000001",
		providerId: "present",
		label: "Work",
		tokenIds,
	});
	const unnamed = async (scope: "personal" | "my_accounts" = "personal") => {
		const page = await readConnectionsOverview(
			userContext({ userId: "user-1", permissions: ["apps:read"] }),
			ConnectionInventoryInputSchema.parse({ scope, accountChecks: "later" }),
		);
		return page.rows
			.filter(
				(row) => row.provider.appId === "present" && !row.connectionInstanceId,
			)
			.map((row) => [
				row.references.length,
				row.hasStoredGrant,
				row.recordedState,
			]);
	};
	// The named sign-in was never finished, so nothing is connected.
	mocks.instances.mockResolvedValue([named([])]);
	expect(await unnamed()).toEqual([[2, false, undefined]]);
	// The connected named account may or may not be the unnamed sign-in. An app
	// that uses a shared account is not affected.
	mocks.instances.mockResolvedValue([named(["fictional-grant"])]);
	expect(await unnamed()).toEqual([[1, undefined, undefined]]);
	// Once that account expired, the app has no working sign-in either way.
	mocks.problems.mockResolvedValue(new Map([[named([]).id, "expired"]]));
	expect(await unnamed()).toEqual([[1, undefined, "expired"]]);
	// The count beside Connections must not see that one account twice.
	expect(await unnamed("my_accounts")).toEqual([]);
	// Unless a separate unnamed sign-in is on record.
	mocks.personalRecord.mockResolvedValue(new Set(["present"]));
	expect(await unnamed()).toEqual([[1, true, undefined]]);

	// A check found none: the app needs one, but the person lost no account.
	mocks.personalRecord.mockResolvedValue(new Set());
	mocks.problems.mockResolvedValue(new Map([["present", "missing"]]));
	expect(await unnamed()).toEqual([[1, false, "missing"]]);
	expect(await unnamed("my_accounts")).toEqual([]);

	// A check found that the named account uses it: one account, for this app too.
	mocks.problems.mockResolvedValue(null);
	mocks.sharedWith.mockResolvedValue(new Map([["present", named([]).id]]));
	const { rows } = await readConnectionsOverview(
		userContext({ userId: "user-1", permissions: ["apps:read"] }),
		ConnectionInventoryInputSchema.parse({
			scope: "personal",
			providerId: "present",
			accountChecks: "later",
		}),
	);
	expect(rows).toMatchObject([
		{
			connectionInstanceId: named([]).id,
			hasStoredGrant: true,
			references: [{ appId: "app-1", accountScopes: ["user"] }],
		},
	]);
	expect(mocks.fetchToken).not.toHaveBeenCalled();
});

it("records whether a named account uses the unnamed sign-in or none exists", async () => {
	const context = userContext({ permissions: ["apps:read"] });
	const id = "00000000-0000-4000-8000-000000000001";
	mocks.instances.mockResolvedValue([
		{ id, providerId: "present", label: "Work", tokenIds: ["vault"] },
	]);
	// The hourly check asks even though neither sign-in is on record.
	const recorded = async () => {
		mocks.recordChecks.mockClear();
		await checkPersonalAccounts(
			context,
			"user-1",
			["unused"],
			"2026-01-01",
			pacedLookups(0),
			new Map([
				[
					"present",
					{
						appId: "present",
						name: "Present",
						enabled: true,
						availableScopes: [],
						supportedScopes: ["user"],
						credentialProfile: { defaultScopes: ["files:read"] },
					},
				],
			]),
		);
		return mocks.recordChecks.mock.calls[0]?.[2];
	};
	mocks.fetchToken.mockResolvedValue({ ok: false, code: 404 });
	expect(await recorded()).toEqual(
		new Map([
			["present", "missing"],
			["unused", null],
		]),
	);
	mocks.fetchToken.mockImplementation(async (appId: string) =>
		appId === "present"
			? { ok: true, data: { id: "vault", accessToken: "fictional" } }
			: { ok: false, code: 404 },
	);
	expect(await recorded()).toEqual(
		new Map([
			["present", { namedAccountId: id }],
			["unused", null],
		]),
	);
	// Without the page open, a missing permission is still found.
	expect(mocks.recordMarks).toHaveBeenLastCalledWith(
		context.db,
		"limited",
		{ userId: "user-1" },
		new Map([["present", true]]),
	);
});

it("lists an expired named shared account from the record", async () => {
	const context = userContext({ permissions: ["apps:read"] });
	const account = (id: string, tokenIds: string[], problem: string | null) => ({
		id: `00000000-0000-4000-8000-00000000000${id}`,
		providerId: "present",
		label: id,
		tokenIds,
		problem,
	});
	mocks.instances.mockResolvedValue([
		account("1", ["vault"], "expired"),
		account("2", ["vault"], null),
		account("3", [], null),
	]);
	const { rows } = await readConnectionsOverview(
		context,
		ConnectionInventoryInputSchema.parse({
			scope: "organization",
			accountChecks: "later",
		}),
	);
	expect(
		rows
			.filter((row) => row.connectionInstanceId)
			.map((row) => [row.instanceLabel, row.recordedState]),
	).toEqual([
		["1", "expired"],
		["2", undefined],
		["3", "missing"],
	]);
	expect(mocks.fetchToken).not.toHaveBeenCalled();
});

it("corrects the personal record after a check, per organization for API keys", async () => {
	const context = userContext({ permissions: ["apps:read"] });
	mocks.personalRecord.mockResolvedValue(new Set(["present"]));
	mocks.instances.mockResolvedValue([
		{
			id: "00000000-0000-4000-8000-000000000001",
			providerId: "present",
			label: "Work",
			tokenIds: ["vault"],
		},
	]);
	mocks.fetchToken.mockResolvedValue({
		ok: true,
		data: { id: "vault", accessToken: "fictional" },
	});
	await inventory(context, "personal", "present");
	expect(mocks.updatePersonal).toHaveBeenLastCalledWith(context.db, "user-1", {
		connected: [],
		disconnected: ["present"],
	});

	mocks.apiKeyProvider = true;
	mocks.fetchToken.mockResolvedValue({
		ok: true,
		data: { tenantId: "tenant-1", accessToken: "fictional-personal-key" },
	});
	await inventory(context, "personal", "unused");
	expect(mocks.updatePersonal).toHaveBeenLastCalledWith(context.db, "user-1", {
		connected: ["org-1:unused"],
		disconnected: [],
	});
});

it("lists an expired personal account beside a working one without a check", async () => {
	const context = userContext({
		userId: "user-1",
		permissions: ["apps:read"],
	});
	const attention = async () => {
		const page = await readConnectionsOverview(
			context,
			ConnectionInventoryInputSchema.parse({
				scope: "my_accounts",
				status: "attention",
				accountChecks: "later",
			}),
		);
		return page.rows.map((row) => [row.provider.appId, row.recordedState]);
	};
	mocks.personalRecord.mockResolvedValue(null);
	expect(await attention()).toEqual([]);
	mocks.problems.mockResolvedValue(new Map([["unused", "expired"]]));
	expect(await attention()).toEqual([["unused", "expired"]]);
	expect(mocks.fetchToken).not.toHaveBeenCalled();
	expect(mocks.connectedApps).not.toHaveBeenCalled();
});

it("records which personal accounts expired, on a page's check and on the hourly one", async () => {
	const context = userContext({ permissions: ["apps:read"] });
	const expired = { id: "old", accessToken: "x", accessTokenExpiry: "1000" };
	mocks.fetchToken.mockImplementation(async (appId: string) =>
		appId === "present"
			? { ok: true, data: { id: "vault", accessToken: "fictional" } }
			: { ok: true, data: expired },
	);
	await inventory(context, "personal");
	const outcome = new Map([
		["present", null],
		["unused", "expired"],
	]);
	expect(mocks.recordChecks).toHaveBeenCalledWith(
		context.db,
		"user-1",
		outcome,
	);

	// The hourly check asks about the recorded accounts, and keeps the state of
	// an account whose check failed.
	mocks.recordChecks.mockClear();
	mocks.fetchToken.mockClear();
	mocks.personalRecord.mockResolvedValue(new Set(["present", "org-1:key"]));
	mocks.problems.mockResolvedValue(new Map([["unused", "expired"]]));
	await checkPersonalAccounts(
		context,
		"user-1",
		[],
		"2026-01-01",
		pacedLookups(0),
	);
	expect(mocks.fetchToken).toHaveBeenCalledTimes(2);
	expect(mocks.recordChecks.mock.calls.map(([, , checked]) => checked)).toEqual(
		[outcome, new Map(), new Map()],
	);
	expect(mocks.recordChecks).toHaveBeenLastCalledWith(
		context.db,
		"user-1",
		new Map(),
		{ checkedAt: "2026-01-01", unchecked: [] },
	);
	mocks.recordChecks.mockClear();
	mocks.fetchToken.mockResolvedValue({ ok: false, code: 500 });
	await checkPersonalAccounts(
		context,
		"user-1",
		[],
		"2026-01-01",
		pacedLookups(0),
	);
	expect(mocks.recordChecks.mock.calls[0]?.[2]).toEqual(new Map());
	// Whatever gave no answer is asked again, also on a person's first check.
	expect(mocks.recordChecks.mock.lastCall?.[3]).toEqual({
		checkedAt: "2026-01-01",
		unchecked: ["present", "unused"],
	});
});

it("spaces the hourly lookups out and stops at the provider's limit", async () => {
	vi.useFakeTimers();
	onTestFinished(() => void vi.useRealTimers());
	const context = userContext({ permissions: ["apps:read"] });
	mocks.personalRecord.mockResolvedValue(new Set());
	mocks.problems.mockResolvedValue(null);
	const startedAt = Date.now();
	const asked: number[] = [];
	mocks.fetchToken.mockImplementation(async (appId: string) => {
		asked.push(Date.now() - startedAt);
		if (appId === "a")
			return {
				ok: true,
				data: { id: "a", accessToken: "x", accessTokenExpiry: "1000" },
			};
		return appId === "c"
			? { ok: false, code: 429, error: { errorCode: "E130429" } }
			: { ok: false, code: 404 };
	});
	const lookups = pacedLookups(200);
	const check = checkPersonalAccounts(
		context,
		"user-1",
		["a", "b", "c", "d", "e", "f", "g", "h"],
		"2026-01-01",
		lookups,
	);
	await vi.runAllTimersAsync();
	expect(await check).toEqual({ failed: 6 });
	expect(asked).toEqual([0, 200, 400]);
	expect(lookups).toMatchObject({ started: 3, refused: true });
	// The answers are kept, and without a completed check the person stays due.
	expect(mocks.recordChecks).toHaveBeenCalledWith(
		context.db,
		"user-1",
		new Map([
			["a", "expired"],
			["b", null],
		]),
	);
	expect(mocks.recordChecks.mock.calls.every((call) => !call[3])).toBe(true);
});

it("lists shared accounts from the record and keeps it when a check fails", async () => {
	const context = userContext({ permissions: ["apps:read"] });
	const read = (input: Partial<ConnectionInventoryInput>) =>
		readConnectionsOverview(
			context,
			ConnectionInventoryInputSchema.parse({ scope: "organization", ...input }),
		);
	mocks.recorded.mockResolvedValue(new Set(["present"]));
	const listed = await read({ accountChecks: "later" });
	expect(
		listed.rows.map((row) => [row.provider.appId, row.hasStoredGrant]),
	).toEqual([
		["present", true],
		["unused", false],
	]);
	expect(mocks.fetchToken).not.toHaveBeenCalled();
	expect(mocks.updateRecord).not.toHaveBeenCalled();

	mocks.fetchToken.mockImplementation(async (appId: string) =>
		appId === "present"
			? { ok: false, code: 500 }
			: { ok: true, data: { id: "vault-id", accessToken: "fictional" } },
	);
	await read({});
	expect(mocks.updateRecord).toHaveBeenCalledExactlyOnceWith(
		context.db,
		"org-1",
		{ connected: ["unused"], disconnected: [] },
	);

	// Neither a filtered check nor one with failures may start the record.
	mocks.recorded.mockResolvedValue(null);
	await read({});
	mocks.fetchToken.mockResolvedValue({ ok: false, code: 404 });
	await read({ providerId: "present" });
	expect(mocks.createRecord).not.toHaveBeenCalled();
	await read({});
	expect(mocks.createRecord).toHaveBeenCalledExactlyOnceWith(
		context.db,
		"org-1",
		[],
	);
});

it("returns an empty overview on a local install without Descope", async () => {
	const context = userContext({
		permissions: ["apps:read"],
		env: {
			ENVIRONMENT: "development",
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
		} as unknown as CloudflareEnv,
	});
	mocks.instances.mockResolvedValue([
		{ id: "instance-1", providerId: "present", label: "Work", tokenIds: [] },
	]);
	for (const scope of ["organization", "personal"] as const) {
		const overview = await inventory(context, scope);
		expect(overview).toMatchObject({
			rows: [],
			total: 0,
			verificationComplete: true,
			issues: [],
		});
	}
	expect(readConnectionProviders).not.toHaveBeenCalled();
	expect(mocks.fetchToken).not.toHaveBeenCalled();
});

it("asks once for an app with no personal account and sees a new connection at once", async () => {
	const stored = new Map<string, Response>();
	vi.stubGlobal("caches", {
		default: {
			match: async (key: Request) => stored.get(key.url)?.clone(),
			put: async (key: Request, value: Response) => {
				stored.set(key.url, value);
			},
		},
	});
	onTestFinished(() => {
		vi.unstubAllGlobals();
	});
	const context = userContext({ userId: "owner", permissions: ["apps:read"] });
	context.waitUntil = () => undefined;
	const states = async () =>
		(await inventory(context, "personal")).rows.map((row) => row.accountState);
	mocks.fetchToken.mockResolvedValue({ ok: false, code: 404 });
	expect(await states()).toEqual(["missing", "missing"]);
	expect(await states()).toEqual(["missing", "missing"]);
	expect(mocks.fetchToken).toHaveBeenCalledTimes(2);

	mocks.connectedApps.mockResolvedValue({ ok: true, data: ["present"] });
	mocks.fetchToken.mockResolvedValue({
		ok: true,
		data: { id: "vault", accessToken: "fictional-opaque-pat" },
	});
	expect(await states()).toEqual(["present", "missing"]);

	// Without the list, a remembered miss could hide a connection: ask again.
	mocks.connectedApps.mockResolvedValue({ ok: false });
	expect(await states()).toEqual(["present", "present"]);

	// An account connected after a miss keeps its record while the miss lasts.
	const shared = async () =>
		(await inventory(context, "organization")).rows.map(
			(row) => row.accountState,
		);
	mocks.fetchToken.mockResolvedValue({ ok: false, code: 404 });
	await shared();
	mocks.recorded.mockResolvedValue(new Set(["present"]));
	expect(await shared()).toEqual(["missing", "missing"]);
	expect(mocks.updateRecord).toHaveBeenCalledExactlyOnceWith(
		context.db,
		"org-1",
		{ connected: [], disconnected: [] },
	);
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
		return inventory(context, scope, "present");
	};
	it("returns a revision selector without the PAT or vault ID", async () => {
		mocks.apiKeyProvider = true;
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
			else if (kind === "personal")
				mocks.fetchToken.mockResolvedValue({
					ok: true,
					data: { tenantId: "tenant-1", accessToken: "fictional-personal-key" },
				});
			else if (kind === "missing-id")
				mocks.fetchToken.mockResolvedValue({
					ok: true,
					data: {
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
