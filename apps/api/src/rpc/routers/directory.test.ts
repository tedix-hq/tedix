import { createRouterClient } from "@orpc/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getUserOrganizationMemberships: vi.fn(),
	getOrganizationAggregatorGateways: vi.fn(),
	getMemberByUserId: vi.fn(),
	getOrganizationById: vi.fn(),
	getOrganizationSurfaceSignals: vi.fn(),
}));

vi.mock("@tedix/db/queries/member-memberships", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/member-memberships")
	>()),
	getUserOrganizationMemberships: mocks.getUserOrganizationMemberships,
	getOrganizationAggregatorGateways: mocks.getOrganizationAggregatorGateways,
}));
vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-reads")>()),
	getMemberByUserId: mocks.getMemberByUserId,
}));

vi.mock("@tedix/db/queries/organizations/records", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organizations/records")
	>()),
	getOrganizationById: mocks.getOrganizationById,
}));

vi.mock("@tedix/db/queries/tenant-directory", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/tenant-directory")
	>()),
	getOrganizationSurfaceSignals: mocks.getOrganizationSurfaceSignals,
}));

import { directoryContractRouter } from "./directory";

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const SUBJECT = "user-1";
const organization = {
	id: ORG_A,
	slug: "acme",
	name: "Acme",
	descopeTenantId: "T-acme",
	features: { os: true },
};

const membership = {
	member: { role: "member" },
	organizationId: ORG_A,
	organizationName: organization.name,
	organizationSlug: organization.slug,
	organizationLogoUrl: null,
	descopeTenantId: organization.descopeTenantId,
};
const gateway = { slug: "unified", customMcpDomain: null };
const disabledSurface = {
	provisioned: false,
	canonicalUrl: null,
	handoffUrl: null,
};

function createContext(): BaseContext {
	return {
		authType: "user",
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "production" } as CloudflareEnv,
		headers: new Headers(),
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/directory"),
		user: {
			aud: "test",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			sub: SUBJECT,
			permissions: [],
			roles: [],
		},
	} as BaseContext;
}

function createClient(context = createContext()) {
	return createRouterClient(directoryContractRouter, { context });
}

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	mocks.getOrganizationAggregatorGateways.mockResolvedValue(new Map());
	mocks.getOrganizationSurfaceSignals.mockResolvedValue(new Map());
});

describe("directory.listMyWorkspaces", () => {
	it.each([
		["owner", false, "legacy-tenant", true],
		["admin", false, "legacy-tenant", false],
		["owner", true, "legacy-tenant", false],
		["owner", false, null, false],
	])(
		"offers OS enablement only to a provisioned OS-less owner (%s, os=%s, tenant=%s)",
		async (role, os, tenant, expected) => {
			mocks.getUserOrganizationMemberships.mockResolvedValue([
				{ ...membership, member: { role }, descopeTenantId: tenant },
			]);
			mocks.getOrganizationSurfaceSignals.mockResolvedValue(
				new Map([[ORG_A, { os }]]),
			);
			const result = await createClient().listMyWorkspaces({});
			expect(result.data[0]?.org.canEnableOs).toBe(expected);
			expect(result.canSelectPlatformAdministration).toBe(false);
		},
	);
	it("lists only the caller's active memberships with the Minimal profile grant", async () => {
		const context = { ...createContext(), oidcScopes: ["profile", "email"] };
		mocks.getUserOrganizationMemberships.mockImplementation(
			async (_db, subject, options) =>
				subject === SUBJECT && options?.activeOnly ? [membership] : [],
		);

		const { data } = await createClient(context).listMyWorkspaces({});
		expect(data.map(({ org }) => org.organizationId)).toEqual([ORG_A]);
	});

	it("rejects a user without the profile grant before reading memberships", async () => {
		const client = createClient({ ...createContext(), oidcScopes: ["email"] });
		await expect(client.listMyWorkspaces({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.getUserOrganizationMemberships).not.toHaveBeenCalled();
	});

	it("keeps both workspaces and exposes only their usable surfaces", async () => {
		mocks.getUserOrganizationMemberships.mockResolvedValue([
			{ ...membership, organizationId: ORG_B, organizationSlug: "bad slug" },
			membership,
		]);
		mocks.getOrganizationSurfaceSignals.mockResolvedValue(
			new Map([
				[ORG_A, { os: true }],
				[ORG_B, { os: true }],
			]),
		);
		mocks.getOrganizationAggregatorGateways.mockResolvedValue(
			new Map([[ORG_B, gateway]]),
		);

		const { data, pagination } = await createClient().listMyWorkspaces({});
		expect(pagination.total).toBe(2);
		expect(
			data.find(({ org }) => org.organizationId === ORG_A)?.surfaces,
		).toEqual([
			{
				surface: "os",
				provisioned: true,
				canonicalUrl: "https://acme.os.tedix.dev/",
				handoffUrl:
					"https://acme.os.tedix.dev/auth/session-broker/start?tenant_id=T-acme&redirect_to=%2F",
			},
			{ surface: "mcp", ...disabledSurface },
		]);
		expect(data.find(({ org }) => org.organizationId === ORG_B)).toMatchObject({
			org: { provisionComplete: true },
			surfaces: [
				{ surface: "os", ...disabledSurface },
				{
					surface: "mcp",
					provisioned: true,
					canonicalUrl: "https://unified.mcp.tedix.dev/mcp",
					handoffUrl: null,
				},
			],
		});
	});

	it("disables every surface when the org has no Descope tenant", async () => {
		mocks.getUserOrganizationMemberships.mockResolvedValue([
			{ ...membership, descopeTenantId: null },
		]);
		mocks.getOrganizationSurfaceSignals.mockResolvedValue(
			new Map([[ORG_A, { os: true }]]),
		);
		mocks.getOrganizationAggregatorGateways.mockResolvedValue(
			new Map([[ORG_A, gateway]]),
		);

		const { data } = await createClient().listMyWorkspaces({});
		expect(data[0]).toMatchObject({
			org: { provisionComplete: false },
			surfaces: [
				{ surface: "os", ...disabledSurface },
				{ surface: "mcp", ...disabledSurface },
			],
		});
	});
});

describe("directory.listOfferedConnectionScopes", () => {
	const discovery = vi.fn<typeof fetch>();
	beforeEach(() => {
		discovery.mockReset();
		vi.stubGlobal("fetch", discovery);
		mocks.getOrganizationAggregatorGateways.mockImplementation(
			async (_db, ids: string[]) =>
				new Map(ids.map((id) => [id, { ...gateway, mcpServerId: `RS-${id}` }])),
		);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("answers only for the caller's own organizations", async () => {
		mocks.getUserOrganizationMemberships.mockResolvedValue([membership]);
		discovery.mockResolvedValue(
			Response.json({
				scopes_supported: ["mcp:work.read", "connections.read"],
			}),
		);
		await expect(
			createClient().listOfferedConnectionScopes({
				organizationIds: [ORG_A, ORG_B],
			}),
		).resolves.toEqual({
			data: [{ organizationId: ORG_A, offered: ["connections.read"] }],
		});
		expect(discovery).toHaveBeenCalledTimes(1);
	});

	it("tells an empty offer from a list that could not be read", async () => {
		mocks.getUserOrganizationMemberships.mockResolvedValue([
			membership,
			{ ...membership, organizationId: ORG_B },
		]);
		discovery.mockImplementation(async (url) => {
			if (String(url).includes(ORG_B)) throw new Error("timed out");
			return Response.json({ scopes_supported: ["mcp:work.read"] });
		});
		const { data } = await createClient().listOfferedConnectionScopes({
			organizationIds: [ORG_A, ORG_B],
		});
		expect(data).toEqual([
			{ organizationId: ORG_A, offered: [] },
			{ organizationId: ORG_B, offered: null },
		]);
	});
});

describe("directory.resolveWorkspace", () => {
	it("honors an active membership only for its own workspace", async () => {
		const context = createContext();
		context.organizationMembership = {
			organizationId: ORG_A,
			subject: SUBJECT,
			descopeUserId: SUBJECT,
			id: "member-1",
			userId: "canonical-1",
			kind: "human",
			customPermissions: null,
			status: "active",
			role: "owner",
		};
		mocks.getMemberByUserId.mockImplementation(async (_db, id, subject) =>
			id === ORG_A && subject === SUBJECT
				? context.organizationMembership
				: undefined,
		);
		mocks.getOrganizationById.mockImplementation(async (_db, id) => ({
			...organization,
			id,
		}));
		const client = createClient(context);
		await expect(
			client.resolveWorkspace({ organizationId: ORG_A }),
		).resolves.toMatchObject({ org: { organizationId: ORG_A } });
		mocks.getOrganizationById.mockClear();
		await expect(
			client.resolveWorkspace({ organizationId: ORG_B }),
		).resolves.toBeNull();
		expect(mocks.getOrganizationById).not.toHaveBeenCalled();
	});

	it("returns null when the caller's membership is not active", async () => {
		mocks.getMemberByUserId.mockResolvedValue({ status: "invited" });
		mocks.getOrganizationById.mockResolvedValue(organization);
		await expect(
			createClient().resolveWorkspace({ organizationId: ORG_A }),
		).resolves.toBeNull();
		expect(mocks.getOrganizationById).not.toHaveBeenCalled();
	});

	it.each(["cancelledAt", "retiredAt"])(
		"hides a workspace marked %s from an active member",
		async (field) => {
			mocks.getMemberByUserId.mockResolvedValue({ status: "active" });
			mocks.getOrganizationById.mockResolvedValue({
				...organization,
				metadata: { [field]: "2026-10-22T10:47:19.000Z" },
			});
			await expect(
				createClient().resolveWorkspace({ organizationId: ORG_A }),
			).resolves.toBeNull();
		},
	);
});

it("rejects a scoped machine principal without a verified user subject", async () => {
	const client = createClient({
		...createContext(),
		authType: "tedi",
		tediScopes: ["profile", "apps:read"],
		user: undefined,
	});
	await expect(client.listMyWorkspaces({})).rejects.toMatchObject({
		code: "UNAUTHORIZED",
	});
	await expect(
		client.resolveWorkspace({ organizationId: ORG_A }),
	).rejects.toMatchObject({
		code: "UNAUTHORIZED",
	});
	expect(mocks.getUserOrganizationMemberships).not.toHaveBeenCalled();
	expect(mocks.getMemberByUserId).not.toHaveBeenCalled();
});
