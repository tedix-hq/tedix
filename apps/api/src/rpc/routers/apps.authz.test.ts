import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { createAppWithId } from "@tedix/db/queries/app-records";
import { getAuditEventsByResource } from "@tedix/db/queries/audit/search";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { bindTestContexts } from "../test-context";
import { appsContractRouter } from "./apps";

const gatewayMocks = vi.hoisted(() => ({
	appById: vi.fn(),
	appByDomain: vi.fn(),
	aggregateLinkTargets: vi.fn(async () => [{ id: "cms-base", slug: "cms" }]),
	records: vi.fn(),
	gateways: vi.fn(),
	bundleSummary: vi.fn(),
	write: vi.fn(),
	appBySlug: vi.fn(),
	update: vi.fn(),
	purgeAggregate: vi.fn(),
}));
vi.mock("@tedix/db/queries/apps", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getAppsByOrganization: gatewayMocks.records,
	getAppBySlugForOrg: gatewayMocks.appBySlug,
}));
vi.mock("@tedix/db/queries/member-memberships", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getOrganizationAggregatorGateways: gatewayMocks.gateways,
}));
vi.mock("@tedix/db/queries/tenant-bundles", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getTenantBundleSummary: gatewayMocks.bundleSummary,
}));
vi.mock("@tedix/db/queries/app-records", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getAppById: gatewayMocks.appById,
	getAppByDomain: gatewayMocks.appByDomain,
}));
vi.mock("@tedix/db/queries/app-gateway-membership", async (original) => ({
	...(await original<Record<string, unknown>>()),
	setAppGatewayMembership: gatewayMocks.write,
	upsertCmsGatewayMember: gatewayMocks.update,
}));

vi.mock("@tedix/db/queries/aggregate-app-links", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getAggregateAppLinkTargets: gatewayMocks.aggregateLinkTargets,
}));
vi.mock("../../lib/mcp-cache-invalidation", () => ({
	purgeMcpAggregateCache: gatewayMocks.purgeAggregate,
}));

const APP_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";

const { userContext, apiKeyContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/apps",
});

beforeEach(() => {
	gatewayMocks.appById.mockReset();
});

describe("app hostname routing", () => {
	it("resolves domains only for the MCP routing service", async () => {
		const domain = "mcp.other.example";
		const app = {
			id: APP_ID,
			organizationId: "org-other",
			name: "Other app",
			slug: "other-app",
			visibility: "private",
			domain: "other.example",
		};
		gatewayMocks.appByDomain.mockReset().mockResolvedValueOnce({
			...app,
			primaryDomain: app.domain,
		});
		const binding = {
			...userContext({
				organizationId: "system",
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Tedi-Scopes": "apps:read",
				},
			}),
			user: undefined,
		};
		for (const context of [
			userContext({ userRole: "member", permissions: ["apps:read"] }),
			binding,
			{
				...binding,
				serviceBindingPrincipal: "mcp-edge" as const,
				tediId: "forwarded-tedi",
			},
		]) {
			const client = createRouterClient(appsContractRouter, { context });
			await expect(client.getByDomain({ domain })).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
		}
		expect(gatewayMocks.appByDomain).not.toHaveBeenCalled();

		const client = createRouterClient(appsContractRouter, {
			context: { ...binding, serviceBindingPrincipal: "mcp-edge" },
		});
		await expect(client.getByDomain({ domain })).resolves.toEqual({ app });
		await expect(
			client.getByDomain({ domain: "missing.example" }),
		).resolves.toEqual({ app: null });
	});
});

describe("apps authorization-plane composition", () => {
	it("returns the same provisioning error for missing and unauthorized aggregate apps", async () => {
		const core = await migratedCoreFixture();
		const db = core.db;
		const client = createRouterClient(appsContractRouter, {
			context: userContext({ db, permissions: ["apps:create"] }),
		});
		const foreignApp = {
			id: APP_ID,
			slug: "source",
			organizationId: "org-other",
		};
		gatewayMocks.aggregateLinkTargets
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([foreignApp]);
		gatewayMocks.appById.mockResolvedValueOnce(foreignApp);

		for (const appId of [
			"a8927fc9-a430-4663-958d-d7622082b614",
			foreignApp.id,
		]) {
			await expect(
				client.provision({
					name: "Aggregator",
					slug: "aggregator",
					aggregateApps: [{ appId, slug: "source" }],
				}),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: "aggregateApps references an unavailable app.",
			});
		}
	});

	it("does not let an app creator publish an organization credential allowance", async () => {
		const client = createRouterClient(appsContractRouter, {
			context: userContext({ permissions: ["apps:create"] }),
		});
		await expect(
			client.create({
				name: "Store",
				metadata: {
					mcpConfig: {
						authMode: "public",
						poppyConnection: {
							providerId: "example",
							mcpServerUrl: "https://provider.example/mcp",
							tools: { search_products: "search" },
						},
					},
				},
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("requires apps:read on both user and API-key planes", async () => {
		for (const context of [
			userContext({ permissions: [] }),
			apiKeyContext({ scopes: [] }),
		]) {
			const client = createRouterClient(appsContractRouter, { context });
			await expect(client.list({})).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
	});

	it("rejects read-only users and API keys from app writes", async () => {
		for (const context of [
			userContext({ permissions: ["apps:read"] }),
			apiKeyContext({ scopes: ["apps:read"] }),
		]) {
			const client = createRouterClient(appsContractRouter, { context });
			await expect(
				client.createConfigVersion({ appId: APP_ID, config: {} }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				client.setGatewayMembership({ appId: APP_ID, enabled: true }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
	});

	it("stores the authenticated caller for every config-version write", async () => {
		const core = await migratedCoreFixture();
		await seedCoreOrganizations(core.db, "org-1");
		await core.engine.query(
			"INSERT INTO apps (id, organization_id, name, slug) VALUES ($1, $2, $3, $4)",
			[APP_ID, "org-1", "Config app", "config-app"],
		);
		const db = core.db;
		gatewayMocks.appById.mockResolvedValue({ organizationId: "org-1" });

		const author = createRouterClient(appsContractRouter, {
			context: userContext({
				db,
				userId: "author-id",
				permissions: ["apps:read", "apps:update"],
			}),
		});
		const publisher = createRouterClient(appsContractRouter, {
			context: apiKeyContext({ db, scopes: ["apps:write"] }),
		});
		const activator = createRouterClient(appsContractRouter, {
			context: {
				...userContext({
					db,
					headers: {
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Id": "tedi-1",
						"X-Tedix-Tedi-Scopes": "apps:write",
					},
				}),
				user: undefined,
				serviceBindingPrincipal: "mcp-edge",
			},
		});

		const draft = { appId: APP_ID, config: {}, createdBy: "another-id" };
		const version = await author.createConfigVersion(draft);
		const target = { appId: APP_ID, versionId: version.id };
		const publish = { ...target, publishedBy: "another-id" };
		const activate = { ...target, activatedBy: "another-id" };
		await publisher.publishConfigVersion(publish);
		await activator.activateConfigVersion(activate);

		expect(await author.listConfigVersions({ appId: APP_ID })).toEqual([
			expect.objectContaining({
				id: version.id,
				createdBy: "author-id",
				publishedBy: "key-1",
				activatedBy: "tedi-1",
			}),
		]);
	});
});

describe("app config version writes", () => {
	it("reports unknown versions and refuses to activate a draft", async () => {
		const core = await migratedCoreFixture();
		const db = core.db;
		await seedCoreOrganizations(db, "org-1");
		const app = await createAppWithId(db, {
			id: APP_ID,
			organizationId: "org-1",
			name: "Versioned app",
			slug: "versioned-app",
		});
		gatewayMocks.appById.mockResolvedValue(app);
		const client = createRouterClient(appsContractRouter, {
			context: userContext({ db, permissions: ["apps:update"] }),
		});
		const missing = { appId: APP_ID, versionId: crypto.randomUUID() };
		const notFound = { code: "NOT_FOUND", message: "Config version not found" };
		await expect(client.publishConfigVersion(missing)).rejects.toMatchObject(
			notFound,
		);
		await expect(client.activateConfigVersion(missing)).rejects.toMatchObject(
			notFound,
		);
		const draft = await client.createConfigVersion({
			appId: APP_ID,
			config: {},
		});
		await expect(
			client.activateConfigVersion({ appId: APP_ID, versionId: draft.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("tenant gateway membership", () => {
	const gatewayId = "841351cc-cbec-413c-bdc3-c313c118f39d";
	const gateway = {
		id: gatewayId,
		name: "Gateway",
		slug: "org-unified",
		metadata: { mcpConfig: {} },
	};
	const installed = {
		id: APP_ID,
		slug: "initech-org",
		catalogAppId: "catalog",
		sourceAppId: "base",
		visibility: "private",
	};
	beforeEach(() => {
		gatewayMocks.records.mockReset().mockResolvedValue([gateway, installed]);
		gatewayMocks.gateways
			.mockReset()
			.mockResolvedValue(new Map([["org-1", { slug: "org-unified" }]]));
		gatewayMocks.write.mockReset().mockResolvedValue([{ id: gatewayId }]);
	});
	const client = (db?: ReturnType<typeof createDbClient>) =>
		createRouterClient(appsContractRouter, {
			context: userContext({ db, permissions: ["apps:read", "apps:update"] }),
		});

	async function auditDb() {
		return (await migratedCoreFixture()).db;
	}

	async function expectMembershipAudit(
		db: Awaited<ReturnType<typeof auditDb>>,
		enabled: boolean,
	) {
		const rows = await getAuditEventsByResource(db, "org-1", "app", APP_ID);
		expect(rows).toEqual([
			expect.objectContaining({
				actorId: "user-1",
				actorType: "user",
				action: enabled
					? "app.gateway_membership.enabled"
					: "app.gateway_membership.disabled",
				resourceType: "app",
				resourceId: APP_ID,
				metadata: expect.objectContaining({ gatewayId, enabled }),
			}),
		]);
	}

	it("resolves only the caller's canonical gateway and installed app", async () => {
		await expect(
			client().getGatewayMembership({ appId: APP_ID }),
		).resolves.toEqual({
			gateway: { id: gatewayId, name: "Gateway", slug: "org-unified" },
			enabled: false,
			unavailableReason: null,
		});
		const db = await auditDb();
		await expect(
			client(db).setGatewayMembership({ appId: APP_ID, enabled: true }),
		).resolves.toEqual({ success: true });
		await expectMembershipAudit(db, true);
		expect(gatewayMocks.records).toHaveBeenCalledWith(
			expect.anything(),
			"org-1",
		);
		expect(gatewayMocks.write).toHaveBeenCalledWith(
			expect.anything(),
			"org-1",
			gatewayId,
			{ appId: APP_ID, slug: "initech-org" },
			true,
		);
	});

	it("mounts a custom app by id for gateway discovery with its tool policy intact", async () => {
		const { db, engine } = await migratedCoreFixture();
		await seedCoreOrganizations(db, "org-1");
		await engine.exec(`
			INSERT INTO apps (id, organization_id, slug, name, metadata) VALUES
				('${gatewayId}', 'org-1', 'org-unified', 'Gateway', '{"mcpConfig":{"authMode":"authenticated","codeMode":true}}'),
				('${APP_ID}', 'org-1', 'custom-app', 'Custom app', NULL);
			INSERT INTO app_tools (id, app_id, tool_id, tool_type_id, title, auth_required, write_capability) VALUES
				('custom-tool', '${APP_ID}', 'change_record', 'rpc', 'Change record', true, 'write');
		`);
		const { getAppsByOrganization } = await vi.importActual<
			typeof import("@tedix/db/queries/apps")
		>("@tedix/db/queries/apps");
		const { setAppGatewayMembership } = await vi.importActual<
			typeof import("@tedix/db/queries/app-gateway-membership")
		>("@tedix/db/queries/app-gateway-membership");
		gatewayMocks.records.mockImplementation(getAppsByOrganization);
		gatewayMocks.write.mockImplementation(setAppGatewayMembership);

		const owner = client(db);
		const edge = createRouterClient(appsContractRouter, {
			context: {
				...userContext({
					db,
					headers: {
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Scopes": "apps:read",
					},
				}),
				user: undefined,
				serviceBindingPrincipal: "mcp-edge",
			},
		});
		const members = async () => {
			const { results } = await edge.getBySlugsWithTools({
				apps: [{ slug: gateway.slug, hostOrganizationId: "org-1" }],
			});
			return results[0]?.app?.metadata?.mcpConfig?.aggregateApps ?? [];
		};
		await expect(
			owner.getGatewayMembership({ appId: APP_ID }),
		).resolves.toMatchObject({
			enabled: false,
			unavailableReason: null,
		});
		expect(await members()).toEqual([]);
		await owner.setGatewayMembership({ appId: APP_ID, enabled: true });
		await expectMembershipAudit(db, true);
		const mounted = await members();
		expect(mounted).toEqual([{ appId: APP_ID, slug: "custom-app" }]);
		const { results } = await edge.getBySlugsWithTools({
			apps: mounted.map(({ appId, slug }) => ({
				appId,
				slug,
				hostOrganizationId: "org-1",
				projection: "contract" as const,
			})),
		});
		expect(results[0]?.tools).toEqual([
			expect.objectContaining({
				toolId: "change_record",
				authRequired: true,
				writeCapability: "write",
			}),
		]);
		expect(gatewayMocks.purgeAggregate).toHaveBeenCalledWith(
			expect.anything(),
			"gateway-membership-changed",
		);
		await owner.setGatewayMembership({ appId: APP_ID, enabled: false });
		expect(await members()).toEqual([]);
	});

	it("lists every installed app membership in one tenant-scoped read", async () => {
		gatewayMocks.records.mockResolvedValue([
			{
				...gateway,
				metadata: {
					mcpConfig: { aggregateApps: [{ slug: installed.slug }] },
				},
			},
			installed,
		]);
		await expect(client().listGatewayMemberships({})).resolves.toEqual({
			gateway: { id: gatewayId, name: "Gateway", slug: "org-unified" },
			memberships: [
				{ appId: gatewayId, enabled: false },
				{ appId: APP_ID, enabled: true },
			],
		});
		expect(gatewayMocks.records).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			"org-1",
		);
	});
	it("rejects a foreign or missing app and self-inclusion", async () => {
		gatewayMocks.records.mockResolvedValue([gateway]);
		await expect(
			client().setGatewayMembership({ appId: APP_ID, enabled: true }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			client().setGatewayMembership({ appId: gatewayId, enabled: true }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(gatewayMocks.write).not.toHaveBeenCalled();
	});
	it.each([
		{ slug: gateway.slug },
		{ appId: gatewayId, slug: "old-gateway-slug" },
	])(
		"rejects a custom app that already links to the gateway via %j",
		async (entry) => {
			gatewayMocks.records.mockResolvedValue([
				gateway,
				{
					id: APP_ID,
					slug: "custom-app",
					metadata: { mcpConfig: { aggregateApps: [entry] } },
				},
			]);
			await expect(
				client().getGatewayMembership({ appId: APP_ID }),
			).resolves.toMatchObject({
				enabled: false,
				unavailableReason: expect.stringContaining("Remove the link back"),
			});
			await expect(
				client().setGatewayMembership({ appId: APP_ID, enabled: true }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(gatewayMocks.write).not.toHaveBeenCalled();
		},
	);
	it("enables a CMS authoring proxy under its site prefix", async () => {
		const proxy = {
			id: APP_ID,
			slug: "cms-acme",
			organizationId: "org-1",
			visibility: "private",
			metadata: {
				mcpConfig: {
					authMode: "authenticated",
					codeMode: true,
					expectedAudience: "https://cms-acme.mcp.tedix.dev/mcp",
					aggregateApps: [{ appId: "cms-base", slug: "cms" }],
				},
			},
		};
		gatewayMocks.update.mockResolvedValue([{ id: gatewayId }]);
		gatewayMocks.records.mockResolvedValue([gateway, proxy]);
		gatewayMocks.appBySlug.mockResolvedValue({
			...gateway,
			organizationId: "org-1",
		});
		const { db, engine } = await migratedCoreFixture();
		await engine.exec(`
			INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'One', 'one');
			INSERT INTO apps (id, organization_id, slug, name) VALUES ('${APP_ID}', 'org-1', 'cms-acme', 'Acme CMS');
			INSERT INTO cms_sites (id, organization_id, slug, name, canonical_url, authoring_app_id) VALUES ('site-1', 'org-1', 'acme-main', 'Acme', 'https://acme.example', '${APP_ID}');
		`);
		await expect(
			client(db).setGatewayMembership({ appId: APP_ID, enabled: true }),
		).resolves.toEqual({ success: true });
		await expectMembershipAudit(db, true);
		expect(gatewayMocks.update).toHaveBeenCalledWith(
			expect.anything(),
			"org-1",
			gatewayId,
			{
				appId: APP_ID,
				slug: proxy.slug,
				prefix: "cms_acme_main",
			},
		);
		expect(gatewayMocks.purgeAggregate).toHaveBeenCalled();
	});

	it("allows removal of a disabled app but rejects enabling it", async () => {
		gatewayMocks.records.mockResolvedValue([
			gateway,
			{ id: APP_ID, slug: "custom-app", visibility: "disabled" },
		]);
		await expect(
			client().getGatewayMembership({ appId: APP_ID }),
		).resolves.toMatchObject({
			enabled: false,
			unavailableReason: expect.stringContaining("change Visibility"),
		});
		await expect(
			client().setGatewayMembership({ appId: APP_ID, enabled: true }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const db = await auditDb();
		await expect(
			client(db).setGatewayMembership({ appId: APP_ID, enabled: false }),
		).resolves.toEqual({ success: true });
		await expectMembershipAudit(db, false);
	});
});
