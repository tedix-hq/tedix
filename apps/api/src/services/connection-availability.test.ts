import {
	beforeEach,
	afterEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	fetchConnectionToken,
	fetchTenantConnectionToken,
} from "@tedix/auth/connections";
import {
	fetchConnectionTokenByScopes,
	fetchTenantConnectionTokenByScopes,
} from "@tedix/auth/connection-token-scopes";
import { resolveConnectionAvailability } from "./connection-availability";

vi.mock("@tedix/auth/client", () => ({ getManagementClient: () => ({}) }));
vi.mock("@tedix/auth/connections", () => ({
	fetchConnectionToken: vi.fn(),
	fetchTenantConnectionToken: vi.fn(),
}));
vi.mock("@tedix/auth/connection-token-scopes", () => ({
	fetchConnectionTokenByScopes: vi.fn(),
	fetchTenantConnectionTokenByScopes: vi.fn(),
}));
const registry = vi.hoisted(() => ({
	byId: vi.fn(),
	byAppId: vi.fn(),
	ownership: vi.fn(),
}));
vi.mock("@tedix/db/queries/connection-providers", () => ({
	getConnectionProviderById: registry.byId,
	getConnectionProviderByDescopeAppId: registry.byAppId,
	getConnectionProviderOwnershipForOrganization: registry.ownership,
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationDescopeTenantId: async () => "tenant",
}));
const input = {
	db: {} as never,
	env: { DESCOPE_MANAGEMENT_KEY: "test" } as never,
	organizationId: "org",
	ownerUserId: "owner",
	providerId: "provider",
	tokenScope: "either" as const,
	scopes: [],
};
afterEach(() => vi.resetAllMocks());
beforeEach(() => {
	registry.byId.mockImplementation(async (_db, id) =>
		id === "provider"
			? { id: "provider", descopeAppId: "provider" }
			: undefined,
	);
	registry.byAppId.mockResolvedValue(undefined);
	registry.ownership.mockResolvedValue(undefined);
});
describe("connection availability provider registry gate", () => {
	it.each([
		{ owned: true, pinned: true, connected: true },
		{ owned: false, pinned: true, connected: false },
		{ owned: true, pinned: false, connected: false },
	])(
		"requires issuer pin and organization ownership for a template-free OAuth provider ($owned, $pinned)",
		async ({ owned, pinned, connected }) => {
			registry.byId.mockResolvedValue({
				id: "tenant-oauth",
				type: "oauth",
				descopeAppId: null,
				pinnedIssuer: pinned ? "https://issuer.example" : null,
				registrationProvenance: "dcr_managed",
			});
			registry.ownership.mockImplementation(async (_db, appId, orgId) =>
				owned && appId === "tenant-oauth" && orgId === input.organizationId
					? { appId, organizationId: orgId }
					: undefined,
			);
			vi.mocked(fetchTenantConnectionTokenByScopes).mockResolvedValue({
				accessToken: "opaque",
			} as never);
			const availability = await resolveConnectionAvailability({
				...input,
				providerId: "tenant-oauth",
				tokenScope: "tenant",
				scopes: ["events.read"],
			});
			expect(availability).toMatchObject({
				connected,
				cause: connected ? "connected" : "provider_unregistered",
			});
			if (connected) {
				expect(
					fetchTenantConnectionTokenByScopes,
				).toHaveBeenCalledExactlyOnceWith({}, "tenant-oauth", "tenant", [
					"events.read",
				]);
			} else {
				expect(fetchTenantConnectionTokenByScopes).not.toHaveBeenCalled();
			}
			expect(fetchConnectionTokenByScopes).not.toHaveBeenCalled();
		},
	);
	it("rejects an unregistered lookalike before any vault read", async () => {
		registry.byId.mockResolvedValue(undefined);
		registry.byAppId.mockResolvedValue(undefined);
		expect(
			await resolveConnectionAvailability({
				...input,
				providerId: "calendar-alias-lookalike",
			}),
		).toMatchObject({ connected: false, cause: "provider_unregistered" });
		expect(fetchConnectionToken).not.toHaveBeenCalled();
		expect(fetchConnectionTokenByScopes).not.toHaveBeenCalled();
		expect(fetchTenantConnectionToken).not.toHaveBeenCalled();
	});
});

it("returns a fixed availability reason when Descope verification rejects", async () => {
	vi.mocked(fetchTenantConnectionToken).mockRejectedValue(
		new Error("upstream diagnostic details"),
	);

	expect(
		await resolveConnectionAvailability({ ...input, tokenScope: "tenant" }),
	).toEqual({
		connected: false,
		cause: "verification_failed",
		reason: "connection verification failed; try again",
	});
});
