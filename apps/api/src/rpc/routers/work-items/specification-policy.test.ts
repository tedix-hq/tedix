import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { migratedCoreFixture } from "../../../../test/core-postgres";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type { BaseContext } from "../../orpc";
import { describe, expect, it } from "vite-plus/test";
import {
	workItemSpecificationActor,
	assertSpecificationContributorGrant,
} from "./specification-policy";
import { acceptProcedure } from "./work-item-accept";
import { updateSpecificationProcedure } from "./work-item-update-specification";
import { addCommentProcedure } from "./lifecycle-marketing";

const id = "11111111-1111-4111-8111-111111111111";
async function fixture() {
	const core = await migratedCoreFixture();
	await core.engine
		.exec(`INSERT INTO organizations(id,name,slug) VALUES('org','Org','org');
		INSERT INTO projects(id,org_id,key,name,metadata,created_at) VALUES('project','org','P','Project','{}','2026-10-19');
		INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES('m','org','member','member@example.test','member','active');
		${signInIdentities({ member: "subject" })}`);
	const db = core.db;
	const item = await createWorkItem(db, {
		id,
		orgId: "org",
		title: "Task",
		projectId: "project",
		createdBy: { type: "user", id: "member" },
		createdAt: "2026-10-19T00:00:00Z",
	});
	const context = {
		db,
		organizationId: "org",
		authType: "user",
		user: { sub: "subject" },
		headers: new Headers(),
	} as BaseContext;
	return { core, db, item, context };
}

describe("member specification policy", () => {
	it("lets an owner clear an executor pin and return accepted Work to Clef", async () => {
		const { context, core } = await fixture();
		await core.engine
			.exec(`UPDATE work_items SET disposition='accepted', work_kind='coding',
			dispatch_state='ready', executor_type='external_agent', executor_id='t3',
			metadata='{"onlyExecutor":true,"laneDispatch":{"executor":"t3","model":"example"}}';`);
		const clear = () =>
			updateSpecificationProcedure["~orpc"].handler!({
				context,
				input: { id, executorReference: null },
				path: [],
				procedure: updateSpecificationProcedure,
				signal: undefined,
				lastEventId: undefined,
			});
		await expect(clear()).rejects.toMatchObject({ code: "FORBIDDEN" });
		await core.engine.exec("UPDATE organization_members SET role='owner'");
		await expect(clear()).resolves.toMatchObject({
			executorType: "external_agent",
			executorId: "any-local",
			dispatchState: "ready",
			metadata: { onlyExecutor: false, laneDispatch: null },
		});
	});

	it.each(["owner", "admin"])(
		"lets an %s assign and accept the same ownerless item",
		async (role) => {
			const { context, core, db, item } = await fixture();
			await core.engine.query("UPDATE organization_members SET role=$1", [
				role,
			]);
			await core.engine.exec(
				`INSERT INTO organization_members(id,organization_id,user_id,email,role,status)
				VALUES('teammate-member','org','teammate','teammate@example.test','member','active');
				${signInIdentities({ teammate: "teammate-login" })}`,
			);
			expect(item.accountableOwnerId).toBeNull();
			await updateSpecificationProcedure["~orpc"].handler!({
				context,
				input: {
					id,
					expectedWorkItemVersion: item.version,
					accountableOwnerType: "user",
					accountableOwnerId: "teammate",
				},
				path: [],
				procedure: updateSpecificationProcedure,
				signal: undefined,
				lastEventId: undefined,
			});
			await acceptProcedure["~orpc"].handler!({
				context,
				input: {
					id,
					acceptanceContract: {
						version: 1,
						doneLooksLike: "Ownerless item repaired",
					},
				},
				path: [],
				procedure: acceptProcedure,
				signal: undefined,
				lastEventId: undefined,
			});
			expect(await getWorkItemById(db, id, "org")).toMatchObject({
				id,
				accountableOwnerType: "user",
				accountableOwnerId: "teammate",
				disposition: "accepted",
			});
			expect(
				(await core.engine.query("SELECT COUNT(*) AS count FROM work_items"))
					.rows[0],
			).toMatchObject({ count: 1 });
		},
	);

	it.each([
		[
			"an unknown user",
			"user",
			"missing-user",
			"This person is no longer available. Choose an active team member.",
		],
		[
			"a deactivated user",
			"user",
			"former-member",
			"This person is no longer available. Choose an active team member.",
		],
		[
			"an unknown tedi",
			"tedi",
			"missing-tedi",
			"This owner is no longer available. Choose another owner.",
		],
	] as const)(
		"refuses %s as accountable owner",
		async (_name, type, ownerId, message) => {
			const { context, core, db, item } = await fixture();
			await core.engine.exec(
				`UPDATE organization_members SET role='owner';
				INSERT INTO organization_members(id,organization_id,user_id,email,role,status)
				VALUES('former','org','former-member','former@example.test','member','deactivated');`,
			);
			await expect(
				updateSpecificationProcedure["~orpc"].handler!({
					context,
					input: {
						id,
						expectedWorkItemVersion: item.version,
						accountableOwnerType: type,
						accountableOwnerId: ownerId,
					},
					path: [],
					procedure: updateSpecificationProcedure,
					signal: undefined,
					lastEventId: undefined,
				}),
			).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT", message });
			expect(await getWorkItemById(db, id, "org")).toMatchObject({
				accountableOwnerId: null,
			});
		},
	);

	it("records ordinary comments without entering specification authorization, and denies explicit delegation", async () => {
		const { context, core } = await fixture();
		const post = (input: {
			id: string;
			body: string;
			requestDelegation?: boolean;
		}) =>
			addCommentProcedure["~orpc"].handler!({
				context,
				input,
				path: [],
				procedure: addCommentProcedure,
				signal: undefined,
				lastEventId: undefined,
			});
		const body = "Delegated to Codex yesterday; no assignment requested here.";
		await expect(post({ id, body })).resolves.toMatchObject({
			body,
			authorType: "user",
			authorId: "member",
		});
		await expect(
			post({ id, body, requestDelegation: true }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			(
				await core.engine.query("SELECT metadata FROM work_items WHERE id=$1", [
					id,
				])
			).rows[0],
		).toMatchObject({ metadata: {} });
		await expect(post({ id: "missing", body })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await core.engine.exec(
			"UPDATE organization_members SET status='deactivated'",
		);
		await expect(post({ id, body })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it("uses trusted creation attribution and persists an allowed edit with the version fence", async () => {
		const { context, db, item } = await fixture();
		const input = {
			id,
			title: "Edited",
			description: "Details",
			priority: "high" as const,
			expectedWorkItemVersion: item.version,
		};
		const edit = () =>
			updateSpecificationProcedure["~orpc"].handler!({
				context,
				input,
				path: [],
				procedure: updateSpecificationProcedure,
				signal: undefined,
				lastEventId: undefined,
			});
		await edit();
		expect(await getWorkItemById(db, id, "org")).toMatchObject({
			title: "Edited",
			description: "Details",
			priority: "high",
		});
		await expect(edit()).rejects.toMatchObject({ code: "CONFLICT" });
	});
	it("denies reserved fields even alongside a creator's allowed edit", async () => {
		const { context, item } = await fixture();
		for (const field of [
			"riskLevel",
			"requiredAuthorities",
			"requiredCapabilities",
			"accountableOwnerId",
			"stewardId",
			"laneDispatch",
			"budgetShareMicros",
			"reviewPolicy",
			"doneLooksLike",
			"workClass",
			"dueDate",
			"addEvidenceKinds",
		]) {
			await expect(
				workItemSpecificationActor(context, item, {
					id,
					title: "Edited",
					[field]: "change",
				}),
				field,
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
	});
	it("allows the assignee and explicit project contributor, but denies metadata spoofing and revoked grants", async () => {
		const { context, core, item } = await fixture();
		await core.engine.exec("DELETE FROM work_events");
		await expect(
			workItemSpecificationActor(
				context,
				{ ...item, metadata: { createdBy: "member", contributor: true } },
				{ id, title: "x" },
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			await workItemSpecificationActor(
				context,
				{ ...item, accountableOwnerType: "user", accountableOwnerId: "member" },
				{ id, title: "x" },
			),
		).toMatchObject({ id: "member" });
		await core.engine.query("UPDATE projects SET metadata=$1", [
			JSON.stringify({
				workSpecificationContributors: { version: 1, userIds: ["member"] },
			}),
		]);
		expect(
			await workItemSpecificationActor(context, item, { id, title: "x" }),
		).toMatchObject({ id: "member" });
		await core.engine.exec("UPDATE projects SET metadata='{}'");
		await expect(
			workItemSpecificationActor(context, item, { id, title: "x" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("denies inactive, viewer and foreign-organization identities", async () => {
		const { context, core, item } = await fixture();
		await expect(
			workItemSpecificationActor(
				{ ...context, organizationId: "foreign" },
				item,
				{ id, title: "x" },
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await core.engine.exec("UPDATE organization_members SET role='viewer'");
		await expect(
			workItemSpecificationActor(context, item, { id, title: "x" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await core.engine.exec(
			"UPDATE organization_members SET role='member', status='deactivated'",
		);
		await expect(
			workItemSpecificationActor(context, item, { id, title: "x" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("only lets active owners/admins install contributor grants", async () => {
		const { context, core } = await fixture();
		const grant = { version: 1, userIds: ["member"] };
		await expect(
			assertSpecificationContributorGrant(context, "org", undefined, grant),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await core.engine.exec("UPDATE organization_members SET role='owner'");
		await expect(
			assertSpecificationContributorGrant(context, "org", undefined, grant),
		).resolves.toBeUndefined();
		await expect(
			assertSpecificationContributorGrant(context, "org", undefined, {
				version: 2,
				userIds: ["member"],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});
