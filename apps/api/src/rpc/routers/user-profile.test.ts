import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import { bindTestContexts } from "../test-context";
import { userProfileContractRouter } from "./user-profile";

const USER_ID = "00000000-0000-4000-8000-000000000001";
const OLD_IMAGE_ID = "11111111-1111-4111-8111-111111111111";
const NEW_IMAGE_ID = "22222222-2222-4222-8222-222222222222";

async function fixture() {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, "org-1");
	await core.engine.query(
		"INSERT INTO users (id,email,name,avatar_url,profile_revision,updated_at) VALUES ($1,$2,$3,$4,$5,$6)",
		[
			USER_ID,
			"owner@example.com",
			"Old Name",
			`https://imagedelivery.net/hash/${OLD_IMAGE_ID}/public`,
			1,
			"2026-09-25T00:00:00.000Z",
		],
	);
	await core.engine.query(
		`INSERT INTO organization_members
		 (id,organization_id,user_id,descope_user_id,email,name,avatar_url,role,status)
		 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
		[
			"member-1",
			"org-1",
			USER_ID,
			"descope-1",
			"owner@example.com",
			"Old Name",
			`https://imagedelivery.net/hash/${OLD_IMAGE_ID}/public`,
			"owner",
			"active",
		],
	);
	const env = {
		ENVIRONMENT: "test",
		CF_ACCOUNT_ID: "account",
		CF_ACCOUNT_HASH: "hash",
		CF_IMAGES_TOKEN: "token",
	} as unknown as CloudflareEnv;
	return { engine: core.engine, env, db: core.db };
}

const { userContext, apiKeyContext } = bindTestContexts({
	organizationId: null,
	url: "https://api.tedix.test/rpc/userProfile",
	user: {
		tenantId: null,
		permissions: ["apps:read"],
		sub: "descope-1",
		userId: USER_ID,
	},
	apiKey: {
		keyName: "machine",
		keyOrganizationId: "org-1",
		scopes: ["apps:read", "platform:admin"],
	},
});

describe("self-service user profile", () => {
	beforeEach(() => vi.restoreAllMocks());

	it("rejects machine principals even with platform scope", async () => {
		const f = await fixture();
		const client = createRouterClient(userProfileContractRouter, {
			context: apiKeyContext({ db: f.db, env: f.env }),
		});
		await expect(client.getMine({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(client.completeWelcome({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(client.requestAvatarUpload({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("persists welcome completion across sessions and organizations, isolated per person", async () => {
		const f = await fixture();
		// Both people joined after the welcome shipped.
		await f.engine.query("UPDATE users SET created_at = $1 WHERE id = $2", [
			"2026-11-19T00:00:00.000Z",
			USER_ID,
		]);
		const context = userContext({ db: f.db, env: f.env });
		const first = createRouterClient(userProfileContractRouter, { context });
		await expect(first.getMine({})).resolves.toMatchObject({
			welcomeCompleted: false,
		});
		await expect(first.completeWelcome({})).resolves.toEqual({
			completed: true,
		});
		await expect(first.completeWelcome({})).resolves.toEqual({
			completed: true,
		});
		const anotherOrganization = createRouterClient(userProfileContractRouter, {
			context: { ...context, organizationId: "org-2" },
		});
		await expect(anotherOrganization.getMine({})).resolves.toMatchObject({
			welcomeCompleted: true,
		});
		await f.engine.query(
			"INSERT INTO users (id,email,name,profile_revision,updated_at,created_at) VALUES ($1,$2,$3,$4,$5,$6)",
			[
				"another-person",
				"another@example.com",
				"Another",
				1,
				"2026-11-19T09:00:00.000Z",
				"2026-11-19 09:00:00",
			],
		);
		const anotherPerson = createRouterClient(userProfileContractRouter, {
			context: { ...context, userId: "another-person" },
		});
		await expect(anotherPerson.getMine({})).resolves.toMatchObject({
			welcomeCompleted: false,
		});
		expect(
			(await f.engine.query("SELECT COUNT(*)::int AS count FROM user_configs"))
				.rows,
		).toEqual([{ count: 1 }]);
	});

	it("CAS-updates the profile and all member rows linked to the canonical user", async () => {
		const f = await fixture();
		await seedCoreOrganizations(f.db, "org-2");
		await f.engine.query(
			`INSERT INTO organization_members
			 (id, organization_id, user_id, descope_user_id, email, name)
			 VALUES
			 ('member-2', 'org-2', $1, 'descope-1', 'owner@example.com', 'Old Name'),
			 ('unlinked-member', 'org-2', NULL, 'legacy-descope', 'owner@example.com', 'Legacy Name')`,
			[USER_ID],
		);
		const client = createRouterClient(userProfileContractRouter, {
			context: userContext({ db: f.db, env: f.env }),
		});
		const updated = await client.updateMine({
			name: "New Name",
			expectedRevision: 1,
		});
		expect(updated).toMatchObject({ name: "New Name", revision: 2 });
		await expect(
			client.updateMine({ name: "Stale", expectedRevision: 1 }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 1, currentRevision: 2 },
		});
		const { rows } = await f.engine.query(
			"SELECT id, name FROM organization_members ORDER BY id",
		);
		expect(rows).toEqual([
			{ id: "member-1", name: "New Name" },
			{ id: "member-2", name: "New Name" },
			{ id: "unlinked-member", name: "Legacy Name" },
		]);
	});

	it("binds uploads to user, nonce and revision and deletes a CAS-losing orphan", async () => {
		const f = await fixture();
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/images/v2/direct_upload")) {
					const body = init?.body;
					expect(body).toBeInstanceOf(FormData);
					const metadata = JSON.parse(
						String((body as FormData).get("metadata")),
					) as Record<string, string>;
					expect(metadata).toMatchObject({
						entityType: "user",
						canonicalUserId: USER_ID,
						profileRevision: "1",
					});
					return Response.json({
						success: true,
						result: { id: NEW_IMAGE_ID, uploadURL: "https://upload.test/once" },
						errors: [],
					});
				}
				if (init?.method === "GET") {
					return Response.json({
						success: true,
						result: {
							id: NEW_IMAGE_ID,
							uploaded: "2026-09-25T00:00:00.000Z",
							meta: avatarMetadata,
						},
						errors: [],
					});
				}
				return Response.json({ success: true, result: {}, errors: [] });
			},
		);
		vi.stubGlobal("fetch", fetchMock);
		const client = createRouterClient(userProfileContractRouter, {
			context: userContext({ db: f.db, env: f.env }),
		});
		const requested = await client.requestAvatarUpload({});
		const avatarMetadata = {
			entityType: "user",
			canonicalUserId: USER_ID,
			uploadNonce: requested.uploadNonce,
			profileRevision: "1",
		};

		await client.updateMine({ name: "Concurrent Edit", expectedRevision: 1 });
		await expect(
			client.confirmAvatarUpload({
				imageId: NEW_IMAGE_ID,
				uploadNonce: requested.uploadNonce,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(fetchMock).toHaveBeenCalledWith(
			expect.stringContaining(`/images/v1/${NEW_IMAGE_ID}`),
			expect.objectContaining({ method: "DELETE" }),
		);
	});

	it("refuses uploaded images whose Cloudflare metadata names another user", async () => {
		const f = await fixture();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					success: true,
					result: {
						id: NEW_IMAGE_ID,
						uploaded: "2026-09-25T00:00:00.000Z",
						meta: {
							entityType: "user",
							canonicalUserId: "00000000-0000-4000-8000-000000000099",
							uploadNonce: "33333333-3333-4333-8333-333333333333",
							profileRevision: "1",
						},
					},
					errors: [],
				}),
			),
		);
		const client = createRouterClient(userProfileContractRouter, {
			context: userContext({ db: f.db, env: f.env }),
		});
		await expect(
			client.confirmAvatarUpload({
				imageId: NEW_IMAGE_ID,
				uploadNonce: "33333333-3333-4333-8333-333333333333",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
