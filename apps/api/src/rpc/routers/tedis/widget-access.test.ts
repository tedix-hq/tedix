import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { DEFAULT_EMBEDDED_WIDGET_ACCESS } from "@tedix/api-contract/schemas/embedded-widget-access";
import type { BaseContext } from "../../orpc";
import { tedisOs } from "./helpers";
import {
	listWidgetAccessConfigurations,
	updateWidgetAccessConfiguration,
	previewWidgetAccess,
	authorizeEmbeddedWidgetAccess,
} from "./widget-access";
const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	tedis: vi.fn(),
	tedi: vi.fn(),
	gateway: vi.fn(),
	organization: vi.fn(),
	update: vi.fn(),
	get: vi.fn(),
	resolve: vi.fn(),
	audit: vi.fn(),
}));
vi.mock("../../audit-helpers", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../audit-helpers")>()),
	emitAuditEvent: mocks.audit,
}));
vi.mock("@tedix/db/queries/tedi-roster", () => ({
	getTedisByOrganization: mocks.tedis,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: mocks.tedi,
}));
vi.mock("../../../services/provider-installation-gateway", () => ({
	ensureProviderInstallationGateway: mocks.gateway,
}));
vi.mock("@tedix/db/queries/provider-installations", () => ({
	listProviderWidgetInstallations: mocks.list,
	updateProviderWidgetAccess: mocks.update,
	getProviderInstallationById: mocks.get,
	resolveActiveProviderInstallationForOutcome: mocks.resolve,
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: mocks.organization,
}));
const router = tedisOs.router({
	listWidgetAccessConfigurations,
	updateWidgetAccessConfiguration,
	previewWidgetAccess,
	authorizeEmbeddedWidgetAccess,
});
const id = "33333333-3333-4333-8333-333333333333";
const appId = "88888888-8888-4888-8888-888888888888";
const row = {
	id,
	primaryTediId: "44444444-4444-4444-8444-444444444444",
	customerOrganizationId: "customer-8042",
	externalTenantId: "8042",
	allowedOrigin: "https://staging.acme.example",
	status: "active",
	provenance: null,
};
const policy = { ...DEFAULT_EMBEDDED_WIDGET_ACCESS, enabled: false };
function context(authType: "user" | "apikey", grants: string[]): BaseContext {
	return {
		authType,
		db: {},
		env: { ENVIRONMENT: "test" },
		headers: new Headers(),
		organizationId: "provider-1",
		url: new URL("https://api.test/rpc"),
		...(authType === "user"
			? {
					user: {
						sub: "admin",
						permissions: grants,
						roles: [],
						aud: "test",
						dct: "tenant",
						exp: 2,
						iat: 1,
						iss: "test",
					},
				}
			: {
					apiKey: {
						id: "key",
						name: "test",
						organizationId: "provider-1",
						scopes: grants,
					},
				}),
	} as BaseContext;
}
function widgetClient(authType: "user" | "apikey", grants: string[]) {
	return createRouterClient(router, { context: context(authType, grants) });
}

const installation = { organizationId: "provider-1", installationId: id };
const updateInput = { installationId: id, expectedRevision: 2, policy };
const adminClient = () => widgetClient("user", ["settings:manage"]);

function selectTedi(tediId: string) {
	return {
		...updateInput,
		policy: {
			...policy,
			tediSelection: { defaultTediId: tediId, allowedTediIds: [tediId] },
		},
	};
}

function disabledInstallation(revision: number) {
	return {
		...row,
		provenance: {
			widgetAccess: {
				revision,
				policy,
				updatedBy: "admin",
				updatedAt: "2026-12-19",
			},
		},
	};
}

beforeEach(() => {
	vi.resetAllMocks();
	const activeTedi = {
		id: row.primaryTediId,
		name: "Operator",
		status: "active",
		retiredAt: null,
	};
	mocks.tedis.mockResolvedValue([activeTedi]);
	mocks.tedi.mockResolvedValue(activeTedi);
	mocks.get.mockResolvedValue(row);
	mocks.audit.mockResolvedValue(undefined);
});

describe("provider widget access", () => {
	it("lists the provider's installations with customer business names", async () => {
		mocks.list.mockResolvedValue([row]);
		mocks.organization.mockResolvedValue({ name: "Acme" });
		const result = await widgetClient("user", [
			"apps:read",
		]).listWidgetAccessConfigurations({});
		expect(mocks.list).toHaveBeenCalledWith({}, installation.organizationId);
		expect(mocks.organization).toHaveBeenCalledWith(
			{},
			row.customerOrganizationId,
		);
		expect(result.data[0]?.businessName).toBe("Acme");
	});

	it.each(["user", "apikey"] as const)(
		"rejects widget updates from a read-only %s",
		async (authType) => {
			await expect(
				widgetClient(authType, ["apps:read"]).updateWidgetAccessConfiguration(
					updateInput,
				),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(mocks.update).not.toHaveBeenCalled();
		},
	);

	it("hides installations outside the authenticated provider during preview", async () => {
		mocks.get.mockResolvedValue(undefined);
		await expect(
			widgetClient("user", ["apps:read"]).previewWidgetAccess({
				installationId: id,
				hostUserId: "6190",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.get).toHaveBeenCalledWith({}, installation);
	});

	it("scopes policy publishes to the provider and audits only the successful write", async () => {
		const client = adminClient();
		mocks.update
			.mockResolvedValueOnce(disabledInstallation(3))
			.mockResolvedValueOnce("conflict");
		await client.updateWidgetAccessConfiguration(updateInput);
		expect(mocks.get).toHaveBeenCalledWith({}, installation);
		expect(mocks.update).toHaveBeenCalledWith(
			{},
			expect.objectContaining(installation),
		);
		expect(mocks.audit).toHaveBeenCalledWith(
			{},
			expect.objectContaining({
				organizationId: installation.organizationId,
				actorId: "admin",
				action: "provider_installation.widget_access.updated",
				resourceId: id,
				metadata: expect.objectContaining({ revision: 3 }),
			}),
		);

		await expect(
			client.updateWidgetAccessConfiguration(updateInput),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.audit).toHaveBeenCalledTimes(1);
	});

	it("rejects a selection outside the customer roster before provisioning or saving", async () => {
		await expect(
			adminClient().updateWidgetAccessConfiguration(
				selectTedi("55555555-5555-4555-8555-555555555555"),
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.tedis).toHaveBeenCalledWith({}, row.customerOrganizationId);
		expect(mocks.gateway).not.toHaveBeenCalled();
		expect(mocks.update).not.toHaveBeenCalled();
	});

	it("does not publish a choice when gateway preparation fails", async () => {
		mocks.gateway.mockRejectedValueOnce(new Error("gateway unavailable"));
		await expect(
			adminClient().updateWidgetAccessConfiguration(
				selectTedi(row.primaryTediId),
			),
		).rejects.toThrow("gateway unavailable");
		expect(mocks.update).not.toHaveBeenCalled();
	});

	it("rechecks current policy for an existing identity and forbids direct callers", async () => {
		const input = {
			installationId: id,
			providerAppId: appId,
			externalTenantId: row.externalTenantId,
			allowedOrigin: row.allowedOrigin,
			hostUserId: "6190",
		};
		await expect(
			adminClient().authorizeEmbeddedWidgetAccess(input),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		const client = createRouterClient(router, {
			context: {
				...context("user", []),
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": row.customerOrganizationId,
					"X-Tedix-Tedi-Id": "demo-worker",
				}),
			},
		});
		mocks.resolve
			.mockResolvedValueOnce(row)
			.mockResolvedValueOnce(disabledInstallation(1));
		expect((await client.authorizeEmbeddedWidgetAccess(input)).allowed).toBe(
			true,
		);
		expect(await client.authorizeEmbeddedWidgetAccess(input)).toMatchObject({
			allowed: false,
			reason: "access_disabled",
			revision: 1,
		});
		expect(mocks.resolve).toHaveBeenLastCalledWith(
			{},
			expect.objectContaining({
				customerOrganizationId: row.customerOrganizationId,
				primaryTediId: "demo-worker",
				installationId: id,
				externalTenantId: row.externalTenantId,
				allowedOrigin: row.allowedOrigin,
			}),
		);
	});
});
