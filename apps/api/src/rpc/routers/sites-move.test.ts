import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getSite: vi.fn(),
	getSiteByApp: vi.fn(),
	listSites: vi.fn(),
	moveSite: vi.fn(),
	setAuthoringApp: vi.fn(),
	getAppBySlugForOrg: vi.fn(),
	listAppSlugCandidates: vi.fn(),
	createApp: vi.fn(),
	deleteApp: vi.fn(),
	upsertCmsGatewayMember: vi.fn(),
	getOrganizationById: vi.fn(),
	getOrganizationFeatures: vi.fn(),
	getGateways: vi.fn(),
	audit: vi.fn(),
	purgeAggregate: vi.fn(),
}));

vi.mock("@tedix/db/queries/cms-sites/records", () => ({
	getCmsSiteByAuthoringApp: mocks.getSiteByApp,
	getCmsSiteByIdForOrganization: mocks.getSite,
	listCmsSitesByOrganization: mocks.listSites,
	moveCmsSiteToOrganization: mocks.moveSite,
	setCmsSiteAuthoringApp: mocks.setAuthoringApp,
}));
vi.mock("@tedix/db/queries/app-records", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/app-records")>()),
	createApp: mocks.createApp,
	deleteApp: mocks.deleteApp,
}));
vi.mock("@tedix/db/queries/app-gateway-membership", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/app-gateway-membership")
	>()),
	upsertCmsGatewayMember: mocks.upsertCmsGatewayMember,
}));
const CMS_APP = { id: "77777777-7777-4777-8777-777777777777", slug: "cms" };
vi.mock("@tedix/db/queries/aggregate-app-links", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/aggregate-app-links")
	>()),
	getAggregateAppLinkTargets: vi.fn(async () => [CMS_APP]),
}));
vi.mock("@tedix/db/queries/apps", () => ({
	getAppBySlugForOrg: mocks.getAppBySlugForOrg,
}));
vi.mock("@tedix/db/queries/app-reference-maintenance", () => ({
	listAppSlugCandidates: mocks.listAppSlugCandidates,
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: mocks.getOrganizationById,
}));
vi.mock("@tedix/db/queries/organizations/features", () => ({
	getOrganizationFeatures: mocks.getOrganizationFeatures,
}));
vi.mock("@tedix/db/queries/member-memberships", () => ({
	getOrganizationAggregatorGateways: mocks.getGateways,
}));
vi.mock("../../lib/mcp-cache-invalidation", () => ({
	purgeMcpAggregateCache: mocks.purgeAggregate,
}));
vi.mock("../audit-helpers", async (importOriginal) => ({
	...(await importOriginal<typeof import("../audit-helpers")>()),
	emitAuditEvent: mocks.audit,
}));

import { moveCmsSiteProcedure } from "./sites-move";
import { sitesOs } from "./sites-shared";

const SOURCE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TARGET = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const site = {
	id: "11111111-1111-4111-8111-111111111111",
	slug: "acme",
	name: "Acme",
	authoringAppId: "22222222-2222-4222-8222-222222222222",
};
const oldApp = { id: site.authoringAppId, organizationId: SOURCE };
const newApp = {
	id: "33333333-3333-4333-8333-333333333333",
	organizationId: TARGET,
	slug: "cms-acme",
	visibility: "private",
	metadata: {
		mcpConfig: {
			authMode: "authenticated",
			codeMode: true,
			expectedAudience: "https://cms-acme.mcp.tedix.dev/mcp",
			aggregateApps: [{ appId: CMS_APP.id, slug: "cms" }],
		},
	},
};
const targetGateway = {
	id: "gateway-target",
	organizationId: TARGET,
	slug: "target-unified",
};
const input = {
	siteId: site.id,
	targetOrganizationId: TARGET,
	confirmation: "acme",
};

function client(platform = true) {
	const context = {
		authType: "user",
		db: {} as BaseContext["db"],
		env: {} as CloudflareEnv,
		headers: new Headers(),
		organizationId: SOURCE,
		url: new URL("https://api.tedix.test/rpc/sites"),
		user: {
			aud: "test",
			dct: "tenant",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions: ["settings:manage"],
			roles: [],
			scope: platform ? "platform:admin" : "",
			sub: "owner-1",
		},
	} as BaseContext;
	return createRouterClient(sitesOs.router({ moveCms: moveCmsSiteProcedure }), {
		context,
	});
}

/** The site is in the source until the move query runs, then in the target. */
function siteStartsIn(organizationId: string) {
	let current = { ...site, organizationId };
	mocks.getSite.mockImplementation(
		async (_db: unknown, key: { organizationId: string }) =>
			key.organizationId === current.organizationId ? current : null,
	);
	mocks.moveSite.mockImplementation(async () => {
		current = { ...current, organizationId: TARGET };
		return true;
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getOrganizationById.mockResolvedValue({ id: TARGET, slug: "target" });
	mocks.getOrganizationFeatures.mockResolvedValue({ maxCmsSites: 5 });
	mocks.listSites.mockResolvedValue([]);
	mocks.setAuthoringApp.mockResolvedValue(true);
	mocks.createApp.mockResolvedValue(newApp);
	mocks.upsertCmsGatewayMember.mockResolvedValue([{ id: targetGateway.id }]);
	mocks.getGateways.mockResolvedValue(
		new Map([[TARGET, { slug: targetGateway.slug, customMcpDomain: null }]]),
	);
	mocks.getAppBySlugForOrg.mockImplementation(
		async (_db: unknown, slug: string) =>
			slug === targetGateway.slug ? targetGateway : null,
	);
	mocks.listAppSlugCandidates.mockResolvedValue(
		new Map([["cms-acme", [oldApp]]]),
	);
});

describe("moveCms", () => {
	it("requires a platform administrator", async () => {
		siteStartsIn(SOURCE);
		await expect(client(false).moveCms(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.moveSite).not.toHaveBeenCalled();
	});

	it("moves the site, replaces its authoring app and keeps gateway availability", async () => {
		siteStartsIn(SOURCE);
		await expect(client().moveCms(input)).resolves.toEqual({
			siteId: site.id,
			slug: "acme",
			organizationId: TARGET,
			authoringAppId: newApp.id,
			gatewayLinked: true,
		});
		expect(mocks.moveSite).toHaveBeenCalledWith(
			{},
			{ id: site.id, fromOrganizationId: SOURCE, toOrganizationId: TARGET },
		);
		expect(mocks.deleteApp).toHaveBeenCalledWith({}, oldApp.id);
		expect(mocks.createApp).toHaveBeenCalledWith(
			{},
			expect.objectContaining({ organizationId: TARGET, slug: "cms-acme" }),
		);
		expect(mocks.setAuthoringApp).toHaveBeenCalledWith(
			{},
			{ id: site.id, organizationId: TARGET, authoringAppId: newApp.id },
		);
		expect(mocks.upsertCmsGatewayMember).toHaveBeenCalledWith(
			{},
			TARGET,
			targetGateway.id,
			{
				appId: newApp.id,
				slug: newApp.slug,
				prefix: "cms_acme",
			},
		);
		expect(mocks.purgeAggregate).toHaveBeenCalled();
		expect(
			mocks.audit.mock.calls.map(([, event]) => event.organizationId).sort(),
		).toEqual([SOURCE, TARGET]);
	});

	it("finishes a move that stopped after the site row changed owner", async () => {
		siteStartsIn(TARGET);
		mocks.listAppSlugCandidates.mockResolvedValue(new Map());
		mocks.getGateways.mockResolvedValue(new Map());
		await expect(client().moveCms(input)).resolves.toMatchObject({
			authoringAppId: newApp.id,
			gatewayLinked: false,
		});
		expect(mocks.upsertCmsGatewayMember).not.toHaveBeenCalled();
		expect(mocks.moveSite).not.toHaveBeenCalled();
		expect(mocks.deleteApp).not.toHaveBeenCalled();
		expect(mocks.createApp).toHaveBeenCalledOnce();
		expect(mocks.purgeAggregate).toHaveBeenCalled();
	});

	it("deletes nothing when another organization also has the authoring slug", async () => {
		siteStartsIn(TARGET);
		mocks.listAppSlugCandidates.mockResolvedValue(
			new Map([
				["cms-acme", [oldApp, { id: "foreign", organizationId: "other" }]],
			]),
		);
		await expect(client().moveCms(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.deleteApp).not.toHaveBeenCalled();
		expect(mocks.createApp).not.toHaveBeenCalled();
	});

	it("leaves everything in place when the site cannot move", async () => {
		siteStartsIn(SOURCE);
		mocks.moveSite.mockResolvedValue(false);
		await expect(client().moveCms(input)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(mocks.deleteApp).not.toHaveBeenCalled();
		expect(mocks.createApp).not.toHaveBeenCalled();
	});

	it("refuses the wrong confirmation and a full target", async () => {
		siteStartsIn(SOURCE);
		await expect(
			client().moveCms({ ...input, confirmation: "other" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		mocks.getOrganizationFeatures.mockResolvedValue({ maxCmsSites: 1 });
		mocks.listSites.mockResolvedValue([{ id: "existing" }]);
		await expect(client().moveCms(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.moveSite).not.toHaveBeenCalled();
	});
});
