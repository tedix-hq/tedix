import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import {
	workspaceActivity,
	workspaceFeedCursors,
	workspaceFeedLedger,
} from "../schema/workspace-feed";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	getWorkspaceReadMarker,
	listWorkspaceFeedPositions,
	listWorkspaceReadMarkers,
	listWorkspaceUnreadFeed,
	listWorkspaceUnreadFeeds,
	parseWorkspaceReadMarker,
	saveWorkspaceReadMarker,
	WORKSPACE_READ_MARKER_LIMIT,
} from "./workspace-unread";

async function setup() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'A', 'a'), ('org-b', 'B', 'b')",
	);
	return { engine, db };
}

async function event(
	db: Awaited<ReturnType<typeof setup>>["db"],
	row: {
		workspaceId?: string;
		organizationId?: string;
		seq: number;
		kind: "output" | "run" | "memory";
		actorId: string;
		entityId?: string;
	},
) {
	const workspaceId = row.workspaceId ?? "ws-1";
	const shared = {
		id: `${workspaceId}:${row.seq}`,
		organizationId: row.organizationId ?? "org-a",
		workspaceId,
		seq: row.seq,
		kind: row.kind,
		entityId: row.entityId ?? `entity-${row.seq}`,
		revision: 1,
		actorKind: "user" as const,
		actorId: row.actorId,
		changeRecordId: `record-${row.seq}`,
	};
	await db.insert(coreTable(db, workspaceFeedLedger)).values({
		...shared,
		summary: JSON.stringify({ marker: row.seq }),
		at: "2026-11-12T10:00:00.000Z",
	});
	await db.insert(coreTable(db, workspaceActivity)).values({
		...shared,
		title: `Title ${row.seq}`,
		occurredAt: "2026-11-12T10:00:00.000Z",
		appliedAt: "2026-11-12T10:00:01.000Z",
	});
}

describe("workspace read markers", () => {
	it("keeps one marker per person, workspace and organization", async () => {
		const { engine, db } = await setup();
		const a = { organizationId: "org-a", userId: "person-a" };
		await saveWorkspaceReadMarker(db, a, "ws-1", {
			floor: 5,
			chat: 9,
			chats: {},
			files: { old: 3, open: 8 },
		});
		await saveWorkspaceReadMarker(db, a, "ws-1", {
			floor: 6,
			chat: 4,
			chats: {},
			files: { open: 8 },
		});
		await saveWorkspaceReadMarker(
			db,
			{ organizationId: "org-b", userId: "person-a" },
			"ws-1",
			{ floor: 1, chat: 1, chats: {}, files: {} },
		);
		expect(await getWorkspaceReadMarker(db, a, "ws-1")).toEqual({
			floor: 6,
			chat: 6,
			chats: {},
			files: { open: 8 },
		});
		expect([...(await listWorkspaceReadMarkers(db, a)).keys()]).toEqual([
			"ws-1",
		]);
		expect(
			await getWorkspaceReadMarker(
				db,
				{ organizationId: "org-a", userId: "person-b" },
				"ws-1",
			),
		).toBeNull();
		expect(
			(
				await engine.query<{ n: number }>(
					"SELECT count(*)::int AS n FROM user_configs",
				)
			).rows[0]?.n,
		).toBe(2);
	});

	it("keeps the most recently read workspaces past the marker limit", async () => {
		const { engine, db } = await setup();
		const a = { organizationId: "org-a", userId: "person-a" };
		const marker = { floor: 1, chat: 1, chats: {}, files: {} };
		for (let i = 0; i < WORKSPACE_READ_MARKER_LIMIT; i++)
			await saveWorkspaceReadMarker(
				db,
				a,
				`ws-${String(i).padStart(3, "0")}`,
				marker,
			);
		await engine.exec(
			"UPDATE user_configs SET updated_at = '2026-01-01T00:00:00.000Z'",
		);
		await saveWorkspaceReadMarker(db, a, "zz-read-today", marker);
		const markers = await listWorkspaceReadMarkers(db, a);
		expect(markers.size).toBe(WORKSPACE_READ_MARKER_LIMIT);
		expect(markers.has("zz-read-today")).toBe(true);
	});

	it("reads damaged stored values as nothing read", () => {
		expect(parseWorkspaceReadMarker(null)).toEqual({
			floor: 0,
			chat: 0,
			chats: {},
			files: {},
		});
		expect(
			parseWorkspaceReadMarker({ floor: -1, chat: "9", files: { a: 2.5 } }),
		).toEqual({ floor: 0, chat: 0, chats: {}, files: {} });
	});
});

describe("workspace unread feed", () => {
	it("returns other people's file and run rows above the marker, newest first, with run metadata only", async () => {
		const { db } = await setup();
		await event(db, { seq: 1, kind: "output", actorId: "person-b" });
		await event(db, { seq: 2, kind: "run", actorId: "person-b" });
		await event(db, { seq: 3, kind: "output", actorId: "person-a" });
		await event(db, { seq: 4, kind: "memory", actorId: "person-b" });
		await event(db, { seq: 5, kind: "output", actorId: "person-b" });
		await event(db, {
			seq: 6,
			kind: "output",
			actorId: "person-b",
			organizationId: "org-b",
			workspaceId: "ws-1",
		});
		const params = {
			organizationId: "org-a",
			workspaceId: "ws-1",
			afterSeq: 1,
			readerIds: ["person-a", "descope-a"],
		};
		const rows = await listWorkspaceUnreadFeed(db, params);
		expect(rows.map((row) => [row.seq, row.kind, row.runSummary])).toEqual([
			[5, "output", null],
			[2, "run", JSON.stringify({ marker: 2 })],
		]);
		// The same statement keeps its columns apart inside a batch.
		expect(
			await listWorkspaceUnreadFeeds(db, [params, { ...params, afterSeq: 4 }]),
		).toEqual([rows, rows.slice(0, 1)]);
		expect(
			(await listWorkspaceUnreadFeed(db, { ...params, own: true })).map(
				(row) => row.seq,
			),
		).toEqual([3]);
		expect(
			await listWorkspaceUnreadFeed(db, {
				...params,
				own: true,
				readerIds: [],
			}),
		).toEqual([]);
	});

	it("reads feed positions for the asked workspaces of one organization", async () => {
		const { db } = await setup();
		await db.insert(coreTable(db, workspaceFeedCursors)).values([
			{
				workspaceId: "ws-1",
				organizationId: "org-a",
				lastSeq: 7,
				appliedAt: "t",
				lastEventAt: "t",
			},
			{
				workspaceId: "ws-2",
				organizationId: "org-b",
				lastSeq: 9,
				appliedAt: "t",
				lastEventAt: "t",
			},
		]);
		expect(
			await listWorkspaceFeedPositions(db, "org-a", ["ws-1", "ws-2", "ws-3"]),
		).toEqual(new Map([["ws-1", 7]]));
	});
});
