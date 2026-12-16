import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { resolveProviderRouteAssertion } from "../../../services/portable-webmcp-profile";

const mocks = vi.hoisted(() => ({
	resolve: vi.fn(),
	getWorkspace: vi.fn(),
	getTedi: vi.fn(),
	issue: vi.fn(),
	getOrganization: vi.fn(),
	trackWidgetEvent: vi.fn(),
	getInstallation: vi.fn(),
	portableAdmissions: vi.fn(),
	listPortableConfigurations: vi.fn(),
	publishPortableProfile: vi.fn(),
	providerApp: vi.fn(),
	providerKey: vi.fn(),
	findInstallation: vi.fn(),
	createInstallation: vi.fn(),
	ensureCustomer: vi.fn(),
	ensureGateway: vi.fn(),
}));
vi.mock("../../../services/provider-installation-gateway", () => ({
	ensureProviderInstallationGateway: mocks.ensureGateway,
}));
vi.mock("@tedix/db/queries/app-records", () => ({
	getAppByIdForOrganization: mocks.providerApp,
}));
vi.mock("@tedix/db/queries/api-keys", () => ({
	getApiKeyAuthorityById: mocks.providerKey,
}));
vi.mock("../../../services/provider-customer-provisioning", () => ({
	ensureProviderCustomer: mocks.ensureCustomer,
	ensureProviderCustomerForProvider: mocks.ensureCustomer,
}));
vi.mock("@tedix/db/queries/app-gating", () => ({
	getPortableWebMcpToolAdmissions: mocks.portableAdmissions,
}));
vi.mock("@tedix/db/queries/analytics", () => ({
	trackWidgetEvent: mocks.trackWidgetEvent,
}));
vi.mock("@tedix/db/queries/organizations", () => ({
	getOrganizationById: mocks.getOrganization,
}));
vi.mock("@tedix/db/queries/provider-installations", () => ({
	getProviderInstallation: mocks.findInstallation,
	createProviderInstallationIfAbsent: mocks.createInstallation,
	getProviderInstallationById: mocks.getInstallation,
	listProviderPortableWebMcpConfigurations: mocks.listPortableConfigurations,
	publishProviderPortableWebMcpProfile: mocks.publishPortableProfile,
	provisionProviderInstallation: vi.fn(),
	resolveActiveProviderInstallation: mocks.resolve,
	setProviderInstallationPaused: vi.fn(),
}));
vi.mock("@tedix/db/queries/os-workspaces/workspaces", () => ({
	getOsWorkspace: mocks.getWorkspace,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: mocks.getTedi,
}));
vi.mock("@tedix/db/queries/tedi-roster", () => ({
	getTedisByOrganization: async (...args: unknown[]) => {
		const tedi = await mocks.getTedi(...args);
		return tedi ? [tedi] : [];
	},
}));
vi.mock("./gateway", () => ({
	issueEmbeddedSession: mocks.issue,
}));

import { tedisOs } from "./helpers";
import {
	createEmbeddedProviderSessionProcedure,
	provisionProviderInstallationProcedure,
	provisionInstallation,
	getEmbeddedProviderAvailabilityProcedure,
	listPortableWebMcpConfigurationsProcedure,
	publishPortableWebMcpProfileProcedure,
	validatePortableWebMcpProfileProcedure,
} from "./provider-installations";

const PROVIDER_ORG = "11111111-1111-4111-8111-111111111111";
const CUSTOMER_ORG = "22222222-2222-4222-8222-222222222222";
const INSTALLATION = "33333333-3333-4333-8333-333333333333";
const WORKSPACE = "44444444-4444-4444-8444-444444444444";
const TEDI = "55555555-5555-4555-8555-555555555555";
const API_KEY = "66666666-6666-4666-8666-666666666666";
const APP = "88888888-8888-4888-8888-888888888888";

const router = tedisOs.router({
	provisionProviderInstallation: provisionProviderInstallationProcedure,
	createEmbeddedProviderSession: createEmbeddedProviderSessionProcedure,
	getEmbeddedProviderAvailability: getEmbeddedProviderAvailabilityProcedure,
	validatePortableWebMcpProfile: validatePortableWebMcpProfileProcedure,
	listPortableWebMcpConfigurations: listPortableWebMcpConfigurationsProcedure,
	publishPortableWebMcpProfile: publishPortableWebMcpProfileProcedure,
});

const portableProfile = {
	version: 1 as const,
	routes: [
		{
			id: "orders",
			match: { routeKey: "orders" },
			tools: [
				{
					callable: "acme_staging.orders_list",
					name: "list_orders",
					description: "List orders",
					inputSchema: {
						type: "object" as const,
						properties: {},
						additionalProperties: false as const,
					},
					annotations: { readOnlyHint: true as const },
				},
			],
		},
	],
};

describe("authenticated provider route assertion", () => {
	const boundRead = {
		...portableProfile.routes[0]!.tools[0]!,
		callable: "acme_staging.orders_get",
		name: "get_order",
		bind: { orderId: "$context.params.orderId" },
	};
	const boundWrite = {
		...boundRead,
		callable: "acme_staging.orders_update",
		name: "update_order",
		bind: { orderId: "$context.entity.id" },
		annotations: { readOnlyHint: false as const },
		action: {
			prepareCallable: "acme_staging.orders_preview_update",
			convergeCallable: "acme_staging.orders_get_after_update",
			confirmationTitle: "Update this order?",
			confirmationLabel: "Update order",
			prepareFields: ["orderId"],
			convergeFields: ["orderId"],
		},
	};
	const routed = {
		version: 1 as const,
		routes: [
			{ id: "orders", match: { pathname: "/orders" }, tools: [boundRead] },
			{
				id: "order_detail",
				match: { pathname: "/orders/:orderId", routeKey: "order-detail" },
				tools: [boundRead, boundWrite],
			},
		],
	};
	const assertion = {
		routeId: "order_detail",
		pathname: "/orders/42",
		routeKey: "order-detail",
		params: { orderId: "42" },
		entity: { type: "order", id: "42" },
	};

	it("signs one route and target for bound reads and confirmed actions", () => {
		const result = resolveProviderRouteAssertion(routed, assertion);
		expect(result?.profile.routes.map((route) => route.id)).toEqual([
			"order_detail",
		]);
		expect(result?.signedRoute.bindings).toEqual({
			"acme_staging.orders_get": { orderId: "42" },
			"acme_staging.orders_update": { orderId: "42" },
			"acme_staging.orders_preview_update": { orderId: "42" },
			"acme_staging.orders_get_after_update": { orderId: "42" },
		});
	});

	it.each([
		{ ...assertion, routeId: "orders" },
		{ ...assertion, pathname: "/orders/43", entity: undefined },
		{ ...assertion, routeKey: "another" },
		{ ...assertion, params: { orderId: "43" } },
		{ ...assertion, pathname: "//orders/42" },
		{ ...assertion, pathname: "/orders/42?orderId=43" },
	])("denies mismatched route or missing target %#", (attempt) => {
		expect(resolveProviderRouteAssertion(routed, attempt)).toBeNull();
	});

	it("denies a confirmed action projection that drops its signed target", () => {
		const unsafe = {
			...routed,
			routes: [
				{
					...routed.routes[1]!,
					tools: [
						boundRead,
						{
							...boundWrite,
							action: { ...boundWrite.action, prepareFields: [] },
						},
					],
				},
			],
		};
		expect(resolveProviderRouteAssertion(unsafe, assertion)).toBeNull();
	});
});

const installation = {
	id: INSTALLATION,
	providerOrganizationId: PROVIDER_ORG,
	providerApiKeyId: API_KEY,
	providerAppId: APP,
	externalTenantId: "1",
	customerOrganizationId: CUSTOMER_ORG,
	primaryWorkspaceId: WORKSPACE,
	primaryTediId: TEDI,
	allowedOrigin: "https://staging.acme.example",
	hostTenantArgument: "companyId",
	hostTenantNamespace: "acme_staging",
	status: "active",
};

function context(scopes = ["embedded:session"]): BaseContext {
	return {
		apiKey: {
			id: API_KEY,
			name: "Acme embedded sessions",
			organizationId: PROVIDER_ORG,
			scopes,
		},
		authType: "apikey",
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as unknown as CloudflareEnv,
		headers: new Headers(),
		organizationId: PROVIDER_ORG,
		rateLimiter: {} as RateLimit,
		url: new URL("https://api.test/rpc"),
	};
}

function client(scopes?: string[]) {
	return createRouterClient(router, { context: context(scopes) });
}

function input(externalTenantId = "1") {
	return {
		externalTenantId,
		conversationId: "77777777-7777-4777-8777-777777777777",
		hostOrganizationLabel: "Globex",
		hostRole: "owner",
		hostUserId: "1",
		hostUserLabel: "Owner",
	};
}

function withProvenance(provenance: unknown) {
	mocks.resolve.mockResolvedValue({ ...installation, provenance });
}

function expectIssuedWith(session: Record<string, unknown>) {
	expect(mocks.issue).toHaveBeenLastCalledWith(
		expect.anything(),
		expect.anything(),
		expect.objectContaining(session),
	);
}

function expectTenantLookup() {
	expect(mocks.resolve).toHaveBeenCalledWith(expect.anything(), {
		providerOrganizationId: PROVIDER_ORG,
		providerApiKeyId: API_KEY,
		externalTenantId: "1",
	});
}

describe("provider embedded session exchange", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.resolve.mockResolvedValue(installation);
		mocks.getWorkspace.mockResolvedValue({ id: WORKSPACE, status: "active" });
		mocks.getTedi.mockResolvedValue({
			id: TEDI,
			name: "Operator",
			organizationId: CUSTOMER_ORG,
			status: "active",
			retiredAt: null,
		});
		mocks.getOrganization.mockResolvedValue(null);
		mocks.providerApp.mockResolvedValue({ name: "Example app" });
		mocks.issue.mockResolvedValue({
			token: "browser-token",
			expiresAt: 1_800_000_000_000,
			actorCacheKey: "actor:globex-user-1",
			sessionKey: "embed:session",
			streamUrl: "https://globex-operator.tedi.tedix.dev/chat/stream",
		});
		mocks.portableAdmissions.mockResolvedValue([]);
		mocks.getInstallation.mockResolvedValue(installation);
	});

	it("checks provider-key scoped availability without creating sessions or usage", async () => {
		const sessions = client();
		await expect(
			sessions.getEmbeddedProviderAvailability(input()),
		).resolves.toEqual({ enabled: true });
		expectTenantLookup();
		expect(mocks.issue).not.toHaveBeenCalled();
	});

	it.each([
		["*", "getEmbeddedProviderAvailability"],
		["tedis:write", "createEmbeddedProviderSession"],
	] as const)("rejects a %s key for %s", async (scope, procedure) => {
		await expect(
			client([scope])[procedure]({ ...input(), hostUserId: "42" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.resolve).not.toHaveBeenCalled();
	});

	it("denies excluded users before issuing a session or allocating capacity", async () => {
		withProvenance({
			widgetAccess: {
				revision: 1,
				updatedAt: "2026-09-11",
				updatedBy: "admin",
				policy: {
					version: 1,
					enabled: true,
					users: "all",
					allowedUserIds: [],
					deniedUserIds: ["1"],
				},
			},
		});
		const sessions = client();
		await expect(
			sessions.getEmbeddedProviderAvailability(input()),
		).resolves.toEqual({ enabled: false });
		await expect(
			sessions.createEmbeddedProviderSession(input()),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.issue).not.toHaveBeenCalled();
	});

	it("derives the target and security constraints from the installation", async () => {
		await expect(
			client().createEmbeddedProviderSession(input()),
		).resolves.toMatchObject({
			installationId: INSTALLATION,
			workspaceId: WORKSPACE,
		});
		expectTenantLookup();
		expect(mocks.issue).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ id: TEDI }),
			expect.objectContaining({
				allowedOrigin: "https://staging.acme.example",
				hostOrganizationId: "1",
				hostTenantArgument: "companyId",
				hostTenantNamespace: "acme_staging",
				providerAppId: APP,
				providerAppName: "Example app",
				providerInstallationId: INSTALLATION,
			}),
		);
		expect(mocks.trackWidgetEvent.mock.lastCall?.[1]).toMatchObject({
			organizationId: CUSTOMER_ORG,
		});
	});

	it("forwards a valid installation turn quota and drops a malformed one", async () => {
		const sessions = client();
		withProvenance({ turnQuota: { visitorTurnsPerHour: 12 } });
		await sessions.createEmbeddedProviderSession(input());
		expectIssuedWith({ turnQuota: { visitorTurnsPerHour: 12 } });
		withProvenance({ turnQuota: { visitorTurnsPerHour: 0 } });
		await sessions.createEmbeddedProviderSession(input());
		expectIssuedWith({ turnQuota: undefined });
	});

	it("denies an unmapped Acme tenant instead of inheriting Globex", async () => {
		mocks.resolve.mockResolvedValue(undefined);
		const sessions = client();
		await expect(
			sessions.getEmbeddedProviderAvailability(input("8042")),
		).resolves.toEqual({ enabled: false });
		await expect(
			sessions.createEmbeddedProviderSession(input("8042")),
		).rejects.toThrow(/No active embedded Tedi installation/);
		expect(mocks.issue).not.toHaveBeenCalled();
	});

	it("passes only the authenticated provider's asserted route to session signing", async () => {
		const detail = {
			id: "order_detail",
			match: { pathname: "/orders/:orderId" },
			tools: [
				{
					...portableProfile.routes[0]!.tools[0]!,
					callable: "acme_staging.orders_get",
					name: "get_order",
					bind: { orderId: "$route.orderId" },
				},
			],
		};
		mocks.getOrganization.mockResolvedValue({
			id: PROVIDER_ORG,
			metadata: {
				tediWidget: {
					webMcpProfile: {
						version: 1,
						routes: [...portableProfile.routes, detail],
					},
				},
			},
		});
		mocks.portableAdmissions.mockResolvedValue([
			{ toolId: "orders_list", writeCapability: "read" },
			{ toolId: "orders_get", writeCapability: "read" },
		]);
		const sessions = client();
		await sessions.createEmbeddedProviderSession({
			...input(),
			portableRouteAssertion: {
				routeId: "order_detail",
				pathname: "/orders/42",
			},
		});
		expectIssuedWith({
			webMcpProfile: { version: 1, routes: [detail] },
			portableRoute: expect.objectContaining({
				id: "order_detail",
				bindings: { "acme_staging.orders_get": { orderId: "42" } },
			}),
		});
		mocks.issue.mockClear();
		withProvenance({ portableRouteAssertionRequired: true });
		for (const assertion of [
			{},
			{ portableRouteAssertion: { routeId: "orders", pathname: "/orders/42" } },
		]) {
			await expect(
				sessions.createEmbeddedProviderSession({ ...input(), ...assertion }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(mocks.issue).not.toHaveBeenCalled();
	});

	it("returns provider-scoped validation diagnostics without granting authority", async () => {
		mocks.portableAdmissions.mockResolvedValue([
			{ toolId: "orders_list", writeCapability: null },
		]);
		await expect(
			client(["apps:read"]).validatePortableWebMcpProfile({
				installationId: INSTALLATION,
				profile: portableProfile,
			}),
		).resolves.toMatchObject({ valid: false, admittedCallables: [] });
		expect(mocks.getInstallation).toHaveBeenCalledWith(expect.anything(), {
			organizationId: PROVIDER_ORG,
			installationId: INSTALLATION,
		});
	});

	it("refuses to publish a callable the installation gateway does not mount", async () => {
		await expect(
			client(["apps:write"]).publishPortableWebMcpProfile({
				installationId: INSTALLATION,
				expectedRevision: 0,
				profile: portableProfile,
				changeSummary: "Stale tool",
			}),
		).rejects.toThrow(
			"acme_staging.orders_list (not mounted on the installation gateway)",
		);
		expect(mocks.publishPortableProfile).not.toHaveBeenCalled();
	});

	it("lists only admitted read-only catalog tools", async () => {
		mocks.listPortableConfigurations.mockResolvedValue([
			{
				...installation,
				installationId: INSTALLATION,
				revision: 0,
				profile: null,
				history: [],
			},
		]);
		mocks.portableAdmissions.mockResolvedValue([
			{
				toolId: "orders_list",
				title: "Orders",
				description: "List orders",
				inputSchema: {
					type: "object",
					properties: { companyId: { type: "string" } },
				},
				writeCapability: "read",
			},
			{
				toolId: "orders_delete",
				inputSchema: { type: "object" },
				writeCapability: "destructive",
			},
		]);
		await expect(
			client(["apps:read"]).listPortableWebMcpConfigurations(),
		).resolves.toEqual([
			expect.objectContaining({
				installationId: INSTALLATION,
				eligibleTools: [
					expect.objectContaining({
						callable: "acme_staging.orders_list",
						inputSchema: { type: "object", properties: {} },
					}),
				],
			}),
		]);
	});
});

describe("automatic installation admission", () => {
	const request = {
		providerOrganizationId: PROVIDER_ORG,
		providerAppId: APP,
		providerApiKeyId: API_KEY,
		externalTenantId: "8042",
		allowedOrigin: installation.allowedOrigin,
		hostTenantArgument: "companyId",
		hostTenantNamespace: "acme_staging",
		customer: { name: "Garage", billingPlanKey: "business" as const },
	};
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.providerApp.mockResolvedValue({ id: APP });
		mocks.providerKey.mockResolvedValue({
			organizationId: PROVIDER_ORG,
			status: "active",
			environment: "live",
			scopes: ["embedded:session"],
		});
	});

	it("does not let the host session key create customer organizations", async () => {
		await expect(
			client().provisionProviderInstallation(request),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.ensureCustomer).not.toHaveBeenCalled();
	});

	it.each(["paused", "active"])(
		"repairs an existing %s installation without replacing its specification",
		async (status) => {
			const existing = {
				...installation,
				externalTenantId: "8042",
				status,
				provisionedBy: "test",
				provenance: null,
				createdAt: "2026-09-01T00:00:00Z",
				updatedAt: "2026-09-01T00:00:00Z",
				pausedAt: "2026-09-01T00:00:00Z",
			};
			mocks.findInstallation.mockResolvedValue(existing);
			expect(
				await client(["platform:admin"]).provisionProviderInstallation(request),
			).toEqual(existing);
			// The provider console uses the same early-return path, never overwriting audience or pause.
			const providerContext = {
				...context(),
				authType: "user" as const,
				apiKey: undefined,
				user: { sub: "provider-admin" },
			} as BaseContext;
			expect(
				await provisionInstallation(
					providerContext,
					{
						...request,
						provenance: { widgetAccess: { attempted: "replacement" } },
					},
					true,
				),
			).toEqual(existing);
			expect(mocks.ensureCustomer).not.toHaveBeenCalled();
			expect(mocks.createInstallation).not.toHaveBeenCalled();
			expect(mocks.ensureGateway).toHaveBeenCalledWith(
				expect.anything(),
				existing,
			);
		},
	);

	it("rejects mixed automatic and existing resource inputs", async () => {
		await expect(
			client(["platform:admin"]).provisionProviderInstallation({
				...request,
				customerOrganizationId: CUSTOMER_ORG,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.ensureCustomer).not.toHaveBeenCalled();
	});
});
