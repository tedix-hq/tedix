import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { createOrganizationForProvider } from "./organization-create";
import { organizationsContractRouter } from "./organizations";

const ORGANIZATION_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const organization = {
	id: ORGANIZATION_ID,
	name: "Acme",
	slug: "acme",
	createdAt: "2026-08-01T00:00:00.000Z",
	updatedAt: "2026-08-01T00:00:00.000Z",
};

const mocks = vi.hoisted(() => ({
	getOrganizationById: vi.fn(),
	createOrganization: vi.fn(),
	updateOrganization: vi.fn(),
	checkSlugAvailable: vi.fn(),
	generateUniqueSlug: vi.fn(),
	getOrganizationByDescopeId: vi.fn(),
	getOrganizationHoldingTenantId: vi.fn(),
	bindOrganizationExternalIdentity: vi.fn(),
	addMember: vi.fn(),
	getMemberByUserId: vi.fn(),
	getMemberAccessByUserId: vi.fn(),
	upsertUserForExternalIdentity: vi.fn(),
	autoProvisionFirstTedi: vi.fn(),
	installDefaultWorkApps: vi.fn(),
	loadDescopeUser: vi.fn(),
	loadDescopeTenant: vi.fn(),
	createDescopeTenant: vi.fn(),
	patchTenant: vi.fn(),
	updateDefaultRoles: vi.fn(),
	addTenant: vi.fn(),
	addTenantRoles: vi.fn(),
}));

vi.mock("@tedix/auth/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/auth/client")>()),
	getManagementClient: () => ({
		management: {
			tenant: {
				load: mocks.loadDescopeTenant,
				createWithId: mocks.createDescopeTenant,
				patchTenant: mocks.patchTenant,
				updateDefaultRoles: mocks.updateDefaultRoles,
			},
			user: {
				loadByUserId: mocks.loadDescopeUser,
				addTenant: mocks.addTenant,
				addTenantRoles: mocks.addTenantRoles,
			},
		},
	}),
}));

vi.mock("../../services/default-work-apps", () => ({
	installDefaultWorkApps: mocks.installDefaultWorkApps,
}));

vi.mock("../../lib/tedi-provisioning", () => ({
	autoProvisionFirstTedi: mocks.autoProvisionFirstTedi,
}));

vi.mock("@tedix/db/queries/organizations/records", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organizations/records")
	>()),
	getOrganizationById: mocks.getOrganizationById,
	createOrganization: mocks.createOrganization,
	updateOrganization: mocks.updateOrganization,
	isSlugAvailable: mocks.checkSlugAvailable,
	generateUniqueSlug: mocks.generateUniqueSlug,
	getOrganizationByDescopeId: mocks.getOrganizationByDescopeId,
	getOrganizationHoldingTenantId: mocks.getOrganizationHoldingTenantId,
	bindOrganizationExternalIdentity: mocks.bindOrganizationExternalIdentity,
}));

vi.mock("@tedix/db/queries/organization-members", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/organization-members")
	>()),
	addMember: mocks.addMember,
}));
vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-reads")>()),
	getMemberByUserId: mocks.getMemberByUserId,
	getMemberAccessByUserId: mocks.getMemberAccessByUserId,
}));
vi.mock("@tedix/db/queries/users", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/users")>()),
	upsertUserForExternalIdentity: mocks.upsertUserForExternalIdentity,
}));

function adminContext(overrides: Partial<BaseContext> = {}): BaseContext {
	return {
		authType: "user",
		db: {} as BaseContext["db"],
		env: {
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "project",
		} as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORGANIZATION_ID,
		userRole: "admin",
		url: new URL("https://api.tedix.test/rpc/organizations"),
		user: {
			aud: "test",
			dct: "tenant-1",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions: ["settings:manage", "team:manage"],
			roles: [],
			sub: "user-1",
		},
		...overrides,
	} as BaseContext;
}

function clientFor(overrides?: Partial<BaseContext>) {
	return createRouterClient(organizationsContractRouter, {
		context: adminContext(overrides),
	});
}

function seedMetadata(metadata: Record<string, unknown>) {
	mocks.getOrganizationById.mockResolvedValue({ ...organization, metadata });
}

const duplicateTenant = { ok: false, error: { errorCode: "E073307" } };

function seedHumanOwner() {
	mocks.getMemberByUserId.mockResolvedValue({
		status: "active",
		role: "owner",
		kind: "human",
		userId: "user-1",
	});
}

const scopedApiKey = {
	authType: "apikey",
	apiKey: {
		id: "key-1",
		organizationId: ORGANIZATION_ID,
		name: "Settings writer",
		scopes: ["apps:write"],
	},
} satisfies Partial<BaseContext>;

beforeEach(() => {
	vi.resetAllMocks();
	mocks.updateOrganization.mockImplementation(
		async (_db: unknown, _id: string, updates: Record<string, unknown>) => {
			const updated = { ...organization, ...updates };
			mocks.getOrganizationById.mockResolvedValue(updated);
			return updated;
		},
	);
});

describe("organizations.update metadata merge", () => {
	it("returns a 400 naming unknown settings before any write", async () => {
		const { enrichInputValidationError } =
			await import("../input-validation-error");
		const { RPCHandler } = await import("@orpc/server/fetch");
		const handler = new RPCHandler(organizationsContractRouter, {
			clientInterceptors: [
				async ({ next }) => {
					try {
						return await next();
					} catch (error) {
						throw enrichInputValidationError(error);
					}
				},
			],
		});
		const result = await handler.handle(
			new Request("https://api.tedix.test/update", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					json: {
						organizationId: ORGANIZATION_ID,
						metadata: { unsupportedSetting: true },
					},
				}),
			}),
			{ context: adminContext() },
		);
		expect(result.response?.status).toBe(400);
		expect(await result.response?.json()).toMatchObject({
			json: {
				code: "BAD_REQUEST",
				message: expect.stringContaining("unsupportedSetting"),
			},
		});
		expect(mocks.updateOrganization).not.toHaveBeenCalled();
	});

	it("keeps stored enforcement and unrelated metadata on a profile save", async () => {
		const storedSettings = {
			aiGatewayPolicy: { dailySpendLimitMicros: 5_000_000 },
			browserEgress: { deniedHostnames: ["admin.example.com"] },
			onboardingNotes: "keep me",
		};
		seedMetadata({ ...storedSettings, website: "https://old.example.com" });
		const profile = {
			website: "https://acme.com",
			contactEmail: "contact@acme.com",
		};
		await clientFor().update({
			organizationId: ORGANIZATION_ID,
			metadata: profile,
		});
		expect(mocks.updateOrganization.mock.lastCall?.[2]).toHaveProperty(
			"metadata",
			{ ...storedSettings, ...profile },
		);
	});

	it("saves a profile whose name another tenant holds", async () => {
		const saved = {
			...organization,
			descopeTenantId: "org_self-0123456789abcdef",
		};
		mocks.getOrganizationById.mockResolvedValue(saved);
		mocks.updateOrganization.mockImplementation(async (_db, _id, updates) => ({
			...saved,
			...updates,
		}));
		mocks.patchTenant
			.mockResolvedValueOnce(duplicateTenant)
			.mockResolvedValueOnce({ ok: true });
		const context = adminContext();
		context.env.DESCOPE_MANAGEMENT_KEY = "test-management-key";
		const client = clientFor({ env: context.env });
		await client.update({
			organizationId: ORGANIZATION_ID,
			name: "Acme",
			description: "Unchanged name",
		});
		expect(mocks.patchTenant).not.toHaveBeenCalled();
		await expect(
			client.update({ organizationId: ORGANIZATION_ID, name: "Globex" }),
		).resolves.toMatchObject({ name: "Globex" });
		expect(mocks.patchTenant).toHaveBeenLastCalledWith(
			"org_self-0123456789abcdef",
			{ name: "Globex 89abcdef" },
		);
	});

	it("replaces chat model choices and rejects a hidden default", async () => {
		seedMetadata({
			chatModels: {
				hiddenRefs: [],
				order: ["azure-openai/a"],
				presentationByRef: { "azure-openai/a": { displayName: "Old name" } },
			},
		});
		const client = clientFor();
		const chatModels = {
			hiddenRefs: ["azure-openai/a"],
			order: ["azure-openai/b", "azure-openai/a"],
			defaultRef: "azure-openai/b",
		};
		await expect(
			client.update({
				organizationId: ORGANIZATION_ID,
				metadata: {
					chatModels: { ...chatModels, defaultRef: "azure-openai/a" },
				},
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			client.update({
				organizationId: ORGANIZATION_ID,
				metadata: { chatModels },
			}),
		).resolves.toHaveProperty("metadata.chatModels", chatModels);
		expect(mocks.updateOrganization).toHaveBeenCalledTimes(1);
	});

	it("rejects profile writes targeting another organization before reading it", async () => {
		await expect(
			clientFor().update({
				organizationId: "11111111-1111-4111-8111-111111111111",
				metadata: { website: "https://acme.com" },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.getOrganizationById).not.toHaveBeenCalled();
		expect(mocks.updateOrganization).not.toHaveBeenCalled();
	});
});

it("tenant administrators cannot forge an automatic provider identity", async () => {
	await expect(
		clientFor().update({
			organizationId: ORGANIZATION_ID,
			metadata: { providerCustomerKey: "a".repeat(32) },
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

describe("exact fetch approval settings", () => {
	const denied: [string, Partial<BaseContext>][] = [
		["member", { userRole: "member" }],
		["scoped API key", scopedApiKey],
		["external agent", { externalAgentPrincipalId: "agent-1" }],
		["bound agent session", { ownerHostSessionId: "session" }],
		["gateway call", { serviceBindingPrincipal: "mcp-edge" }],
		["chat turn", { workspaceAgentTurnId: "turn" }],
		["remembered identity", { identityIsRemembered: true }],
	];
	it.each(denied)("rejects a %s setting change", async (_kind, overrides) => {
		await expect(
			clientFor(overrides).update({
				organizationId: ORGANIZATION_ID,
				metadata: { sensitiveDataEgressApproval: true },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.updateOrganization).not.toHaveBeenCalled();
	});
	it.each([true, false])(
		"includes an atomic audit event when an admin sets enabled=%s",
		async (enabled) => {
			seedMetadata({ sensitiveDataEgressApproval: !enabled });
			await clientFor().update({
				organizationId: ORGANIZATION_ID,
				metadata: { sensitiveDataEgressApproval: enabled },
			});
			expect(mocks.updateOrganization.mock.calls.at(-1)?.[3]).toMatchObject([
				{
					action: "organization.sensitive_data_egress_approval_changed",
					actorId: "user-1",
					metadata: { previousValue: !enabled, enabled },
				},
			]);
		},
	);
});

describe("provider organization recovery", () => {
	const input = {
		name: "Garage",
		metadata: { providerCustomerKey: "key" },
		ownerUserId: "configured-owner",
		ownerEmail: "owner@example.com",
	};
	it("retries owner binding on the original tenant after a rename", async () => {
		mocks.checkSlugAvailable.mockResolvedValue(false);
		mocks.getOrganizationByDescopeId.mockImplementation(
			async (_db: unknown, tenantId: string) =>
				tenantId === "org_key"
					? {
							...organization,
							slug: "renamed-garage",
							descopeTenantId: tenantId,
							metadata: input.metadata,
						}
					: undefined,
		);
		mocks.upsertUserForExternalIdentity.mockResolvedValue({
			id: "canonical-owner",
		});
		mocks.addMember
			.mockRejectedValueOnce(new Error("injected membership failure"))
			.mockResolvedValueOnce({ role: "owner", status: "active" });
		await expect(
			createOrganizationForProvider(adminContext(), input),
		).rejects.toThrow("injected membership failure");
		await expect(
			createOrganizationForProvider(adminContext(), input),
		).resolves.toMatchObject({ id: ORGANIZATION_ID, slug: "renamed-garage" });
		expect(mocks.installDefaultWorkApps).toHaveBeenCalledWith(
			expect.anything(),
			ORGANIZATION_ID,
			{ kind: "user", id: "configured-owner" },
		);
		expect(mocks.autoProvisionFirstTedi).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			ORGANIZATION_ID,
			null,
			"configured-owner",
			undefined,
		);
		expect(mocks.addMember).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: ORGANIZATION_ID,
				userId: "canonical-owner",
				role: "owner",
			}),
		);
	});
	it("sets up a provider customer whose name another tenant holds", async () => {
		mocks.checkSlugAvailable.mockResolvedValue(true);
		mocks.loadDescopeTenant.mockResolvedValue({ ok: false });
		mocks.createDescopeTenant
			.mockResolvedValueOnce(duplicateTenant)
			.mockResolvedValueOnce({ ok: true });
		mocks.updateDefaultRoles.mockResolvedValue({ ok: true });
		mocks.addTenantRoles.mockResolvedValue({ ok: true });
		mocks.createOrganization.mockImplementation(async (_db, row) => ({
			...organization,
			...row,
		}));
		mocks.upsertUserForExternalIdentity.mockResolvedValue({ id: "owner" });
		const context = adminContext();
		context.env.DESCOPE_MANAGEMENT_KEY = "test-management-key";
		Object.assign(context.env, { TEDIX_BILLING_SETTLEMENT_MODE: "disabled" });
		await expect(
			createOrganizationForProvider(context, { ...input, slug: "garage" }),
		).resolves.toMatchObject({ name: "Garage", descopeTenantId: "org_key" });
		expect(mocks.createDescopeTenant).toHaveBeenLastCalledWith(
			"org_key",
			"Garage org_key",
			[],
		);
	});
	it("refuses a taken handle when there is no matching provider tenant", async () => {
		mocks.checkSlugAvailable.mockResolvedValue(false);
		await expect(
			createOrganizationForProvider(adminContext(), {
				...input,
				slug: "taken-handle",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});

describe("self-service organization creation", () => {
	const input = { name: "Acme", slug: "acme" };
	const ok = { ok: true };
	const failed = { ok: false, error: { errorCode: "E_TEST" } };
	function profile(userId: string) {
		return { userId, status: "enabled", loginIds: [`login-${userId}`] };
	}
	function creator(subject = "creator", canonicalId?: string) {
		const context = adminContext();
		context.organizationId = undefined;
		context.userId = canonicalId;
		context.user = {
			...context.user!,
			sub: subject,
			email: "shared@example.com",
		};
		context.env.DESCOPE_MANAGEMENT_KEY = "test-management-key";
		Object.assign(context.env, { TEDIX_BILLING_SETTLEMENT_MODE: "disabled" });
		return createRouterClient(organizationsContractRouter, { context });
	}

	beforeEach(() => {
		mocks.loadDescopeUser.mockImplementation(async (id: string) => ({
			ok: true,
			data: profile(id),
		}));
		mocks.upsertUserForExternalIdentity.mockResolvedValue({
			id: "human-owner",
		});
		mocks.getMemberAccessByUserId.mockResolvedValue({
			userId: "human-owner",
			role: "owner",
			status: "active",
			kind: "human",
		});
		mocks.checkSlugAvailable.mockResolvedValue(true);
		mocks.loadDescopeTenant.mockResolvedValue(failed);
		mocks.updateDefaultRoles.mockResolvedValue(ok);
		mocks.addTenant.mockResolvedValue(ok);
		mocks.addTenantRoles.mockResolvedValue(ok);
	});

	it("resumes the original reservation after an identity failure and a concurrent create", async () => {
		let reserved:
			| (typeof organization & { descopeTenantId: string })
			| undefined;
		let providerTenantId: string | undefined;
		let releaseFirstInsert!: () => void;
		const bothInserting = new Promise<void>((resolve) => {
			releaseFirstInsert = resolve;
		});
		let inserts = 0;
		mocks.createOrganization.mockImplementation(async (_db, row) => {
			if (++inserts === 1) await bothInserting;
			else releaseFirstInsert();
			if (reserved)
				throw Object.assign(new Error("duplicate slug"), { code: "23505" });
			return (reserved = { ...organization, ...row });
		});
		mocks.getOrganizationHoldingTenantId.mockImplementation(
			async (_db, tenantId) =>
				reserved?.descopeTenantId === tenantId ? reserved : undefined,
		);
		mocks.checkSlugAvailable.mockImplementation(async () => !reserved);
		mocks.createDescopeTenant.mockImplementation(async (tenantId: string) => {
			if (providerTenantId) return failed;
			providerTenantId = tenantId;
			return ok;
		});
		mocks.loadDescopeTenant.mockImplementation(async (tenantId: string) =>
			providerTenantId === tenantId ? ok : failed,
		);
		mocks.addTenantRoles.mockResolvedValue(failed);
		const client = creator();
		const attempts = await Promise.allSettled([
			client.create(input),
			client.create(input),
		]);
		expect(attempts).toMatchObject([
			{ status: "rejected", reason: { code: "SERVICE_UNAVAILABLE" } },
			{ status: "rejected", reason: { code: "SERVICE_UNAVAILABLE" } },
		]);
		expect(inserts).toBe(2);
		expect(mocks.upsertUserForExternalIdentity).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				identity: {
					provider: "descope",
					issuer: "https://auth.tedix.test",
					subject: "creator",
				},
			}),
		);
		expect(mocks.createOrganization).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining({
				creator: expect.objectContaining({
					userId: "human-owner",
				}),
			}),
		);
		expect(mocks.installDefaultWorkApps).not.toHaveBeenCalled();
		await expect(
			creator("creator", "human-owner").isSlugAvailable({ slug: input.slug }),
		).resolves.toEqual({ available: true });
		await expect(
			creator("other", "other-owner").isSlugAvailable({ slug: input.slug }),
		).resolves.toEqual({ available: false });
		await expect(
			creator("other", "other-owner").create(input),
		).rejects.toMatchObject({ code: "CONFLICT" });

		mocks.addTenantRoles.mockResolvedValue(ok);
		const retries = await Promise.all([
			client.create(input),
			client.create(input),
		]);
		const expected = {
			id: ORGANIZATION_ID,
			descopeTenantId: providerTenantId,
		};
		expect(retries).toMatchObject([expected, expected]);
		expect(await client.create(input)).toMatchObject(expected);
		expect(inserts).toBe(2);
		expect(mocks.addMember).not.toHaveBeenCalled();
		expect(mocks.addTenantRoles).toHaveBeenLastCalledWith(
			"login-creator",
			providerTenantId,
			["owner", "admin"],
		);
		const workerIds = mocks.autoProvisionFirstTedi.mock.calls.map(
			(call) => call[5],
		);
		expect(workerIds).toEqual([expect.any(String), workerIds[0], workerIds[0]]);
	});

	it("finishes concurrent creates and a second organization when the display name is taken", async () => {
		const reserved = new Map<string, typeof organization>();
		const tenants = new Map<string, string>([["org_other", "Acme"]]);
		mocks.createOrganization.mockImplementation(async (_db, row) => {
			if (reserved.has(row.descopeTenantId))
				throw Object.assign(new Error("duplicate tenant"), { code: "23505" });
			const created = { ...organization, ...row };
			reserved.set(row.descopeTenantId, created);
			return created;
		});
		mocks.getOrganizationHoldingTenantId.mockImplementation(
			async (_db, tenantId) => reserved.get(tenantId),
		);
		let release = () => {};
		mocks.createDescopeTenant.mockImplementation(
			async (tenantId: string, name: string) => {
				// Hold each of the first four calls until its concurrent twin arrives.
				const call = mocks.createDescopeTenant.mock.calls.length;
				if (call <= 4) {
					if (call % 2)
						await new Promise<void>((resolve) => (release = resolve));
					else release();
				}
				if (tenants.has(tenantId) || [...tenants.values()].includes(name))
					return duplicateTenant;
				tenants.set(tenantId, name);
				return ok;
			},
		);
		mocks.loadDescopeTenant.mockImplementation(async (tenantId: string) =>
			tenants.has(tenantId) ? ok : failed,
		);
		const client = creator();
		const [first, concurrent] = await Promise.all([
			client.create({ name: "Acme", slug: "acme-new" }),
			client.create({ name: "Acme", slug: "acme-new" }),
		]);
		// Plain name twice, then the same suffixed name twice: one of them wins.
		expect(mocks.createDescopeTenant).toHaveBeenCalledTimes(4);
		const retry = await client.create({ name: "Acme Two", slug: "acme-new" });
		const second = await client.create({ name: "Acme", slug: "acme-labs" });
		for (const result of [concurrent, retry])
			expect(result.descopeTenantId).toBe(first.descopeTenantId);
		// The person keeps the name they chose; only the provider's copy differs.
		expect([first.name, second.name]).toEqual(["Acme", "Acme"]);
		expect([...tenants]).toEqual([
			["org_other", "Acme"],
			...[first, second].map(({ descopeTenantId }) => [
				descopeTenantId,
				`Acme ${descopeTenantId!.slice(-8)}`,
			]),
		]);
	});

	it.each([
		[
			"was retired",
			{ slug: "acme-retired-1", metadata: { retiredAt: "2026" } },
		],
		["moved to another address", { slug: "acme-inc" }],
	])(
		"creates a new organization at an address whose earlier one %s",
		async (_case, change) => {
			const held = new Map<string, object>();
			mocks.createOrganization.mockImplementation(async (_db, row) => {
				const created = { ...organization, ...row };
				held.set(row.descopeTenantId, created);
				return created;
			});
			mocks.getOrganizationHoldingTenantId.mockImplementation(
				async (_db, tenantId) => held.get(tenantId),
			);
			mocks.createDescopeTenant.mockResolvedValue(ok);
			const client = creator();
			const earlier = await client.create(input);
			held.set(earlier.descopeTenantId!, { ...earlier, ...change });
			const later = await client.create(input);
			expect(later.descopeTenantId).not.toBe(earlier.descopeTenantId);
			expect((await client.create(input)).descopeTenantId).toBe(
				later.descopeTenantId,
			);
			expect(mocks.createOrganization).toHaveBeenCalledTimes(2);
		},
	);

	it("replays a slugless create after onboarding only for the active creator", async () => {
		mocks.generateUniqueSlug
			.mockResolvedValueOnce("acme")
			.mockResolvedValueOnce("acme-2");
		mocks.createOrganization.mockImplementation(async (_db, row) => ({
			...organization,
			...row,
			id: crypto.randomUUID(),
		}));
		mocks.createDescopeTenant.mockResolvedValue(ok);
		const client = creator();
		const request = { name: "Acme" };
		const first = await client.create(request);

		const openOrganization = { ...first, features: { os: true } };
		mocks.getOrganizationHoldingTenantId.mockImplementation(
			async (_db, tenantId) =>
				tenantId === first.descopeTenantId ? openOrganization : undefined,
		);
		mocks.loadDescopeTenant.mockResolvedValue(ok);

		await expect(client.create(request)).resolves.toMatchObject({
			id: first.id,
			slug: first.slug,
			descopeTenantId: first.descopeTenantId,
		});

		mocks.getMemberAccessByUserId.mockResolvedValue(undefined);
		await expect(client.create(request)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(mocks.createOrganization).toHaveBeenCalledTimes(1);
		expect(mocks.createDescopeTenant).toHaveBeenCalledTimes(1);
	});

	it("refuses the address of the caller's open organization", async () => {
		mocks.checkSlugAvailable.mockResolvedValue(false);
		mocks.getOrganizationHoldingTenantId.mockResolvedValueOnce({
			...organization,
			features: { os: true },
		});
		await expect(
			creator().create({ name: "Foo", slug: "acme" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.createOrganization).not.toHaveBeenCalled();
	});

	it("rejects a matching email on a legacy slug and a revoked owner on a known reservation", async () => {
		mocks.checkSlugAvailable.mockResolvedValue(false);
		await expect(
			creator("another-subject").create(input),
		).rejects.toMatchObject({ code: "CONFLICT" });
		mocks.getOrganizationHoldingTenantId.mockResolvedValue(organization);
		mocks.getMemberAccessByUserId.mockResolvedValue({
			userId: "human-owner",
			kind: "human",
			role: "owner",
			status: "deactivated",
		});
		await expect(
			creator("creator", "human-owner").create(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.upsertUserForExternalIdentity).not.toHaveBeenCalled();
		expect(mocks.createOrganization).not.toHaveBeenCalled();
		expect(mocks.addTenantRoles).not.toHaveBeenCalled();
	});

	it("rejects a Tedi account even if its session omits the entity type and names a human owner", async () => {
		mocks.loadDescopeUser.mockResolvedValue({
			ok: true,
			data: { ...profile("creator"), customAttributes: { entityType: "tedi" } },
		});
		await expect(
			creator().create({
				...input,
				ownerUserId: "human-owner",
				ownerEmail: "human@example.com",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.upsertUserForExternalIdentity).not.toHaveBeenCalled();
		expect(mocks.createOrganization).not.toHaveBeenCalled();
		expect(mocks.createDescopeTenant).not.toHaveBeenCalled();
	});
});

it("tenant administrators cannot replace protected provider onboarding defaults", async () => {
	await expect(
		clientFor().update({
			organizationId: ORGANIZATION_ID,
			metadata: {
				providerOnboarding: {
					enabled: true,
					providerAppId: "11111111-1111-4111-8111-111111111111",
					providerApiKeyId: "22222222-2222-4222-8222-222222222222",
					allowedOrigin: "https://host.example",
					hostTenantArgument: "companyId",
					hostTenantNamespace: "provider",
					ownerUserId: "attacker",
					ownerEmail: "attacker@example.com",
					billingPlanKey: "enterprise",
				},
			},
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("an admin cannot clear the owner-managed portfolio sections", async () => {
	await expect(
		clientFor().update({
			organizationId: ORGANIZATION_ID,
			metadata: { portfolioBuckets: [] },
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

describe("delegated approval settings", () => {
	it("requires policy setup after creation so it cannot bypass owner authorization and audit", async () => {
		await expect(
			clientFor().create({
				name: "Acme",
				metadata: { delegatedApprovals: { enabled: true, leadAgents: {} } },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	const denied: [string, Partial<BaseContext>][] = [
		["admin", { userRole: "admin" }],
		["external agent", { externalAgentPrincipalId: "agent" }],
		["owner host", { ownerHostSessionId: "session" }],
		["gateway call", { serviceBindingPrincipal: "mcp-edge" }],
		[
			"browser agent",
			{
				browserAgentSeat: {
					userId: "agent",
					memberId: "agent-member",
					displayName: "Agent",
					representedUserId: "owner",
					representedUserName: "Owner",
				},
			},
		],
		["tedi", { tediId: "tedi" }],
		["scoped API key", scopedApiKey],
	];
	it.each(denied)(
		"rejects a policy change by a %s",
		async (_kind, overrides) => {
			seedHumanOwner();
			await expect(
				clientFor({ userRole: "owner", ...overrides }).update({
					organizationId: ORGANIZATION_ID,
					metadata: { delegatedApprovals: { enabled: true, leadAgents: {} } },
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(mocks.updateOrganization).not.toHaveBeenCalled();
		},
	);
	it("audits the human owner's switch and lead assignments", async () => {
		const previousValue = { enabled: true, leadAgents: {} };
		const value = {
			enabled: false,
			leadAgents: { owner: "11111111-1111-4111-8111-111111111111" },
		};
		seedHumanOwner();
		seedMetadata({ delegatedApprovals: previousValue });
		await clientFor({ userRole: "owner" }).update({
			organizationId: ORGANIZATION_ID,
			metadata: { delegatedApprovals: value },
		});
		expect(mocks.updateOrganization.mock.lastCall?.[3]).toMatchObject([
			{
				action: "organization.delegated_approvals_changed",
				actorId: "user-1",
				actorType: "user",
				metadata: { previousValue, value },
			},
		]);
	});
});

it("audits a gateway grant revocation once across identical saves", async () => {
	const grant = {
		principalId: "11111111-1111-4111-8111-111111111111",
		fixtures: { "gateway/test": "model" },
	};
	seedHumanOwner();
	seedMetadata({ gatewayVerification: grant });
	const client = clientFor({ userRole: "owner" });
	const update = {
		organizationId: ORGANIZATION_ID,
		metadata: { gatewayVerification: null },
	};
	await client.update(update);
	expect(mocks.updateOrganization.mock.lastCall?.[3]).toEqual([
		{
			organizationId: ORGANIZATION_ID,
			resourceType: "organization",
			resourceId: ORGANIZATION_ID,
			actorId: "user-1",
			actorType: "user",
			action: "organization.gateway_verification_changed",
			metadata: { previousValue: grant, value: null },
		},
	]);

	await client.update(update);
	expect(mocks.updateOrganization.mock.lastCall?.[3]).toEqual([]);
});
