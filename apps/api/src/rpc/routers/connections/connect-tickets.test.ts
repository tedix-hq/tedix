import { call } from "@orpc/server";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { userContext } from "../../test-context";

const mocks = vi.hoisted(() => ({
	stage: vi.fn(),
	byHash: vi.fn(),
	redeem: vi.fn(),
	instance: vi.fn(),
	organization: vi.fn(),
	personal: vi.fn(),
	tenant: vi.fn(),
	record: vi.fn(),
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
function context(sub = "user-1", permissions = ["apps:read"]) {
	return userContext({ sub, permissions });
}
function staged(patch: Record<string, unknown> = {}) {
	return {
		id: "ticket-1",
		organizationId: "org-1",
		userId: "user-1",
		providerId: "fictional-mail",
		scope: "user",
		connectionInstanceId: null,
		ticketHash: "hash",
		status: "staged",
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
		createdAt: new Date().toISOString(),
		redeemedAt: null,
		...patch,
	};
}
beforeEach(() => {
	vi.resetAllMocks();
	mocks.stage.mockImplementation(async (_db, row) => row);
	mocks.redeem.mockImplementation(async (_db, params) =>
		staged({ status: "redeemed", redeemedAt: params.now }),
	);
	mocks.instance.mockResolvedValue({ id: slot, tokenIds: [], tokenSub: null });
	mocks.personal.mockResolvedValue({ id: "token-1", accessToken: "opaque" });
	mocks.record.mockResolvedValue([{ id: slot }]);
});

describe("staged connect tickets", () => {
	it("stages a hashed ticket bound to the signed-in person and returns the raw value once", async () => {
		const result = await call(
			stageConnectTicket,
			{ appId: "fictional-mail", scope: "user" },
			{ context: context() },
		);
		expect(result.ticket.length).toBeGreaterThanOrEqual(32);
		const row = mocks.stage.mock.calls[0]![1];
		expect(row).toMatchObject({
			organizationId: "org-1",
			userId: "user-1",
			providerId: "fictional-mail",
			scope: "user",
			connectionInstanceId: null,
			status: "staged",
			ticketHash: await sha256Hex(result.ticket),
		});
		expect(row.ticketHash).not.toContain(result.ticket);
		expect(new Date(row.expiresAt).getTime()).toBeGreaterThan(Date.now());
	});
	it("refuses to stage a named slot the person does not own", async () => {
		mocks.instance.mockResolvedValue(undefined);
		await expect(
			call(
				stageConnectTicket,
				{ appId: "fictional-mail", scope: "user", connectionInstanceId: slot },
				{ context: context() },
			),
		).rejects.toThrow(/Account not found/);
		expect(mocks.stage).not.toHaveBeenCalled();
	});
	it("redeems once over the same person's session", async () => {
		mocks.byHash.mockResolvedValue(staged());
		const result = await call(
			redeemConnectTicket,
			{ ticket: "raw-ticket" },
			{ context: context() },
		);
		expect(mocks.byHash).toHaveBeenCalledWith(
			expect.anything(),
			await sha256Hex("raw-ticket"),
		);
		expect(mocks.redeem).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				id: "ticket-1",
				organizationId: "org-1",
				userId: "user-1",
			}),
		);
		expect(result).toEqual({
			appId: "fictional-mail",
			scope: "user",
			connectionInstanceId: null,
			recorded: false,
		});
	});
	it("refuses a different signed-in person, another organization, reuse and expiry", async () => {
		mocks.byHash.mockResolvedValue(staged());
		await expect(
			call(
				redeemConnectTicket,
				{ ticket: "raw-ticket" },
				{ context: context("user-2") },
			),
		).rejects.toThrow(/different person/);
		mocks.byHash.mockResolvedValue(staged({ organizationId: "org-2" }));
		await expect(
			call(
				redeemConnectTicket,
				{ ticket: "raw-ticket" },
				{ context: context() },
			),
		).rejects.toThrow(/not started in this workspace/);
		mocks.byHash.mockResolvedValue(staged({ status: "redeemed" }));
		await expect(
			call(
				redeemConnectTicket,
				{ ticket: "raw-ticket" },
				{ context: context() },
			),
		).rejects.toThrow(/already completed/);
		mocks.byHash.mockResolvedValue(
			staged({ expiresAt: new Date(Date.now() - 1000).toISOString() }),
		);
		await expect(
			call(
				redeemConnectTicket,
				{ ticket: "raw-ticket" },
				{ context: context() },
			),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: expect.stringMatching(/took too long/),
		});
		mocks.byHash.mockResolvedValue(undefined);
		await expect(
			call(
				redeemConnectTicket,
				{ ticket: "raw-ticket" },
				{ context: context() },
			),
		).rejects.toThrow(/not started in this workspace/);
		expect(mocks.redeem).not.toHaveBeenCalled();
		expect(mocks.personal).not.toHaveBeenCalled();
		expect(mocks.record).not.toHaveBeenCalled();
	});
	it("loses a concurrent redeem race without recording anything", async () => {
		mocks.byHash.mockResolvedValue(staged({ connectionInstanceId: slot }));
		mocks.redeem.mockResolvedValue(undefined);
		await expect(
			call(
				redeemConnectTicket,
				{ ticket: "raw-ticket" },
				{ context: context() },
			),
		).rejects.toThrow(/already completed/);
		expect(mocks.personal).not.toHaveBeenCalled();
		expect(mocks.record).not.toHaveBeenCalled();
	});
	it("records a named personal slot's grant under the redeeming person's own session", async () => {
		mocks.byHash.mockResolvedValue(staged({ connectionInstanceId: slot }));
		mocks.redeem.mockResolvedValue(
			staged({ connectionInstanceId: slot, status: "redeemed" }),
		);
		const result = await call(
			redeemConnectTicket,
			{ ticket: "raw-ticket" },
			{ context: context() },
		);
		expect(mocks.personal).toHaveBeenCalledWith(expect.anything(), {
			appId: "fictional-mail",
			userId: "user-1",
			externalIdentifier: `tedix_${slot}`,
		});
		expect(mocks.record).toHaveBeenCalledWith(expect.anything(), {
			owner: { userId: "user-1" },
			providerId: "fictional-mail",
			id: slot,
			tokenId: "token-1",
			tokenSub: undefined,
		});
		expect(result).toMatchObject({
			connectionInstanceId: slot,
			recorded: true,
		});
		expect(mocks.tenant).not.toHaveBeenCalled();
	});

	it.each([null, "original-subject"])(
		"records an organization account independently of its resource limits (previous subject %s)",
		async (tokenSub) => {
			const ticket = staged({ scope: "tenant", connectionInstanceId: slot });
			mocks.byHash.mockResolvedValue(ticket);
			mocks.redeem.mockResolvedValue({ ...ticket, status: "redeemed" });
			mocks.instance.mockResolvedValue({
				id: slot,
				allowedResources: [],
				tokenSub,
				tokenIds: tokenSub ? ["old-grant"] : [],
			});
			mocks.organization.mockResolvedValue({ descopeTenantId: "tenant-1" });
			mocks.tenant.mockResolvedValue({
				id: "token-1",
				accessToken: "opaque",
				tokenSub: "original-subject",
			});
			await expect(
				call(
					redeemConnectTicket,
					{ ticket: "raw-ticket" },
					{
						context: context("user-1", ["apps:read", "integrations:manage"]),
					},
				),
			).resolves.toMatchObject({
				scope: "tenant",
				connectionInstanceId: slot,
				recorded: true,
			});
			expect(mocks.tenant).toHaveBeenCalledWith(expect.anything(), {
				appId: "fictional-mail",
				tenantId: "tenant-1",
				externalIdentifier: `tedix_${slot}`,
			});
			expect(mocks.personal).not.toHaveBeenCalled();
			expect(mocks.record).toHaveBeenCalledWith(expect.anything(), {
				owner: { organizationId: "org-1" },
				providerId: "fictional-mail",
				id: slot,
				tokenId: "token-1",
				tokenSub: "original-subject",
			});
		},
	);

	it("requires current integration permission before consuming an organization ticket", async () => {
		mocks.byHash.mockResolvedValue(
			staged({ scope: "tenant", connectionInstanceId: slot }),
		);
		await expect(
			call(
				redeemConnectTicket,
				{ ticket: "raw-ticket" },
				{ context: context() },
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.redeem).not.toHaveBeenCalled();
		expect(mocks.tenant).not.toHaveBeenCalled();
	});

	it("reports a missing organization tenant as a setup precondition", async () => {
		const ticket = staged({ scope: "tenant", connectionInstanceId: slot });
		mocks.byHash.mockResolvedValue(ticket);
		mocks.redeem.mockResolvedValue({ ...ticket, status: "redeemed" });
		mocks.instance.mockResolvedValue({ id: slot, tokenIds: [] });
		mocks.organization.mockResolvedValue({ descopeTenantId: null });
		await expect(
			call(
				redeemConnectTicket,
				{ ticket: "raw-ticket" },
				{ context: context("user-1", ["apps:read", "integrations:manage"]) },
			),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			message: "Organization connection target unavailable",
		});
		expect(mocks.tenant).not.toHaveBeenCalled();
	});
	it.each([
		{ tokenIds: [] as string[], tokenSub: null },
		{ tokenIds: ["old-grant"], tokenSub: null },
		{ tokenIds: ["old-grant"], tokenSub: "same-subject" },
	])(
		"keeps a fresh personal grant unusable until its owner redeems, with prior grants %j",
		async ({ tokenIds, tokenSub }) => {
			const instance = { id: slot, tokenIds, tokenSub };
			mocks.personal.mockResolvedValue({
				id: "token-1",
				accessToken: "opaque",
				tokenSub: tokenSub ?? undefined,
			});
			mocks.instance.mockResolvedValue(instance);
			mocks.byHash.mockResolvedValue(staged({ connectionInstanceId: slot }));
			mocks.redeem.mockResolvedValue(
				staged({ connectionInstanceId: slot, status: "redeemed" }),
			);
			const resolve = () =>
				fetchNamedConnection(
					context(),
					{ userId: "user-1" },
					"fictional-mail",
					slot,
				);
			expect(await resolve()).toBeNull();
			await expect(
				call(
					redeemConnectTicket,
					{ ticket: "raw-ticket" },
					{ context: context("user-2") },
				),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(await resolve()).toBeNull();
			expect(mocks.record).not.toHaveBeenCalled();
			mocks.record.mockImplementation(async (_db, grant) => {
				instance.tokenIds.push(grant.tokenId);
				return [instance];
			});
			await expect(
				call(
					redeemConnectTicket,
					{ ticket: "raw-ticket" },
					{ context: context() },
				),
			).resolves.toMatchObject({ recorded: true });
			mocks.record.mockClear();
			expect(await resolve()).toMatchObject({
				id: "token-1",
				accessToken: "opaque",
			});
			expect(mocks.record).not.toHaveBeenCalled();
			mocks.personal.mockResolvedValue({
				id: "unredeemed-reconnect",
				accessToken: "opaque",
			});
			expect(await resolve()).toBeNull();
			expect(mocks.record).not.toHaveBeenCalled();
		},
	);

	it.each([
		null,
		{ accessToken: "opaque" },
		{ id: "expired", accessToken: "opaque", reconnectNeeded: true },
	])("does not activate an unavailable vault grant %j", async (token) => {
		mocks.byHash.mockResolvedValue(staged({ connectionInstanceId: slot }));
		mocks.redeem.mockResolvedValue(
			staged({ connectionInstanceId: slot, status: "redeemed" }),
		);
		mocks.personal.mockResolvedValue(token);
		await expect(
			call(
				redeemConnectTicket,
				{ ticket: "raw-ticket" },
				{ context: context() },
			),
		).resolves.toMatchObject({ recorded: false });
		expect(mocks.record).not.toHaveBeenCalled();
	});

	it.each([undefined, "other-subject"])(
		"preserves the slot identity pin when the redeemed grant subject is %s",
		async (tokenSub) => {
			mocks.byHash.mockResolvedValue(staged({ connectionInstanceId: slot }));
			mocks.redeem.mockResolvedValue(
				staged({ connectionInstanceId: slot, status: "redeemed" }),
			);
			mocks.instance.mockResolvedValue({
				id: slot,
				tokenIds: ["old-grant"],
				tokenSub: "original-subject",
			});
			mocks.personal.mockResolvedValue({
				id: "token-1",
				accessToken: "opaque",
				tokenSub,
			});
			await expect(
				call(
					redeemConnectTicket,
					{ ticket: "raw-ticket" },
					{ context: context() },
				),
			).rejects.toMatchObject({
				code: "CONFLICT",
				data: {
					reason: tokenSub ? "account_identity_mismatch" : "grant_unverified",
				},
			});
			expect(mocks.record).not.toHaveBeenCalled();
		},
	);

	it("refuses activation if the grant write loses an identity race", async () => {
		mocks.byHash.mockResolvedValue(staged({ connectionInstanceId: slot }));
		mocks.redeem.mockResolvedValue(
			staged({ connectionInstanceId: slot, status: "redeemed" }),
		);
		mocks.record.mockResolvedValue([]);
		await expect(
			call(
				redeemConnectTicket,
				{ ticket: "raw-ticket" },
				{ context: context() },
			),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { reason: "grant_unverified" },
		});
	});
});
