import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { TediSessionStatePatchSchema } from "@tedix/api-contract/schemas/tedi-sessions";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { tedis } from "../schema/tedis";
import { tediRuntimeEvents } from "../schema/runtime-event-ledgers";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	getTediSessionState,
	upsertTediSessionState,
	listTediSessionStates,
	listTediConversationActivity,
	bulkSoftDeleteTediSessionStates,
} from "./tedi-sessions";

describe("conversation state", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	const scope = { organizationId: "org", tediId: "tedi", userId: "person" };
	beforeAll(async () => {
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
		await db.insert(coreTable(db, organizations)).values([
			{ id: "org", name: "Example", slug: "example" },
			{ id: "other", name: "Other", slug: "other" },
		]);
		await db.insert(coreTable(db, tedis)).values([
			{ id: "tedi", organizationId: "org", name: "Example", slug: "example" },
			{ id: "other", organizationId: "other", name: "Other", slug: "other" },
		]);
	}, 30_000);
	afterAll(async () => {
		await close?.();
	});

	it("lists pinned sessions first with their titles and newest read position", async () => {
		const plain = { ...scope, sessionKey: "plain" };
		await upsertTediSessionState(db, {
			...scope,
			sessionKey: "pinned",
			title: "My title",
			pinned: true,
			lastSeenAt: 123,
		});
		await upsertTediSessionState(db, {
			...scope,
			sessionKey: "pinned",
			derivedTitle: "Replacement",
		});
		await upsertTediSessionState(db, {
			...plain,
			title: "Chat",
			lastSeenAt: 100,
		});
		await upsertTediSessionState(db, {
			...plain,
			derivedTitle: "Planning",
			lastSeenAt: 300,
		});
		await upsertTediSessionState(db, { ...plain, lastSeenAt: 200 });
		expect(await listTediSessionStates(db, scope)).toMatchObject([
			{ sessionKey: "pinned", title: "My title", lastSeenAt: 123 },
			{ sessionKey: "plain", title: "Planning", lastSeenAt: 300 },
		]);
	});

	it("returns the latest conversation activity within scope", async () => {
		await db.insert(coreTable(db, tediRuntimeEvents)).values([
			{
				id: "one",
				organizationId: "org",
				tediId: "tedi",
				conversationId: "chat",
				kind: "message.completed",
				runtimeBackend: "cloudflare-agents",
				createdAt: "2026-01-01",
			},
			{
				id: "two",
				organizationId: "org",
				tediId: "tedi",
				conversationId: "chat",
				kind: "message.completed",
				runtimeBackend: "cloudflare-agents",
				createdAt: "2026-01-02",
			},
			{
				id: "foreign",
				organizationId: "other",
				tediId: "other",
				conversationId: "foreign",
				kind: "message.completed",
				runtimeBackend: "cloudflare-agents",
				createdAt: "2026-01-03",
			},
		]);
		expect(await listTediConversationActivity(db, scope)).toEqual([
			{ id: "chat", lastActivityIso: "2026-01-02" },
		]);
	});

	it("rejects negative and fractional lastSeenAt", () => {
		for (const lastSeenAt of [-1, 1.5, null])
			expect(
				TediSessionStatePatchSchema.safeParse({ lastSeenAt }).success,
			).toBe(false);
		expect(
			TediSessionStatePatchSchema.safeParse({ lastSeenAt: 0 }).success,
		).toBe(true);
	});

	it("deletes a large key set once, keeps other users and creates tombstones", async () => {
		const owner = { ...scope, userId: "bulk-owner" };
		await upsertTediSessionState(db, {
			...owner,
			sessionKey: "pinned",
			title: "My title",
			pinned: true,
		});
		await upsertTediSessionState(db, {
			...scope,
			userId: "other-person",
			sessionKey: "pinned",
			pinned: true,
		});
		const keys = [
			"pinned",
			"pinned",
			...Array.from({ length: 150 }, (_, i) => `new-${i}`),
		];
		const insert = vi.spyOn(db, "insert");
		try {
			expect(
				await bulkSoftDeleteTediSessionStates(db, {
					...owner,
					sessionKeys: keys,
				}),
			).toBe(keys.length);
			expect(insert).toHaveBeenCalledTimes(1);
		} finally {
			insert.mockRestore();
		}
		expect(
			await getTediSessionState(db, { ...owner, sessionKey: "pinned" }),
		).toMatchObject({
			title: "My title",
			pinnedAt: null,
			deletedAt: expect.any(String),
		});
		expect(
			await getTediSessionState(db, { ...owner, sessionKey: "new-149" }),
		).toMatchObject({ deletedAt: expect.any(String) });
		expect(
			await getTediSessionState(db, {
				...scope,
				userId: "other-person",
				sessionKey: "pinned",
			}),
		).toMatchObject({ deletedAt: null, pinnedAt: expect.any(String) });
		expect(
			await getTediSessionState(db, {
				...owner,
				organizationId: "other",
				sessionKey: "pinned",
			}),
		).toBeNull();
		expect(
			await bulkSoftDeleteTediSessionStates(db, {
				...owner,
				sessionKeys: [],
			}),
		).toBe(0);
	});
});
