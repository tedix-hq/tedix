import {
	listProjectedWorkspaceActionIds,
	publishWorkspaceAction,
	WORKSPACE_ACTION_PROJECTION_CHUNK,
} from "./action-publication";
import {
	installCoreChangeSink,
	type CoreChange,
} from "../../core-store/work-change";
import { createMigratedPostgres } from "../../test/test-postgres";
import type {
	WorkspaceChangeEvent,
	WorkspaceFeedSnapshot,
} from "@tedix/api-contract/schemas/workspace-feed";
import { and, asc, eq, gt } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { onTestFinished, describe, expect, it, vi } from "vite-plus/test";
import {
	osWorkspaces,
	osWorkspaceResources,
	workspaceActivity,
	workspaceOutputIndex,
} from "../../schema-pg/tables/workspaces";
import {
	getLatestOsWorkspaceEventCursor,
	listOsWorkspaceEventsAfter,
} from "../os-workspace-events";
import { appendWorkspaceFeedLedger, listWorkspaceFeedLedger } from "./ledger";
import { publishOutputProjection } from "./output-publication";
import {
	applyWorkspaceChangeEvents,
	getWorkspaceFeedCursor,
} from "./projection";
import {
	listWorkspaceActivity,
	listWorkspaceOutputLibrary,
	retireWorkspaceOutputIndex,
} from "./read";
import { emptyWorkspaceFeedSnapshot, foldSnapshotEvent } from "./snapshot";

const ORG = "00000000-0000-4000-8000-000000000001";
const WS = "00000000-0000-4000-8000-000000000002";
const scope = { organizationId: ORG, workspaceId: WS };
const OUTPUT = "00000000-0000-4000-8000-000000000010";
const WORK = "00000000-0000-4000-8000-000000000020";
const viewer = { userIds: ["user-1"] };

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		"INSERT INTO organizations(id,name,slug) VALUES ($1,'Org','org')",
		[ORG],
	);
	await db.insert(osWorkspaces).values({
		id: WS,
		organizationId: ORG,
		name: "Finance",
		status: "active",
		visibility: "org",
		createdByKind: "user",
		createdById: "user-1",
		createdAt: "2026-11-07T09:00:00.000Z",
		updatedAt: "2026-11-07T09:00:00.000Z",
	});
	return db;
}

function event(
	seq: number,
	patch: Partial<WorkspaceChangeEvent> = {},
): WorkspaceChangeEvent {
	return {
		workspaceId: WS,
		organizationId: ORG,
		kind: "output",
		id: OUTPUT,
		revision: 1,
		actor: { kind: "user", id: "user-1" },
		changeRecordId: `rev-${seq}`,
		at: `2026-11-07T10:00:0${seq}.000Z`,
		seq,
		summary: {},
		...patch,
	};
}

/** The projection in the snapshot shape a ledger folds to, so tests can compare them. */
async function snapshotWorkspaceProjection(
	db: DbQueryClient,
	scope: { organizationId: string; workspaceId: string },
): Promise<WorkspaceFeedSnapshot> {
	const snapshot = emptyWorkspaceFeedSnapshot(scope.workspaceId);
	const pageSize = 2_000;
	let afterSeq = 0;
	for (;;) {
		const page = await db
			.select({
				seq: workspaceActivity.seq,
				kind: workspaceActivity.kind,
				id: workspaceActivity.entityId,
				revision: workspaceActivity.revision,
			})
			.from(workspaceActivity)
			.where(
				and(
					eq(workspaceActivity.organizationId, scope.organizationId),
					eq(workspaceActivity.workspaceId, scope.workspaceId),
					gt(workspaceActivity.seq, afterSeq),
				),
			)
			.orderBy(asc(workspaceActivity.seq))
			.limit(pageSize);
		for (const row of page) foldSnapshotEvent(snapshot, row);
		if (page.length < pageSize) break;
		afterSeq = page[page.length - 1]?.seq ?? afterSeq;
	}
	// The cursor is the applied position even when the activity list was pruned.
	snapshot.lastSeq = Math.max(
		snapshot.lastSeq,
		await getWorkspaceFeedCursor(db, scope),
	);
	return snapshot;
}

describe("workspace feed", () => {
	it("publishes the final Doc paragraph with the current revision and repairs an earlier publication", async () => {
		const db = await fixture();
		const actor = { createdByKind: "user", createdById: "user-1" } as const;
		const createdAt = "2026-11-07T10:00:01.000Z";
		const output = {
			...scope,
			...actor,
			id: OUTPUT,
			kind: "document",
			status: "active",
			title: "Elm itinerary",
			currentRevisionId: "rev-1",
			pinnedAt: null,
			folderPath: null,
			folderArchive: null,
			savedAs: null,
			createdAt,
			updatedAt: createdAt,
		} as const;
		const revision = {
			...actor,
			id: output.currentRevisionId,
			organizationId: ORG,
			outputId: OUTPUT,
			revision: 1,
			createdAt,
			note: null,
			versionName: null,
			skillRunId: null,
			skillId: null,
			agentTurnId: null,
			accessEnvelope: null,
			contentBytes: null,
			contentSha256: null,
			bodyR2Key: null,
			suggestionsOnly: null,
		};
		const search = (phrase: string) =>
			listWorkspaceOutputLibrary(
				db,
				{ organizationId: ORG, viewer },
				{ search: phrase },
			);
		const body = (tail: string) =>
			[
				...Array.from({ length: 60 }, (_, i) => `Workshop session ${i + 1}`),
				tail,
			].join("\n");

		await publishOutputProjection(db, output, revision, {
			excerpt: "Sapphire windmill",
		});
		expect((await search("Sapphire windmill"))[0]?.match).toBeUndefined();
		await publishOutputProjection(db, output, revision, {
			readBodySearchText: async () => body("Sapphire windmill"),
		});
		expect((await search("Sapphire windmill"))[0]).toMatchObject({
			index: { revision: 1, revisionId: "rev-1" },
			match: { index: 60, snippet: "Sapphire windmill" },
		});

		const next = { ...revision, id: "rev-2", revision: 2 };
		await publishOutputProjection(
			db,
			{ ...output, currentRevisionId: next.id },
			next,
			{
				readBodySearchText: async () => body("Amber lighthouse"),
			},
		);
		expect(await search("Sapphire windmill")).toEqual([]);
		expect((await search("Amber lighthouse"))[0]).toMatchObject({
			index: { revision: 2, revisionId: "rev-2" },
			match: { index: 60, snippet: "Amber lighthouse" },
		});
	});

	describe("applyWorkspaceChangeEvents", () => {
		it("keeps a permanently deleted output out of the library after late publication", async () => {
			const db = await fixture();
			const archived = { title: "Photo.png", status: "archived" } as const;
			const access = { organizationId: ORG, viewer };
			await applyWorkspaceChangeEvents(db, [event(1, { summary: archived })]);
			expect(
				await listWorkspaceOutputLibrary(db, access, { status: "archived" }),
			).toHaveLength(1);
			await retireWorkspaceOutputIndex(db, {
				organizationId: ORG,
				outputId: OUTPUT,
			});

			const result = await applyWorkspaceChangeEvents(db, [
				event(2, { summary: archived }),
				event(3, { revision: 2, summary: archived }),
			]);
			expect(result.lastSeq).toBe(3);
			expect(await listWorkspaceOutputLibrary(db, access)).toEqual([]);
			expect(
				await db
					.select({ revision: workspaceOutputIndex.revision })
					.from(workspaceOutputIndex)
					.where(eq(workspaceOutputIndex.outputId, OUTPUT)),
			).toEqual([{ revision: 1 }]);
		});

		it("hides removed uploads from the library and search even with an active output index", async () => {
			const db = await fixture();
			await applyWorkspaceChangeEvents(db, [
				event(1, { summary: { title: "Photo.png", outputKind: "document" } }),
			]);
			await db.insert(osWorkspaceResources).values({
				...scope,
				id: OUTPUT,
				providerId: "tedix",
				resourceType: "file",
				providerResourceId: OUTPUT,
				connectionScope: "tenant",
				name: "Photo.png",
				status: "removed",
				createdByKind: "user",
				createdById: "user-1",
			});
			const access = { organizationId: ORG, viewer };
			expect(await listWorkspaceOutputLibrary(db, access)).toEqual([]);
			expect(
				await listWorkspaceOutputLibrary(db, access, {
					search: "Photo",
					status: "active",
				}),
			).toEqual([]);
		});

		it("moves files of archived workspaces from the org-wide active list to Archived", async () => {
			const db = await fixture();
			await applyWorkspaceChangeEvents(db, [
				event(1, {
					summary: { title: "Archived workspace file", outputKind: "document" },
				}),
			]);
			const access = { organizationId: ORG, viewer };

			await db
				.update(osWorkspaces)
				.set({ status: "archived" })
				.where(
					and(eq(osWorkspaces.organizationId, ORG), eq(osWorkspaces.id, WS)),
				);

			expect(
				await listWorkspaceOutputLibrary(db, access, { status: "active" }),
			).toEqual([]);
			expect(
				await listWorkspaceOutputLibrary(db, access, { status: "archived" }),
			).toMatchObject([
				{
					index: { outputId: OUTPUT, status: "active" },
					workspace: { id: WS, status: "archived" },
				},
			]);
			// The archived workspace can still show its active files when opened.
			expect(
				await listWorkspaceOutputLibrary(db, access, {
					workspaceId: WS,
					status: "active",
				}),
			).toHaveLength(1);

			await db
				.update(osWorkspaces)
				.set({ status: "active" })
				.where(
					and(eq(osWorkspaces.organizationId, ORG), eq(osWorkspaces.id, WS)),
				);

			expect(
				await listWorkspaceOutputLibrary(db, access, { status: "active" }),
			).toHaveLength(1);
			expect(
				await listWorkspaceOutputLibrary(db, access, { status: "archived" }),
			).toEqual([]);
		});

		it("projects an output through create, revise and rename", async () => {
			const db = await fixture();
			const first = await applyWorkspaceChangeEvents(db, [
				event(1, {
					summary: {
						title: "Q4 plan",
						outputKind: "document",
						excerpt: "Revenue targets for Q4",
						workItemIds: [WORK],
					},
				}),
			]);
			expect(first.outcomes.get(1)).toBe("applied");
			expect(await getWorkspaceFeedCursor(db, scope)).toBe(1);

			const library = await listWorkspaceOutputLibrary(db, {
				organizationId: ORG,
				viewer,
			});
			expect(library).toHaveLength(1);
			expect(library[0]?.index).toMatchObject({
				outputId: OUTPUT,
				revision: 1,
				isCurrent: 1,
				title: "Q4 plan",
				searchText: "revenue targets for q4",
			});
			expect(library[0]?.workspace).toEqual({
				id: WS,
				name: "Finance",
				status: "active",
			});

			await applyWorkspaceChangeEvents(db, [
				event(2, {
					revision: 2,
					changeRecordId: "rev-2",
					summary: { excerpt: "Revised revenue targets", workItemIds: [] },
				}),
				event(3, {
					revision: 2,
					changeRecordId: "rev-2",
					summary: { title: "Q4 plan (final)" },
				}),
			]);
			const current = await listWorkspaceOutputLibrary(db, {
				organizationId: ORG,
				viewer,
			});
			expect(current).toHaveLength(1);
			expect(current[0]?.index).toMatchObject({
				id: `${OUTPUT}:2`,
				revisionId: "rev-2",
				revision: 2,
				title: "Q4 plan (final)",
				searchText: "revised revenue targets",
			});
			expect(
				await listWorkspaceOutputLibrary(
					db,
					{ organizationId: ORG, viewer },
					{ search: "targets FINAL" },
				),
			).toHaveLength(1);
			expect(
				await listWorkspaceOutputLibrary(
					db,
					{ organizationId: ORG, viewer },
					{ search: "nothing here" },
				),
			).toHaveLength(0);

			const activity = await listWorkspaceActivity(db, {
				organizationId: ORG,
				viewer,
			});
			expect(activity.map((row) => row.seq)).toEqual([3, 2, 1]);
		});

		it("acknowledges duplicates and holds back a gap", async () => {
			const db = await fixture();
			await applyWorkspaceChangeEvents(db, [event(1), event(2)]);
			const result = await applyWorkspaceChangeEvents(db, [
				event(2),
				event(1),
				event(4),
				event(3),
				event(5),
			]);
			expect(result.outcomes.get(1)).toBe("duplicate");
			expect(result.outcomes.get(2)).toBe("duplicate");
			expect(result.outcomes.get(3)).toBe("applied");
			expect(result.outcomes.get(4)).toBe("applied");
			expect(result.outcomes.get(5)).toBe("applied");
			expect(result.lastSeq).toBe(5);
			const gap = await applyWorkspaceChangeEvents(db, [event(7)]);
			expect(gap.outcomes.get(7)).toBe("gap");
			expect(await getWorkspaceFeedCursor(db, scope)).toBe(5);
			const activity = await listWorkspaceActivity(db, {
				organizationId: ORG,
				viewer,
			});
			expect(activity).toHaveLength(5);
		});

		it("replays ordered ledger events and summarizes their projected revisions", async () => {
			const db = await fixture();
			const inputs = [
				{ kind: "output" as const, id: OUTPUT, revision: 1 },
				{ kind: "output" as const, id: OUTPUT, revision: 2 },
				{ kind: "run" as const, id: "run-1", revision: 0 },
				{ kind: "memory" as const, id: "fact-1", revision: 1 },
			];
			const events: WorkspaceChangeEvent[] = [];
			for (const input of inputs) {
				events.push(
					await appendWorkspaceFeedLedger(db, {
						workspaceId: WS,
						organizationId: ORG,
						kind: input.kind,
						id: input.id,
						revision: input.revision,
						actor: { kind: "tedi", id: "tedi-1" },
						changeRecordId: `${input.id}:${input.revision}`,
						at: "2026-11-07T10:00:00.000Z",
					}),
				);
			}
			expect(events.map((row) => row.seq)).toEqual([1, 2, 3, 4]);
			expect(
				(await listWorkspaceFeedLedger(db, { ...scope, fromSeq: 3 })).map(
					(row) => row.seq,
				),
			).toEqual([3, 4]);
			await applyWorkspaceChangeEvents(db, events);
			expect(await snapshotWorkspaceProjection(db, scope)).toEqual({
				workspaceId: WS,
				lastSeq: 4,
				kinds: {
					output: { records: 1, events: 2, latest: { [OUTPUT]: 2 } },
					run: { records: 1, events: 1, latest: { "run-1": 0 } },
					memory: { records: 1, events: 1, latest: { "fact-1": 1 } },
				},
			});
			// Pruning activity must not move the applied position back.
			await db.delete(workspaceActivity).where(gt(workspaceActivity.seq, 1));
			expect(await snapshotWorkspaceProjection(db, scope)).toEqual({
				workspaceId: WS,
				lastSeq: 4,
				kinds: {
					output: { records: 1, events: 1, latest: { [OUTPUT]: 1 } },
				},
			});
		});

		it("gives concurrent appends distinct contiguous sequences", async () => {
			const db = await fixture();
			// A separate MAX(seq) read before the insert let every caller read
			// the same number, failing on workspace_feed_ledger_pkey (23505).
			const appended = await Promise.all(
				Array.from({ length: 12 }, (_, i) =>
					appendWorkspaceFeedLedger(db, event(i + 1, { revision: i + 1 })),
				),
			);
			expect(appended.map((row) => row.seq).sort((a, b) => a - b)).toEqual(
				Array.from({ length: 12 }, (_, i) => i + 1),
			);
			expect(
				(await listWorkspaceFeedLedger(db, { ...scope, fromSeq: 1 })).map(
					(row) => [row.seq, row.revision],
				),
			).toEqual(
				appended
					.map((row) => [row.seq, row.revision])
					.sort(([a], [b]) => (a as number) - (b as number)),
			);
		});
	});

	describe("activity coverage", () => {
		it("rolls back all projections and the cursor after a later event fails", async () => {
			const db = await fixture();
			await expect(
				applyWorkspaceChangeEvents(db, [
					event(1),
					// Fail the second insert after batch ownership validation.
					Object.assign(event(2), { changeRecordId: null }),
				]),
			).rejects.toThrow();
			expect(await getWorkspaceFeedCursor(db, scope)).toBe(0);
			expect(await db.select().from(workspaceActivity)).toEqual([]);
			expect(await db.select().from(workspaceOutputIndex)).toEqual([]);
		});

		it("accepts legacy link metadata in one batch and treats search wildcards literally", async () => {
			const db = await fixture();
			const ids = Array.from({ length: 300 }, (_, index) => `work-${index}`);
			const batch = vi.spyOn(db, "batch");
			await applyWorkspaceChangeEvents(db, [
				event(1, { summary: { title: "100%_literal", workItemIds: ids } }),
				event(2, {
					id: "other-output",
					summary: { title: "100anything ÉCOLE" },
				}),
			]);
			expect(batch).toHaveBeenCalledTimes(1);
			batch.mockRestore();
			expect(
				(
					await listWorkspaceOutputLibrary(
						db,
						{ organizationId: ORG, viewer },
						{ search: "%_" },
					)
				).map((row) => row.index.title),
			).toEqual(["100%_literal"]);
			expect(
				await listWorkspaceOutputLibrary(
					db,
					{ organizationId: ORG, viewer },
					{ search: "école" },
				),
			).toHaveLength(1);
			await applyWorkspaceChangeEvents(db, [
				event(3, { summary: { workItemIds: [] } }),
			]);
			expect(await getWorkspaceFeedCursor(db, scope)).toBe(3);
		});
		it("requires the first event before advancing a new projection", async () => {
			const db = await fixture();
			const gap = await applyWorkspaceChangeEvents(db, [event(3)]);
			expect(gap.outcomes.get(3)).toBe("gap");
			expect(gap.lastSeq).toBe(0);
			await applyWorkspaceChangeEvents(db, [event(1), event(2), event(3)]);
			expect(await getWorkspaceFeedCursor(db, scope)).toBe(3);
		});

		it("publishes an action once after a lost reply and catches up earlier file events", async () => {
			const db = await fixture();
			await appendWorkspaceFeedLedger(
				db,
				event(1, { summary: { title: "Plan" } }),
			);
			const action = event(2, {
				kind: "run",
				id: "action-1",
				changeRecordId: "action-1",
				actor: { kind: "external_agent", id: "agent-1" },
				summary: {
					action: {
						resource: "output",
						operation: "revise",
						outcome: "applied",
						surface: "workspace_object",
						traceId: "turn-1",
						revisionId: "rev-1",
					},
				},
			});
			await publishWorkspaceAction(db, action);
			await publishWorkspaceAction(db, action);
			expect(
				(await listWorkspaceFeedLedger(db, { ...scope, fromSeq: 1 })).map(
					(row) => row.seq,
				),
			).toEqual([1, 2]);
			expect(await snapshotWorkspaceProjection(db, scope)).toMatchObject({
				lastSeq: 2,
				kinds: {
					output: { records: 1, events: 1, latest: { [OUTPUT]: 1 } },
					run: { records: 1, events: 1, latest: { "action-1": 1 } },
				},
			});
			const rows = await listWorkspaceActivity(db, {
				organizationId: ORG,
				viewer,
			});
			expect(rows.map((row) => row.kind)).toEqual(["run", "output"]);
			expect(rows[0]).toMatchObject({
				actorKind: "external_agent",
				changeRecordId: "action-1",
			});
		});

		it("checks a full page of action projections with one query per chunk", async () => {
			const db = await fixture();
			const projected = ["action-1", "action-2"];
			for (const [index, id] of projected.entries())
				await publishWorkspaceAction(
					db,
					event(index + 1, {
						kind: "run",
						id,
						changeRecordId: id,
						summary: {
							action: {
								resource: "output",
								operation: "revise",
								outcome: "applied",
								surface: "workspace_object",
								traceId: `turn-${id}`,
							},
						},
					}),
				);
			const ids = [
				...projected,
				...Array.from({ length: 998 }, (_, index) => `missing-${index}`),
			];
			const select = vi.spyOn(db, "selectDistinct");
			const found = await listProjectedWorkspaceActionIds(db, {
				...scope,
				changeRecordIds: ids,
			});
			expect(select).toHaveBeenCalledTimes(
				Math.ceil(ids.length / WORKSPACE_ACTION_PROJECTION_CHUNK),
			);
			expect([...found].sort()).toEqual(projected);
			expect(
				await listProjectedWorkspaceActionIds(db, {
					organizationId: ORG,
					workspaceId: "other",
					changeRecordIds: ids,
				}),
			).toEqual(new Set());
		});

		it("excludes orphaned workspace scopes and keeps equal timestamp/sequence pages complete", async () => {
			const db = await fixture();
			const second = "00000000-0000-4000-8000-000000000003";
			await db.insert(osWorkspaces).values({
				id: second,
				organizationId: ORG,
				name: "Other",
				visibility: "org",
				createdByKind: "user",
				createdById: "user-1",
			});
			await applyWorkspaceChangeEvents(db, [event(1)]);
			await applyWorkspaceChangeEvents(db, [event(1, { workspaceId: second })]);
			await applyWorkspaceChangeEvents(db, [
				event(1, { workspaceId: "orphan" }),
			]);
			const first = (
				await listWorkspaceActivity(
					db,
					{ organizationId: ORG, viewer },
					{ limit: 1 },
				)
			)[0]!;
			const rest = await listWorkspaceActivity(
				db,
				{ organizationId: ORG, viewer },
				{
					before: {
						occurredAt: first.occurredAt,
						seq: first.seq,
						id: first.id,
					},
				},
			);
			expect(rest).toHaveLength(1);
			expect(rest[0]?.workspaceId).not.toBe("orphan");
			expect(rest[0]?.id).not.toBe(first.id);
		});
	});

	it("notifies open readers of burst saves without adding activity or replaying hints", async () => {
		const db = await fixture();
		const saves = [
			event(1, { revision: 1 }),
			event(2, { revision: 2, summary: { continuesBurst: true } }),
			event(3, { revision: 3, summary: { continuesBurst: true } }),
			event(4, { revision: 4 }),
		];
		await applyWorkspaceChangeEvents(db, saves.slice(0, 1));
		const after = await getLatestOsWorkspaceEventCursor(db, scope);
		const notices: CoreChange[] = [];
		installCoreChangeSink((changes) => notices.push(...changes));
		onTestFinished(() => installCoreChangeSink());
		await applyWorkspaceChangeEvents(db, saves.slice(1, 3));
		const hints = await listOsWorkspaceEventsAfter(db, {
			...scope,
			after,
			limit: 10,
		});
		expect(hints.map(({ kind }) => kind)).toEqual(["files"]);
		await applyWorkspaceChangeEvents(db, saves);
		const latest = await getLatestOsWorkspaceEventCursor(db, scope);
		await applyWorkspaceChangeEvents(db, saves);
		expect(await getLatestOsWorkspaceEventCursor(db, scope)).toBe(latest);
		// One organization notice for each applied batch, including burst saves.
		const revisions = notices.filter(
			(notice) => "topic" in notice && notice.topic === "revisions",
		);
		expect(revisions).toEqual([
			{ supervisorOrgId: ORG, topic: "revisions" },
			{ supervisorOrgId: ORG, topic: "revisions" },
		]);
		expect(
			(await db.select().from(workspaceActivity)).map((row) => row.revision),
		).toEqual([1, 4]);
		const index = await db.select().from(workspaceOutputIndex);
		expect(index.map((row) => row.revision)).toEqual([1, 2, 3, 4]);
		expect(index.filter((row) => row.isCurrent)).toMatchObject([
			{ revision: 4 },
		]);
		expect(await getWorkspaceFeedCursor(db, scope)).toBe(4);
	});

	it("shows one activity line when the same save is published twice", async () => {
		const db = await fixture();
		const same = { changeRecordId: "rev-1", at: "2026-11-07T10:00:01.000Z" };
		await applyWorkspaceChangeEvents(db, [
			event(1, same),
			event(2, { ...same, summary: { excerpt: "same save" } }),
			event(3, { ...same, summary: { title: "Renamed" } }),
		]);
		expect(
			(await db.select().from(workspaceActivity)).map((row) => row.seq),
		).toEqual([1, 3]);
		expect(await getWorkspaceFeedCursor(db, scope)).toBe(3);
	});

	it("shows a rename, move or archive as one described line", async () => {
		const db = await fixture();
		const created = { changeRecordId: "rev-1", at: "2026-11-07T10:00:01.000Z" };
		const renamed = { changeRecordId: "rev-1", at: "2026-11-07T10:05:00.000Z" };
		const archived = {
			changeRecordId: "rev-1",
			at: "2026-11-07T10:09:00.000Z",
		};
		await applyWorkspaceChangeEvents(db, [
			event(1, { ...created, summary: { title: "Notes" } }),
			// The store's plain record first, then the API's described one.
			event(2, { ...renamed, summary: { title: "Plan" } }),
			event(3, {
				...renamed,
				summary: { title: "Plan", description: "Updated Plan" },
			}),
			// The described record first, then the store's plain one.
			event(4, {
				...archived,
				summary: { title: "Plan", description: "Archived Plan" },
			}),
			event(5, { ...archived, summary: { title: "Plan" } }),
		]);
		expect(
			(await db.select().from(workspaceActivity))
				.sort((a, b) => a.seq - b.seq)
				.map((row) => [row.seq, row.summary]),
		).toEqual([
			[1, null],
			[3, "Updated Plan"],
			[4, "Archived Plan"],
		]);
		expect(await getWorkspaceFeedCursor(db, scope)).toBe(5);
	});

	it("keeps a rename made only in the workspace store", async () => {
		const db = await fixture();
		await applyWorkspaceChangeEvents(db, [
			event(1, {
				changeRecordId: "rev-1",
				at: "2026-11-07T10:00:01.000Z",
				summary: { title: "Notes" },
			}),
			event(2, {
				changeRecordId: "rev-1",
				at: "2026-11-07T10:05:00.000Z",
				summary: { title: "Plan" },
			}),
		]);
		expect(
			(await db.select().from(workspaceActivity)).map((row) => row.seq).sort(),
		).toEqual([1, 2]);
	});
});
