import { createD1Facade } from "@tedix/db/test/d1-facade";
import { lifecycleEventInsert } from "@tedix/db/queries/work-items/work-item-lifecycle-statements";
import { listWorkItemVersionChanges } from "@tedix/db/queries/work-items/events";
import {
	gitCommitAliases,
	workEvents,
	workItems,
} from "@tedix/db/schema-pg/core";
import { pgTableDdl } from "@tedix/db/test/pg-schema-ddl";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import type { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { createDbClient } from "@tedix/db/client";
import { WorkItemListRowSchema } from "@tedix/api-contract/contracts/work-items";
import { ListWorkEventCliProjectionResultSchema } from "@tedix/api-contract/schemas/work-cli-projections";
import { WORK_ITEM_COMMENT_PAGE_SIZE } from "@tedix/api-contract/schemas/work-item-comments";
import { WorkItemRelationEdgeSchema } from "@tedix/api-contract/schemas/work-item-graph";
import { WorkItemSchema } from "@tedix/api-contract/schemas/work-item-record";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { type BaseContext, logProcedureCall } from "../orpc";
import { workItemsContractRouter } from "./work-items";
import { verifiedActiveWorkActor } from "./work-items-principal";

vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediById: vi.fn(async (_db, id: string) => ({
		id,
		organizationId: "11111111-1111-4111-8111-111111111111",
		retiredAt: null,
	})),
}));

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const OBJECTIVE_ID = "44444444-4444-4444-8444-444444444444";
const PURPOSE = { objectiveId: OBJECTIVE_ID } as const;
const AT = "2026-08-20T00:00:00.000Z";
const ITEM = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PARENT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const inDays = (days: number) =>
	new Date(Date.now() + days * 86_400_000).toISOString();
let sqlite: DatabaseSync;
const sql = (query: string) => sqlite.prepare(query);
function context(kind: "api" | "owner" | "tedi" = "api"): BaseContext {
	const base = {
		db: createDbClient(createD1Facade(sqlite)),
		env: { DB: createD1Facade(sqlite) } as CloudflareEnv,
		organizationId: ORG_ID,
		headers: new Headers(),
		url: new URL("https://api.test/rpc"),
		rateLimiter: { limit: vi.fn(async () => ({ success: true })) },
		waitUntil: () => {},
	} as unknown as BaseContext;
	if (kind === "api") {
		base.authType = "apikey";
		base.apiKey = {
			id: "key-1",
			name: "board",
			organizationId: ORG_ID,
			scopes: ["*"],
		};
	} else if (kind === "tedi") {
		base.headers.set("X-Service-Binding", "true");
		base.tediId = "tedi-nova";
		base.tediScopes = ["mcp:messaging.write", "mcp:work.write"];
	} else {
		base.authType = "user";
		base.user = { sub: "owner-1" };
		base.userId = "owner-1";
		base.userRole = "owner";
	}
	return base;
}
const clientFor = (ctx: BaseContext) =>
	createRouterClient(workItemsContractRouter, { context: ctx });
const client = (kind: "api" | "owner" | "tedi" = "api") =>
	clientFor(context(kind));
function seed(row: {
	id: string;
	orgId?: string;
	title?: string;
	disposition?: string;
	workKind?: string;
	workClass?: string;
	objectiveId?: string;
	projectId?: string;
	createdAt?: string;
}) {
	sql(
		`INSERT INTO work_items (id,org_id,title,disposition,work_kind,risk_level,required_capabilities,required_authorities,priority_level,work_class,objective_id,project_id,provenance,metadata,created_at,version,admission_spec_revision) VALUES (?,?,?,?,?,'medium','[]','[]','normal',?,?,?,'{}','{}',?,1,'test')`,
	).run(
		row.id,
		row.orgId ?? ORG_ID,
		row.title ?? "Seed",
		row.disposition ?? "proposed",
		row.workKind ?? "other",
		row.workClass ?? null,
		row.objectiveId ?? null,
		row.projectId ?? null,
		row.createdAt ?? AT,
	);
}

beforeEach(() => {
	sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status) VALUES ('m1','${ORG_ID}','owner-1','owner-1','owner@test','owner','active');
		INSERT INTO tedis(id,organization_id,name,slug,status,mcp_capability_profile) VALUES ('tedi-nova','${ORG_ID}','Nova','nova','active','standard');
		INSERT INTO tedi_objectives(id,org_id,tedi_id,title,created_at,accountable_owner_type,accountable_owner_id) VALUES ('${OBJECTIVE_ID}','${ORG_ID}','tedi-nova','Objective','${AT}','tedi','tedi-nova')`);
});

const pauseObjective = () =>
	sqlite.exec("UPDATE tedi_objectives SET status='paused'");

/** Lets a case seed Attempts directly instead of replaying each admission. */
function allowDirectAttemptSeeds() {
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
}

function seedProject({
	id = PROJECT_ID,
	org = ORG_ID,
	objective = null,
	lead = null,
	key = "PLAN",
}: {
	id?: string;
	org?: string;
	objective?: string | null;
	lead?: string | null;
	key?: string;
} = {}) {
	sql(
		"INSERT INTO projects(id,org_id,key,name,objective_id,lead_tedi_id,created_at) VALUES (?,?,?,'Project',?,?,?)",
	).run(id, org, key, objective, lead, AT);
}

/** What acceptance needs besides a done-when: a project and a named owner. */
function fileable() {
	seedProject({ objective: OBJECTIVE_ID });
	return {
		projectId: PROJECT_ID,
		accountableOwnerType: "user" as const,
		accountableOwnerId: "owner-1",
	};
}

const ACCEPTANCE = { version: 1, doneLooksLike: "Report saved" };

describe("Work Item router canonical specification reads and writes", () => {
	it.each(["resource pool", "budget envelope"])(
		"maps concurrent %s create and update races to wire conflicts",
		async (kind) => {
			const owner = client("owner");
			const put = (value: number, expectedVersion?: number) =>
				kind === "resource pool"
					? owner.putResourcePool({
							resourceKey: "browser:chrome",
							allocationMode: "capacity",
							capacity: value,
							expectedVersion,
						})
					: owner.putBudgetEnvelope({
							scopeType: "organization",
							scopeId: ORG_ID,
							limitMicros: value,
							reservationMicros: 1,
							expectedVersion,
						});
			for (const version of [undefined, 1]) {
				const results = await Promise.allSettled([
					put(2, version),
					put(3, version),
				]);
				expect(
					results.filter(({ status }) => status === "fulfilled"),
				).toHaveLength(1);
				expect(
					results.find(({ status }) => status === "rejected"),
				).toMatchObject({
					reason: { code: "CONFLICT" },
				});
			}
		},
	);

	it("refuses to re-enable a disabled resource pool through put", async () => {
		sql(
			"INSERT INTO work_resource_pools (id,org_id,resource_key,allocation_mode,capacity,enabled,created_at) VALUES (?,?,'disabled','exclusive',1,0,?)",
		).run(ITEM, ORG_ID, AT);
		await expect(
			client("owner").putResourcePool({
				resourceKey: "disabled",
				allocationMode: "exclusive",
				capacity: 1,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			sql(
				"SELECT enabled FROM work_resource_pools WHERE resource_key='disabled'",
			).get(),
		).toMatchObject({ enabled: 0 });
	});

	it("requires bounded purpose and rejects an inactive objective", async () => {
		seedProject({ objective: OBJECTIVE_ID });
		const c = client();
		await expect(c.create({ title: "Unlinked work" })).rejects.toThrow(
			/PURPOSE_REQUIRED/,
		);
		await expect(
			c.create({ title: "Project-scoped work", projectId: PROJECT_ID }),
		).resolves.toMatchObject({
			projectId: PROJECT_ID,
			objectiveId: OBJECTIVE_ID,
			workClass: "objective",
		});
		pauseObjective();
		await expect(
			c.create({ ...PURPOSE, title: "Objective work" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("returns the same create error for missing and foreign Work context IDs", async () => {
		const c = client();
		const projectInput = { title: "Project work", projectId: PROJECT_ID };
		const projectError = { code: "NOT_FOUND", message: "Project not found" };
		await expect(c.create(projectInput)).rejects.toMatchObject(projectError);
		seedProject({ org: OTHER_ORG_ID });
		await expect(c.create(projectInput)).rejects.toMatchObject(projectError);

		const objectiveInput = { title: "Objective work", objectiveId: ITEM };
		const objectiveError = {
			code: "NOT_FOUND",
			message: "Objective not found",
		};
		await expect(c.create(objectiveInput)).rejects.toMatchObject(
			objectiveError,
		);
		sql("UPDATE tedi_objectives SET id=?, org_id=? WHERE id=?").run(
			ITEM,
			OTHER_ORG_ID,
			OBJECTIVE_ID,
		);
		await expect(c.create(objectiveInput)).rejects.toMatchObject(
			objectiveError,
		);
	});

	it("maps a refused child delegation on create to a client error, not a 500", async () => {
		seed({ id: ITEM, disposition: "accepted" });
		// The running Attempt lacks an admission.
		allowDirectAttemptSeeds();
		sqlite.exec(`UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner-1',
			acceptance_contract='${JSON.stringify(ACCEPTANCE)}', accepted_at='${AT}' WHERE id='${ITEM}';
			INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata)
			VALUES ('attempt-1','${ITEM}','${ORG_ID}','tedi','tedi-nova','running',1,'${AT}','${AT}','2099-01-01T00:00:00.000Z','{}')`);
		const child = { ...PURPOSE, title: "Child", parentWorkItemId: ITEM };
		await expect(client("tedi").create(child)).rejects.toMatchObject({
			code: "UNPROCESSABLE_CONTENT",
		});
	});

	it.each(["external_agent", "browser_agent"])(
		"does not treat a %s seat as a human Work owner",
		async (kind) => {
			sql("UPDATE organization_members SET kind=? WHERE id='m1'").run(kind);
			await expect(
				verifiedActiveWorkActor(context("owner"), ORG_ID),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);

	it("returns strict MCP Work schemas and reports intervening changes on a stale update", async () => {
		const c = client();
		const owner = client("owner");
		const created = await c.create({ ...PURPOSE, title: "Draft" });
		const updated = await owner.updateSpecification({
			id: created.id,
			title: "Reviewed",
		});
		const { workItem } = await c.getById({ id: created.id });
		expect(workItem).toMatchObject({
			title: "Reviewed",
			disposition: "proposed",
		});
		for (const item of [created, updated, workItem])
			WorkItemSchema.strict().parse(item);
		WorkItemListRowSchema.strict().parse((await c.list({})).data[0]);
		await expect(
			owner.updateSpecification({
				id: created.id,
				expectedWorkItemVersion: created.version,
				description: "Stale description",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: {
				expectedWorkItemVersion: created.version,
				currentWorkItemVersion: updated.version,
				changes: [
					{
						workItemVersion: updated.version,
						eventType: "work.specification_updated",
						changedFields: ["title"],
					},
				],
			},
		});
	});
	it("resolves Work prefixes within the caller organization and returns ambiguity candidates", async () => {
		const first = "abcdef01-0000-4000-8000-000000000001";
		const second = "abcdef01-0000-4000-8000-000000000002";
		seed({ id: first, orgId: ORG_ID });
		seed({ id: second, orgId: OTHER_ORG_ID });
		await expect(client().getById({ id: second })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect((await client().getById({ id: "ABCDEF01" })).workItem.id).toBe(
			first,
		);
		expect((await client().listAttempts({ id: "abcdef01" })).data).toEqual([]);
		expect((await client().listComments({ id: "abcdef01" })).comments).toEqual(
			[],
		);
		for (const procedure of [
			"getById",
			"listAttempts",
			"listComments",
		] as const)
			await expect(client()[procedure]({ id: "ffffffff" })).rejects.toThrow(
				"No Work Item",
			);
		sql("UPDATE work_items SET org_id = ? WHERE id = ?").run(ORG_ID, second);
		for (const procedure of [
			"getById",
			"listAttempts",
			"listComments",
		] as const)
			await expect(client()[procedure]({ id: "abcdef01" })).rejects.toThrow(
				new RegExp(
					`Ambiguous Work prefix.*(?:${first}.*${second}|${second}.*${first})`,
				),
			);
	});
	it("logs the union branch and field when getById rejects a malformed id", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const workClient = createRouterClient(
				{ workItems: workItemsContractRouter },
				{ context: context(), interceptors: [logProcedureCall] },
			);
			await expect(
				workClient.workItems.getById({ id: "not-an-id" }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(warn.mock.calls[0]?.[1]).toMatchObject({
				validationIssues: [
					{ path: "[0].id[0]", code: "invalid_format" },
					{ path: "[0].id[1]", code: "invalid_format" },
					{ path: "[1].id", code: "invalid_value" },
					{ path: "[1].nativeStewardCloseout", code: "invalid_type" },
				],
			});
			expect(JSON.stringify(warn.mock.calls)).not.toContain("not-an-id");
		} finally {
			warn.mockRestore();
		}
	});

	it("gives an Attempt ID hint only for the caller's organization", async () => {
		const ownAttempt = "a1000000-0000-4000-8000-000000000001";
		const foreignAttempt = "a1000000-0000-4000-8000-000000000002";
		const unknown = "a1000000-0000-4000-8000-000000000003";
		seed({ id: ITEM });
		seed({ id: PARENT, orgId: OTHER_ORG_ID });
		allowDirectAttemptSeeds();
		const insertAttempt = sql(
			"INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,attempt_number,started_at,heartbeat_at) VALUES (?,?,?,'tedi','tedi-nova',1,?,?)",
		);
		insertAttempt.run(ownAttempt, ITEM, ORG_ID, AT, AT);
		insertAttempt.run(foreignAttempt, PARENT, OTHER_ORG_ID, AT, AT);

		const handler = new RPCHandler(workItemsContractRouter);
		const ctx = context();
		const cases = [
			[
				ownAttempt,
				`That id is an Attempt of Work Item ${ITEM}; pass the Work Item id`,
			],
			[foreignAttempt, "Work Item not found"],
			[unknown, "Work Item not found"],
		];
		for (const procedure of ["getById", "listAttempts"]) {
			for (const [id, message] of cases) {
				const result = await handler.handle(
					new Request(`https://api.test/rpc/${procedure}`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ json: { id } }),
					}),
					{ prefix: "/rpc", context: ctx },
				);
				expect(result.response?.status).toBe(404);
				expect(await result.response?.json()).toMatchObject({
					json: { code: "NOT_FOUND", message },
				});
			}
		}
	});

	it("files unassigned proposals in the same organization Inbox on acceptance", async () => {
		sql(
			"INSERT INTO projects(id,org_id,key,name,created_at) VALUES (?,?,'INBOX','Inbox',?)",
		).run(PROJECT_ID, OTHER_ORG_ID, "2026-08-20T00:00:00.000Z");
		const unassigned = await client().create({ ...PURPOSE, title: "Unfiled" });
		const assigned = await client().create({
			...PURPOSE,
			title: "Unfiled with owner",
			accountableOwnerType: "tedi",
			accountableOwnerId: "tedi-nova",
		});
		const owner = client("owner");
		const [accepted, acceptedWithOwner] = await Promise.all(
			[unassigned, assigned].map(({ id }) =>
				owner.accept({ id, acceptanceContract: ACCEPTANCE }),
			),
		);
		expect(accepted).toMatchObject({
			disposition: "accepted",
			objectiveId: OBJECTIVE_ID,
			accountableOwnerType: "user",
			accountableOwnerId: "owner-1",
		});
		expect(acceptedWithOwner).toMatchObject({
			disposition: "accepted",
			projectId: accepted.projectId,
			accountableOwnerType: "tedi",
			accountableOwnerId: "tedi-nova",
		});
		expect(
			sql("SELECT id, name FROM projects WHERE org_id=?").all(ORG_ID),
		).toEqual([{ id: accepted.projectId, name: "Inbox" }]);
	});
	// Org keys are not accountable principals. Scoped tedi and external-agent
	// acceptance is covered separately by work-acceptance-scope.test.ts.
	it("lets an owner decline a proposal but not an organization key accept or decline it", async () => {
		const waiting = "00000000-0000-4000-8000-000000000004";
		seed({ id: ITEM });
		seed({ id: waiting, objectiveId: OBJECTIVE_ID, workClass: "objective" });
		const c = client();
		await expect(
			c.accept({ id: waiting, acceptanceContract: ACCEPTANCE }),
		).rejects.toThrow(/active user, tedi, or external-agent credential/);
		await expect(
			client("owner").decline({ id: ITEM, reason: "Not this year" }),
		).resolves.toMatchObject({ disposition: "cancelled" });
		await expect(c.decline({ id: waiting, reason: "No" })).rejects.toThrow();
		const queue = await c.listTriage();
		expect(queue.data.map((item) => item.id)).toEqual([waiting]);
	});

	it("shows triage to a member without exposing private review proposals", async () => {
		const reviewProjectId = "55555555-5555-4555-8555-555555555555";
		const privateProposal = "00000000-0000-4000-8000-000000000004";
		const privateSnoozed = "00000000-0000-4000-8000-000000000005";
		seedProject();
		seedProject({ id: reviewProjectId, key: "REVIEW" });
		seed({ id: ITEM });
		seed({ id: PARENT, projectId: PROJECT_ID });
		seed({ id: privateProposal, projectId: reviewProjectId });
		seed({ id: privateSnoozed, projectId: reviewProjectId });
		sql("UPDATE work_items SET metadata=? WHERE id=?").run(
			JSON.stringify({ triageSnoozedUntil: inDays(1) }),
			privateSnoozed,
		);

		const member = context("owner");
		member.user = { sub: "member-1" };
		member.userId = "member-1";
		member.userRole = "member";
		member.userMembershipKind = "human";
		member.env.AGENT_REVIEW_PROJECT_ID = reviewProjectId;
		const queues = [
			{ projectId: null, count: 1 },
			{ projectId: PROJECT_ID, count: 1 },
		];
		for (const [projectId, id] of [
			[undefined, ITEM],
			[PROJECT_ID, PARENT],
		] as const) {
			const result = await clientFor(member).listTriage({ projectId });
			expect(result.data.map((item) => item.id)).toEqual([id]);
			expect(result.pagination.total).toBe(1);
			expect(result.queues).toHaveLength(queues.length);
			expect(result.queues).toEqual(expect.arrayContaining(queues));
			expect(result.snoozed).toBe(0);
		}

		const owner = context("owner");
		owner.env.AGENT_REVIEW_PROJECT_ID = reviewProjectId;
		const result = await clientFor(owner).listTriage({
			projectId: reviewProjectId,
		});
		expect(result.data.map((item) => item.id)).toEqual([privateProposal]);
		expect(result.queues).toContainEqual({
			projectId: reviewProjectId,
			count: 1,
		});
		expect(result.snoozed).toBe(1);
	});
});

describe("tedi Work stewardship", () => {
	async function ownedItem(
		role: "accountableOwner" | "steward" = "accountableOwner",
	) {
		const item = await client().create({ ...fileable(), title: "Nova" });
		return client("owner").updateSpecification({
			id: item.id,
			[`${role}Type`]: "tedi",
			[`${role}Id`]: "tedi-nova",
		});
	}
	it.each(["accountableOwner", "steward"] as const)(
		"lets the tedi %s cancel its own proposal",
		async (role) => {
			const item = await ownedItem(role);
			expect(item.disposition).toBe("proposed");
			await expect(
				client("tedi").cancel({ id: item.id }),
			).resolves.toMatchObject({ disposition: "cancelled" });
			expect(
				sql(
					"SELECT actor_type, actor_id FROM work_events WHERE work_item_id=? AND event_type='work.cancelled'",
				).get(item.id),
			).toMatchObject({ actor_type: "tedi", actor_id: "tedi-nova" });
		},
	);
	it("lets a verified steward accept routine stewardship Work without a separate acceptance scope", async () => {
		const item = await ownedItem("steward");
		await client("owner").updateSpecification({
			id: item.id,
			workKind: "stewardship",
		});
		await expect(
			client("tedi").accept({ id: item.id, acceptanceContract: ACCEPTANCE }),
		).resolves.toMatchObject({
			disposition: "accepted",
			executorId: "any-local",
			dispatchState: "ready",
		});
	});
	it.each(["accountableOwner", "steward"] as const)(
		"lets the tedi %s edit descriptive specs and complete under its own identity",
		async (role) => {
			const item = await ownedItem(role);
			await client("owner").accept({
				id: item.id,
				acceptanceContract: ACCEPTANCE,
			});
			await expect(
				client("tedi").updateSpecification({
					id: item.id,
					description: "Verified report",
					priority: "high",
				}),
			).resolves.toMatchObject({ description: "Verified report" });
			await expect(
				client("tedi").complete({ id: item.id }),
			).resolves.toMatchObject({ disposition: "completed" });
			const event = sql(
				"SELECT actor_type, actor_id FROM work_events WHERE work_item_id=? AND event_type='work.completed'",
			).get(item.id);
			expect(event).toMatchObject({
				actor_type: "tedi",
				actor_id: "tedi-nova",
			});
		},
	);
	it("refuses unrelated tedis and owner-held spec changes", async () => {
		const unrelated = await client().create({ ...PURPOSE, title: "Other" });
		await expect(
			client("tedi").updateSpecification({ id: unrelated.id, title: "Taken" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const item = await ownedItem();
		for (const change of [
			{ riskLevel: "low" as const },
			{ requiredAuthorities: [] },
			{ requiredCapabilities: [] },
			{ stewardId: "tedi-nova" },
			{ workClass: "maintenance" as const },
			{ workClass: "objective" as const },
		]) {
			await expect(
				client("tedi").updateSpecification({ id: item.id, ...change }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
	});
	function staleItem(org = ORG_ID, lead = "tedi-nova") {
		seedProject({ org, lead });
		seed({ id: ITEM, projectId: PROJECT_ID, disposition: "accepted" });
		return ITEM;
	}
	it("lets a project lead cancel stale work with an attributed reason", async () => {
		const id = staleItem();
		await expect(
			client("tedi").cancel({ id, reason: "Superseded by the Nova report" }),
		).resolves.toMatchObject({ disposition: "cancelled" });
		const event = sql(
			"SELECT actor_type,actor_id,payload FROM work_events WHERE work_item_id=?",
		).get(id);
		expect(event).toMatchObject({ actor_type: "tedi", actor_id: "tedi-nova" });
		expect(String(event?.payload)).toContain("Superseded by the Nova report");
	});
	it.each([
		"reason",
		"fresh",
		"other lead",
		"other organization",
		"no project",
		"live attempt",
	])("rejects cancellation with %s boundary", async (boundary) => {
		const id = staleItem(
			boundary === "other organization" ? OTHER_ORG_ID : ORG_ID,
			boundary === "other lead" ? "tedi-orbit" : "tedi-nova",
		);
		if (boundary === "fresh") setItem("updated_at", new Date().toISOString());
		if (boundary === "no project")
			sql(
				"UPDATE work_items SET project_id=NULL,version=version+1,admission_spec_revision='unscoped' WHERE id=?",
			).run(id);
		if (boundary === "live attempt") {
			allowDirectAttemptSeeds();
			sql(
				"INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at) VALUES ('busy',?,?,'tedi','tedi-orbit','running',1,?,?)",
			).run(ORG_ID, id, new Date().toISOString(), new Date().toISOString());
		}
		await expect(
			client("tedi").cancel({
				id,
				reason: boundary === "reason" ? "   " : "Superseded by Nova",
			}),
		).rejects.toThrow();
		expect((await client().getById({ id })).workItem.disposition).toBe(
			"accepted",
		);
	});
	it("links operational Work to its project objective once and clears expiry", async () => {
		seedProject({ objective: OBJECTIVE_ID });
		seed({
			id: ITEM,
			disposition: "accepted",
			workClass: "maintenance",
			projectId: PROJECT_ID,
		});
		setItem("purpose_exception_expires_at", AT);
		const owner = client("owner");
		const repair = {
			id: ITEM,
			workClass: "objective",
			expectedWorkItemVersion: 1,
		} as const;
		await owner.updateSpecification(repair);
		expect((await owner.getById({ id: ITEM })).workItem).toMatchObject({
			workClass: "objective",
			objectiveId: OBJECTIVE_ID,
			purposeExceptionExpiresAt: null,
			disposition: "accepted",
			version: 2,
		});
		await expect(owner.updateSpecification(repair)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(
			sql(
				"SELECT count(*) AS n FROM work_events WHERE work_item_id=? AND event_type='work.specification_updated'",
			).get(ITEM)?.n,
		).toBe(1);
	});

	const setItem = (column: string, value: string) =>
		sql(`UPDATE work_items SET ${column}=? WHERE id=?`).run(value, ITEM);
	const expiresInAWeek = () =>
		setItem("purpose_exception_expires_at", inDays(7));
	it.each<{
		label: string;
		project?: "objective" | "bare";
		arrange?: () => void;
		change: {
			workClass?: "objective" | "incident";
			purposeExceptionExpiresAt?: string;
		};
		message?: string;
	}>([
		{
			label: "an objective it already serves",
			project: "objective",
			arrange: () => setItem("objective_id", "other-objective"),
			change: { workClass: "objective" },
			message: "cannot replace an objective",
		},
		{
			label: "a paused objective",
			project: "objective",
			arrange: pauseObjective,
			change: { workClass: "objective" },
		},
		{ label: "no project", change: { workClass: "objective" } },
		{
			label: "a project without an objective",
			project: "bare",
			change: { workClass: "objective" },
		},
		{
			label: "a parent of another purpose",
			project: "objective",
			arrange: () => {
				seed({ id: PARENT, workClass: "maintenance" });
				setItem("parent_work_item_id", PARENT);
			},
			change: { workClass: "objective" },
			message: "PURPOSE_CONFLICT",
		},
		{
			label: "an expiry while linking an objective",
			project: "objective",
			arrange: () => setItem("purpose_exception_expires_at", AT),
			change: { workClass: "objective", purposeExceptionExpiresAt: inDays(1) },
		},
		{
			label: "another operational class",
			arrange: expiresInAWeek,
			change: { workClass: "incident" },
		},
		{
			label: "a shorter exception",
			arrange: expiresInAWeek,
			change: { purposeExceptionExpiresAt: inDays(1) },
		},
		{
			label: "an exception beyond 30 days",
			arrange: expiresInAWeek,
			change: { purposeExceptionExpiresAt: inDays(31) },
		},
	])(
		"rejects purpose repair with $label and leaves the item unchanged",
		async ({ project, arrange, change, message }) => {
			if (project)
				seedProject({ objective: project === "bare" ? null : OBJECTIVE_ID });
			seed({
				id: ITEM,
				workClass: "maintenance",
				projectId: project && PROJECT_ID,
			});
			arrange?.();
			await expect(
				client("owner").updateSpecification({ id: ITEM, ...change }),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
				...(message && { message: expect.stringContaining(message) }),
			});
			expect((await client().getById({ id: ITEM })).workItem).toMatchObject({
				workClass: "maintenance",
				version: 1,
			});
		},
	);

	it("repairs an undeclared purpose without changing acceptance", async () => {
		seed({ id: ITEM, disposition: "accepted" });
		const expiry = inDays(7);
		const result = await client("owner").updateSpecification({
			id: ITEM,
			workClass: "maintenance",
			purposeExceptionExpiresAt: expiry,
		});
		expect(result).toMatchObject({
			workClass: "maintenance",
			purposeExceptionExpiresAt: expiry,
			disposition: "accepted",
			acceptanceContract: null,
		});
	});
});

describe("Work Item router collaboration ledgers", () => {
	function confirmations(id: string): { id: string; [key: string]: unknown }[] {
		return sql(
			"SELECT payload FROM work_events WHERE org_id=? AND work_item_id=? AND event_type='work.observation_recorded' ORDER BY sequence",
		)
			.all(ORG_ID, id)
			.map((row) => JSON.parse(row.payload as string).record);
	}
	async function observe(
		c: ReturnType<typeof client>,
		input: {
			id: string;
			body: string;
			evidenceRef: string;
			stance?: "corroborates" | "contradicts";
		},
	) {
		const comment = await c.addComment({
			id: input.id,
			body: input.body,
			observation: {
				evidenceRef: input.evidenceRef,
				stance: input.stance ?? "corroborates",
			},
		});
		return confirmations(input.id).findLast(
			(row) => row.id === comment.metadata?.observationId,
		)!;
	}

	it("wakes picked and typed tedis without matching picked text by name", async () => {
		const id = "5e313537-f308-4839-8699-6cf78d255619";
		seed({ id });
		sqlite.exec(`UPDATE tedis SET name='Harbor Ops', scope='organization' WHERE id='tedi-nova';
			INSERT INTO tedis(id,organization_id,name,slug,status,scope,owner_user_id,retired_at) VALUES
			('scout','${ORG_ID}','Scout','scout','active','organization',NULL,NULL),
			('quinn','${ORG_ID}','Quinn','quinn','active','organization',NULL,NULL),
			('private','${ORG_ID}','Harbor Private','private','active','personal','other-person',NULL),
			('paused','${ORG_ID}','Harbor Paused','paused','paused','organization',NULL,NULL),
			('retired','${ORG_ID}','Harbor Retired','retired','active','organization',NULL,'2026-10-17T10:00:00.000Z'),
			('foreign','${OTHER_ORG_ID}','Harbor Foreign','foreign','active','organization',NULL,NULL)`);
		const owner = context("owner");
		const wakes: Promise<unknown>[] = [];
		owner.waitUntil = (wake) => {
			wakes.push(wake);
		};
		const fetch = vi.fn(async (_request: Request) =>
			Response.json({ accepted: true, run_id: "wake-run" }, { status: 202 }),
		);
		owner.env.TEDI_SERVICE = {
			fetch,
		} as unknown as typeof owner.env.TEDI_SERVICE;
		const author = clientFor(owner);
		const comment = await author.addComment({
			id,
			body: "@Harbor Ops, can you review?",
			pickedMentions: [{ start: 0, end: 11, tediId: "tedi-nova" }],
		});
		expect(comment.metadata?.mentionedTediIds).toEqual(["tedi-nova"]);
		const other = await author.addComment({
			id,
			body: "@Harbor Foreign @Harbor Paused @Harbor Retired",
			pickedMentions: [
				{ start: 0, end: 15, tediId: "foreign" },
				{ start: 16, end: 30, tediId: "paused" },
				{ start: 31, end: 46, tediId: "retired" },
			],
		});
		expect(other.metadata?.mentionedTediIds).toBeUndefined();
		const mixed = await author.addComment({
			id,
			body: "@Harbor Ops @Quinn @Scout @Scout @Harbor Paused",
			pickedMentions: [
				{ start: 0, end: 11, tediId: "tedi-nova" },
				{ start: 12, end: 18 },
				{ start: 33, end: 47, tediId: "paused" },
			],
		});
		expect(mixed.metadata?.mentionedTediIds).toEqual(["tedi-nova", "scout"]);
		await Promise.all(wakes);
		const requests = await Promise.all(
			fetch.mock.calls.map(([request]) => request.json()),
		);
		expect(requests).toHaveLength(3);
		expect(requests).toEqual(
			expect.arrayContaining(
				[
					[comment.id, "tedi-nova"],
					[mixed.id, "tedi-nova"],
					[mixed.id, "scout"],
				].map(([commentId, tediId]) =>
					expect.objectContaining({
						client_request_id: `work-comment-mention:${commentId}:${tediId}`,
						metadata: expect.objectContaining({ workItemId: id, commentId }),
					}),
				),
			),
		);
	});

	it("keeps lifecycle events server-authored and comment identity credential-derived", async () => {
		const created = await client().create({ ...PURPOSE, title: "Boundary" });
		await client().addComment({
			id: created.id,
			body: "Caller cannot forge a lifecycle event",
			metadata: { eventType: "work.completed", actorId: "owner-1" },
		});
		const rows = sql(
			"SELECT event_type, actor_type, actor_id FROM work_events WHERE work_item_id=?",
		).all(created.id);
		expect(rows).toEqual([
			{ event_type: "comment", actor_type: "system", actor_id: "apikey:key-1" },
		]);
	});
	it("rejects a bound external-agent API key without immutable gateway session identity", async () => {
		seed({ id: ITEM });
		sqlite.exec(`INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id,metadata,created_at,updated_at)
			VALUES ('66666666-6666-4666-8666-666666666666','${ORG_ID}','codex','Codex','active','api_key','key-1','user','owner-1','{}','${AT}','${AT}')`);
		await expect(
			observe(client(), {
				id: ITEM,
				evidenceRef: "artifact://self-claim",
				body: "Attempted direct corroboration",
			}),
		).rejects.toThrow(/active immutable MCP session/);
		expect(confirmations(ITEM)).toEqual([]);
	});
	it("treats an owner and their owner-host agent as one party for corroboration", async () => {
		const ownerHost = "77777777-7777-4777-8777-777777777777";
		const codex = "88888888-8888-4888-8888-888888888888";
		sqlite.exec(`INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id,metadata,created_at,updated_at) VALUES
			('${ownerHost}','${ORG_ID}','owner-host-0123456789ab','Plugin hosts of owner','active','owner_user','owner-1','user','owner-1','{}','${AT}','${AT}'),
			('${codex}','${ORG_ID}','codex','Codex','active','api_key','key-other','user','owner-1','{}','${AT}','${AT}')`);
		allowDirectAttemptSeeds();
		// A finished Attempt records its outcome and finish time.
		const attempt = sql(
			`INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,runtime_state,outcome,finished_at,attempt_number,started_at,heartbeat_at) VALUES (lower(hex(randomblob(16))),?1,'${ORG_ID}','external_agent',?2,'99999999-9999-4999-8999-999999999999',?3,CASE ?3 WHEN 'finished' THEN 'succeeded' END,CASE ?3 WHEN 'finished' THEN '2026-08-20T00:30:00.000Z' END,1,'${AT}','${AT}')`,
		);
		for (const runtimeState of ["running", "finished"]) {
			const created = await client().create({
				...PURPOSE,
				title: `Owner-host ${runtimeState}`,
			});
			attempt.run(created.id, ownerHost, runtimeState);
			const own = (stance: "corroborates" | "contradicts") =>
				observe(client("owner"), {
					id: created.id,
					evidenceRef: "artifact://self",
					body: `My own agent ${stance}`,
					stance,
				});
			await expect(own("corroborates")).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await expect(own("contradicts")).resolves.toMatchObject({
				principalType: "user",
			});
		}
		const independent = await client().create({ ...PURPOSE, title: "Other" });
		attempt.run(independent.id, codex, "running");
		await expect(
			observe(client("owner"), {
				id: independent.id,
				evidenceRef: "artifact://independent",
				body: "Reproduced independently",
			}),
		).resolves.toMatchObject({ principalType: "user", principalId: "owner-1" });
	});
	it("bounds both Work reads and pages tied comment timestamps without skipping rows", async () => {
		const description = "- [ ] Verify the result";
		const c = client("owner");
		const { id } = await c.create({
			...PURPOSE,
			title: "Long thread",
			description,
		});
		const insert = (commentId: string, metadata = {}, at = AT) =>
			sql(
				`INSERT INTO work_item_comments (id, work_item_id, org_id, author_type, author_id, body, metadata, created_at) VALUES (?, '${id}', '${ORG_ID}', 'user', 'owner-1', 'Note', ?, ?)`,
			).run(commentId, JSON.stringify(metadata), at);
		const ids = Array.from(
			{ length: WORK_ITEM_COMMENT_PAGE_SIZE + 2 },
			(_, index) => `comment-${String(index).padStart(3, "0")}`,
		);
		const key = `0:${description}`;
		for (const [index, commentId] of ids.entries())
			insert(
				commentId,
				index < 2 ? { workChecklist: { key, checked: index === 1 } } : {},
			);
		const detail = await c.getById({ id });
		const newestIds = ids.slice(2);
		expect(detail.comments.map((comment) => comment.id)).toEqual(newestIds);
		expect(detail).toMatchObject({
			commentCount: ids.length,
			commentsNextCursor: { at: AT, id: ids[2] },
			checklistStates: [{ key, checked: true }],
			ownCommentIds: newestIds,
		});
		const commentsView = await c.getById({ id, view: "comments" });
		expect(commentsView).toMatchObject({
			comments: detail.comments,
			commentCount: detail.commentCount,
			commentsNextCursor: detail.commentsNextCursor,
		});
		expect(await c.getById({ id, view: "item" })).toMatchObject({
			comments: [],
			commentCount: null,
			commentsNextCursor: null,
		});

		insert("later-comment", {}, inDays(1));
		const older = await c.listComments({
			id,
			cursor: detail.commentsNextCursor!,
		});
		expect(older.comments.map((comment) => comment.id)).toEqual(
			ids.slice(0, 2),
		);
		expect(older.ownCommentIds).toEqual(ids.slice(0, 2));
		expect(older.commentsNextCursor).toBeNull();

		const first = await c.listComments({ id, order: "oldest", limit: 10 });
		expect(first.comments.map((comment) => comment.id)).toEqual(
			ids.slice(0, 10),
		);
		expect(first.commentCount).toBe(ids.length + 1);
		expect(first.commentsNextCursor).toEqual({ at: AT, id: ids[9] });
		const next = await c.listComments({
			id,
			order: "oldest",
			cursor: first.commentsNextCursor!,
		});
		expect(next.comments.map((comment) => comment.id)).toEqual([
			...ids.slice(10),
			"later-comment",
		]);
		expect(next.commentsNextCursor).toBeNull();

		seed({ id: ITEM, orgId: OTHER_ORG_ID });
		await expect(c.listComments({ id: ITEM })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("keeps one comment per idempotency key when writers race", async () => {
		const created = await client().create({ ...PURPOSE, title: "Held" });
		const note = {
			id: created.id,
			body: "Routing hold",
			idempotencyKey: "routing-hold:1",
		};
		const c = client();
		const [first, second] = await Promise.all([
			c.addComment(note),
			c.addComment({ ...note, body: "A racing copy" }),
		]);
		expect(second.id).toBe(first.id);
		expect(
			(await c.getById({ id: created.id })).comments.map(({ id }) => id),
		).toEqual([first.id]);
		// A losing racer must not leave evidence behind, so keys take no observation.
		await expect(
			client().addComment({
				...note,
				idempotencyKey: "routing-hold:2",
				observation: { evidenceRef: "output://proof", stance: "corroborates" },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(
			sql("SELECT count(*) AS n FROM work_events WHERE work_item_id = ?").get(
				created.id,
			),
		).toEqual({ n: 1 });
	});
	it("uses the canonical user identity to filter personal activity", async () => {
		seed({ id: "personal-work", title: "Personal finding" });
		sqlite.exec(`UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner-1' WHERE id='personal-work';
			INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at)
			VALUES ('personal-event','${ORG_ID}','personal-work','personal_agent.finding_received','system','personal-agent:test','{}','2026-08-20T00:01:00.000Z')`);
		const ownerContext = context("owner");
		ownerContext.user = { sub: "descope-owner-1" };
		await expect(
			clientFor(ownerContext).listActivity({}),
		).resolves.toMatchObject({
			events: [{ id: "personal-event", workItemId: "personal-work" }],
		});
	});
	it("polls activity forward only within the requested project and organization", async () => {
		const foreign = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const otherProject = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		seed({ id: ITEM, projectId: PROJECT_ID, disposition: "accepted" });
		seed({ id: foreign, orgId: OTHER_ORG_ID, projectId: PROJECT_ID });
		seed({ id: otherProject });
		sqlite.exec(`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at,project_id) VALUES
			('checkpoint','${ORG_ID}','${ITEM}','comment','external_agent','agent','{}','${AT}','${PROJECT_ID}'),
			('foreign','${OTHER_ORG_ID}','${foreign}','comment','external_agent','agent','{}','${AT}','${PROJECT_ID}'),
			('other-project','${ORG_ID}','${otherProject}','comment','external_agent','agent','{}','${AT}',NULL),
			('next','${ORG_ID}','${ITEM}','comment','external_agent','agent','{}','${AT}','${PROJECT_ID}')`);
		await expect(
			client().listActivity({ afterSequence: 1, projectId: PROJECT_ID }),
		).resolves.toMatchObject({
			events: [
				{ id: "next", workItemId: ITEM, workItemDisposition: "accepted" },
			],
			nextSequence: 4,
			nextCursor: null,
		});
	});
	it("leaves the private review project out of a non-admin tedi's activity feed", async () => {
		const REVIEW = "55555555-5555-4555-8555-555555555555";
		const reviewItem = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		sqlite.exec(
			`INSERT INTO projects (id,org_id,key,name,created_at) VALUES ('${REVIEW}','${ORG_ID}','REVIEWS','Private reviews','${AT}')`,
		);
		seed({ id: ITEM, projectId: PROJECT_ID });
		seed({ id: reviewItem, projectId: REVIEW });
		sqlite.exec(`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at,project_id) VALUES
			('public-event','${ORG_ID}','${ITEM}','comment','external_agent','agent','{}','${AT}','${PROJECT_ID}'),
			('review-event','${ORG_ID}','${reviewItem}','comment','external_agent','agent','{}','2026-08-20T00:01:00.000Z','${REVIEW}'),
			('unscoped-event','${ORG_ID}','${ITEM}','comment','external_agent','agent','{}','${AT}',NULL)`);
		const ids = (events: { id: string }[]) => events.map((e) => e.id).sort();

		const tedi = context("tedi");
		tedi.authType = "tedi";
		tedi.env = { ...tedi.env, AGENT_REVIEW_PROJECT_ID: REVIEW };
		expect(ids((await clientFor(tedi).listActivity({})).events)).toEqual([
			"public-event",
			"unscoped-event",
		]);

		const owner = context("owner");
		owner.userMembershipKind = "human";
		owner.env = { ...owner.env, AGENT_REVIEW_PROJECT_ID: REVIEW };
		expect(ids((await clientFor(owner).listActivity({})).events)).toContain(
			"review-event",
		);
	});
	it("assigns the executor an owner delegates to in a comment, but not one an organization key requests", async () => {
		const created = await client().create({ ...fileable(), title: "Guide" });
		await client("owner").addComment({
			id: created.id,
			body: "Delegated to the Mac Lead",
			requestDelegation: true,
		});
		await client("owner").accept({
			id: created.id,
			acceptanceContract: ACCEPTANCE,
		});
		const current = await client().getById({ id: created.id });
		expect(current.workItem).toMatchObject({
			executorType: "external_agent",
			executorId: "codex",
			dispatchState: "ready",
		});
		seed({ id: ITEM, objectiveId: OBJECTIVE_ID });
		const delegate = { id: ITEM, body: "Delegated to Codex" };
		await expect(
			client().addComment({ ...delegate, requestDelegation: true }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect((await client().getById({ id: ITEM })).comments).toHaveLength(0);
	});
	it("adds one typed dependency edge on repeated writes and reads it from the source", async () => {
		const to = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		seed({ id: ITEM });
		seed({ id: to });
		const c = client("owner");
		const input = {
			id: ITEM,
			toWorkItemId: to,
			relationType: "blocks",
		} as const;
		const relation = await c.addRelation(input);
		expect((await c.addRelation(input)).id).toBe(relation.id);
		const page = await c.listRelations({});
		expect(page).toMatchObject({
			relations: [
				{
					id: relation.id,
					fromWorkItemId: ITEM,
					toWorkItemId: to,
					relationType: "blocks",
				},
			],
			truncated: false,
		});
		WorkItemRelationEdgeSchema.strict().parse(page.relations[0]);
		expect((await c.getById({ id: ITEM })).relationPage).toEqual(page);
		expect((await c.getById({ id: to })).relationPage.relations).toEqual([]);
	});
	it("reports relation truncation only when more relations exist, and filters and pages by Work Item", async () => {
		const targets = [
			"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
			"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
			"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3",
		];
		seed({ id: ITEM });
		for (const id of targets) seed({ id });
		const c = client("owner");
		for (const toWorkItemId of targets)
			await c.addRelation({ id: ITEM, toWorkItemId, relationType: "blocks" });
		await c.addRelation({
			id: targets[0]!,
			toWorkItemId: targets[1]!,
			relationType: "blocks",
		});
		const exact = await c.listRelations({ workItemId: ITEM, limit: 3 });
		expect(exact.relations).toHaveLength(3);
		expect(exact.truncated).toBe(false);
		const over = await c.listRelations({ workItemId: ITEM, limit: 2 });
		expect(over.relations).toHaveLength(2);
		expect(over.truncated).toBe(true);
		const next = await c.listRelations({
			workItemId: ITEM,
			limit: 2,
			offset: 2,
		});
		expect(next.truncated).toBe(false);
		expect(
			[...over.relations, ...next.relations].map(({ id }) => id).sort(),
		).toEqual(exact.relations.map(({ id }) => id).sort());
		expect((await c.listRelations({})).relations).toHaveLength(4);
	});
	it("filters relation pages by the source Work Item's project", async () => {
		const otherProject = "55555555-5555-4555-8555-555555555555";
		const unassigned = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		seedProject();
		seedProject({ id: otherProject, key: "OTHER" });
		seed({ id: ITEM, projectId: PROJECT_ID });
		seed({ id: PARENT, projectId: otherProject });
		seed({ id: unassigned });
		const c = client("owner");
		await c.addRelation({
			id: PARENT,
			toWorkItemId: ITEM,
			relationType: "references",
		});
		await c.addRelation({
			id: unassigned,
			toWorkItemId: ITEM,
			relationType: "references",
		});
		const outgoing = await c.addRelation({
			id: ITEM,
			toWorkItemId: PARENT,
			relationType: "references",
		});

		const page = await c.listRelations({ projectId: PROJECT_ID, limit: 1 });
		expect(page.relations.map(({ id }) => id)).toEqual([outgoing.id]);
		expect(page.truncated).toBe(false);
		expect(
			await c.listRelations({ projectId: PROJECT_ID, workItemId: PARENT }),
		).toEqual({ relations: [], truncated: false });
	});
	it("caps relation pages at 500 and still reports truncation", async () => {
		seed({ id: ITEM });
		const insertRelation = sql(
			"INSERT INTO work_item_relations (id, org_id, from_work_item_id, to_work_item_id, relation_type, created_at) VALUES (?, ?, ?, ?, 'references', ?)",
		);
		for (let index = 0; index < 501; index++) {
			const target = crypto.randomUUID();
			seed({ id: target });
			insertRelation.run(crypto.randomUUID(), ORG_ID, ITEM, target, AT);
		}
		const c = client("owner");
		const page = await c.listRelations({ limit: 501 });
		expect(page.relations).toHaveLength(500);
		expect(page.truncated).toBe(true);
		const lastPage = await c.listRelations({ limit: 500, offset: 1 });
		expect(lastPage.relations).toHaveLength(500);
		expect(lastPage.truncated).toBe(false);
	});
	it("deduplicates organization corroboration across API key rotations", async () => {
		seed({ id: ITEM });
		const post = (evidenceRef: string, c = client()) =>
			observe(c, { id: ITEM, evidenceRef, body: "Reproduced" });
		const first = await post("artifact://repro-1");
		expect(first).toMatchObject({
			principalType: "organization",
			principalId: `organization:${ORG_ID}`,
		});
		const rotated = context();
		rotated.apiKey!.id = "key-2";
		await expect(
			post("artifact://repro-2", clientFor(rotated)),
		).resolves.toMatchObject({
			id: first.id,
			evidenceRef: "artifact://repro-2",
		});
		expect(
			confirmations(ITEM).map(({ id, evidenceRef }) => ({ id, evidenceRef })),
		).toEqual([
			{ id: first.id, evidenceRef: "artifact://repro-1" },
			{ id: first.id, evidenceRef: "artifact://repro-2" },
		]);
	});
});

function projectionClient(scopes = ["mcp:work.read"]) {
	const ctx = context();
	ctx.apiKey!.scopes = scopes;
	return clientFor(ctx);
}

describe("bounded CLI projections", () => {
	it("filters local tedi board rows by executor type and ID", async () => {
		const localId = "00000000-0000-4000-8000-000000000001";
		const cloudId = "00000000-0000-4000-8000-000000000002";
		const codexId = "00000000-0000-4000-8000-000000000004";
		for (const id of [localId, cloudId, codexId]) seed({ id });
		sqlite.exec(`UPDATE work_items SET executor_type='external_agent', executor_id='tedi' WHERE id='${localId}';
			UPDATE work_items SET executor_type='tedi', executor_id='cloud-agent' WHERE id='${cloudId}';
			UPDATE work_items SET executor_type='external_agent', executor_id='codex' WHERE id='${codexId}'`);

		const c = projectionClient();
		const local = await c.listCliProjection({
			view: "board",
			executor: "tedi",
			executorType: "external_agent",
			limit: 1,
		});
		expect(local.data.map((row) => row.id)).toEqual([localId]);
		expect(local.pagination).toMatchObject({ total: 1, hasMore: false });

		const cloud = await c.listCliProjection({ executor: "tedi" });
		expect(cloud.view).toBe("board");
		expect(cloud.data.map((row) => row.id)).toEqual([cloudId]);
	});
	it("lists only the direct children of a parent Work Item, in pages", async () => {
		const id = (n: number) => `00000000-0000-4000-8000-00000000004${n}`;
		const [parent, first, second, grandchild, other] = [1, 2, 3, 4, 5].map(id);
		for (const row of [parent, first, second, grandchild, other])
			seed({ id: row });
		sqlite.exec(`UPDATE work_items SET parent_work_item_id='${parent}' WHERE id IN ('${first}','${second}');
			UPDATE work_items SET parent_work_item_id='${first}' WHERE id='${grandchild}'`);
		const page = (offset: number) =>
			projectionClient().listCliProjection({
				view: "board",
				parentWorkItemId: parent,
				limit: 1,
				offset,
			});
		const [head, rest] = [await page(0), await page(1)];
		expect(head.pagination).toMatchObject({ total: 2, hasMore: true });
		expect(rest.pagination).toMatchObject({ total: 2, hasMore: false });
		expect([head.data.length, rest.data.length]).toEqual([1, 1]);
		expect([...head.data, ...rest.data].map((row) => row.id).sort()).toEqual([
			first,
			second,
		]);
	});
	it("filters board rows by readiness in an area, goal or work group", async () => {
		fileable();
		const id = (n: number) => `00000000-0000-4000-8000-00000000003${n}`;
		const [inArea, inGoal, outside, deferred, older] = [1, 2, 3, 4, 5].map(id);
		const [caseId, otherGoal] = [id(6), id(7)];
		for (const [id, objectiveId, projectId, createdAt] of [
			[inArea, otherGoal, PROJECT_ID, AT],
			[inGoal, OBJECTIVE_ID, undefined, AT],
			[outside, otherGoal, undefined, AT],
			[deferred, OBJECTIVE_ID, PROJECT_ID, "2026-08-20T00:00:02.000Z"],
			[older, otherGoal, undefined, "2026-08-20T00:00:01.000Z"],
		] as const)
			seed({
				id,
				disposition: "accepted",
				workClass: "objective",
				objectiveId,
				projectId,
				createdAt,
			});
		seed({ id: ITEM });
		sqlite.exec(`UPDATE work_items SET start_at='2999-01-01T00:00:00.000Z' WHERE id IN ('${deferred}','${older}');
			INSERT INTO work_cases(id,org_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES ('${caseId}','${ORG_ID}','Orchard delivery','delivery','executing','user','owner-1','${AT}','${AT}');
			INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES
			('${inGoal}','${ORG_ID}','${caseId}','${inGoal}','${AT}'),
			('${deferred}','${ORG_ID}','${caseId}','${deferred}','${AT}')`);

		const c = projectionClient();
		const all = await c.listCliProjection({
			view: "board",
			disposition: "accepted",
			includeReadiness: true,
			includeReadinessReasons: true,
			limit: 1,
		});
		expect(all.data).toHaveLength(1);
		expect(all.view === "board" && all.readinessCounts).toEqual({
			ready: 3,
			notReady: 2,
			notReadyByReason: { not_before: 2 },
			truncated: false,
		});
		const waiting = await c.listCliProjection({
			view: "board",
			readiness: "not_ready",
			limit: 1,
			offset: 1,
		});
		expect(waiting.pagination).toMatchObject({ total: 2, hasMore: false });
		expect(waiting.data).toMatchObject([
			{ id: older, readiness: { state: "not_before", ready: false } },
		]);
		const filters = {
			disposition: "accepted",
			readiness: "ready",
			limit: 1,
		} as const;
		const grouped = await c.list({ ...filters, groupReadyByProject: true });
		expect(grouped.data).toHaveLength(1);
		expect(grouped.readyByProject).toEqual(
			expect.arrayContaining([
				{ projectId: PROJECT_ID, ready: 1 },
				{ projectId: null, ready: 2 },
			]),
		);
		for (const [scope, ready] of [
			[{ projectId: PROJECT_ID }, 1],
			[{ goalId: OBJECTIVE_ID }, 2],
			[{ epicId: caseId }, 1],
		] as const)
			expect((await c.list({ ...filters, ...scope })).readinessCounts).toEqual({
				ready,
				notReady: 1,
				truncated: false,
			});
		const group = await c.list({ ...filters, epicId: caseId });
		expect(group.data.map((item) => item.id)).toEqual([inGoal]);
		// Both deferred rows now wait for a capability instead.
		sql(`UPDATE work_items SET start_at=NULL, work_kind='coding',
			metadata=json_object('runBlock',json_object('kind','capability','version',version,'reroute',json('false'),'detail','Waiting for an executor with inventory access'))
			WHERE id IN (?,?)`).run(deferred, older);
		const capabilities = await c.list({
			waitingFor: "capability",
			offset: 1,
			limit: 1,
		});
		expect(capabilities.pagination).toMatchObject({ total: 2, hasMore: false });
		expect(capabilities.data[0]).toMatchObject({
			id: older,
			readiness: {
				waitingFor: "capability",
				reason: "Waiting for an executor with inventory access",
			},
		});
		// Backward compatibility: the older row has a structured blocker and
		// a recorded wait; the other still has only the legacy reason.
		sqlite.exec(`UPDATE work_items SET metadata=json_set(metadata,
				'$.runBlock.capability', 'inventory access',
				'$.runBlock.firstBlockedAt', '2026-08-21T00:00:00.000Z',
				'$.runBlock.settledAt', '2026-08-22T00:00:00.000Z') WHERE id='${older}'`);
		await expect(
			c.listCliProjection({
				view: "board",
				disposition: "accepted",
				workKind: "coding",
				includeCapabilityBlockers: true,
				limit: 1,
			}),
		).resolves.toMatchObject({
			readinessCounts: {
				capabilityBlockers: [
					{
						capability: "inventory access",
						count: 2,
						oldestWaitSince: "2026-08-21T00:00:00.000Z",
						workItemId: older,
						grantPath: expect.stringContaining("connection owner"),
					},
				],
			},
		});
	});
	it("retains org and scope refusals instead of returning empty data", async () => {
		const id = "00000000-0000-4000-8000-000000000009";
		seed({ id, orgId: "00000000-0000-4000-8000-000000000099" });
		await expect(
			projectionClient().getCheckpointProjection({ id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			projectionClient(["mcp:messaging.read"]).listCliProjection({
				view: "board",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("pages compact ledgers and preserves full Attempt rows in batch reads", async () => {
		const id = "00000000-0000-4000-8000-000000000010";
		seed({ id });
		const at = "2026-10-07T00:00:00.000Z";
		const route = {
			executor: "opencode",
			modelProvider: "lmstudio",
			model: "qwen/example-4b",
		};
		const metadata = {
			detail: "internal",
			checkoutRepository: "example/web",
			routing: { ...route, rule: "fixture" },
		};
		allowDirectAttemptSeeds();
		// Only the latest Attempt may still be active.
		const failed = "00000000-0000-4000-8000-000000000011";
		const paused = "00000000-0000-4000-8000-000000000012";
		sqlite.exec(`INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,outcome,finished_at,attempt_number,started_at,heartbeat_at,metadata) VALUES
			('${failed}','${id}','${ORG_ID}','tedi','actor','failed','failed','${at}',1,'${at}','${at}','{"detail":"internal"}'),
			('${paused}','${id}','${ORG_ID}','tedi','actor','waiting',NULL,NULL,2,'${at}','${at}','${JSON.stringify(metadata)}');
			INSERT INTO work_evidence(id,work_item_id,org_id,claim_key,kind,uri,submitted_by_type,submitted_by_id,submitted_at,metadata) VALUES
			('${failed}','${id}','${ORG_ID}','claim','citation','https://evidence.test/receipt-1','user','owner','${at}','{}'),
			('${paused}','${id}','${ORG_ID}','claim','citation','https://evidence.test/receipt-2','user','owner','${at}','{}')`);
		const c = projectionClient();
		const a = await c.listAttemptCliProjection({ id, limit: 1 });
		expect(a.data).toHaveLength(1);
		expect(a.data[0]).not.toHaveProperty("metadata");
		expect(a.data[0]?.route).toEqual(route);
		expect(a.data[0]?.checkoutRepository).toBe("example/web");
		expect(a.nextCursor).not.toBeNull();
		const other = "00000000-0000-4000-8000-000000000022";
		seed({ id: other });
		const batch = await c.listAttemptCliProjection({
			workItemIds: [id, other],
			limit: 1,
		});
		expect(batch.pages).toMatchObject([
			{
				workItemId: id,
				data: [{ id: paused, workItemId: id, runtimeState: "paused" }],
				nextCursor: a.nextCursor,
			},
			{ workItemId: other, data: [], nextCursor: null },
		]);
		expect(batch.pages[0]?.data[0]?.metadata).toEqual(metadata);
		await expect(
			c.listAttemptCliProjection({ id, limit: 1, cursor: a.nextCursor! }),
		).resolves.toMatchObject({ nextCursor: null });
		const e = await c.listEvidenceCliProjection({ id, limit: 1 });
		expect(e.data[0]).not.toHaveProperty("reference");
		expect(e.nextCursor).not.toBeNull();
		await expect(
			c.listEvidenceCliProjection({ id, limit: 1, cursor: e.nextCursor! }),
		).resolves.toMatchObject({ nextCursor: null });
	});
	it("filters the evidence ledger by claim key and disposition before paging", async () => {
		const id = "00000000-0000-4000-8000-000000000030";
		seed({ id });
		const rows = Array.from({ length: 30 }, (_, i) => {
			const n = String(i + 1).padStart(12, "0");
			const at = `2026-10-08T00:00:${String(i).padStart(2, "0")}.000Z`;
			return `('00000000-0000-4000-8000-${n}','${id}','${ORG_ID}','other','citation','https://evidence.test/other-${i}','user','owner','${at}','{}')`;
		});
		rows.push(
			`('00000000-0000-4000-8000-0000000000ff','${id}','${ORG_ID}','wanted','citation','https://evidence.test/wanted','user','owner','2026-10-07T00:00:00.000Z','{}')`,
		);
		sqlite.exec(`
			INSERT INTO work_evidence(id,work_item_id,org_id,claim_key,kind,uri,submitted_by_type,submitted_by_id,submitted_at,metadata) VALUES
			${rows.join(",")}`);
		const c = projectionClient();
		const page = await c.listEvidenceCliProjection({
			id,
			limit: 25,
			claimKey: "wanted",
		});
		expect(page.data.map((row) => row.claimKey)).toEqual(["wanted"]);
		expect(page.nextCursor).toBeNull();
		const pending = await c.listEvidenceCliProjection({
			id,
			limit: 25,
			claimKey: "wanted",
			disposition: "pending",
		});
		expect(pending.data).toHaveLength(1);
		await expect(
			c.listEvidenceCliProjection({
				id,
				limit: 25,
				claimKey: "wanted",
				disposition: "accepted",
			}),
		).resolves.toMatchObject({ data: [], nextCursor: null });
	});
	it("validates CLI and API event projections for non-UUID event ids on Postgres", async () => {
		const pg = await createPGliteFacade();
		try {
			await pg.engine.exec(`
				CREATE EXTENSION pg_trgm;
				CREATE TABLE organizations (id TEXT PRIMARY KEY);
				CREATE TABLE projects (id TEXT PRIMARY KEY);
				CREATE TABLE tedi_objectives (id TEXT PRIMARY KEY);
				CREATE TABLE work_attempts (id TEXT PRIMARY KEY);
				INSERT INTO organizations VALUES ('${ORG_ID}');
			`);
			for (const table of [workItems, workEvents, gitCommitAliases])
				for (const ddl of pgTableDdl(table)) await pg.engine.exec(ddl);
			const workItemId = "00000000-0000-4000-8000-000000000091";
			const uuidEventId = "00000000-0000-4000-8000-000000000092";
			const observationEventId =
				"work-observation:verification:00000000-0000-4000-8000-000000000093";
			const outboundEventId = "00000000-0000-4000-8000-000000000094:email";
			await pg.engine.query(
				`INSERT INTO work_items (id, org_id, title, disposition, work_kind, created_at)
				 VALUES ($1, $2, 'Postgres event item', 'accepted', 'coding', '2026-11-26T15:00:00.000Z')`,
				[workItemId, ORG_ID],
			);
			await pg.engine.query(
				`INSERT INTO work_events (id, org_id, work_item_id, event_type, actor_type, actor_id, payload, occurred_at)
				 VALUES
				 ($1, $4, $5, 'work.accepted', 'user', 'owner', '{"note":"accepted"}'::jsonb, '2026-11-26T15:10:00.000Z'),
				 ($2, $4, $5, 'work.observation_recorded', 'system', 'work-observation-migration', '{"schema":"tedix.work-observation.v1","kind":"verification"}'::jsonb, '2026-11-26T15:39:06.000Z'),
				 ($3, $4, $5, 'personal_agent.outcome_email', 'system', 'personal-agent-outbound', '{"status":"sent"}'::jsonb, '2026-11-26T15:40:00.000Z')`,
				[uuidEventId, observationEventId, outboundEventId, ORG_ID, workItemId],
			);
			const pgClient = clientFor({
				...context("api"),
				db: pg.db,
				env: { CORE_STORE: "postgres" } as CloudflareEnv,
				scopes: ["mcp:work.read"],
			} as BaseContext);

			const cliPage = await pgClient.listEventCliProjection({
				id: workItemId,
				limit: 2,
			});
			expect(
				ListWorkEventCliProjectionResultSchema.parse(cliPage).events.map(
					(e) => e.id,
				),
			).toEqual([uuidEventId, observationEventId]);
			expect(cliPage.events[1]).not.toHaveProperty("payload");
			expect(cliPage.nextSequence).toBe(2);

			await expect(
				pgClient.listEvents({ id: workItemId }),
			).resolves.toMatchObject({
				events: [
					{ id: uuidEventId },
					{ id: observationEventId, payload: { kind: "verification" } },
					{ id: outboundEventId },
				],
			});

			const activityFirst = await pgClient.listActivity({
				workItemId,
				limit: 2,
			});
			expect(activityFirst.events.map((e) => e.id)).toEqual([
				outboundEventId,
				observationEventId,
			]);
			expect(activityFirst.nextCursor).toEqual({
				at: "2026-11-26T15:39:06.000Z",
				id: observationEventId,
			});
			await expect(
				pgClient.listActivity({
					workItemId,
					cursor: activityFirst.nextCursor!,
				}),
			).resolves.toMatchObject({
				events: [{ id: uuidEventId }],
			});
			await pg.db.batch([
				lifecycleEventInsert(pg.db, {
					orgId: ORG_ID,
					workItemId,
					disposition: "accepted",
					expectedVersion: 1,
					eventType: "work.specification_updated",
					actor: { type: "system", id: "test" },
					occurredAt: "2026-11-26T15:50:00.000Z",
					payload: { changedFields: ["title"] },
				}),
			]);
			await expect(
				listWorkItemVersionChanges(pg.db, {
					orgId: ORG_ID,
					workItemId,
					afterVersion: 0,
					throughVersion: 1,
				}),
			).resolves.toMatchObject({
				changes: [
					{
						workItemVersion: 1,
						eventType: "work.specification_updated",
						changedFields: ["title"],
					},
				],
				truncated: false,
			});
		} finally {
			await pg.close();
		}
	});
});

it("persists the full executor reference even when IDs collide", async () => {
	const owner = client("owner");
	const file = fileable();
	const unassigned = await owner.create({
		...file,
		title: "Legacy metadata",
		metadata: { executor: "codex" },
	});
	expect(unassigned).toMatchObject({
		executorType: null,
		executorId: null,
		dispatchState: null,
	});
	expect(unassigned.metadata).not.toHaveProperty("executor");
	const created = await owner.create({
		...file,
		title: "Human review with a colliding ID",
		executorReference: { type: "human", id: "codex" },
	});
	expect(created).toMatchObject({
		executorType: "human",
		executorId: "codex",
		dispatchState: "ready",
	});
	const updated = await owner.updateSpecification({
		id: created.id,
		expectedWorkItemVersion: created.version,
		executorReference: { type: "organization", id: "fictional-studio" },
	});
	expect(updated).toMatchObject({
		executorType: "organization",
		executorId: "fictional-studio",
		dispatchState: "held",
	});
});

describe("epic owner controls", () => {
	const CASE_ID = "55555555-5555-4555-8555-555555555555";
	const TARGET = "66666666-6666-4666-8666-666666666666";
	const reopen = {
		caseId: CASE_ID,
		expectedVersion: 2,
		stage: "executing",
	} as const;
	const move = { caseId: CASE_ID, projectId: TARGET, expectedVersion: 1 };
	const closeCase = (closedAt: string) =>
		sql(
			"UPDATE work_cases SET stage='closed', closed_at=?, version=version+1 WHERE id=?",
		).run(closedAt, CASE_ID);
	beforeEach(() => {
		fileable();
		seedProject({ id: TARGET, key: "DEST" });
		sqlite.exec(`INSERT INTO organizations(id,name,slug) VALUES ('${ORG_ID}','Example','example');
			INSERT INTO work_cases(id,org_id,project_id,objective_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES ('${CASE_ID}','${ORG_ID}','${PROJECT_ID}','${OBJECTIVE_ID}','Orchard delivery','delivery','executing','user','owner-1','${AT}','${AT}')`);
	});

	it.each(["api", "member"] as const)(
		"refuses epic reopen and move from an organization %s",
		async (caller) => {
			closeCase(inDays(-1));
			if (caller === "member")
				sqlite.exec(
					"UPDATE organization_members SET role='member' WHERE id='m1'",
				);
			const c = client(caller === "api" ? "api" : "owner");
			await expect(c.reopenCase(reopen)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(
				c.moveCase({ ...move, expectedVersion: 2 }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);

	it("reopens a recently closed epic only at its version and within 30 days", async () => {
		closeCase(inDays(-1));
		const owner = client("owner");
		await expect(
			owner.reopenCase({ ...reopen, expectedVersion: 1 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(owner.reopenCase(reopen)).resolves.toMatchObject({
			stage: "executing",
			closedAt: null,
			version: 3,
		});
		closeCase(inDays(-31));
		await expect(
			owner.reopenCase({ ...reopen, expectedVersion: 4 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("moves an epic to a project in its organization without moving linked Work", async () => {
		const foreignId = "77777777-7777-4777-8777-777777777777";
		seedProject({ id: foreignId, org: OTHER_ORG_ID });
		seed({ id: ITEM, projectId: PROJECT_ID, objectiveId: OBJECTIVE_ID });
		sql(
			"INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES ('link',?,?,?,?)",
		).run(ORG_ID, CASE_ID, ITEM, AT);
		const owner = client("owner");
		await expect(
			owner.moveCase({ ...move, projectId: foreignId }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			owner.moveCase({ ...move, expectedVersion: 2 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(await owner.moveCase(move)).toMatchObject({
			projectId: TARGET,
			objectiveId: null,
			version: 2,
		});
		expect(
			sql(
				"SELECT i.project_id, l.work_item_id FROM work_case_items l JOIN work_items i ON i.id=l.work_item_id WHERE l.case_id=?",
			).get(CASE_ID),
		).toEqual({ project_id: PROJECT_ID, work_item_id: ITEM });
	});
});

it("preserves request order and keeps other organizations private in batch reads", async () => {
	const first = "55555555-5555-4555-8555-555555555555";
	const second = "66666666-6666-4666-8666-666666666666";
	const foreign = "77777777-7777-4777-8777-777777777777";
	const missing = "88888888-8888-4888-8888-888888888888";
	for (const id of [first, second]) seed({ id });
	seed({ id: foreign, orgId: OTHER_ORG_ID });
	const result = await projectionClient().getMany({
		ids: [second, foreign, first, missing, second],
	});
	expect(result.items.map(({ id }) => id)).toEqual([second, first]);
	expect(result.missingIds).toEqual([foreign, missing]);
	await expect(
		projectionClient(["mcp:skills.read"]).getMany({ ids: [first] }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});
