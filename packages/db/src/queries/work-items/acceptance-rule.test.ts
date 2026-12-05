import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	acceptWorkItem,
	listWorkItemsPage,
	updateWorkItemSpecification,
} from "./crud";

function seeded(rows: Array<[string, string | null, string | null]>) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	for (const [id, projectId, ownerId] of rows)
		sqlite
			.prepare(
				"INSERT INTO work_items(id,org_id,title,created_at,project_id,accountable_owner_type,accountable_owner_id,admission_spec_revision) VALUES(?,?,?,?,?,?,?,'test')",
			)
			.run(
				id,
				"org-acme",
				"Fictional ask",
				"2026-11-15T00:00:00.000Z",
				projectId,
				ownerId ? "user" : null,
				ownerId,
			);
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)) };
}

const accept = (
	db: ReturnType<typeof seeded>["db"],
	workItemId: string,
	doneLooksLike: string,
	allowMissingProject?: boolean,
) =>
	acceptWorkItem(db, {
		orgId: "org-acme",
		workItemId,
		actor: { type: "user", id: "fictional-owner" },
		acceptanceContract: { version: 1, doneLooksLike },
		allowMissingProject,
	});

it("refuses to accept a proposal without a project, a done-when or an owner", async () => {
	const { sqlite, db } = seeded([
		["no-project", null, "fictional-owner"],
		["no-owner", "project", null],
		["complete", "project", "fictional-owner"],
	]);
	await expect(accept(db, "no-project", "Shipped")).rejects.toThrow(
		/ACCEPTANCE_REQUIRED: .*Missing: a project\./,
	);
	await expect(accept(db, "no-owner", "Shipped")).rejects.toThrow(
		/Missing: an accountable owner\./,
	);
	await expect(accept(db, "complete", "  ")).rejects.toThrow(
		/Missing: a statement of what done looks like\./,
	);
	expect(
		sqlite
			.prepare("SELECT count(*) AS n FROM work_items WHERE disposition<>?")
			.get("proposed")?.n,
	).toBe(0);
	const accepted = await accept(db, "complete", "Shipped");
	expect(accepted.disposition).toBe("accepted");
	expect(accepted.priority).toBe("normal");
	expect(accepted.metadata).toMatchObject({
		complexity: "general",
		routingRisk: "medium",
		labelReason: expect.stringMatching(/^[^\n]+$/),
	});
});

it("lets Home start its own delegation task without a project only when it says so, and never without an owner", async () => {
	const { db } = seeded([
		["wrapper", null, "fictional-tedi"],
		["ownerless", null, null],
	]);
	await expect(accept(db, "wrapper", "Settled")).rejects.toThrow(
		/Missing: a project\./,
	);
	expect((await accept(db, "wrapper", "Settled", true)).disposition).toBe(
		"accepted",
	);
	await expect(accept(db, "ownerless", "Settled", true)).rejects.toThrow(
		/Missing: an accountable owner\./,
	);
});

it("accepts a person's unfiled proposal without creating an Inbox project", async () => {
	const { sqlite, db } = seeded([["unfiled", null, null]]);
	const params = {
		orgId: "org-acme",
		workItemId: "unfiled",
		actor: { type: "user" as const, id: "fictional-owner" },
		applyHumanAcceptanceDefaults: true,
		applyProjectDispatchDefault: true,
		keepUnfiled: true,
	};
	await expect(
		acceptWorkItem(db, {
			...params,
			acceptanceContract: { version: 1, doneLooksLike: " " },
		}),
	).rejects.toThrow(/Missing: a statement of what done looks like/);

	const accepted = await acceptWorkItem(db, {
		...params,
		acceptanceContract: { version: 1, doneLooksLike: "Verified" },
	});
	expect(accepted).toMatchObject({
		disposition: "accepted",
		projectId: null,
		accountableOwnerId: "fictional-owner",
		dispatchState: null,
	});
	expect(sqlite.prepare("SELECT count(*) AS n FROM projects").get()?.n).toBe(0);
	const unfiled = await listWorkItemsPage(db, {
		orgId: "org-acme",
		disposition: "accepted",
		needsProject: true,
	});
	expect(unfiled.data.map((item) => item.id)).toEqual(["unfiled"]);
});

it("lists tasks Home started without a project until one is chosen", async () => {
	const { sqlite, db } = seeded([
		["unsorted", null, "fictional-tedi"],
		["never-marked", null, "fictional-tedi"],
		["stale-mark", "project", "fictional-tedi"],
	]);
	sqlite.exec(
		`UPDATE work_items SET disposition='accepted', metadata='{"needsProject":true,"homeRunId":"run-1"}' WHERE id<>'never-marked'`,
	);
	const waiting = async () =>
		(
			await listWorkItemsPage(db, {
				orgId: "org-acme",
				disposition: "accepted",
				needsProject: true,
			})
		).data.map((row) => row.id);
	expect(await waiting()).toEqual(["unsorted"]);
	const actor = { type: "user" as const, id: "fictional-owner" };
	// An edit that sets no project leaves the mark.
	const renamed = await updateWorkItemSpecification(db, {
		orgId: "org-acme",
		workItemId: "unsorted",
		actor,
		title: "Fictional ask, renamed",
	});
	expect(renamed.metadata).toMatchObject({ needsProject: true });
	const moved = await updateWorkItemSpecification(db, {
		orgId: "org-acme",
		workItemId: "unsorted",
		actor,
		projectId: "project",
	});
	expect(moved.projectId).toBe("project");
	expect(moved.metadata).toEqual({
		homeRunId: "run-1",
		specificationUpdateId: expect.any(String),
	});
	expect(await waiting()).toEqual([]);
});
