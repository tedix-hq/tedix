import { call } from "@orpc/server";
import type { getConnectionConnectTicketByHash } from "@tedix/db/queries/connection-connect-tickets";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { userContext } from "../../test-context";

const mocks = vi.hoisted(() => ({
	stage: vi.fn(),
	byHash: vi.fn(),
	redeem: vi.fn(),
	accepted: vi.fn(),
	instance: vi.fn(),
	organization: vi.fn(),
	personal: vi.fn(),
	tenant: vi.fn(),
	record: vi.fn(),
	sharedToken: vi.fn(),
	updateShared: vi.fn(),
	personalToken: vi.fn(),
	updatePersonal: vi.fn(),
}));
vi.mock("../../../lib/descope-management", () => ({
	getDescopeManagement: () => ({}),
}));
vi.mock("@tedix/auth/connections", async (load) => ({
	...(await load<object>()),
	fetchTenantConnectionToken: mocks.sharedToken,
	fetchConnectionToken: mocks.personalToken,
}));
vi.mock("@tedix/db/queries/refused-accounts", () => ({
	clearRefusedAccounts: mocks.accepted,
}));
vi.mock("@tedix/db/queries/shared-connection-records", () => ({
	updateSharedConnections: mocks.updateShared,
}));
vi.mock("@tedix/db/queries/personal-connection-records", () => ({
	updatePersonalConnections: mocks.updatePersonal,
}));
vi.mock("@tedix/db/queries/visible-connection-providers", () => ({
	readConnectionProviderVisibility: async () => () => true,
}));
vi.mock("@tedix/auth/named-connection-tokens", async (load) => ({
	...(await load<object>()),
	fetchNamedTenantConnectionToken: mocks.tenant,
	fetchPersonalConnectionToken: mocks.personal,
}));
vi.mock("@tedix/db/queries/connection-connect-tickets", () => ({
	stageConnectionConnectTicket: mocks.stage,
	getConnectionConnectTicketByHash: mocks.byHash,
	redeemConnectionConnectTicket: mocks.redeem,
}));
vi.mock("@tedix/db/queries/connection-instances", async (load) => ({
	...(await load<object>()),
	getConnectionInstance: mocks.instance,
	recordConnectionGrant: mocks.record,
}));
vi.mock("@tedix/db/queries/organizations/records", async (load) => ({
	...(await load<object>()),
	getOrganizationById: mocks.organization,
}));
import { fetchNamedConnection } from "./connection-candidates";
import { redeemConnectTicket, stageConnectTicket } from "./connect-tickets";

const slot = "11111111-1111-4111-8111-111111111111";
const appId = "fictional-mail";
const rawTicket = "raw-ticket";
const personalGrant = { id: "token-1", accessToken: "opaque" };

function context(permissions = ["apps:read"]) {
	return userContext({ sub: "user-1", permissions });
}
function redeem(requestContext = context()) {
	return call(
		redeemConnectTicket,
		{ ticket: rawTicket },
		{ context: requestContext },
	);
}
function managerContext() {
	return context(["apps:read", "integrations:manage"]);
}
type ConnectTicket = NonNullable<
	Awaited<ReturnType<typeof getConnectionConnectTicketByHash>>
>;

function mockTicket(overrides: Partial<ConnectTicket> = {}) {
	const ticket: ConnectTicket = {
		id: "ticket-1",
		organizationId: "org-1",
		userId: "user-1",
		providerId: appId,
		scope: "user",
		connectionInstanceId: slot,
		ticketHash: "hash",
		status: "staged",
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
		createdAt: new Date().toISOString(),
		redeemedAt: null,
		...overrides,
	};
	mocks.byHash.mockResolvedValue(ticket);
	mocks.redeem.mockResolvedValue({ ...ticket, status: "redeemed" });
}
beforeEach(() => {
	vi.resetAllMocks();
	mockTicket();
	mocks.instance.mockResolvedValue({ id: slot, tokenIds: [], tokenSub: null });
	mocks.personal.mockResolvedValue(personalGrant);
	mocks.record.mockResolvedValue([{ id: slot }]);
});

describe("staged connect tickets", () => {
	it("stores the ticket hash and expiry under the signed-in person and workspace", async () => {
		const result = await call(
			stageConnectTicket,
			{ appId, scope: "user" },
			{ context: context() },
		);
		expect(mocks.stage).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: "org-1",
				userId: "user-1",
				providerId: appId,
				scope: "user",
				ticketHash: await sha256Hex(result.ticket),
				expiresAt: result.expiresAt,
			}),
		);
		expect(Date.parse(result.expiresAt)).toBeGreaterThan(Date.now());
	});
	it("refuses to stage a named slot the person does not own", async () => {
		mocks.instance.mockResolvedValue(undefined);
		await expect(
			call(
				stageConnectTicket,
				{ appId, scope: "user", connectionInstanceId: slot },
				{ context: context() },
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.stage).not.toHaveBeenCalled();
	});
	it("lists an unnamed personal sign-in without recording a named grant", async () => {
		mockTicket({ connectionInstanceId: null });
		mocks.personalToken.mockResolvedValue({ accessToken: "opaque" });
		await expect(redeem()).resolves.toMatchObject({
			appId,
			scope: "user",
			connectionInstanceId: null,
			recorded: false,
		});
		expect(mocks.byHash).toHaveBeenCalledWith(
			expect.anything(),
			await sha256Hex(rawTicket),
		);
		expect(mocks.redeem).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				id: "ticket-1",
				organizationId: "org-1",
				userId: "user-1",
			}),
		);
		expect(mocks.record).not.toHaveBeenCalled();
		expect(mocks.updateShared).not.toHaveBeenCalled();
		expect(mocks.personalToken).toHaveBeenCalledWith({}, appId, "user-1");
		expect(mocks.updatePersonal).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			"user-1",
			{ connected: [appId] },
		);
	});
	it("lists an unnamed shared account unless the sign-in provider holds no usable grant", async () => {
		mockTicket({ scope: "tenant", connectionInstanceId: null });
		mocks.organization.mockResolvedValue({ descopeTenantId: "tenant-1" });
		const finish = () =>
			expect(redeem(managerContext())).resolves.toMatchObject({
				appId,
				scope: "tenant",
				connectionInstanceId: null,
			});
		for (const token of [
			null,
			{ accessToken: "opaque", reconnectNeeded: true },
			{ accessToken: "opaque", expiresAt: 1 },
		]) {
			mocks.sharedToken.mockResolvedValue(token);
			await finish();
		}
		expect(mocks.updateShared).not.toHaveBeenCalled();

		mocks.sharedToken.mockResolvedValue({ accessToken: "opaque" });
		await finish();
		expect(mocks.sharedToken).toHaveBeenLastCalledWith({}, appId, "tenant-1");
		expect(mocks.updateShared).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			"org-1",
			{ connected: [appId] },
		);

		// Neither a failed lookup nor a failed save undoes the connection.
		mocks.sharedToken.mockRejectedValue(new Error("fictional outage"));
		mocks.updateShared.mockRejectedValue(new Error("fictional outage"));
		await finish();
		expect(mocks.updateShared).toHaveBeenCalledTimes(2);
	});
	it.each([
		{
			name: "another person's ticket",
			ticket: { userId: "user-2" },
			code: "FORBIDDEN",
		},
		{ name: "a used ticket", ticket: { status: "redeemed" }, code: "CONFLICT" },
		{
			name: "an expired ticket",
			ticket: { expiresAt: "2000-01-01T00:00:00.000Z" },
			code: "PRECONDITION_FAILED",
		},
		{
			name: "an organization ticket without current integration permission",
			ticket: { scope: "tenant" },
			code: "FORBIDDEN",
		},
	] as const)("refuses to consume $name", async ({ ticket, code }) => {
		mockTicket(ticket);
		await expect(redeem()).rejects.toMatchObject({ code });
		expect(mocks.redeem).not.toHaveBeenCalled();
		expect(mocks.record).not.toHaveBeenCalled();
	});
	it("reports an unknown ticket the same way as one from another workspace", async () => {
		mocks.byHash.mockResolvedValue(undefined);
		const missing = {
			code: "NOT_FOUND",
			message: "This connection was not started in this workspace",
		};
		await expect(redeem()).rejects.toMatchObject(missing);
		mockTicket({ organizationId: "org-2" });
		await expect(redeem()).rejects.toMatchObject(missing);
		expect(mocks.redeem).not.toHaveBeenCalled();
		expect(mocks.record).not.toHaveBeenCalled();
	});

	it("does not activate a grant after losing the ticket redemption race", async () => {
		mocks.redeem.mockResolvedValue(undefined);
		await expect(redeem()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.record).not.toHaveBeenCalled();
	});

	it("records an organization reconnect even when the account has resource limits", async () => {
		mockTicket({ scope: "tenant" });
		mocks.instance.mockResolvedValue({
			id: slot,
			allowedResources: [],
			tokenSub: "original-subject",
			tokenIds: ["old-grant"],
		});
		mocks.organization.mockResolvedValue({ descopeTenantId: "tenant-1" });
		mocks.tenant.mockResolvedValue({
			id: "tenant-grant",
			accessToken: "opaque",
			tokenSub: "original-subject",
		});
		await expect(redeem(managerContext())).resolves.toMatchObject({
			appId,
			scope: "tenant",
			connectionInstanceId: slot,
			recorded: true,
		});
		expect(mocks.tenant).toHaveBeenCalledWith(expect.anything(), {
			appId,
			tenantId: "tenant-1",
			externalIdentifier: `tedix_${slot}`,
		});
		expect(mocks.record).toHaveBeenCalledWith(expect.anything(), {
			owner: { organizationId: "org-1" },
			providerId: appId,
			id: slot,
			tokenId: "tenant-grant",
			tokenSub: "original-subject",
		});
		// The provider's earlier refusal was about the replaced sign-in.
		expect(mocks.accepted).toHaveBeenCalledWith(
			expect.anything(),
			{ organizationId: "org-1" },
			[slot],
		);
	});

	it("reports a missing organization tenant as a setup precondition", async () => {
		mockTicket({ scope: "tenant" });
		mocks.organization.mockResolvedValue({ descopeTenantId: null });
		await expect(redeem(managerContext())).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: "Organization connection target unavailable",
		});
		expect(mocks.tenant).not.toHaveBeenCalled();
	});
	it("blocks even a same-account reconnect until the owner redeems its grant", async () => {
		const instance = {
			id: slot,
			tokenIds: ["old-grant"],
			tokenSub: "same-subject",
		};
		mocks.instance.mockResolvedValue(instance);
		mocks.personal.mockResolvedValue({
			...personalGrant,
			tokenSub: instance.tokenSub,
		});
		const resolve = () =>
			fetchNamedConnection(context(), { userId: "user-1" }, appId, slot);
		expect(await resolve()).toBeNull();
		expect(mocks.record).not.toHaveBeenCalled();

		mocks.record.mockImplementation(async (_db, grant) => {
			instance.tokenIds.push(grant.tokenId);
			return [instance];
		});
		mocks.personal.mockClear();
		await expect(redeem()).resolves.toMatchObject({
			connectionInstanceId: slot,
			recorded: true,
		});
		expect(mocks.personal).toHaveBeenCalledWith(expect.anything(), {
			appId,
			userId: "user-1",
			externalIdentifier: `tedix_${slot}`,
		});
		expect(mocks.record).toHaveBeenCalledWith(expect.anything(), {
			owner: { userId: "user-1" },
			providerId: appId,
			id: slot,
			tokenId: personalGrant.id,
			tokenSub: instance.tokenSub,
		});
		expect(await resolve()).toMatchObject(personalGrant);
		expect(mocks.record).toHaveBeenCalledTimes(1);
	});

	it.each([
		{ accessToken: "opaque" },
		{ id: "expired", accessToken: "opaque", reconnectNeeded: true },
	])("does not activate an unavailable vault grant %j", async (token) => {
		mocks.personal.mockResolvedValue(token);
		await expect(redeem()).resolves.toMatchObject({ recorded: false });
		expect(mocks.record).not.toHaveBeenCalled();
	});

	it.each([
		[undefined, "grant_unverified"],
		["other-subject", "account_identity_mismatch"],
	])(
		"preserves the slot identity pin when the redeemed grant subject is %s",
		async (tokenSub, reason) => {
			mocks.instance.mockResolvedValue({
				id: slot,
				tokenIds: ["old-grant"],
				tokenSub: "original-subject",
			});
			mocks.personal.mockResolvedValue({ ...personalGrant, tokenSub });
			await expect(redeem()).rejects.toMatchObject({
				code: "CONFLICT",
				data: { reason },
			});
			expect(mocks.record).not.toHaveBeenCalled();
		},
	);

	it("refuses activation if the grant write loses an identity race", async () => {
		mocks.record.mockResolvedValue([]);
		await expect(redeem()).rejects.toMatchObject({
			code: "CONFLICT",
			data: { reason: "grant_unverified" },
		});
	});
});
