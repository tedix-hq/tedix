import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import { organizations } from "../../schema-pg/tables/access";
import { osWorkspaces } from "../../schema-pg/tables/workspaces";
import {
	projects,
	workEvents,
	workItemComments,
	workItemRelations,
	workItems,
} from "../../schema-pg/tables/work";
import { setCompletedWorkArchive } from "./work-item-archive";
import { searchWorkItemContent } from "./work-item-search";

describe("Work title search on Postgres", () => {
	let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;
	beforeAll(async () => {
		fixture = await createMigratedPostgres();
		const { db } = fixture;
		await db.insert(organizations).values([
			{ id: "orchard", name: "Orchard", slug: "orchard" },
			{ id: "river", name: "River", slug: "river" },
		]);
	}, 60_000);
	afterAll(() => fixture?.close());

	it("returns excerpts and exact comment ids only for visible content", async () => {
		const { db } = fixture;
		const base = {
			orgId: "orchard",
			createdAt: "2026-11-01",
			admissionSpecRevision: "content-spec",
			title: "Task",
			description: `${"background ".repeat(50)}Amethyst: NARWHAL`,
		};
		await db.insert(projects).values({
			id: "private",
			orgId: base.orgId,
			key: "PRIVATE",
			name: "Private",
			createdAt: base.createdAt,
		});
		await db.insert(osWorkspaces).values({
			id: "private-space",
			organizationId: base.orgId,
			name: "Private office",
			visibility: "private",
			createdByKind: "user",
			createdById: "owner",
			ownerUserId: "owner",
		});
		await db.insert(workItems).values([
			{ ...base, id: "visible" },
			{ ...base, id: "private-task", projectId: "private" },
			{ ...base, id: "other", orgId: "river" },
			{
				...base,
				id: "private-space-task",
				workspaceId: "private-space",
			},
		]);
		const comment = {
			orgId: base.orgId,
			authorType: "user" as const,
			createdAt: base.createdAt,
			body: "An apricot lighthouse.",
		};
		await db.insert(workItemComments).values([
			{ ...comment, id: "exact", workItemId: "visible" },
			{ ...comment, id: "hidden", workItemId: "private-task" },
			{
				...comment,
				id: "german-exact",
				workItemId: "visible",
				body: "Die Lieferkostenabrechnung liegt vor.",
			},
			{
				...comment,
				id: "german-spacing",
				workItemId: "visible",
				body: "Die Lieferkosten Abrechnung wurde geprüft.",
			},
			{
				...comment,
				id: "german-hidden",
				workItemId: "private-space-task",
				body: "Die Lieferkostenabrechnung für das private Büro.",
			},
			{
				...comment,
				id: "foreign-comment",
				workItemId: "other",
				orgId: "river",
			},
			{
				...comment,
				id: "billing",
				workItemId: "visible",
				body: "Plan usage\n\nCodex\n98765%",
			},
		]);
		const search = (query: string) =>
			searchWorkItemContent(db, {
				orgId: base.orgId,
				excludeProjectId: "private",
				workspaceViewer: { userIds: ["reader"] },
				limit: 10,
				query,
			});
		expect(await search("amethyst narwhal")).toEqual([
			{
				workItemId: "visible",
				commentId: null,
				title: "Task",
				snippet: "… background background Amethyst: NARWHAL",
				at: base.createdAt,
				disposition: "proposed",
				completedAt: null,
				replacedBy: null,
			},
		]);
		expect(await search("apricot lighthouse")).toEqual([
			{
				workItemId: "visible",
				commentId: "exact",
				title: "Task",
				snippet: comment.body,
				at: base.createdAt,
				disposition: "proposed",
				completedAt: null,
				replacedBy: null,
			},
		]);
		expect(await search("98765")).toEqual([]);
		expect((await search("apircot")).map((hit) => hit.commentId)).toEqual([
			"exact",
		]);
		for (const [query, expected] of [
			["Lieferkostenabrechnung", ["german-exact", "german-spacing"]],
			["Lieferkosten Abrechnung", ["german-spacing", "german-exact"]],
		] as const) {
			expect((await search(query)).map((hit) => hit.commentId)).toEqual(
				expected,
			);
		}
	});

	it("dates each match and names a recorded replacement the reader can see", async () => {
		const { db } = fixture;
		const base = {
			orgId: "orchard",
			admissionSpecRevision: "dated-spec",
		};
		await db.insert(workItems).values([
			{
				...base,
				id: "old-quote",
				title: "Quote",
				description: "Zephyr quote of 49 euros",
				disposition: "completed",
				createdAt: "2026-09-01T00:00:00.000Z",
				completedAt: "2026-09-05T00:00:00.000Z",
			},
			{
				...base,
				id: "new-quote",
				title: "Request a fresh quote",
				createdAt: "2026-12-01T00:00:00.000Z",
			},
			{
				...base,
				id: "hidden-quote",
				title: "Hidden replacement",
				projectId: "private",
				createdAt: "2026-12-02T00:00:00.000Z",
			},
			{
				...base,
				id: "later-unlinked",
				title: "Zephyr quote of 59 euros",
				createdAt: "2026-12-03T00:00:00.000Z",
			},
		]);
		await db.insert(workItemRelations).values([
			{
				id: "replaces",
				orgId: "orchard",
				fromWorkItemId: "new-quote",
				toWorkItemId: "old-quote",
				relationType: "supersedes",
				createdAt: "2026-12-01T01:00:00.000Z",
			},
			{
				id: "hidden-replaces",
				orgId: "orchard",
				fromWorkItemId: "hidden-quote",
				toWorkItemId: "old-quote",
				relationType: "supersedes",
				createdAt: "2026-12-02T01:00:00.000Z",
			},
			{
				id: "only-related",
				orgId: "orchard",
				fromWorkItemId: "later-unlinked",
				toWorkItemId: "old-quote",
				relationType: "references",
				createdAt: "2026-12-03T01:00:00.000Z",
			},
		]);
		const hits = await searchWorkItemContent(db, {
			orgId: "orchard",
			excludeProjectId: "private",
			limit: 10,
			query: "zephyr quote",
		});
		expect(hits.find((hit) => hit.workItemId === "old-quote")).toMatchObject({
			at: "2026-09-01T00:00:00.000Z",
			disposition: "completed",
			completedAt: "2026-09-05T00:00:00.000Z",
			replacedBy: {
				workItemId: "new-quote",
				title: "Request a fresh quote",
				at: "2026-12-01T01:00:00.000Z",
			},
		});
	});

	it("matches literal substrings with exact ids and totals inside the organization", async () => {
		const base = {
			orgId: "orchard",
			admissionSpecRevision: "substring-spec",
			createdAt: "2026-11-01T00:00:00.000Z",
		};
		const title = "Café's 50%_off x\\y";
		await fixture.db.insert(workItems).values([
			{ ...base, id: "literal", title },
			{ ...base, id: "plain", title: "CAFÉ-50xxoff-xy" },
			{ ...base, id: "foreign", orgId: "river", title },
		]);
		for (const [needle, expected] of [
			["%", ["literal"]],
			["_", ["literal"]],
			["x\\y", ["literal"]],
			["CAFÉ", ["literal"]],
			["fé", ["literal"]],
			["'", ["literal"]],
			["off", ["literal", "plain"]],
			["xy off", ["plain"]],
			["missing", []],
		] as const) {
			const page = await listWorkItemsPage(fixture.db, {
				orgId: "orchard",
				titleContains: needle,
			});
			expect(page.data.map((row) => row.id).sort(), needle).toEqual(expected);
			expect(page.total, needle).toBe(expected.length);
		}
	});

	it("matches title words or the description phrase, title matches first", async () => {
		const { db } = fixture;
		const base = {
			orgId: "orchard",
			disposition: "proposed" as const,
			createdAt: "2026-11-01T00:00:00.000Z",
			admissionSpecRevision: "search-spec",
		};
		await db.insert(workItems).values([
			{ ...base, id: "search-title", title: "Page listing installed skills" },
			{
				...base,
				id: "search-description",
				title: "Fix layout",
				description: "The Skills: page clips its last row.",
				priority: "urgent",
				createdAt: "2026-11-02T00:00:00.000Z",
			},
			{
				...base,
				id: "search-scattered",
				title: "Check: lane credential renewal fails",
				description:
					"Renewal skills fail. Retry from the page that lists sessions.",
				priority: "urgent",
			},
			{
				...base,
				id: "search-other-org",
				orgId: "river",
				title: "Skills page",
			},
		]);
		const search = (offset: number) =>
			listWorkItemsPage(db, {
				orgId: "orchard",
				searchText: "skills PAGE",
				limit: 1,
				offset,
			});
		const first = await search(0);
		const second = await search(1);
		expect(first.total).toBe(2);
		expect(second.total).toBe(2);
		expect(first.data.map((row) => row.id)).toEqual(["search-title"]);
		expect(second.data.map((row) => row.id)).toEqual(["search-description"]);
		await db
			.update(workItems)
			.set({ description: null })
			.where(eq(workItems.id, "search-description"));
		expect((await search(0)).total).toBe(1);
	});

	it("excludes dependency-blocked Work before dispatch paging and restores it when the blocker closes", async () => {
		const { db } = fixture;
		const base = {
			orgId: "orchard",
			disposition: "accepted" as const,
			createdAt: "2026-11-01T00:00:00.000Z",
			admissionSpecRevision: "dispatch-spec",
		};
		const dispatch = {
			executorId: "codex",
			executorType: "external_agent" as const,
			dispatchState: "ready" as const,
		};
		await db.insert(workItems).values([
			{ ...base, id: "blocker", title: "Blocker" },
			{
				...base,
				...dispatch,
				id: "dependent",
				title: "Dependent",
				priority: "urgent",
			},
			{ ...base, ...dispatch, id: "independent", title: "Independent" },
		]);
		await db.insert(workItemRelations).values({
			id: "dependency",
			orgId: base.orgId,
			fromWorkItemId: "blocker",
			toWorkItemId: "dependent",
			relationType: "blocks",
			createdAt: base.createdAt,
		});
		const list = (dispatchReadyOnly: boolean) =>
			listWorkItemsPage(db, {
				orgId: base.orgId,
				executor: "codex",
				dispatchReadyOnly,
				limit: 1,
			});
		expect(await list(true)).toMatchObject({
			data: [{ id: "independent" }],
			total: 1,
		});
		expect(await list(false)).toMatchObject({
			data: [{ id: "dependent" }],
			total: 2,
		});
		await db
			.update(workItems)
			.set({ disposition: "cancelled" })
			.where(eq(workItems.id, "blocker"));
		expect(await list(true)).toMatchObject({
			data: [{ id: "dependent" }],
			total: 2,
		});
	});
});

it("archives a reviewed set atomically and restores the same completed tasks", async () => {
	const fixture = await createMigratedPostgres();
	try {
		const { db } = fixture;
		await db
			.insert(organizations)
			.values({ id: "archive-org", name: "Archive", slug: "archive" });
		const orgId = "archive-org";
		const completedAt = "2026-11-30T10:00:00.000Z";
		const base = {
			orgId,
			createdAt: completedAt,
			completedAt,
			admissionSpecRevision: "archive-spec",
		};
		await db.insert(workItems).values([
			{
				...base,
				id: "first",
				title: "Archive first",
				disposition: "completed",
			},
			{
				...base,
				id: "second",
				title: "Archive second",
				disposition: "completed",
			},
			{
				...base,
				id: "open",
				title: "Archive open",
				disposition: "accepted",
				completedAt: null,
			},
		]);
		const active = () => listWorkItemsPage(db, { orgId, archived: false });
		const archive = () =>
			listWorkItemsPage(db, {
				orgId,
				archived: true,
				titleContains: "Archive",
			});
		const events = () =>
			db
				.select({ type: workEvents.eventType, payload: workEvents.payload })
				.from(workEvents)
				.where(eq(workEvents.orgId, orgId))
				.orderBy(workEvents.sequence);
		const items = ["first", "second"].map((id) => ({
			id,
			version: 1,
			archivedAt: null,
		}));
		const authority = {
			orgId,
			actor: { id: "owner", type: "user" as const },
			viewer: { userIds: ["owner"] },
		};
		const before = (await active()).data;
		expect(
			await setCompletedWorkArchive(db, {
				...authority,
				archived: true,
				items: [items[0]!, { id: "open", version: 1, archivedAt: null }],
			}),
		).toBe(0);
		expect(
			await setCompletedWorkArchive(db, {
				...authority,
				archived: true,
				items: [items[0]!, { ...items[1]!, version: 2 }],
			}),
		).toBe(0);
		expect((await active()).data).toEqual(before);
		expect(await events()).toEqual([]);
		expect(
			await setCompletedWorkArchive(db, {
				...authority,
				archived: true,
				items,
			}),
		).toBe(2);
		expect((await active()).data.map(({ id }) => id)).toEqual(["open"]);
		const archivedRows = (await archive()).data;
		expect(archivedRows).toHaveLength(2);
		expect(
			archivedRows.every(
				(item) =>
					item.archivedAt &&
					item.completedAt === completedAt &&
					item.disposition === "completed",
			),
		).toBe(true);
		expect(
			await setCompletedWorkArchive(db, {
				...authority,
				archived: false,
				items: archivedRows,
			}),
		).toBe(2);
		expect((await archive()).total).toBe(0);
		expect((await active()).data).toEqual(before);
		expect(await events()).toEqual(
			["work.archived", "work.archived", "work.restored", "work.restored"].map(
				(type) => ({ type, payload: { workItemVersion: 1 } }),
			),
		);
	} finally {
		await fixture.close();
	}
});
