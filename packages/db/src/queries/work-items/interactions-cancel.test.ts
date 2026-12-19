import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	collectWorkItemChanges,
	installCoreChangeSink,
} from "../../core-store/work-change";
import { cancelWorkInteraction } from "./interaction-transitions";

const now = "2026-11-03T17:00:00.000Z";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('outside','Outside','outside');
		INSERT INTO users(id,email) VALUES ('person','person@example.test'),('other','other@example.test');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('project','org','P','Project','${now}');
		INSERT INTO work_items(id,org_id,project_id,title,created_at,disposition,admission_spec_revision) VALUES ('work','org','project','Work','${now}','accepted','revision-1');
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status) VALUES
			('m-person','org','person','person','person@example.test','active'),
			('m-other','org','other','other','other@example.test','active');
		INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
		VALUES ('ask','org','work','question','Sign in','Run the sign-in','system','tedix','user','person','${now}','{}');`);
	const cancel = (
		actorId: string,
		options: {
			orgId?: string;
			expectedVersion?: number;
			actorIsAdmin?: boolean;
		} = {},
	) =>
		cancelWorkInteraction(db, {
			orgId: options.orgId ?? "org",
			interactionId: "ask",
			expectedVersion: options.expectedVersion ?? 1,
			actor: { type: "user", id: actorId },
			actorIsAdmin: options.actorIsAdmin,
			now,
		});
	return { db, engine, cancel };
}

it("lets the person a question asks withdraw it", async () => {
	const { engine, cancel } = await fixture();
	await expect(cancel("person")).resolves.toMatchObject({
		status: "cancelled",
	});
	expect(
		(await engine.query("SELECT status FROM work_interactions WHERE id='ask'"))
			.rows,
	).toEqual([{ status: "cancelled" }]);
});

it("refuses anyone else unless they are an owner or admin", async () => {
	const { engine, cancel } = await fixture();
	await expect(
		cancel("person", { orgId: "outside", actorIsAdmin: true }),
	).rejects.toThrow();
	await expect(cancel("other")).rejects.toMatchObject({
		message: expect.stringContaining("only its creator, the one it asks"),
	});
	expect(
		(await engine.query("SELECT status FROM work_interactions WHERE id='ask'"))
			.rows,
	).toEqual([{ status: "open" }]);
	await expect(cancel("other", { actorIsAdmin: true })).resolves.toMatchObject({
		status: "cancelled",
	});
});

it("lets the Work's accountable owner withdraw a handoff or agent reminder, but not another person's question", async () => {
	const { db, engine, cancel } = await fixture();
	await engine.exec(`UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='other' WHERE id='work';
			INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,created_at,updated_at) VALUES ('agent','org','fixture-agent','Fictional agent','api_key','fixture-key','user','person','${now}','${now}');
			INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			VALUES ('nudge','org','work','question','Reminder','Read it','system','tedix','external_agent','agent','${now}','{}'),
			('handoff','org','work','handoff','Review a Work blocker','Review it','system','tedix','user','person','${now}','{}');`);
	await expect(cancel("other")).rejects.toMatchObject({
		message: expect.stringContaining("only its creator"),
	});
	for (const interactionId of ["nudge", "handoff"])
		await expect(
			cancelWorkInteraction(db, {
				orgId: "org",
				interactionId,
				expectedVersion: 1,
				actor: { type: "user", id: "other" },
				now,
			}),
		).resolves.toMatchObject({ status: "cancelled" });
});

it("says when the question changed or is already closed", async () => {
	const { cancel } = await fixture();
	await expect(cancel("person", { expectedVersion: 7 })).rejects.toMatchObject({
		message: expect.stringContaining("changed"),
	});
	await cancel("person");
	await expect(cancel("person", { expectedVersion: 2 })).rejects.toMatchObject({
		message: "CONFLICT: Interaction is already cancelled",
	});
});

it("announces the linked Work Item so chat cards drop the cancelled ask", async () => {
	const { cancel } = await fixture();
	const { result, flush } = collectWorkItemChanges(() => cancel("person"));
	await result;
	const seen: unknown[] = [];
	installCoreChangeSink((changes) => seen.push(...changes));
	try {
		flush();
		expect(seen).toEqual([{ orgId: "org", workItemId: "work" }]);
	} finally {
		installCoreChangeSink();
	}
});
