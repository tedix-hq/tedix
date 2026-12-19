import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { deletePushConfig, savePushConfig } from "@tedix/db/queries/web-push";
import { createDbQueryClient } from "@tedix/db/query-client";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import {
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
} from "@tedix/db/schema/os-collaborators";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import { tedis } from "@tedix/db/schema/tedis";
import { userConfigs } from "@tedix/db/schema/user-configs";
import {
	workspaceActivity,
	workspaceFeedCursors,
	workspaceFeedLedger,
} from "@tedix/db/schema/workspace-feed";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { workspaceUnreadRouter } from "../rpc/routers/workspace-unread";
import { userContext } from "../rpc/test-context";
import { pushWaitingWorkspaceApprovals } from "./workspace-approval-push";

vi.mock("@block65/webcrypto-web-push", () => ({
	buildPushPayload: vi.fn(async (message: { data: string }) => ({
		method: "POST",
		body: message.data,
	})),
}));

const WS = "00000000-0000-4000-8000-0000000000a1";
const CHAT = "chat-1";
const conversation = { workspaceId: WS, conversationId: CHAT };
const databases: DatabaseSync[] = [];
const sent: Array<{ endpoint: string; payload: Record<string, string> }> = [];
const recipients = () =>
	sent.map(({ endpoint }) => new URL(endpoint).pathname.slice(1));

beforeEach(() => {
	sent.length = 0;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (endpoint: string, init: { body: string }) => {
			sent.push({ endpoint, payload: JSON.parse(init.body) });
			return new Response(null, { status: 201 });
		}),
	);
});
afterEach(() => {
	for (const sqlite of databases.splice(0)) sqlite.close();
	vi.unstubAllGlobals();
});

async function setup(members: string[]) {
	const sqlite = new DatabaseSync(":memory:");
	databases.push(sqlite);
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(
		schemaDdl(
			userConfigs,
			organizationMembers,
			osWorkspaces,
			osWorkspaceCollaborators,
			osWorkspaceAccessEdges,
			tedis,
			workspaceActivity,
			workspaceFeedCursors,
			workspaceFeedLedger,
		),
	);
	const d1 = createD1Facade(sqlite);
	const db = createDbClient(d1);
	const now = "2026-11-12T09:00:00.000Z";
	await db.insert(osWorkspaces).values({
		id: WS,
		organizationId: "org-a",
		name: "Launch",
		createdByKind: "user",
		createdById: "ada",
		createdAt: now,
		updatedAt: now,
	} as typeof osWorkspaces.$inferInsert);
	for (const name of members) {
		await db.insert(organizationMembers).values({
			id: `member-${name}`,
			organizationId: "org-a",
			userId: name,
			descopeUserId: `descope-${name}`,
			email: `${name}@example.test`,
			name,
			role: "member",
			status: "active",
		} as typeof organizationMembers.$inferInsert);
		await savePushConfig(
			db,
			{ organizationId: "org-a", userId: name },
			"subscription:device",
			{
				endpoint: `https://fcm.googleapis.com/${name}`,
				expirationTime: null,
				keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
			},
		);
	}
	let seq = 0;
	const post = async (
		name: string,
		conversationId = CHAT,
		actorKind: "user" | "tedi" = "user",
	) => {
		seq += 1;
		const shared = {
			id: `${WS}:${seq}`,
			organizationId: "org-a",
			workspaceId: WS,
			seq,
			kind: "run" as const,
			entityId: `turn-${seq}`,
			revision: 1,
			actorKind,
			actorId: actorKind === "tedi" ? name : `descope-${name}`,
			changeRecordId: `record-${seq}`,
		};
		await db.insert(workspaceFeedLedger).values({
			...shared,
			summary: JSON.stringify({
				conversationId,
				action: {
					resource: "conversation",
					operation: "turn.started",
					outcome: "applied",
					surface: "workspace_object",
				},
			}),
			at: now,
		});
		await db
			.insert(workspaceActivity)
			.values({ ...shared, occurredAt: now, appliedAt: now });
		await db
			.insert(workspaceFeedCursors)
			.values({
				workspaceId: WS,
				organizationId: "org-a",
				lastSeq: seq,
				appliedAt: now,
				lastEventAt: now,
			})
			.onConflictDoUpdate({
				target: workspaceFeedCursors.workspaceId,
				set: { lastSeq: seq },
			});
	};
	const env = {
		DB: d1,
		VAPID_PUBLIC_KEY: "public",
		VAPID_PRIVATE_KEY: "private",
		VAPID_SUBJECT: "mailto:push@example.test",
	};
	const client = (name: string, organizationId = "org-a") =>
		createRouterClient(workspaceUnreadRouter, {
			context: userContext({
				db,
				env,
				organizationId,
				userId: name,
				sub: `descope-${name}`,
				permissions: ["os:read"],
			}),
		});
	const follow = (name: string) =>
		client(name).setChatNotifications({ ...conversation, on: true });
	const sweep = () =>
		pushWaitingWorkspaceApprovals(
			{ db, env: env as unknown as CloudflareEnv },
			createDbQueryClient(d1),
			Date.parse(now),
			{ organizationId: "org-a", workspaceId: WS },
		);
	return { db, post, client, follow, sweep };
}

describe("workspace chat push", () => {
	it("notifies 20 distinct followers after skipping candidates who receive no push", async () => {
		const followers = Array.from(
			{ length: 21 },
			(_, index) => `follower-${index}`,
		);
		const { db, post, client, follow } = await setup([
			"ada",
			"ben",
			"cy",
			"dee",
			...followers,
		]);
		for (const name of followers) await follow(name);
		await savePushConfig(
			db,
			{ organizationId: "org-a", userId: "ben" },
			"preferences",
			{ mutedProjectIds: [], mutedWorkspaceIds: [WS] },
		);
		await deletePushConfig(
			db,
			{ organizationId: "org-a", userId: "cy" },
			"subscription:device",
		);
		await savePushConfig(
			db,
			{ organizationId: "org-a", userId: "dee" },
			"visible:tab-1",
			{ conversationId: `workspace:${WS}` },
		);
		await post("ada");

		await client("ada").notifyChat({
			...conversation,
			mentionedUserIds: [
				"descope-ada",
				"descope-ben",
				"descope-cy",
				"descope-dee",
				"descope-follower-0",
				"follower-0",
			],
		});
		const deliveredTo = recipients();
		expect(deliveredTo).toHaveLength(20);
		expect(new Set(deliveredTo).size).toBe(20);
		expect(followers).toEqual(expect.arrayContaining(deliveredTo));
	});

	it("sweeps tedi posts to participants and followers, including an away owner, once", async () => {
		const { db, post, follow, sweep } = await setup([
			"ada",
			"ben",
			"cy",
			"dee",
		]);
		await db.insert(tedis).values({
			id: "tedi-ada",
			organizationId: "org-a",
			name: "Helper",
			slug: "helper",
			ownerUserId: "descope-ada",
		});
		await post("ada");
		await post("ben");
		await post("cy", "another-chat");
		await follow("dee");
		await post("tedi-ada", CHAT, "tedi");

		await sweep();
		expect(recipients().sort()).toEqual(["ada", "ben", "dee"]);
		expect(sent[0]?.payload.url).toBe(
			`/workspace/${WS}?conversation=${CHAT}&pane=chat`,
		);
		sent.length = 0;
		await sweep();
		expect(sent).toEqual([]);
	});

	it("rejects cross-organization notifications and skips private workspace recipients without access", async () => {
		const { db, post, client } = await setup(["ada", "dee"]);
		const input = { ...conversation, mentionedUserIds: ["descope-dee"] };
		await post("ada");
		await expect(
			client("ada", "org-b").notifyChat(input),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await db
			.update(osWorkspaces)
			.set({ visibility: "private", ownerUserId: "descope-ada" });
		await expect(client("ada").notifyChat(input)).resolves.toMatchObject({
			status: "none",
		});
		expect(sent).toEqual([]);
	});
});
