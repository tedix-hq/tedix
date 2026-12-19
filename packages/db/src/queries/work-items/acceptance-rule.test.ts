import { expect, it, onTestFinished } from "vite-plus/test";
import { defaultRunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { organizationMembers } from "../../schema/organization-members";
import { createMigratedPostgres } from "../../test/test-postgres";
import { acceptWorkItem } from "./work-item-accept";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { workCheckRequirement } from "./review-level";

async function seeded(rows: Array<[string, string | null, string | null]>) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug,metadata)
		VALUES ('org-acme','Acme','acme','{"defaultApprovalMode":"ask_every_time"}');
		INSERT INTO users(id,email) VALUES ('fictional-owner','owner@example.test');
	`);
	if (rows.some(([, projectId]) => projectId !== null))
		await engine.exec(`
			INSERT INTO projects(id,org_id,key,name,created_at)
			VALUES ('project','org-acme','PROJECT','Example','2026-11-15T00:00:00.000Z');
		`);
	for (const [id, projectId, ownerId] of rows)
		await engine.query(
			"INSERT INTO work_items(id,org_id,title,created_at,project_id,accountable_owner_type,accountable_owner_id,admission_spec_revision) VALUES($1,$2,$3,$4,$5,$6,$7,'test')",
			[
				id,
				"org-acme",
				"Fictional ask",
				"2026-11-15T00:00:00.000Z",
				projectId,
				ownerId ? "user" : null,
				ownerId,
			],
		);
	return { engine, db };
}

const accept = (
	db: DbQueryClient,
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
	const { engine, db } = await seeded([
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
		(
			await engine.query(
				"SELECT count(*)::int AS n FROM work_items WHERE disposition<>'proposed'",
			)
		).rows,
	).toEqual([{ n: 0 }]);
	const accepted = await accept(db, "complete", "Shipped");
	expect(accepted.disposition).toBe("accepted");
	expect(accepted.priority).toBe("normal");
	expect(accepted.metadata).toMatchObject({
		complexity: "general",
		routingRisk: "medium",
		labelReason: expect.stringMatching(/^[^\n]+$/),
	});
});

it("raises the accepted risk for sensitive Work and keeps routine deployment outside the check gate", async () => {
	const cases = [
		[
			"sign-in",
			"coding",
			"Poppy issuer: Device sign-in, refresh, revocation",
			"",
			"Works live",
			"high",
		],
		[
			"permissions",
			"coding",
			"Update team settings",
			"Change access control for project members",
			"Works live",
			"high",
		],
		[
			"billing",
			"coding",
			"Billing: private admin cost screen and monthly cost report",
			"",
			"Works live",
			"high",
		],
		[
			"finance",
			"finance",
			"Reconcile the ledger",
			"",
			"Balances match",
			"high",
		],
		[
			"migration",
			"coding",
			"Migrate the archive",
			"",
			"Drop production tables after the copy",
			"high",
		],
		[
			"outbound",
			"outbound",
			"Follow up with members",
			"",
			"Receipt recorded",
			"high",
		],
		[
			"send",
			"communication",
			"Send an email to customers",
			"",
			"Receipt recorded",
			"high",
		],
		[
			"security",
			"operations",
			"Update live firewall rules",
			"",
			"Works live",
			"high",
		],
		[
			"deploy",
			"coding",
			"Deploy the sidebar layout to production",
			"",
			"Works live",
			"medium",
		],
		[
			"draft",
			"communication",
			"Draft a customer email",
			"",
			"Draft approved",
			"medium",
		],
	] as const;
	const { db, engine } = await seeded(
		cases.map(([id]) => [id, "project", "fictional-owner"]),
	);
	await db.insert(coreTable(db, organizationMembers)).values({
		id: "owner-membership",
		organizationId: "org-acme",
		userId: "fictional-owner",
		descopeUserId: "fictional-owner",
		email: "owner@example.test",
		role: "owner",
		status: "active",
	});
	for (const [id, kind, title, description, doneLooksLike, risk] of cases) {
		await engine.query(
			"UPDATE work_items SET title=$1, description=$2, work_kind=$3, risk_level='medium' WHERE id=$4",
			[title, description, kind, id],
		);
		const item = await accept(db, id, doneLooksLike);
		expect(item.riskLevel, id).toBe(risk);
		expect(workCheckRequirement(item, defaultRunnerChecks), id).toBe(
			risk === "high"
				? "High-risk Work gets an independent check before it completes."
				: undefined,
		);
	}
});

it("lets Home start its own delegation task without a project only when it says so, and never without an owner", async () => {
	const { db } = await seeded([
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
	const { engine, db } = await seeded([["unfiled", null, null]]);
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
		executorType: "external_agent",
		executorId: "any-local",
		dispatchState: "ready",
	});
	expect(
		(await engine.query("SELECT count(*)::int AS n FROM projects")).rows,
	).toEqual([{ n: 0 }]);
	const unfiled = await listWorkItemsPage(db, {
		orgId: "org-acme",
		disposition: "accepted",
		needsProject: true,
	});
	expect(unfiled.data.map((item) => item.id)).toEqual(["unfiled"]);
});

it("lists tasks Home started without a project until one is chosen", async () => {
	const { engine, db } = await seeded([
		["unsorted", null, "fictional-tedi"],
		["never-marked", null, "fictional-tedi"],
		["stale-mark", "project", "fictional-tedi"],
	]);
	await engine.exec(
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
