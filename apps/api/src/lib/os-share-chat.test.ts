import { createWorkspaceTestCore } from "../../test/workspace-test-core";
import {
	createOsShareLink,
	revokeOsShareLink,
} from "@tedix/db/queries/os-shares";
import { describe, expect, it } from "vite-plus/test";
import { handleChatGuestOpen, handleChatGuestRead } from "./os-share-chat";
import {
	generateOsShareToken,
	handleOsShareRedemption,
	hashOsShareToken,
} from "./os-share-redemption";

async function shared() {
	const { db, engine } = await createWorkspaceTestCore();
	await engine.exec(
		"INSERT INTO organizations (id, name, slug, descope_tenant_id) VALUES ('org-1', 'Example', 'example', 'tenant-1');",
	);
	await engine.exec(
		"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('member-1','org-1','user-1','user@example.test','member','active')",
	);
	const token = generateOsShareToken();
	await createOsShareLink(db, {
		id: "00000000-0000-4000-8000-000000000001",
		organizationId: "org-1",
		resourceType: "chat",
		resourceId: "workspace-1:chat-1",
		tokenHash: await hashOsShareToken(token),
		createdByKind: "user",
		createdById: "user-1",
		createdAt: new Date().toISOString(),
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
	});
	const reads: unknown[] = [];
	const env = {
		WORKSPACE_RUNTIME: {
			readGuestChat: async (...args: unknown[]) => {
				reads.push(args);
				return {
					refusal: null,
					title: "Lunch",
					messages: [],
					working: false,
					pending: [],
				};
			},
		},
	};
	return { db, engine, env, token, reads };
}

async function open(world: Awaited<ReturnType<typeof shared>>) {
	const response = await handleChatGuestOpen(world.db, world.token);
	return response.ok
		? ((await response.json()) as { sessionToken: string }).sessionToken
		: null;
}

describe("a chat guest link", () => {
	it("opens in one browser and shows nothing once stopped", async () => {
		const world = await shared();
		// The file and app routes never take a chat link.
		expect((await handleOsShareRedemption(world.db, world.token)).status).toBe(
			404,
		);
		const session = await open(world);
		expect(session).not.toBeNull();
		expect(await open(world)).toBeNull();
		const read = () => handleChatGuestRead(world.env, world.db, session!);
		expect((await read()).status).toBe(200);
		expect(world.reads).toEqual([
			[
				{ organizationId: "org-1", workspaceId: "workspace-1" },
				"chat-1",
				"user-1",
			],
		]);
		await revokeOsShareLink(world.db, {
			organizationId: "org-1",
			shareLinkId: "00000000-0000-4000-8000-000000000001",
		});
		expect((await read()).status).toBe(404);
		expect(world.reads).toHaveLength(1);
	});

	it("shows nothing while the organization has guest links off", async () => {
		const world = await shared();
		const session = await open(world);
		await world.engine.exec(
			`UPDATE organizations SET metadata = '{"chatGuestLinks":false}' WHERE id = 'org-1';`,
		);
		expect(
			(await handleChatGuestRead(world.env, world.db, session!)).status,
		).toBe(404);
		expect(world.reads).toHaveLength(0);
	});
});
