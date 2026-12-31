import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	workspaceActivity,
	workspaceFeedCursors,
	workspaceFeedLedger,
} from "../schema-pg/tables/workspaces";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	getWorkspaceReadMarker,
	listWorkspaceFeedPositions,
	listWorkspaceReadMarkers,
	listWorkspaceReadMarkersWithPositions,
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
		organizationId?: string;
		seq: number;
		kind: "output" | "run" | "memory";
		actorId: string;
	},
) {
	const shared = {
		id: `ws-1:${row.seq}`,
		organizationId: row.organizationId ?? "org-a",
		workspaceId: "ws-1",
		seq: row.seq,
		kind: row.kind,
		entityId: `entity-${row.seq}`,
		revision: 1,
		actorKind: "user" as const,
		actorId: row.actorId,
		changeRecordId: `record-${row.seq}`,
	};
	await db.insert(workspaceFeedLedger).values({
		...shared,
		summary: JSON.stringify({ marker: row.seq }),
		at: "2026-11-12T10:00:00.000Z",
	});
	await db.insert(workspaceActivity).values({
		...shared,
		title: `Title ${row.seq}`,
		occurredAt: "2026-11-12T10:00:00.000Z",
		appliedAt: "2026-11-12T10:00:01.000Z",
	});
}

describe("workspace read markers", () => {
	it("keeps one marker per person, workspace and organization", async () => {
		const { db } = await setup();
		const a = { organizationId: "org-a", userId: "person-a" };
		const b = { ...a, organizationId: "org-b" };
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
		const otherMarker = { floor: 1, chat: 1, chats: {}, files: {} };
		await saveWorkspaceReadMarker(db, b, "ws-1", otherMarker);
		expect(await getWorkspaceReadMarker(db, a, "ws-1")).toEqual({
			floor: 6,
			chat: 6,
			chats: {},
			files: { open: 8 },
		});
		expect(await getWorkspaceReadMarker(db, b, "ws-1")).toEqual(otherMarker);
		expect(
			await getWorkspaceReadMarker(
				db,
				{ organizationId: "org-a", userId: "person-b" },
				"ws-1",
			),
		).toBeNull();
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
		await engine.exec(`
			INSERT INTO workspace_feed_cursors
				(workspace_id, organization_id, last_seq, applied_at, last_event_at)
			VALUES ('zz-read-today', 'org-a', 4, '2026-01-02', '2026-01-02'),
				('ws-000', 'org-b', 9, '2026-01-02', '2026-01-02')
		`);
		const markers = await listWorkspaceReadMarkers(db, a);
		expect(markers.size).toBe(WORKSPACE_READ_MARKER_LIMIT);
		expect(markers.has("zz-read-today")).toBe(true);
		expect(await listWorkspaceReadMarkersWithPositions(db, a)).toEqual(
			[...markers].map(([workspaceId, marker]) => ({
				workspaceId,
				marker,
				lastSeq: workspaceId === "zz-read-today" ? 4 : 0,
			})),
		);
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
		});
		const params = {
			organizationId: "org-a",
			workspaceId: "ws-1",
			afterSeq: 1,
			readerIds: ["person-a", "descope-a"],
		};
		const feeds = await listWorkspaceUnreadFeeds(db, {
			...params,
			workspaces: [
				params,
				{ ...params, workspaceId: "ws-empty" },
				{ ...params, afterSeq: 4 },
			],
		});
		expect(
			feeds.map((rows) =>
				rows.map((row) => [row.seq, row.kind, row.runSummary]),
			),
		).toEqual([
			[
				[5, "output", null],
				[2, "run", JSON.stringify({ marker: 2 })],
			],
			[],
			[[5, "output", null]],
		]);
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
		await db.insert(workspaceFeedCursors).values([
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
