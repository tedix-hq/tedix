import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, it, expect, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	get: vi.fn(),
	tedi: vi.fn(),
	skill: vi.fn(),
	tenant: vi.fn(),
	instance: vi.fn(),
	recordGrant: vi.fn(),
	namedToken: vi.fn(),
	defaultToken: vi.fn(),
}));
vi.mock("@tedix/db/queries/provider-events", () => ({
	listProviderEventSubscriptions: mocks.list,
	getProviderEventSubscription: mocks.get,
}));
vi.mock("@tedix/auth/client", () => ({ getManagementClient: () => ({}) }));
vi.mock("@tedix/auth/named-connection-tokens", () => ({
	fetchNamedTenantConnectionToken: mocks.namedToken,
}));
vi.mock("@tedix/auth/connection-token-scopes", () => ({
	fetchTenantConnectionTokenByScopes: mocks.defaultToken,
}));
vi.mock("@tedix/db/queries/connection-instances", () => ({
	getConnectionInstance: mocks.instance,
	recordConnectionGrant: mocks.recordGrant,
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationDescopeTenantId: mocks.tenant,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: mocks.tedi,
}));
vi.mock("@tedix/db/queries/cognitive/skill-lookups", () => ({
	getSkillEntry: mocks.skill,
}));
import { providerEventsContractRouter } from "./provider-events";
import { resolveProviderEventCredential } from "../../services/provider-events/credentials";
const id = "11111111-1111-4111-8111-111111111111";
function context(scopes = ["integrations:manage"]): BaseContext {
	return {
		authType: "apikey",
		apiKey: { id: "key", name: "test", organizationId: "org-a", scopes },
		organizationId: "org-a",
		db: {},
		env: { ENVIRONMENT: "test" },
		headers: new Headers(),
		url: new URL("https://api.test/rpc/providerEvents"),
	} as BaseContext;
}
const subscription = {
	organizationId: "org-a",
	providerId: "google",
	connectionInstanceId: id,
	adapter: "google_calendar" as const,
	tediId: id,
	skillId: id,
	skillRevision: 3,
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.list.mockResolvedValue([]);
	mocks.tedi.mockResolvedValue({
		id,
		status: "active",
		runtimeState: "standby",
	});
	mocks.skill.mockResolvedValue({
		id,
		tediId: id,
		revision: 3,
		lifecycleState: "proven",
		files: { "scripts/workflow.ts": "export default {}" },
	});
	mocks.tenant.mockResolvedValue("tenant-a");
	mocks.instance.mockResolvedValue({
		id,
		organizationId: "org-a",
		tokenIds: ["vault-record"],
		tokenSub: "account-a",
	});
	mocks.namedToken.mockResolvedValue({
		accessToken: "private-access",
		id: "vault-record",
		tokenSub: "account-a",
		scopes: ["https://www.googleapis.com/auth/calendar.events"],
		expiresAt: Date.now() / 1000 + 60,
	});
});
describe("provider event management auth planes", () => {
	it("rejects API keys with read-only scopes before inventory access", async () => {
		const client = createRouterClient(providerEventsContractRouter, {
			context: context(["apps:read"]),
		});
		await expect(client.list({})).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.list).not.toHaveBeenCalled();
	});
	it("does not accept caller-supplied organization scope", async () => {
		const client = createRouterClient(providerEventsContractRouter, {
			context: context(),
		});
		await expect(
			client.list({ organizationId: "org-b" } as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(mocks.list).not.toHaveBeenCalled();
	});
	it("reads only authenticated organization inventory", async () => {
		const client = createRouterClient(providerEventsContractRouter, {
			context: context(),
		});
		expect(await client.list({})).toEqual([]);
		expect(mocks.list).toHaveBeenCalledWith({}, "org-a", {});
	});
	it("returns NOT_FOUND for an unknown subscription ID", async () => {
		const client = createRouterClient(providerEventsContractRouter, {
			context: context(),
		});
		const missingId = crypto.randomUUID();
		await expect(client.get({ id: missingId })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(mocks.get).toHaveBeenCalledWith({}, "org-a", missingId);
	});
});
describe("standing provider credential authority", () => {
	it("derives named vault selector from organization-owned record and never tries personal fallback", async () => {
		expect(await resolveProviderEventCredential(context(), subscription)).toBe(
			"private-access",
		);
		expect(mocks.instance).toHaveBeenCalledWith(
			{},
			{ organizationId: "org-a" },
			id,
			"google",
		);
		expect(mocks.namedToken).toHaveBeenCalledWith(expect.anything(), {
			appId: "google",
			tenantId: "tenant-a",
			externalIdentifier: `tedix_${id}`,
		});
		expect(mocks.defaultToken).not.toHaveBeenCalled();
	});
	it("rejects missing or another owner's named account without fetching a token", async () => {
		mocks.instance.mockResolvedValue(undefined);
		await expect(
			resolveProviderEventCredential(context(), subscription),
		).rejects.toThrow("organization-owned");
		expect(mocks.namedToken).not.toHaveBeenCalled();
		expect(mocks.defaultToken).not.toHaveBeenCalled();
	});
	it("rejects different tedi, changed revision and non-executable or inactive workflow", async () => {
		for (const patch of [
			{ tediId: "other" },
			{ revision: 4 },
			{ files: {} },
			{ lifecycleState: "draft" },
		]) {
			mocks.skill.mockResolvedValue({
				id,
				tediId: id,
				revision: 3,
				lifecycleState: "active",
				files: { "scripts/workflow.ts": "source" },
				...patch,
			});
			await expect(
				resolveProviderEventCredential(context(), subscription),
			).rejects.toThrow("Active organization-owned");
		}
		expect(mocks.namedToken).not.toHaveBeenCalled();
	});
	it("rechecks revoked/expired credentials without retaining prior token", async () => {
		mocks.namedToken.mockResolvedValue({ accessToken: "old", expiresAt: 1 });
		await expect(
			resolveProviderEventCredential(context(), subscription),
		).rejects.toThrow("expired");
		mocks.namedToken.mockResolvedValue(null);
		await expect(
			resolveProviderEventCredential(context(), subscription),
		).rejects.toThrow("missing");
	});
});

it("rejects an unpinned legacy/default account without reading any default credential", async () => {
	await expect(
		resolveProviderEventCredential(context(), {
			...subscription,
			connectionInstanceId: null,
		}),
	).rejects.toThrow("default account fallback is disabled");
	expect(mocks.namedToken).not.toHaveBeenCalled();
	expect(mocks.defaultToken).not.toHaveBeenCalled();
});
it.each(["paused", "error", "provisioning", null])(
	"denies non-active tedi status %s",
	async (status) => {
		mocks.tedi.mockResolvedValue({ id, status, runtimeState: "active" });
		await expect(
			resolveProviderEventCredential(context(), subscription),
		).rejects.toThrow("Active organization-owned");
		expect(mocks.namedToken).not.toHaveBeenCalled();
	},
);
it("denies archived runtime regardless of active deployment status", async () => {
	mocks.tedi.mockResolvedValue({
		id,
		status: "active",
		runtimeState: "archived",
	});
	await expect(
		resolveProviderEventCredential(context(), subscription),
	).rejects.toThrow("Active organization-owned");
	expect(mocks.namedToken).not.toHaveBeenCalled();
});

it("rejects a named vault record for a different provider subject", async () => {
	mocks.namedToken.mockResolvedValue({
		accessToken: "secret",
		id: "other",
		tokenSub: "account-b",
		scopes: ["https://www.googleapis.com/auth/calendar.events"],
	});
	await expect(
		resolveProviderEventCredential(context(), subscription),
	).rejects.toThrow("different external identity");
	expect(mocks.recordGrant).not.toHaveBeenCalled();
});
it.each([
	["reports a subject", "account-a"],
	["reports no subject", undefined],
])(
	"verifies and pins a named account with no prior grant when the provider %s",
	async (_label, tokenSub) => {
		const pinned = {
			id,
			tokenIds: ["vault-record"],
			tokenSub: tokenSub ?? null,
		};
		mocks.instance
			.mockResolvedValueOnce({ id, tokenIds: [], tokenSub: null })
			.mockResolvedValueOnce(pinned);
		mocks.recordGrant.mockResolvedValue([pinned]);
		mocks.namedToken.mockResolvedValue({
			accessToken: "private-access",
			id: "vault-record",
			...(tokenSub ? { tokenSub } : {}),
			scopes: ["https://www.googleapis.com/auth/calendar.events"],
		});
		expect(await resolveProviderEventCredential(context(), subscription)).toBe(
			"private-access",
		);
		expect(mocks.recordGrant).toHaveBeenCalledWith(
			{},
			{
				owner: { organizationId: "org-a" },
				providerId: "google",
				id,
				tokenId: "vault-record",
				tokenSub,
			},
		);
	},
);
it("fails closed when the first-use pin loses a race", async () => {
	mocks.instance.mockResolvedValue({ id, tokenIds: [], tokenSub: null });
	mocks.recordGrant.mockResolvedValue([]);
	await expect(
		resolveProviderEventCredential(context(), subscription),
	).rejects.toThrow("changed");
});
it("rejects an account rotation during vault lookup", async () => {
	mocks.instance
		.mockResolvedValueOnce({
			id,
			tokenIds: ["vault-record"],
			tokenSub: "account-a",
		})
		.mockResolvedValueOnce({
			id,
			tokenIds: ["new-record"],
			tokenSub: "account-a",
		});
	await expect(
		resolveProviderEventCredential(context(), subscription),
	).rejects.toThrow("changed");
});
it("rejects tokens without event read permission", async () => {
	mocks.namedToken.mockResolvedValue({
		accessToken: "secret",
		id: "vault-record",
		tokenSub: "account-a",
		scopes: ["openid"],
	});
	await expect(
		resolveProviderEventCredential(context(), subscription),
	).rejects.toThrow("read permission");
});
