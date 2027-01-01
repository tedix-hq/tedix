import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { GetWorkItemResultSchema } from "@tedix/api-contract/schemas/work-item-detail";
import {
	migratedCoreFixture,
	seedCoreTedi,
	seedUnchecked,
} from "../../../../test/core-postgres";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type { BaseContext } from "../../orpc";
import { describe, expect, it, vi } from "vite-plus/test";
import { assertWorkOperatorGrant } from "./operator-policy";
import { getByIdProcedure } from "./work-item-get";
import { getReadinessProcedure } from "./work-item-readiness";
import { listProcedure } from "./work-item-list";
import { runWorkGraphStewardProcedure } from "./work-graph-reads";
import {
	workItemAcceptanceActor,
	workItemStewardActor,
} from "./steward-policy";
import { verifiedWorkFactoryMutator } from "./access-guards";
import { acceptProcedure } from "./work-item-accept";
import { completeProcedure } from "./work-item-complete";
import { updateSpecificationProcedure } from "./work-item-update-specification";
import {
	cancelFactoryWorkItemProcedure,
	handInHumanTaskProcedure,
	reopenTaskProcedure,
	sendBackHandInProcedure,
} from "./work-item-review";
import { projectsContractRouter } from "../projects";

// Analytics is outside lifecycle authorization and is tested by its own service.
vi.mock("../../../services/learning-interaction-recorder", () => ({
	recordObservedLearningInteraction: vi.fn(),
}));

const id = "11111111-1111-4111-8111-111111111111";
const grant = {
	version: 1,
	userIds: ["member"],
	actions: ["acceptance", "completion", "cancellation"],
};
async function fixture(orgId = "org") {
	const core = await migratedCoreFixture();
	const sql = core.engine;
	await sql.exec(`INSERT INTO organizations(id,name,slug) VALUES('${orgId}','Org','org');
		INSERT INTO projects(id,org_id,key,name,metadata,created_at) VALUES('project','${orgId}','P','Project','{}','2026-10-19');
		INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES('m','${orgId}','member','member@example.test','member','active');
		${signInIdentities({ member: "subject" })}`);
	const db = core.db;
	const item = await createWorkItem(db, {
		id,
		orgId,
		title: "Routine task",
		projectId: "project",
		accountableOwnerType: "user",
		accountableOwnerId: "member",
		createdBy: { type: "user", id: "member" },
		createdAt: "2026-10-19T00:00:00Z",
	});
	const context = {
		db,
		env: {},
		organizationId: orgId,
		authType: "user",
		user: { sub: "subject", permissions: ["tedis:update"] },
		headers: new Headers(),
	} as BaseContext;
	const setGrant = (value: unknown = grant) =>
		sql.query("UPDATE projects SET metadata=$1", [
			JSON.stringify({ workOperators: value }),
		]);
	const setRole = (role: string) =>
		sql.query("UPDATE organization_members SET role=$1", [role]);
	return { core, sql, db, item, context, setGrant, setRole };
}
type Handler = (options: never) => unknown;
function call<P extends { "~orpc": { handler?: Handler } }>(
	procedure: P,
	context: BaseContext,
	input: Parameters<NonNullable<P["~orpc"]["handler"]>>[0]["input"],
) {
	return procedure["~orpc"].handler!({
		context,
		input,
		path: [],
		procedure,
		signal: undefined,
		lastEventId: undefined,
	} as never) as ReturnType<NonNullable<P["~orpc"]["handler"]>>;
}
const lifecycleActions = ["acceptance", "completion", "cancellation"] as const;
function authorize(
	context: BaseContext,
	item: Awaited<ReturnType<typeof createWorkItem>>,
	action: (typeof lifecycleActions)[number],
) {
	return action === "acceptance"
		? workItemAcceptanceActor(context, item.orgId, item)
		: workItemStewardActor(context, item, action);
}
const finishers = {
	complete: completeProcedure,
	cancel: cancelFactoryWorkItemProcedure,
} as const;

describe("project member Work operators", () => {
	it.each(lifecycleActions)(
		"requires explicit %s authority and attributes the member's own identity",
		async (action) => {
			const { context, item, setGrant } = await fixture();
			await expect(authorize(context, item, action)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await setGrant();
			await expect(authorize(context, item, action)).resolves.toEqual({
				type: "user",
				id: "member",
			});
			await setGrant({
				...grant,
				actions: grant.actions.filter((value) => value !== action),
			});
			await expect(authorize(context, item, action)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		},
	);
	it.each([
		"no project",
		"other project",
		"other organization",
		"inactive membership",
		"viewer",
		"archived project",
		"paused project",
		"other user",
		"malformed grant",
	])("denies all lifecycle actions: %s", async (boundary) => {
		const { context, item, setGrant, setRole, sql } = await fixture();
		await setGrant();
		if (boundary === "no project") item.projectId = null;
		if (boundary === "other project") item.projectId = "other";
		if (boundary === "other organization") context.organizationId = "other";
		if (boundary === "inactive membership")
			await sql.exec("UPDATE organization_members SET status='deactivated'");
		if (boundary === "viewer") setRole("viewer");
		if (boundary === "archived project")
			await sql.exec("UPDATE projects SET status='archived'");
		if (boundary === "paused project")
			await sql.exec("UPDATE projects SET status='paused'");
		if (boundary === "other user") setGrant({ ...grant, userIds: ["other"] });
		if (boundary === "malformed grant") setGrant({ ...grant, actions: ["*"] });
		for (const action of lifecycleActions)
			await expect(authorize(context, item, action)).rejects.toMatchObject({
				code:
					boundary === "other organization" && action === "acceptance"
						? "NOT_FOUND"
						: "FORBIDDEN",
			});
	});
	it.each(["owner", "admin"])(
		"preserves %s lifecycle and factory authority without project grants",
		async (role) => {
			const { context, item, setRole } = await fixture();
			await setRole(role);
			item.projectId = null;
			for (const action of lifecycleActions)
				await expect(authorize(context, item, action)).resolves.toMatchObject({
					type: "user",
					id: "member",
				});
			await expect(
				verifiedWorkFactoryMutator(context, "org"),
			).resolves.toMatchObject({ id: "member" });
		},
	);
	it("projects completion permission only for an eligible person on accepted Work", async () => {
		const { context, sql, setGrant, setRole } = await fixture();
		const permissionSchema = GetWorkItemResultSchema.pick({
			canComplete: true,
		});
		const canComplete = async (caller = context) =>
			permissionSchema.parse(await call(getByIdProcedure, caller, { id }))
				.canComplete;
		await setGrant();
		await expect(canComplete()).resolves.toBe(false);
		await sql.exec("UPDATE work_items SET disposition='accepted'");
		await expect(canComplete()).resolves.toBe(true);
		await setGrant({ ...grant, actions: ["acceptance"] });
		await expect(canComplete()).resolves.toBe(false);

		for (const role of ["owner", "admin"]) {
			await setRole(role);
			await expect(canComplete()).resolves.toBe(true);
		}
		await expect(
			canComplete({ ...context, ownerHostSessionId: "owner-host" }),
		).resolves.toBe(false);
		await expect(canComplete({ ...context, authType: "apikey" })).resolves.toBe(
			false,
		);
		await sql.exec("UPDATE organization_members SET status='deactivated'");
		await expect(canComplete()).resolves.toBe(false);
	});
	it("replays a plain completion for its authorized account and revision only", async () => {
		const orgId = "22222222-2222-4222-8222-222222222222";
		const { context, item, sql, setGrant } = await fixture(orgId);
		await setGrant();
		await sql.exec(
			"UPDATE work_items SET disposition='accepted', accepted_at='2026-10-19'",
		);
		const finish = (expectedVersion: number, accountId = "member") =>
			call(completeProcedure, context, {
				id: "plain-completion",
				plainCompletion: { workItemId: id, accountId, orgId, expectedVersion },
			});
		await expect(finish(item.version, "someone-else")).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await sql.exec(
			"UPDATE work_items SET version=version+1, handed_in_at='2026-10-20', review_policy='approval', reviewer_type='user', reviewer_id='member'",
		);
		for (const version of [item.version, item.version + 1])
			await expect(finish(version)).rejects.toMatchObject({ code: "CONFLICT" });

		await sql.exec(
			"UPDATE work_items SET version=version+1, handed_in_at=NULL, review_policy='none'",
		);
		const version = item.version + 2;
		await Promise.allSettled([finish(version), finish(version)]);
		const done = await finish(version);
		expect(done).toMatchObject({
			id,
			disposition: "completed",
			version: version + 1,
		});
		expect(
			(
				await sql.query(
					"SELECT id FROM work_events WHERE event_type='work.completed'",
				)
			).rows,
		).toHaveLength(1);
	});
	it("reopens only an accepted cancellation, for an admin, once, without changing its review or starting a run", async () => {
		const { context, sql, setRole } = await fixture();
		await setRole("admin");
		await sql.exec(
			"UPDATE work_items SET disposition='accepted', accepted_at='2026-10-19', executor_type='human', executor_id='member', review_policy='approval', reviewer_type='user', reviewer_id='member'",
		);
		const cancelled = await call(cancelFactoryWorkItemProcedure, context, {
			id,
			reason: "Mistake",
		});
		const reopen = () =>
			call(reopenTaskProcedure, context, {
				id,
				expectedWorkItemVersion: cancelled.version,
			});
		await setRole("member");
		await expect(reopen()).rejects.toMatchObject({ code: "FORBIDDEN" });
		await setRole("admin");
		await sql.exec("UPDATE work_items SET accepted_at=NULL");
		await expect(reopen()).rejects.toThrow();
		await sql.exec("UPDATE work_items SET accepted_at='2026-10-19'");
		await expect(reopen()).resolves.toMatchObject({
			id,
			disposition: "accepted",
			cancelledAt: null,
			executorId: "member",
			reviewPolicy: "approval",
			reviewerId: "member",
			dispatchState: "held",
		});
		await expect(reopen()).rejects.toThrow();
		expect(
			(
				await sql.query(
					"SELECT event_type FROM work_events WHERE work_item_id=$1 ORDER BY sequence",
					[id],
				)
			).rows.map((row) => row.event_type),
		).toEqual(["work.created", "work.cancelled", "work.reopened"]);
		expect(
			(
				await sql.query("SELECT id FROM work_attempts WHERE work_item_id=$1", [
					id,
				])
			).rows,
		).toHaveLength(0);
	});
	it("keeps the admin's Human assignment through acceptance and routes the member's hand-in", async () => {
		const { context, sql, item } = await fixture();
		await sql.exec(`INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES ('a','org','admin','admin@example.test','admin','active');
			${signInIdentities({ admin: "admin-subject" })}`);
		const operator = {
			...context,
			user: { ...context.user!, sub: "admin-subject" },
		};
		const human = { type: "human", id: "human" } as const;
		const selectHuman = (caller: BaseContext, version: number) =>
			call(updateSpecificationProcedure, caller, {
				id,
				expectedWorkItemVersion: version,
				executorReference: human,
			});
		await expect(selectHuman(context, item.version)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await selectHuman(operator, item.version);
		const accepted = await call(acceptProcedure, operator, {
			id,
			acceptanceContract: { version: 1, doneLooksLike: "Task result recorded" },
		});
		await expect(selectHuman(context, accepted.version)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		for (const caller of [context, operator]) {
			await expect(
				call(getByIdProcedure, caller, { id }),
			).resolves.toMatchObject({
				workItem: { executorType: "human", executorId: "human" },
				canHandIn: caller === context,
				...(caller === context ? { canComplete: false } : {}),
			});
		}
		const submit = (caller: BaseContext, expectedVersion: number) =>
			call(handInHumanTaskProcedure, caller, {
				id,
				expectedVersion,
				note: "Ready",
			});
		await expect(submit(operator, accepted.version)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const first = await submit(context, accepted.version);
		expect(first).toMatchObject({
			disposition: "accepted",
			reviewPolicy: "none",
			metadata: { humanHandInBy: "member", humanHandInRecipients: ["admin"] },
		});
		for (const caller of [context, operator]) {
			const readiness = await call(getReadinessProcedure, caller, { id });
			expect(readiness.reasons[0]?.detail).toBe(
				"Waiting for review: an organization admin.",
			);
		}
		const inbox = (caller: BaseContext) =>
			call(listProcedure, caller, { awaitingApprovalBy: "me" });
		expect((await inbox(operator)).data.map((row) => row.id)).toEqual([id]);
		expect((await inbox(context)).data).toEqual([]);
		await expect(
			call(getByIdProcedure, operator, { id }),
		).resolves.toMatchObject({
			canHandIn: false,
			canComplete: true,
			handedInByMe: false,
		});
		await expect(
			call(completeProcedure, context, {
				id,
				expectedHandInVersion: first.version,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const returned = await call(sendBackHandInProcedure, operator, {
			id,
			expectedHandInVersion: first.version,
			reason: "Add the receipt",
		});
		expect(returned.handedInAt).toBeNull();
		expect((await inbox(operator)).data).toEqual([]);
		const next = await submit(context, returned.version);
		await expect(
			call(completeProcedure, operator, {
				id,
				expectedHandInVersion: first.version,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			call(completeProcedure, operator, {
				id,
				expectedHandInVersion: next.version,
			}),
		).resolves.toMatchObject({ disposition: "completed" });
		await expect(
			call(getByIdProcedure, context, { id }),
		).resolves.toMatchObject({
			handedInByMe: true,
			canHandIn: false,
			canComplete: false,
		});
	});
	it("lets only the assigned human reviewer send back the current hand-in", async () => {
		const { context, sql, setRole } = await fixture();
		await sql.exec(
			"UPDATE work_items SET disposition='accepted', review_policy='approval', handed_in_at='2026-10-19', reviewer_type='user', reviewer_id='member'",
		);
		const sendBack = (caller: BaseContext) =>
			call(sendBackHandInProcedure, caller, {
				id,
				expectedHandInVersion: 1,
				reason: "Add a receipt.",
			});
		await expect(
			sendBack({ ...context, ownerHostSessionId: "owner-host" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await sql.exec("UPDATE work_items SET reviewer_id='another-person'");
		await setRole("owner");
		await expect(sendBack(context)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await sql.exec("UPDATE work_items SET reviewer_id='member'");
		await setRole("member");
		await expect(sendBack(context)).resolves.toMatchObject({
			disposition: "accepted",
			handedInAt: null,
		});
		await expect(sendBack(context)).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("reserves checked Work closeout with a note for a directly signed-in owner or admin", async () => {
		const { context, sql, setGrant, setRole } = await fixture();
		await sql.exec(
			"UPDATE work_items SET disposition='accepted', review_policy='check', handed_in_at='2026-10-19'",
		);
		await setGrant();
		const note = "I verified the result.";
		const complete = (input: { id: string; note?: string }, caller = context) =>
			call(completeProcedure, caller, input);
		await expect(complete({ id, note })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await setRole("admin");
		await expect(complete({ id })).rejects.toThrow("assigned reviewer");
		await expect(
			complete({ id, note }, { ...context, authType: "apikey" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		for (const badNote of ["   ", `Bearer ${"x".repeat(24)}`]) {
			await expect(complete({ id, note: badNote })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		}
		await expect(complete({ id, note })).resolves.toMatchObject({
			disposition: "completed",
		});
	});
	it("does not delegate specification governance or factory mutation", async () => {
		const { context, item, setGrant } = await fixture();
		await setGrant();
		await expect(
			workItemStewardActor(context, item, "specification"),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			verifiedWorkFactoryMutator(context, "org"),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("does not let machine credentials use or issue human member grants", async () => {
		const { context, item, setGrant, setRole } = await fixture();
		await setGrant();
		context.authType = "apikey";
		for (const action of lifecycleActions)
			await expect(authorize(context, item, action)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		await setRole("owner");
		await expect(
			assertWorkOperatorGrant(context, "org", null, grant),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("lets the owner grant triage without letting generic project edits replace it", async () => {
		const { context, db, sql, setRole } = await fixture();
		const tediId = "00000000-0000-4000-8000-000000000306";
		const workTriage = {
			version: 1 as const,
			tediId,
			executors: ["any-local" as const],
		};
		await seedCoreTedi(db, "org", tediId);
		await sql.query("UPDATE projects SET lead_tedi_id=$1, metadata=$2", [
			tediId,
			JSON.stringify({ label: "keep" }),
		]);
		const save = (
			input: Parameters<typeof call<typeof projectsContractRouter.update>>[2],
		) => call(projectsContractRouter.update, context, input);
		await expect(save({ id: "project", workTriage })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await setRole("owner");
		await expect(save({ id: "project", workTriage })).resolves.toMatchObject({
			metadata: { label: "keep", workTriage },
		});
		await expect(
			save({ id: "project", metadata: { label: "updated", workTriage: null } }),
		).resolves.toMatchObject({ metadata: { label: "updated", workTriage } });
		const revoked = await save({ id: "project", workTriage: null });
		expect(revoked.metadata).toMatchObject({ label: "updated" });
		expect(revoked.metadata?.workTriage).toBeFalsy();
	});
	it.each(["complete", "cancel"] as const)(
		"keeps active Attempt protection on member %s",
		async (finish) => {
			const { context, db, core, setGrant } = await fixture();
			await setGrant();
			// Seed the active Attempt directly instead of replaying its admission.
			await seedUnchecked(
				core.engine,
				`UPDATE work_items SET disposition='accepted';
			INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at)
			VALUES('attempt','${id}','org','tedi','other','running',1,'2026-11-16','2026-11-16');`,
			);
			await expect(
				call(finishers[finish], context, { id }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(await getWorkItemById(db, id, "org")).toMatchObject({
				disposition: "accepted",
			});
		},
	);
	it("reserves delegation and revocation to active owners and validates the grant", async () => {
		const { context, sql, setRole } = await fixture();
		await setRole("admin");
		for (const [oldValue, newValue] of [
			[undefined, grant],
			[grant, null],
		])
			await expect(
				assertWorkOperatorGrant(context, "org", oldValue, newValue),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		await setRole("owner");
		await expect(
			assertWorkOperatorGrant(context, "org", grant, null),
		).resolves.toBeUndefined();
		await expect(
			assertWorkOperatorGrant(context, "org", null, {
				...grant,
				actions: ["approve"],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await sql.exec("UPDATE organization_members SET status='deactivated'");
		await expect(
			assertWorkOperatorGrant(context, "org", null, grant),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("enforces delegation through project create and update handlers and keeps omitted grants", async () => {
		const { context, setRole } = await fixture();
		const { create, update } = projectsContractRouter;
		await expect(
			call(update, context, {
				id: "project",
				metadata: { workOperators: grant },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			call(create, context, {
				key: "New",
				name: "New",
				metadata: { workOperators: grant },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await setRole("owner");
		await expect(
			call(update, context, {
				id: "project",
				metadata: { workOperators: grant },
			}),
		).resolves.toMatchObject({ metadata: { workOperators: grant } });
		await setRole("member");
		await expect(
			call(update, context, {
				id: "project",
				metadata: { workOperators: null },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			call(update, context, { id: "project", metadata: { label: "new" } }),
		).resolves.toMatchObject({
			metadata: { label: "new", workOperators: grant },
		});
	});
	it.each(["complete", "cancel"] as const)(
		"persists member acceptance and %s with member attribution",
		async (finish) => {
			const { context, setGrant, sql } = await fixture();
			await setGrant();
			await expect(
				call(acceptProcedure, context, {
					id,
					acceptanceContract: {
						version: 1,
						doneLooksLike: "Routine task done",
					},
				}),
			).resolves.toMatchObject({ disposition: "accepted" });
			await expect(
				call(finishers[finish], context, { id }),
			).resolves.toMatchObject({
				disposition: finish === "complete" ? "completed" : "cancelled",
			});
			expect(
				(
					await sql.query(
						"SELECT actor_type, actor_id FROM work_events WHERE event_type IN ('work.accepted','work.completed','work.cancelled')",
					)
				).rows,
			).toEqual([
				{ actor_type: "user", actor_id: "member" },
				{ actor_type: "user", actor_id: "member" },
			]);
		},
	);
});

describe("work-graph steward apply", () => {
	const apply = (context: BaseContext) =>
		call(runWorkGraphStewardProcedure, context, { apply: true });

	it("lets an owner apply repairs", async () => {
		const { context, setRole } = await fixture();
		await setRole("owner");
		await expect(apply(context)).resolves.toMatchObject({ applied: true });
	});

	it("refuses a viewer and an API key without Work write scope", async () => {
		const { context, setRole } = await fixture();
		await setRole("viewer");
		await expect(apply(context)).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			apply({
				...context,
				authType: "apikey",
				user: undefined,
				apiKey: { scopes: ["mcp:work.read"] },
			} as BaseContext),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
