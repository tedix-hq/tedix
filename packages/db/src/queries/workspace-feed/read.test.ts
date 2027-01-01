import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import type { DbQueryClient } from "../../query-client";
import { externalAgentPrincipals } from "../../schema-pg/tables/external-agents";
import { tedis } from "../../schema-pg/tables/tedis";
import {
	osShareLinkInvitees,
	osShareLinks,
	osWorkspaces,
	workspaceOutputIndex,
} from "../../schema-pg/tables/workspaces";
import { createMigratedPostgres } from "../../test/test-postgres";
import { publishWorkspaceAction } from "./action-publication";
import {
	getWorkspaceOutputLocation,
	indexSheetCells,
	listWorkspaceOutputLibrary,
	listWorkspaceOutputMakers,
} from "./read";

const params = { organizationId: "org-1", outputId: "out-1" };

function indexRow(revision: number, workspaceId: string, isCurrent = 0) {
	return {
		id: `out-1:${revision}`,
		...params,
		workspaceId,
		revision,
		revisionId: `rev-${revision}`,
		isCurrent,
		outputKind: "document" as const,
		title: "Plan",
		status: "active" as const,
		outputCreatedByKind: "user" as const,
		outputCreatedById: "user-1",
		outputCreatedAt: "2026-11-07",
		revisionCreatedByKind: "user" as const,
		revisionCreatedById: "user-1",
		revisionCreatedAt: "2026-11-07",
		updatedAt: "2026-11-07",
	};
}

it("marks files shared with an invitee and clears the mark when that invitee is removed", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org-1')",
	);
	await db.insert(workspaceOutputIndex).values(indexRow(1, "org:org-1", 1));
	await db.insert(osShareLinks).values({
		id: "share-1",
		organizationId: "org-1",
		resourceType: "output",
		resourceId: "out-1",
		tokenHash: "token-hash",
		access: "invited",
		createdByKind: "user",
		createdById: "user-1",
	});
	await db.insert(osShareLinkInvitees).values({
		id: "invitee-1",
		organizationId: "org-1",
		shareLinkId: "share-1",
		email: "colleague@example.test",
		userId: "colleague",
		addedByKind: "user",
		addedById: "user-1",
	});
	const list = () =>
		listWorkspaceOutputLibrary(
			db,
			{ organizationId: "org-1", viewer: { userIds: ["user-1"] } },
			{ status: "active" },
		);

	expect((await list())[0]).toMatchObject({ shared: true });

	await engine.exec(
		"DELETE FROM os_share_link_invitees WHERE id = 'invitee-1'",
	);

	expect((await list())[0]).toMatchObject({ shared: false });
});

describe("getWorkspaceOutputLocation", () => {
	let db: DbQueryClient;

	beforeEach(async () => {
		const store = await createMigratedPostgres();
		onTestFinished(store.close);
		await store.engine.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org-1'), ('org-2','Other','org-2')",
		);
		db = store.db;
	});

	it("returns undefined for a missing index entry without a shared table", async () => {
		expect(await getWorkspaceOutputLocation(db, params)).toBeUndefined();
	});

	it("prefers a current index entry over a higher retired revision", async () => {
		await db
			.insert(workspaceOutputIndex)
			.values([indexRow(1, "current-ws", 1), indexRow(2, "retired-ws")]);
		expect(await getWorkspaceOutputLocation(db, params)).toEqual({
			workspaceId: "current-ws",
		});
	});

	it("locates a retired output using its latest indexed revision", async () => {
		await db
			.insert(workspaceOutputIndex)
			.values([indexRow(1, "old-ws"), indexRow(2, "latest-ws")]);
		expect(await getWorkspaceOutputLocation(db, params)).toEqual({
			workspaceId: "latest-ws",
		});
	});

	it("does not locate another organization's output", async () => {
		await db
			.insert(workspaceOutputIndex)
			.values({ ...indexRow(1, "other-ws", 1), organizationId: "org-2" });
		expect(await getWorkspaceOutputLocation(db, params)).toBeUndefined();
	});
});

it("finds a sheet by its exact title behind 200 newer ones, except in another person's private workspace", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org-1')",
	);
	const at = "2026-11-07T00:00:00.000Z";
	await db.insert(osWorkspaces).values(
		(["org", "private"] as const).map((visibility) => ({
			id: `${visibility}-ws`,
			organizationId: "org-1",
			name: visibility,
			status: "active" as const,
			visibility,
			ownerUserId: "ada",
			createdByKind: "user" as const,
			createdById: "ada",
			createdAt: at,
			updatedAt: at,
		})),
	);
	const sheet = (outputId: string, title: string, workspaceId = "org-ws") => ({
		...indexRow(1, workspaceId, 1),
		id: `${outputId}:1`,
		outputId,
		revisionId: `${outputId}-rev`,
		outputKind: "sheet" as const,
		title,
	});
	await db.insert(tedis).values({
		id: "reporter",
		organizationId: "org-1",
		scope: "organization",
		name: "Reporting",
		displayName: "Reporter",
		slug: "reporter",
		runtimeProfileId: "fixture-runtime",
	});
	await db.insert(externalAgentPrincipals).values(
		["visible", "private"].map((id) => ({
			id,
			organizationId: "org-1",
			key: id,
			displayName: `${id} agent`,
			credentialBindingType: "api_key" as const,
			credentialBindingId: id,
			createdByType: "platform" as const,
			createdById: "test",
		})),
	);
	await db.insert(workspaceOutputIndex).values([
		{
			...sheet("old", "\u00a0Budget\n"),
			updatedAt: "2026-01-01",
			outputCreatedByKind: "tedi",
			outputCreatedById: "reporter",
		},
		{
			...sheet("hidden", "Budget", "private-ws"),
			outputCreatedByKind: "external_agent",
			outputCreatedById: "private",
		},
		{
			...sheet("visible", "Budget external"),
			outputCreatedByKind: "external_agent",
			outputCreatedById: "visible",
		},
		...Array.from({ length: 199 }, (_, i) => sheet(`new-${i}`, `Budget ${i}`)),
	]);
	const find = async (userId: string) =>
		(
			await listWorkspaceOutputLibrary(
				db,
				{ organizationId: "org-1", viewer: { userIds: [userId] } },
				{ kind: "sheet", status: "active", title: " Budget ", limit: 10 },
			)
		).map((row) => row.index.outputId);
	expect(await find("grace")).toEqual(["old"]);
	expect(await find("ada")).toEqual(["hidden", "old"]);
	const access = { organizationId: "org-1", viewer: { userIds: ["grace"] } };
	const makers = await listWorkspaceOutputMakers(db, access, {});
	expect(makers).toHaveLength(2);
	expect(makers).toEqual(
		expect.arrayContaining([
			{ kind: "tedi", id: "reporter", name: "Reporter" },
			{ kind: "external_agent", id: "visible", name: "visible agent" },
		]),
	);
	const list = (kind: "tedi" | "external_agent", id: string) =>
		listWorkspaceOutputLibrary(db, access, {
			maker: { kind, id },
			search: "Budget",
			limit: 1,
		});
	expect(await list("tedi", "reporter")).toMatchObject([
		{ index: { outputId: "old" }, creatorName: "Reporter" },
	]);
	expect(await list("external_agent", "visible")).toMatchObject([
		{ index: { outputId: "visible" }, creatorName: "visible agent" },
	]);
	expect(await list("external_agent", "private")).toEqual([]);
});

it("finds a file whose stored name holds a split umlaut, without renaming it", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org-1')",
	);
	const stored = "\u00dcbersicht".normalize("NFD");
	await db
		.insert(workspaceOutputIndex)
		.values({ ...indexRow(1, "org:org-1", 1), title: stored });
	const find = (query: { search?: string; title?: string }) =>
		listWorkspaceOutputLibrary(
			db,
			{ organizationId: "org-1", viewer: { userIds: ["ada"] } },
			query,
		);
	for (const query of [{ search: "\u00fcbers" }, { title: "\u00dcbersicht" }])
		expect(await find(query)).toMatchObject([{ index: { title: stored } }]);
});

it("rebuilds a stored-value cell index and searches only the new values", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org-1')",
	);
	await db.insert(workspaceOutputIndex).values({
		...indexRow(1, "org:org-1", 1),
		outputKind: "sheet",
		sheetCells: [["1000", 0, 0, 1]],
	});
	const find = (search: string) =>
		listWorkspaceOutputLibrary(
			db,
			{ organizationId: "org-1", viewer: { userIds: ["ada"] } },
			{ search },
		);

	const [stale] = await find("1000");
	expect(stale?.needsCellIndex).toBe(true);
	expect(stale?.cellLocation).toBeUndefined();
	expect((await find("1266"))[0]?.needsCellIndex).toBe(true);

	await indexSheetCells(db, "org-1", "rev-1", [["1266", 0, 0, 1]]);

	expect(await find("1000")).toEqual([]);
	expect((await find("1266"))[0]).toMatchObject({
		needsCellIndex: false,
		cellLocation: "0:0:1",
	});
});

it("finds recorded former sheet titles within the file's current access scope", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org-1')",
	);
	const at = "2026-11-07T00:00:00.000Z";
	await db.insert(osWorkspaces).values({
		id: "private-ws",
		organizationId: params.organizationId,
		name: "Private reporting",
		visibility: "private",
		ownerUserId: "ada",
		createdByKind: "user",
		createdById: "ada",
		createdAt: at,
		updatedAt: at,
	});
	await db.insert(workspaceOutputIndex).values({
		...indexRow(1, "private-ws", 1),
		outputKind: "sheet",
		title: "Quarterly figures",
		sheetCellIndexVersion: 1,
	});
	const record = (
		title: string,
		previousTitle?: string,
		workspaceId = "private-ws",
	) =>
		publishWorkspaceAction(db, {
			...params,
			workspaceId,
			kind: "run",
			id: params.outputId,
			revision: 1,
			actor: { kind: "user", id: "ada" },
			changeRecordId: title,
			at,
			summary: {
				title,
				...(previousTitle ? { previousTitle } : {}),
				action: {
					resource: "outputs",
					operation: "rename",
					outcome: "applied",
					surface: "output_metadata",
				},
			},
		});
	const find = (search: string, userId = "ada") =>
		listWorkspaceOutputLibrary(
			db,
			{ organizationId: params.organizationId, viewer: { userIds: [userId] } },
			{ search, recoverSearch: true },
		);

	expect(await find("Weekly Revenue Summary")).toEqual([]);
	await record("Revenue totals"); // Legacy record: only the saved title.
	await record("Quarterly figures", "Weekly Revenue Summary");
	await record("Other workspace title", undefined, "org:org-1");
	expect(await find("Weekly Revenue Summary")).toMatchObject([
		{
			index: { outputId: params.outputId, title: "Quarterly figures" },
			formerTitle: "Weekly Revenue Summary",
			searchExact: true,
		},
	]);
	expect(await find("Revenue totals")).toMatchObject([
		{ formerTitle: "Revenue totals" },
	]);
	expect((await find("Quarterly figures"))[0]?.formerTitle).toBeUndefined();
	expect(await find("Other workspace title")).toEqual([]);
	expect(await find("Weekly Revenue Summary", "grace")).toEqual([]);
});

it("returns context and the saved passage position beyond the excerpt", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org','org-1')",
	);
	await db.insert(workspaceOutputIndex).values(
		(["document", "presentation"] as const).map((outputKind) => ({
			...indexRow(1, "org:org-1", 1),
			id: outputKind,
			outputId: outputKind,
			revisionId: `${outputKind}-rev`,
			outputKind,
			bodySearchText: `${"Filler ".repeat(450)}\n\nThe late Lighthouse passage has context.\n${
				outputKind === "document"
					? "Die Lieferkostenabrechnung liegt hier."
					: `${"Hinweis ".repeat(70)}Die Lieferkosten Abrechnung wurde geprüft.`
			}`,
		})),
	);
	const matches = await listWorkspaceOutputLibrary(
		db,
		{ organizationId: "org-1", viewer: { userIds: ["ada"] } },
		{ search: "lighthouse passage" },
	);
	expect(matches.map(({ match }) => match)).toEqual([
		{ index: 2, snippet: "The late Lighthouse passage has context." },
		{ index: 2, snippet: "The late Lighthouse passage has context." },
	]);
	const search = "Lieferkostenabrechnung";
	const options = { search, recoverSearch: true, limit: 1 };
	const access = { organizationId: "org-1", viewer: { userIds: ["ada"] } };
	const [exact] = await listWorkspaceOutputLibrary(db, access, options);
	expect(exact).toMatchObject({
		searchExact: true,
		index: { outputId: "document" },
		match: { index: 3, snippet: "Die Lieferkostenabrechnung liegt hier." },
	});
	const [recovered] = await listWorkspaceOutputLibrary(db, access, {
		...options,
		before: {
			searchExact: exact!.searchExact,
			updatedAt: exact!.index.updatedAt,
			outputId: exact!.index.outputId,
		},
	});
	expect(recovered).toMatchObject({
		searchExact: false,
		index: { outputId: "presentation" },
		match: {
			index: 3,
			snippet: expect.stringContaining(
				"Die Lieferkosten Abrechnung wurde geprüft.",
			),
		},
	});
});
