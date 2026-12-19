import { auditEvents } from "@tedix/db/schema/audit-events";
import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { userConfigs } from "@tedix/db/schema/user-configs";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { userContext, apiKeyContext } from "../test-context";
import { webPushRouter } from "./web-push";

const configuredPush = {
	ENVIRONMENT: "test",
	VAPID_PUBLIC_KEY: "public",
	VAPID_PRIVATE_KEY: "private",
	VAPID_SUBJECT: "mailto:ops@example.test",
} as unknown as CloudflareEnv;
const device = (name: string) => ({
	endpoint: `https://web.push.apple.com/device-${name}`,
	keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
});
const databases: DatabaseSync[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const sqlite of databases.splice(0)) sqlite.close();
});

function setup(env?: CloudflareEnv) {
	const sqlite = new DatabaseSync(":memory:");
	databases.push(sqlite);
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec(schemaDdl(userConfigs, osWorkspaces, auditEvents));
	const db = createDbClient(createD1Facade(sqlite));
	const client = (organizationId = "org-a", userId = "person-a") =>
		createRouterClient(webPushRouter, {
			context: userContext({
				db,
				env,
				organizationId,
				userId,
				permissions: ["os:read"],
			}),
		});
	return { caller: client(), client, db };
}
describe("personal Web Push API", () => {
	it("reports disabled, skips subscription storage, and refuses test sends without secrets", async () => {
		const { caller, db } = setup();
		expect(await caller.getStatus({})).toMatchObject({
			enabled: false,
			publicKey: null,
		});
		expect(await caller.subscribe(device("disabled"))).toEqual({
			enabled: false,
		});
		await expect(caller.sendTest({})).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(await db.select().from(userConfigs)).toEqual([]);
	});

	it("caps and clears visibility without touching other users, tenants, or preferences", async () => {
		const { caller, client, db } = setup();
		const start = Date.UTC(2026, 11, 17);
		vi.useFakeTimers({ toFake: ["Date"], now: start });
		const requests = Array.from({ length: 30 }, (_, index) => ({
			clientId: `00000000-0000-4000-8000-${String(30 - index).padStart(12, "0")}`,
			conversationId: `chat-${String(index).padStart(2, "0")}`,
		}));
		const { clientId } = requests[10];
		await client("org-b").setVisibility({
			clientId,
			conversationId: "other-org",
		});
		await client("org-a", "person-b").setVisibility({
			clientId,
			conversationId: "other-person",
		});
		await caller.setPreferences({ mutedProjectIds: [] });

		for (const [index, request] of requests.entries()) {
			vi.setSystemTime(start + index + 1);
			await caller.setVisibility(request);
		}
		const storedConfigs = async () =>
			(await db.select().from(userConfigs))
				.map(({ key, value }) => value.conversationId ?? key)
				.sort();
		const newest = requests
			.slice(10)
			.map(({ conversationId }) => conversationId);
		const untouched = ["other-org", "other-person", "preferences"];
		expect(await storedConfigs()).toEqual([...newest, ...untouched]);
		await caller.setVisibility({ clientId, conversationId: null });
		expect(await storedConfigs()).toEqual([...newest.slice(1), ...untouched]);
	});

	it("refuses machine principals even when their read scope passes", async () => {
		const { db } = setup(configuredPush);
		const machine = createRouterClient(webPushRouter, {
			context: apiKeyContext({
				db,
				env: configuredPush,
				organizationId: "org-a",
				userId: "person-a",
				scopes: ["apps:read"],
			}),
		});
		await expect(machine.subscribe(device("machine"))).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(machine.getStatus({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			machine.setPreferences({ mutedProjectIds: [] }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("preserves workspace mutes on partial writes and expires only the timed mute", async () => {
		const { caller, client, db } = setup();
		const timed = "00000000-0000-4000-8000-000000000011";
		const open = "00000000-0000-4000-8000-000000000012";
		await db.insert(osWorkspaces).values(
			[timed, open].map((id) => ({
				id,
				organizationId: "org-a",
				name: `Ops ${id}`,
				createdByKind: "user",
				createdById: "person-a",
			})),
		);
		vi.useFakeTimers({
			toFake: ["Date"],
			now: new Date("2026-11-18T10:00:00Z"),
		});
		const projectOnly = { mutedProjectIds: [] };
		const workspaces = { ...projectOnly, mutedWorkspaceIds: [timed, open] };
		const until = "2026-11-18T11:00:00.000Z";
		const saved = { ...workspaces, mutedWorkspaceUntil: { [timed]: until } };
		await caller.setPreferences(saved);
		await caller.setPreferences(workspaces);
		await caller.setPreferences(projectOnly);
		expect((await caller.getStatus({})).preferences).toEqual(saved);

		await expect(
			client("org-b").setPreferences(workspaces),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		vi.setSystemTime(new Date("2026-11-18T11:00:01Z"));
		const expired = {
			...projectOnly,
			mutedWorkspaceIds: [open],
			mutedWorkspaceUntil: {},
		};
		expect((await caller.getStatus({})).preferences).toEqual(expired);
		expect(await caller.setPreferences(projectOnly)).toEqual(expired);
		expect(await caller.setPreferences(saved)).toEqual(expired);
	});

	it("keeps the newest ten devices and rate-limits new devices per user and tenant", async () => {
		const { caller, client, db } = setup(configuredPush);
		const start = Date.UTC(2026, 11, 17);
		vi.useFakeTimers({ toFake: ["Date"], now: start });
		const older = ["old-1", "old-2", "old-3", "old-4", "old-5"];
		const retained = ["keep-1", "keep-2", "keep-3", "keep-4", "keep-5"];
		const recent = ["new-1", "new-2", "new-3", "new-4", "new-5"];
		// Register five devices apiece in three separate windows.
		for (const [window, names] of [older, retained, recent].entries()) {
			vi.setSystemTime(start + window * 11 * 60_000);
			for (const name of names) await caller.subscribe(device(name));
		}
		await expect(caller.subscribe(device("overflow"))).rejects.toMatchObject({
			code: "TOO_MANY_REQUESTS",
		});
		const shared = device("keep-5");
		expect(await caller.subscribe(shared)).toEqual({ enabled: true });
		await client("org-a", "person-b").subscribe(shared);
		await client("org-b").subscribe(shared);

		const rows = await db.select().from(userConfigs);
		const endpoints = (organizationId: string, userId: string) =>
			rows
				.filter(
					(row) =>
						row.namespace === `os.push:${organizationId}` &&
						row.userId === userId,
				)
				.map((row) => row.value.endpoint)
				.sort();
		expect(endpoints("org-a", "person-a")).toEqual(
			[...retained, ...recent].map((name) => device(name).endpoint),
		);
		expect(endpoints("org-a", "person-b")).toEqual([shared.endpoint]);
		expect(endpoints("org-b", "person-a")).toEqual([shared.endpoint]);
	});
});
