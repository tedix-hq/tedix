import { osWorkspaceShareLinks } from "../../schema/os-collaborators";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { kernelConversations } from "../../schema/kernel-conversations";
import { kernelRuntimeRuns } from "../../schema/kernel-runtime-runs";
import { osGadgets } from "../../schema/os-gadgets";
import { osWorkspaceResources } from "../../schema/os-workspaces";
import { userConfigs } from "../../schema/user-configs";
import { workspaceOutputIndex } from "../../schema/workspace-feed";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	createOsWorkspace,
	deleteOsWorkspace,
	getOsWorkspace,
	getOsWorkspaceByName,
	choosePersonalOsWorkspace,
	getPersonalOsWorkspace,
	isOsWorkspaceVisibleTo,
	listOsWorkspaces,
	listConversationWorkspaceDocuments,
	listOrganizationWorkspaceDeletionCandidates,
	findHomeTurnForKernelRun,
	saveConversationAsOsWorkspace,
	updateOsWorkspace,
} from "./workspaces";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'One', 'one'), ('org-2', 'Two', 'two')",
	);
	return { db, engine };
}

type Db = Awaited<ReturnType<typeof fixture>>["db"];

const indexRow = (outputId: string, workspaceId: string) => ({
	id: `${outputId}:1`,
	organizationId: "org-1",
	workspaceId,
	outputId,
	revision: 1,
	revisionId: `${outputId}-r1`,
	isCurrent: 1,
	outputKind: "document" as const,
	title: outputId,
	status: "active" as const,
	outputCreatedByKind: "user" as const,
	outputCreatedById: "u-1",
	outputCreatedAt: "now",
	revisionCreatedByKind: "user" as const,
	revisionCreatedById: "u-1",
	revisionCreatedAt: "now",
	updatedAt: "now",
});

const ANYONE = { userIds: [] };

const workspace = {
	id: "ws-1",
	organizationId: "org-1",
	name: "Operations",
	createdByKind: "user" as const,
	createdById: "u-1",
};

describe("os workspaces", () => {
	it("creates and reads only inside the owning organization", async () => {
		const { db } = await fixture();
		const created = await createOsWorkspace(db, workspace);
		expect(created).toMatchObject({ id: "ws-1", status: "active" });
		expect(
			await getOsWorkspace(db, {
				organizationId: "org-1",
				workspaceId: "ws-1",
			}),
		).toMatchObject({ name: "Operations" });
		expect(
			await getOsWorkspace(db, {
				organizationId: "org-2",
				workspaceId: "ws-1",
			}),
		).toBeUndefined();
		expect(await listOsWorkspaces(db, "org-1", ANYONE)).toHaveLength(1);
		expect(await listOsWorkspaces(db, "org-2", ANYONE)).toHaveLength(0);
	});

	it("enforces the per-organization name uniqueness, not global", async () => {
		const { db } = await fixture();
		await createOsWorkspace(db, workspace);
		await expect(
			createOsWorkspace(db, { ...workspace, id: "ws-dup" }),
		).rejects.toThrow();
		expect(
			await createOsWorkspace(db, {
				...workspace,
				id: "ws-2",
				organizationId: "org-2",
			}),
		).toMatchObject({ id: "ws-2" });
	});

	it("updates and archives within tenant scope only", async () => {
		const { db } = await fixture();
		await createOsWorkspace(db, workspace);
		expect(
			await updateOsWorkspace(
				db,
				{ organizationId: "org-2", workspaceId: "ws-1" },
				{ status: "archived" },
			),
		).toBeUndefined();
		const archived = await updateOsWorkspace(
			db,
			{ organizationId: "org-1", workspaceId: "ws-1" },
			{ status: "archived", description: "retired" },
		);
		expect(archived).toMatchObject({
			status: "archived",
			description: "retired",
		});
		const filtered = await listOsWorkspaces(db, "org-1", ANYONE, {
			status: "active",
		});
		expect(filtered).toHaveLength(0);
	});

	it("refuses private deletion while documents remain in the index", async () => {
		const { db } = await fixture();
		await createOsWorkspace(db, {
			...workspace,
			visibility: "private",
			ownerUserId: "u-1",
		});
		await db
			.insert(coreTable(db, workspaceOutputIndex))
			.values(indexRow("doc", workspace.id));
		await expect(
			deleteOsWorkspace(db, {
				organizationId: "org-1",
				workspaceId: workspace.id,
			}),
		).rejects.toThrow("Transfer private documents");
		expect(
			await getOsWorkspace(db, {
				organizationId: "org-1",
				workspaceId: workspace.id,
			}),
		).toBeDefined();
		expect(
			(await db.select().from(coreTable(db, workspaceOutputIndex)))[0]
				?.workspaceId,
		).toBe(workspace.id);
		await expect(
			deleteOsWorkspace(db, {
				organizationId: "org-1",
				workspaceId: workspace.id,
				expectedOwnerUserId: "other",
			}),
		).rejects.toThrow("owner changed");
	});

	it("keeps the private workspace if a restrictive reference prevents deletion", async () => {
		const { db, engine } = await fixture();
		await createOsWorkspace(db, {
			...workspace,
			visibility: "private",
			ownerUserId: "u-1",
		});
		await engine.exec(`
			CREATE TABLE workspace_holds (workspace_id TEXT REFERENCES os_workspaces(id) ON DELETE RESTRICT);
			INSERT INTO workspace_holds (workspace_id) VALUES ('${workspace.id}');
		`);
		await expect(
			deleteOsWorkspace(db, {
				organizationId: "org-1",
				workspaceId: workspace.id,
			}),
		).rejects.toThrow(/foreign key constraint/);
		expect(
			(await engine.query("SELECT workspace_id FROM workspace_holds")).rows,
		).toEqual([{ workspace_id: workspace.id }]);
		expect(
			(await listOsWorkspaces(db, "org-1", { userIds: ["u-1"] })).map(
				(row) => row.id,
			),
		).toEqual([workspace.id]);
		expect(await listOsWorkspaces(db, "org-1", ANYONE)).toEqual([]);
	});

	it("does not replace an empty private workspace", async () => {
		const { db } = await fixture();
		await createOsWorkspace(db, {
			...workspace,
			visibility: "private",
			ownerUserId: "u-1",
		});
		expect(
			await deleteOsWorkspace(db, {
				organizationId: "org-1",
				workspaceId: workspace.id,
			}),
		).toBe(true);
		expect(await listOsWorkspaces(db, "org-1", { userIds: ["u-1"] })).toEqual(
			[],
		);
	});

	it("deletes within tenant scope and reports whether a row went", async () => {
		const { db } = await fixture();
		await createOsWorkspace(db, workspace);
		expect(
			await deleteOsWorkspace(db, {
				organizationId: "org-2",
				workspaceId: "ws-1",
			}),
		).toBe(false);
		expect(
			await deleteOsWorkspace(db, {
				organizationId: "org-1",
				workspaceId: "ws-1",
			}),
		).toBe(true);
		expect(await listOsWorkspaces(db, "org-1", ANYONE)).toHaveLength(0);
	});

	it("takes the workspace's apps and resource links with it but keeps its output index", async () => {
		const { db } = await fixture();
		await createOsWorkspace(db, workspace);
		const createdBy = { createdByKind: "user" as const, createdById: "u-1" };
		await db.insert(coreTable(db, osGadgets)).values({
			id: "app-1",
			organizationId: "org-1",
			workspaceId: "ws-1",
			name: "Scratch app",
			...createdBy,
		});
		await db.insert(coreTable(db, osWorkspaceResources)).values({
			id: "res-1",
			organizationId: "org-1",
			workspaceId: "ws-1",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "file",
			providerResourceId: "upload-1",
			name: "notes.pdf",
			...createdBy,
		});
		// Output rows live in the workspace object; the core keeps their index.
		await db
			.insert(coreTable(db, workspaceOutputIndex))
			.values(indexRow("out-1", "ws-1"));

		expect(
			await deleteOsWorkspace(db, {
				organizationId: "org-1",
				workspaceId: "ws-1",
			}),
		).toBe(true);
		expect(await db.select().from(coreTable(db, osGadgets))).toHaveLength(0);
		expect(
			await db.select().from(coreTable(db, osWorkspaceResources)),
		).toHaveLength(0);
		expect(
			await db.select().from(coreTable(db, workspaceOutputIndex)),
		).toMatchObject([{ outputId: "out-1", workspaceId: "ws-1" }]);
	});

	it("deletes every user's presentation preference in the same D1 batch", async () => {
		const { db } = await fixture();
		await createOsWorkspace(db, workspace);
		await db.insert(coreTable(db, userConfigs)).values([
			{
				id: "pref-1",
				userId: "u-1",
				namespace: "tedix-os-workspaces:org-1",
				key: "ws-1",
				value: { favorite: true },
			},
			{
				id: "pref-2",
				userId: "u-2",
				namespace: "tedix-os-workspaces:org-1",
				key: "ws-1",
				value: { favorite: false },
			},
		]);
		expect(
			await deleteOsWorkspace(db, {
				organizationId: "org-1",
				workspaceId: "ws-1",
				preferenceNamespace: "tedix-os-workspaces:org-1",
			}),
		).toBe(true);
		expect(await db.select().from(coreTable(db, userConfigs))).toHaveLength(0);
	});

	it("shows a private workspace only to its owner, with no role bypass", async () => {
		const { db } = await fixture();
		await createOsWorkspace(db, workspace);
		await createOsWorkspace(db, {
			...workspace,
			id: "ws-private",
			name: "Robin (private)",
			visibility: "private",
			ownerUserId: "u-owner",
		});
		const names = async (userIds: string[]) =>
			(await listOsWorkspaces(db, "org-1", { userIds })).map((w) => w.id);
		expect(await names(["u-owner"])).toEqual(["ws-1", "ws-private"]);
		expect(await names(["u-other"])).toEqual(["ws-1"]);
		expect(await names([])).toEqual(["ws-1"]);
		const row = await getOsWorkspace(db, {
			organizationId: "org-1",
			workspaceId: "ws-private",
		});
		expect(row && isOsWorkspaceVisibleTo(row, { userIds: ["u-owner"] })).toBe(
			true,
		);
		expect(row && isOsWorkspaceVisibleTo(row, { userIds: ["u-other"] })).toBe(
			false,
		);
	});

	it("searches name and description case-insensitively inside the viewer's reach", async () => {
		const { db } = await fixture();
		await createOsWorkspace(db, workspace);
		await createOsWorkspace(db, {
			...workspace,
			id: "ws-digest",
			name: "Community digest",
			description: "Reddit intelligence",
		});
		await createOsWorkspace(db, {
			...workspace,
			id: "ws-private",
			name: "Reddit (private)",
			visibility: "private",
			ownerUserId: "u-owner",
		});
		const ids = async (search: string, userIds: string[] = []) =>
			(await listOsWorkspaces(db, "org-1", { userIds }, { search })).map(
				(row) => row.id,
			);
		expect(await ids("operations")).toEqual(["ws-1"]);
		// A description match works, and a private workspace only matches a
		// viewer who can open it.
		expect(await ids("reddit")).toEqual(["ws-digest"]);
		expect(await ids("REDDIT", ["u-owner"])).toEqual([
			"ws-digest",
			"ws-private",
		]);
		expect(await ids("missing")).toEqual([]);
		// A blank search lists everything; `instr` tolerates a query longer
		// than D1's 50-byte LIKE pattern cap without an error.
		expect(await ids("   ")).toHaveLength(2);
		expect(
			await ids(`a ${"long".repeat(20)} search phrase that fits nowhere`),
		).toEqual([]);
	});

	it("shows a private workspace to a viewer holding exactly its id", async () => {
		const { db } = await fixture();
		await createOsWorkspace(db, workspace);
		for (const id of ["ws-linked", "ws-other"])
			await createOsWorkspace(db, {
				...workspace,
				id,
				name: id,
				visibility: "private",
				ownerUserId: "u-owner",
			});
		const viewer = { userIds: [], workspaceIds: ["ws-linked"] };
		expect(
			(await listOsWorkspaces(db, "org-1", viewer)).map((w) => w.id),
		).toEqual(["ws-1", "ws-linked"]);
		const other = await getOsWorkspace(db, {
			organizationId: "org-1",
			workspaceId: "ws-other",
		});
		expect(other && isOsWorkspaceVisibleTo(other, viewer)).toBe(false);
	});
});

describe("save a conversation as a workspace", () => {
	async function conversationFixture() {
		return (await fixture()).db;
	}

	// Output rows live in the workspace object; the core keeps the run that
	// wrote a revision and the index row placing it in a Workspace.
	async function seedOutput(
		db: Db,
		input: {
			id: string;
			workspaceId: string | null;
			conversationId: string;
		},
	) {
		await db.insert(coreTable(db, kernelRuntimeRuns)).values({
			id: `run-${input.id}`,
			organizationId: "org-1",
			conversationId: input.conversationId,
			outputRevisionId: `${input.id}-r1`,
		});
		if (input.workspaceId)
			await db
				.insert(coreTable(db, workspaceOutputIndex))
				.values(indexRow(input.id, input.workspaceId));
	}

	it("creates only the core save destination without moving or linking documents", async () => {
		const db = await conversationFixture();
		await createOsWorkspace(db, {
			...workspace,
			id: "ws-general",
			name: "General",
		});
		await createOsWorkspace(db, {
			...workspace,
			id: "ws-other",
			name: "Other",
		});
		await seedOutput(db, {
			id: "out-loose",
			workspaceId: null,
			conversationId: "home:os:a",
		});
		await seedOutput(db, {
			id: "out-general",
			workspaceId: "ws-general",
			conversationId: "home:os:a",
		});
		await seedOutput(db, {
			id: "out-placed",
			workspaceId: "ws-other",
			conversationId: "home:os:a",
		});
		await seedOutput(db, {
			id: "out-elsewhere",
			workspaceId: null,
			conversationId: "home:os:b",
		});
		await db.insert(coreTable(db, kernelConversations)).values({
			id: "org-1:home:os:a",
			organizationId: "org-1",
			conversationId: "home:os:a",
			lastMessageAt: "2026-10-16T00:00:00.000Z",
			createdAt: "2026-10-16T00:00:00.000Z",
			updatedAt: "2026-10-16T00:00:00.000Z",
		});

		const inventory = {
			organizationId: "org-1",
			conversationId: "home:os:a",
			fromWorkspaceIds: [
				...Array.from({ length: 150 }, (_, index) => `absent-${index}`),
				"ws-general",
			],
		};
		expect(await listConversationWorkspaceDocuments(db, inventory)).toEqual([
			{ outputId: "out-general", workspaceId: "ws-general" },
		]);
		expect(
			await listConversationWorkspaceDocuments(db, {
				...inventory,
				organizationId: "org-2",
			}),
		).toEqual([]);
		expect(
			await listConversationWorkspaceDocuments(db, {
				...inventory,
				conversationId: "home:os:b",
			}),
		).toEqual([]);

		const saved = await saveConversationAsOsWorkspace(db, {
			workspace: { ...workspace, id: "ws-new", name: "Launch plan" },
			conversationId: "home:os:a",
			fromWorkspaceIds: ["ws-general"],
		});

		expect(saved.workspace).toMatchObject({
			id: "ws-new",
			name: "Launch plan",
		});
		expect(saved.movedOutputIds).toEqual([]);
		const placement = Object.fromEntries(
			(await db.select().from(coreTable(db, workspaceOutputIndex))).map(
				(row) => [row.outputId, row.workspaceId],
			),
		);
		expect(placement).toEqual({
			"out-general": "ws-general",
			"out-placed": "ws-other",
		});
		const [conversation] = await db
			.select()
			.from(coreTable(db, kernelConversations));
		expect(conversation?.workspaceId).toBeNull();
		expect(
			await getOsWorkspaceByName(db, {
				organizationId: "org-1",
				name: "General",
			}),
		).toMatchObject({ id: "ws-general" });
		expect(
			await getOsWorkspaceByName(db, {
				organizationId: "org-2",
				name: "General",
			}),
		).toBeUndefined();
	});

	it("finds a member's own oldest active private workspace only", async () => {
		const db = await conversationFixture();
		const privateTo = (id: string, owner: string, createdAt: string) => ({
			...workspace,
			id,
			name: id,
			visibility: "private" as const,
			ownerUserId: owner,
			createdAt,
		});
		await createOsWorkspace(db, { ...workspace, id: "ws-org", name: "Org" });
		await createOsWorkspace(db, privateTo("ws-late", "u-1", "2026-10-02"));
		await createOsWorkspace(db, privateTo("ws-first", "u-1", "2026-10-01"));
		await createOsWorkspace(db, privateTo("ws-theirs", "u-2", "2026-09-01"));
		const lookup = { organizationId: "org-1", ownerUserId: "u-1" };
		expect((await getPersonalOsWorkspace(db, lookup))?.id).toBe("ws-first");
		await updateOsWorkspace(
			db,
			{ organizationId: "org-1", workspaceId: "ws-first" },
			{ status: "archived" },
		);
		expect((await getPersonalOsWorkspace(db, lookup))?.id).toBe("ws-late");
		expect(
			await getPersonalOsWorkspace(db, { ...lookup, ownerUserId: "u-3" }),
		).toBeUndefined();
	});

	it("runs chats in the private workspace the member chose while it qualifies", async () => {
		const db = await conversationFixture();
		const privateTo = (id: string, owner: string, createdAt: string) => ({
			...workspace,
			id,
			name: id,
			visibility: "private" as const,
			ownerUserId: owner,
			createdAt,
		});
		await createOsWorkspace(db, privateTo("ws-books", "u-1", "2026-10-01"));
		await createOsWorkspace(db, privateTo("ws-chats", "u-1", "2026-10-02"));
		await createOsWorkspace(db, privateTo("ws-theirs", "u-2", "2026-10-03"));
		const lookup = { organizationId: "org-1", ownerUserId: "u-1" };
		expect(
			await choosePersonalOsWorkspace(db, {
				...lookup,
				workspaceId: "ws-theirs",
			}),
		).toBeUndefined();
		expect((await getPersonalOsWorkspace(db, lookup))?.id).toBe("ws-books");
		await choosePersonalOsWorkspace(db, { ...lookup, workspaceId: "ws-chats" });
		expect((await getPersonalOsWorkspace(db, lookup))?.id).toBe("ws-chats");
		// Shared with someone else, it stops holding private chats.
		await db.insert(coreTable(db, osWorkspaceShareLinks)).values({
			id: "link-1",
			organizationId: "org-1",
			workspaceId: "ws-chats",
			creatorUserId: "u-1",
			role: "use",
		});
		expect((await getPersonalOsWorkspace(db, lookup))?.id).toBe("ws-books");
	});

	it("keeps a Workspace only for chats opened inside it", async () => {
		const db = await conversationFixture();
		await createOsWorkspace(db, { ...workspace, id: "ws-chat", name: "Chat" });
		const at = "2026-10-25T00:00:00.000Z";
		const conversation = (conversationId: string, workspaceId?: string) => ({
			id: `org-1:${conversationId}`,
			organizationId: "org-1",
			conversationId,
			workspaceId: workspaceId ?? null,
			lastMessageAt: at,
			createdAt: at,
			updatedAt: at,
		});
		await db
			.insert(coreTable(db, kernelConversations))
			.values([
				conversation("home:os:opened", "ws-chat"),
				conversation("home:main", "ws-chat"),
				conversation("home:global"),
			]);
		await db.insert(coreTable(db, kernelRuntimeRuns)).values([
			{
				id: "run-opened",
				organizationId: "org-1",
				conversationId: "home:os:opened",
				childRunId: "child-run",
			},
			{ id: "run-main", organizationId: "org-1", conversationId: "home:main" },
			{
				id: "run-global",
				organizationId: "org-1",
				conversationId: "home:global",
			},
		]);
		const find = (organizationId: string, runId: string) =>
			findHomeTurnForKernelRun(db, { organizationId, runId });
		const opened = { conversationId: "home:os:opened", workspaceId: "ws-chat" };
		expect(await find("org-1", "run-opened")).toEqual(opened);
		expect(await find("org-1", "child-run")).toEqual(opened);
		// A Home chat that once saved a document to a Workspace stays in Home.
		expect(await find("org-1", "run-main")).toEqual({
			conversationId: "home:main",
			workspaceId: null,
		});
		expect(await find("org-1", "run-global")).toEqual({
			conversationId: "home:global",
			workspaceId: null,
		});
		expect(await find("org-2", "run-opened")).toBeNull();
	});
});

it("pages organization deletion candidates including private workspaces without leaking another tenant", async () => {
	const { db } = await fixture();
	for (let n = 0; n < 102; n++) {
		const id = `workspace-${String(n).padStart(3, "0")}`;
		await createOsWorkspace(db, {
			...workspace,
			id,
			name: id,
			visibility: "private",
			ownerUserId: `owner-${n}`,
		});
	}
	await createOsWorkspace(db, {
		...workspace,
		id: "foreign",
		organizationId: "org-2",
	});
	const page = await listOrganizationWorkspaceDeletionCandidates(db, "org-1");
	expect(page).toHaveLength(100);
	expect(page[0]?.id).toBe("workspace-000");
	expect(
		await listOrganizationWorkspaceDeletionCandidates(
			db,
			"org-1",
			page[99]!.id,
		),
	).toEqual([{ id: "workspace-100" }, { id: "workspace-101" }]);
});
