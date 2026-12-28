import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { DbQueryClient } from "@tedix/db/query-client";

const roles = vi.hoisted(() => new Map<string, string | null | Error>());

vi.mock("@tedix/db/queries/os-workspace-access/batch-reads", () => ({
	readWorkspaceUserAccessMany: async (
		_db: unknown,
		organizationId: string,
		userId: string,
		workspaceIds: string[],
	) => {
		expect({ organizationId, userId }).toEqual({
			organizationId: "org-fictional",
			userId: "person-1",
		});
		return new Map(
			workspaceIds.map((id) => {
				const role = roles.get(id);
				if (role instanceof Error) throw role;
				return [id, { name: `Workspace ${id}`, role: role ?? null }];
			}),
		);
	},
}));

const { hasWorkspaceChats, listOlderWorkspaceChats, listRecentWorkspaceChats } =
	await import("./workspace-recent-chats");

const owner = { organizationId: "org-fictional", userId: "person-1" };
const entry = (workspaceId: string, conversationId: string, at: string) => ({
	workspaceId,
	conversationId,
	title: conversationId,
	lastMessageAt: at,
});

const unused = {
	listPersonChatWorkspaces: async () => [],
	listPersonChatsBefore: async () => [],
	hasPersonChat: async () => false,
};

describe("hasWorkspaceChats", () => {
	beforeEach(() => roles.clear());

	it("counts archived chats, but never asks a workspace the person cannot chat in", async () => {
		roles.set("open", "build");
		roles.set("revoked", null);
		const asked: string[] = [];
		let archived: boolean | Error = true;
		const read = () =>
			hasWorkspaceChats(
				{} as DbQueryClient,
				{
					...unused,
					listPersonChats: async () => [],
					// Only the wider list names a workspace whose chats are all archived.
					listPersonChatWorkspaces: async (_owner, withoutListed) =>
						withoutListed ? ["revoked", "open"] : [],
					hasPersonChat: async ({ workspaceId }) => {
						asked.push(workspaceId);
						if (archived instanceof Error) throw archived;
						return archived;
					},
					forgetPersonChatWorkspace: async () => {},
				},
				owner,
			);
		expect(await read()).toBe(true);
		expect(asked).toEqual(["open"]);
		archived = false;
		expect(await read()).toBe(false);
		archived = new Error("Workspace unavailable");
		await expect(read()).rejects.toThrow("Workspace unavailable");
	});
});

describe("listOlderWorkspaceChats", () => {
	beforeEach(() => roles.clear());

	it("reads older chats only from workspaces the person can still chat in", async () => {
		roles.set("open", "build");
		roles.set("revoked", null);
		roles.set("viewer", "use");
		const asked: string[] = [];
		const page = await listOlderWorkspaceChats(
			{} as DbQueryClient,
			{
				...unused,
				listPersonChats: async () => [],
				listPersonChatWorkspaces: async () => [
					"open",
					"revoked",
					"viewer",
					"own",
				],
				listPersonChatsBefore: async ({ workspaceId }) => {
					asked.push(workspaceId);
					return [
						entry(workspaceId, "a", "2026-11-20T10:00:00Z"),
						entry(workspaceId, "b", "2026-11-20T09:00:00Z"),
					];
				},
				forgetPersonChatWorkspace: async () => {},
			},
			owner,
			{
				before: { at: "2026-11-21T00:00:00Z", id: "z" },
				limit: 1,
				exceptWorkspaceId: "own",
			},
		);
		expect(asked).toEqual(["open"]);
		expect(page.chats.map((chat) => chat.conversationId)).toEqual(["a"]);
		expect(page.more).toBe(true);
	});
});

describe("listRecentWorkspaceChats", () => {
	beforeEach(() => roles.clear());

	it("lists only chats in workspaces the person can still chat in, and forgets lost ones", async () => {
		roles.set("open", "build");
		roles.set("revoked", null);
		// Chat needs the build role; a use-only viewer cannot open it.
		roles.set("viewer", "use");
		const forgotten: string[] = [];
		const deferred: Promise<unknown>[] = [];
		const chats = await listRecentWorkspaceChats(
			{} as DbQueryClient,
			{
				...unused,
				listPersonChats: async () => [
					entry("revoked", "gone", "2026-11-21T12:00:00Z"),
					entry("open", "newer", "2026-11-21T11:00:00Z"),
					entry("open", "older", "2026-11-21T10:00:00Z"),
					entry("viewer", "view-only", "2026-11-21T09:00:00Z"),
				],
				forgetPersonChatWorkspace: async (_owner, workspaceId) => {
					forgotten.push(workspaceId);
				},
			},
			owner,
			10,
			(work) => deferred.push(work),
		);
		await Promise.all(deferred);
		expect(chats.map((chat) => chat.conversationId)).toEqual([
			"newer",
			"older",
		]);
		expect(chats[0]?.workspaceName).toBe("Workspace open");
		expect(forgotten.sort()).toEqual(["revoked", "viewer"]);
	});
});
