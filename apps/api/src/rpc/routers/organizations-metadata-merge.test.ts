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
	updateOrganization: vi.fn(),
	checkSlugAvailable: vi.fn(),
	getOrganizationByDescopeId: vi.fn(),
	bindOrganizationExternalIdentity: vi.fn(),
	addMember: vi.fn(),
	getMemberByUserId: vi.fn(),
	upsertUserForExternalIdentity: vi.fn(),
	autoProvisionFirstTedi: vi.fn(),
	installDefaultWorkApps: vi.fn(),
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
	updateOrganization: mocks.updateOrganization,
	isSlugAvailable: mocks.checkSlugAvailable,
	getOrganizationByDescopeId: mocks.getOrganizationByDescopeId,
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
		);
		expect(mocks.addMember).toHaveBeenLastCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: ORGANIZATION_ID,
				descopeUserId: "configured-owner",
				role: "owner",
			}),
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
