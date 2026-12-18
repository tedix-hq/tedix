import { listPushConfigs } from "@tedix/db/queries/web-push";
import type { DbQueryClient } from "@tedix/db/query-client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/context";
import { notifyWorkspaceShared } from "./workspace-share-push";

vi.mock("@tedix/db/queries/os-collaborators/people", () => ({
	listTedixPersonMemberships: async () => [
		{ organizationId: "org-a", userId: "person-a" },
	],
}));
vi.mock("@tedix/db/queries/web-push", () => ({
	listPushConfigs: vi.fn(),
}));
vi.mock("@block65/webcrypto-web-push", () => ({
	buildPushPayload: async () => ({ method: "POST", body: "encrypted" }),
}));

afterEach(() => vi.unstubAllGlobals());

it.each([0, 2])("counts %i accepted workspace share pushes", async (count) => {
	const subscriptions = Array.from({ length: count }, (_, index) => ({
		key: `subscription:device-${index}`,
		value: {
			endpoint: `https://fcm.googleapis.com/device-${index}`,
			expirationTime: null,
			keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
		},
	}));
	vi.mocked(listPushConfigs)
		.mockResolvedValueOnce([])
		.mockResolvedValueOnce(subscriptions);
	const send = vi.fn(async () => new Response(null, { status: 201 }));
	vi.stubGlobal("fetch", send);
	const context = {
		db: {},
		env: {
			VAPID_PUBLIC_KEY: "public",
			VAPID_PRIVATE_KEY: "private",
			VAPID_SUBJECT: "mailto:push@example.test",
		},
	} as BaseContext;

	const result = await notifyWorkspaceShared(context, {} as DbQueryClient, {
		workspace: { id: "workspace-a", name: "Launch" },
		inviteeUserId: "invitee",
		sharerUserId: "sharer",
		sharerName: "Avery",
	});

	expect(result).toEqual({ notified: count });
	expect(send).toHaveBeenCalledTimes(count);
});
