import { migratedCoreFixture } from "../../../../test/core-postgres";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { signOwnedChannelAuthorizationProof } from "@tedix/db/queries/owned-channel-authorization";
import type { BaseContext } from "../../orpc";

const mocks = vi.hoisted(() => ({ item: vi.fn(), member: vi.fn() }));
vi.mock("@tedix/db/queries/work-items/work-item-reads", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/work-items/work-item-reads")
	>()),
	getWorkItemById: mocks.item,
}));
vi.mock("@tedix/db/queries/member-reads", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/member-reads")>()),
	getMemberByCanonicalUserId: mocks.member,
	getMemberByUserId: mocks.member,
}));
import {
	authorizeOwnedChannelProcedure,
	revokeOwnedChannelProcedure,
} from "./owned-channel";

const id = "11111111-1111-4111-8111-111111111111";
const orgId = "22222222-2222-4222-8222-222222222222";
let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
let context: BaseContext;
let input: {
	id: string;
	campaignKey: string;
	contentIds: string[];
	validUntil: string;
};
function authorize() {
	return authorizeOwnedChannelProcedure["~orpc"].handler!({
		input,
		context,
		path: [],
		procedure: authorizeOwnedChannelProcedure,
		signal: undefined,
		lastEventId: undefined,
	});
}
function revoke() {
	return revokeOwnedChannelProcedure["~orpc"].handler!({
		input: { id, campaignKey: input.campaignKey, reason: "Stop campaign" },
		context,
		path: [],
		procedure: revokeOwnedChannelProcedure,
		signal: undefined,
		lastEventId: undefined,
	});
}
beforeEach(async () => {
	vi.resetAllMocks();
	core = await migratedCoreFixture();
	await core.engine.query(
		"INSERT INTO organizations (id, name, slug, metadata) VALUES ($1, 'Example', 'example', $2)",
		[
			orgId,
			JSON.stringify({
				ownedChannel: { channel: "example.com/blog", collection: "articles" },
			}),
		],
	);
	await core.engine.query(
		"INSERT INTO work_items(id, org_id, title, created_at, admission_spec_revision) VALUES ($1, $2, 'Example Work', '2026-01-01', 'test')",
		[id, orgId],
	);
	context = {
		db: core.db,
		authType: "user",
		user: { sub: "verified-user" },
		organizationId: orgId,
		env: { SECRETS_MASTER_KEY: "test-signing-secret" },
	} as BaseContext;
	mocks.item.mockResolvedValue({
		id,
		orgId,
		disposition: "accepted",
		metadata: { marketingCampaign: { key: "campaign" } },
	});
	mocks.member.mockResolvedValue({
		userId: "canonical-user",
		kind: "human",
		status: "active",
		role: "owner",
	});
	input = {
		id,
		campaignKey: "campaign",
		contentIds: ["draft-1", "draft-1"],
		validUntil: new Date(Date.now() + 60_000).toISOString(),
	};
});
describe("owned-channel authorization", () => {
	it.each(["owner", "admin"])(
		"persists a signed %s receipt in the publish resolver event ledger",
		async (role) => {
			mocks.member.mockResolvedValue({
				userId: "canonical-user",
				kind: "human",
				status: "active",
				role,
			});
			const event = await authorize();
			expect(event.actorId).toBe("canonical-user");
			expect(event.actorType).toBe("user");
			expect(event.eventType).toBe("owned_channel_authorization");
			const body = event.payload.body as string;
			expect(JSON.parse(body)).toMatchObject({
				contentIds: ["draft-1"],
				channel: "example.com/blog",
				collection: "articles",
				contentRisk: "low",
				allowedAction: "content_publish",
			});
			const signature = await signOwnedChannelAuthorizationProof(
				"test-signing-secret",
				{
					commentId: event.id,
					workItemId: id,
					organizationId: orgId,
					authorId: event.actorId,
					eventType: "owned_channel_authorization",
					body,
					createdAt: event.occurredAt,
				},
			);
			expect(event.payload.ownedChannelAuthorizationProof).toEqual({
				version: 1,
				signature,
			});
			expect(
				(await core.engine.query("SELECT count(*) AS count FROM work_events"))
					.rows[0],
			).toEqual({ count: 1 });
		},
	);
	it.each(["tedi", "apikey", "m2m", "service-binding"])(
		"rejects %s principals even with platform scope",
		async (authType) => {
			context = {
				...context,
				authType,
				apiKey: { scopes: ["platform:admin", "mcp:messaging.write"] },
			} as BaseContext;
			await expect(authorize()).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(revoke()).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);
	it.each([
		{ role: "member", status: "active" },
		{ role: "owner", status: "inactive" },
	])("rejects insufficient membership %j", async (membership) => {
		mocks.member.mockResolvedValue({
			userId: "canonical-user",
			kind: "human",
			...membership,
		});
		await expect(authorize()).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("rejects a work item from another tenant", async () => {
		mocks.item.mockResolvedValue({
			id,
			orgId: "other",
			metadata: { marketingCampaign: { key: "campaign" } },
		});
		await expect(authorize()).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
	it("rejects missing and mismatched campaign scope", async () => {
		input.campaignKey = "other";
		await expect(authorize()).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(revoke()).rejects.toMatchObject({ code: "BAD_REQUEST" });
		mocks.item.mockResolvedValue({ id, orgId, metadata: {} });
		await expect(authorize()).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
	it.each([-1000, 31 * 86400000])(
		"rejects an expiry offset of %i",
		async (offset) => {
			input.validUntil = new Date(Date.now() + offset).toISOString();
			await expect(authorize()).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(
				(await core.engine.query("SELECT count(*) AS count FROM work_events"))
					.rows[0],
			).toEqual({ count: 0 });
		},
	);
	it.each([
		["channel", "{}"],
		["collection", '{"ownedChannel":{"channel":"example.com/blog"}}'],
	])(
		"refuses to authorize until the organization sets its owned %s",
		async (_setting, metadata) => {
			await core.engine.query("UPDATE organizations SET metadata = $1", [
				metadata,
			]);
			await expect(authorize()).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			expect(
				(await core.engine.query("SELECT count(*) AS count FROM work_events"))
					.rows[0],
			).toEqual({ count: 0 });
		},
	);
	it("writes signed revocation to the same event ledger, even without a configured channel", async () => {
		await core.engine.exec("UPDATE organizations SET metadata = '{}'");
		const event = await revoke();
		expect(event.eventType).toBe("owned_channel_authorization_revoked");
		const body = event.payload.body as string;
		const signature = await signOwnedChannelAuthorizationProof(
			"test-signing-secret",
			{
				commentId: event.id,
				workItemId: id,
				organizationId: orgId,
				authorId: event.actorId,
				eventType: "owned_channel_authorization_revoked",
				body,
				createdAt: event.occurredAt,
			},
		);
		expect(event.payload.ownedChannelAuthorizationProof).toEqual({
			version: 1,
			signature,
		});
		expect(JSON.parse(body)).toMatchObject({
			campaignKey: "campaign",
			reason: "Stop campaign",
		});
	});
});
