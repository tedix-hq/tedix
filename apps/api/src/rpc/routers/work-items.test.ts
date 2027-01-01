import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { completeWorkItem } from "@tedix/db/queries/work-items/work-item-complete";
import { lifecycleEventInsert } from "@tedix/db/queries/work-items/work-item-lifecycle-statements";
import { listWorkItemVersionChanges } from "@tedix/db/queries/work-items/events";
import {
	continueRepeatingTasks,
	listRepeatingTasks,
} from "@tedix/db/queries/work-items/repeating-tasks";
import { dayIn, moveDay } from "@tedix/api-contract/utils/task-repeat";
import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import {
	migratedCoreFixture,
	seedUnchecked,
} from "../../../test/core-postgres";
import { WorkItemListRowSchema } from "@tedix/api-contract/schemas/work-item-list-result";
import { WORK_ITEM_COMMENT_PAGE_SIZE } from "@tedix/api-contract/schemas/work-item-comments";
import { WorkItemRelationEdgeSchema } from "@tedix/api-contract/schemas/work-item-graph";
import { WorkItemSchema } from "@tedix/api-contract/schemas/work-item-record";
import { buildRuntimeRunId } from "@tedix/api-contract/utils/runtime-identity";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { cognitiveRuntimeContractRouter } from "./cognitive-runtime";
import { startRepeatingTediTasks } from "../../jobs/repeating-tedi-tasks";
import { isStartedByPerson } from "./kernel/conversation-origin";
import { workItemsContractRouter } from "./work-items";
import { projectsContractRouter } from "./projects";
import { proposalStartTestHooks } from "./work-items/proposal-start";
import { workspaceUnreadRouter } from "./workspace-unread";
import { workspaceTestRequest } from "../../../test/workspace-test-core";
import {
	issueWorkspaceViewerToken,
	WORKSPACE_VIEWER_HEADER,
} from "@tedix/auth/workspace-viewer-token";
import { verifiedActiveWorkActor } from "./work-items-principal";
import { admitPersonalRequest } from "../../services/personal-request-authority";
import { workspaceSessionAccess } from "../../services/os-workspace-session-access";
import { withCoreStore } from "@tedix/db/core-store/scope";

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
let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
const sql = async (query: string, params: unknown[] = []) =>
	(await core.engine.query(query, params)).rows;
const exec = (query: string) => core.engine.exec(query);
function context(kind: "api" | "owner" | "tedi" = "api"): BaseContext {
	const base = {
		db: core.db,
		env: {} as CloudflareEnv,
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
async function seed(row: {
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
	await sql(
		`INSERT INTO work_items (id,org_id,title,disposition,work_kind,risk_level,required_capabilities,required_authorities,priority_level,work_class,objective_id,project_id,provenance,metadata,created_at,version,admission_spec_revision) VALUES ($1,$2,$3,$4,$5,'medium','[]','[]','normal',$6,$7,$8,'{}','{}',$9,1,'test')`,
		[
			row.id,
			row.orgId ?? ORG_ID,
			row.title ?? "Seed",
			row.disposition ?? "proposed",
			row.workKind ?? "other",
			row.workClass ?? null,
			row.objectiveId ?? null,
			row.projectId ?? null,
			row.createdAt ?? AT,
		],
	);
}

beforeEach(async () => {
	core = await migratedCoreFixture();
	await exec(`INSERT INTO organizations(id,name,slug) VALUES ('${ORG_ID}','Example','example'), ('${OTHER_ORG_ID}','Other','other');
		INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES ('m1','${ORG_ID}','owner-1','owner@test','owner','active');
		INSERT INTO tedis(id,organization_id,name,slug,status,mcp_capability_profile) VALUES ('tedi-nova','${ORG_ID}','Nova','nova','active','standard');
		INSERT INTO tedi_objectives(id,org_id,tedi_id,title,created_at,accountable_owner_type,accountable_owner_id) VALUES ('${OBJECTIVE_ID}','${ORG_ID}','tedi-nova','Objective','${AT}','tedi','tedi-nova')`);
});

const pauseObjective = () => exec("UPDATE tedi_objectives SET status='paused'");

/** Lets a case seed Attempts directly instead of replaying each admission. */
const allowDirectAttemptSeeds = () =>
	exec(
		"ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard",
	);

async function seedProject({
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
	await sql(
		"INSERT INTO projects(id,org_id,key,name,objective_id,lead_tedi_id,created_at) VALUES ($1,$2,$3,'Project',$4,$5,$6)",
		[id, org, key, objective, lead, AT],
	);
}

/** What acceptance needs besides a done-when: a project and a named owner. */
async function fileable() {
	await seedProject({ objective: OBJECTIVE_ID });
	return {
		projectId: PROJECT_ID,
		accountableOwnerType: "user" as const,
		accountableOwnerId: "owner-1",
	};
}

const ACCEPTANCE = { version: 1, doneLooksLike: "Report saved" };

describe("Work Item router canonical specification reads and writes", () => {
	it("searches tasks by their creation receipt and date, without matching the owner or another organization", async () => {
		const newer = "2026-09-01T00:00:00.000Z";
		const foreign = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		await seed({ id: ITEM, title: "August lighthouse", createdAt: AT });
		await seed({ id: PARENT, title: "September lighthouse", createdAt: newer });
		await seed({
			id: foreign,
			orgId: OTHER_ORG_ID,
			title: "Private lighthouse",
		});
		await sql(
			"UPDATE work_items SET accountable_owner_type='tedi', accountable_owner_id='tedi-nova', updated_at=$1 WHERE id=$2",
			[newer, ITEM],
		);
		for (const [item, org, kind, actor, at] of [
			[ITEM, ORG_ID, "user", "owner-1", AT],
			[PARENT, ORG_ID, "tedi", "tedi-nova", newer],
			[foreign, OTHER_ORG_ID, "user", "owner-1", AT],
		]) {
			await sql(
				"INSERT INTO work_events (id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES ($1,$2,$3,'work.created',$4,$5,$6)",
				[`created-${item}`, org, item, kind, actor, at],
			);
		}
		await expect(
			client("owner").searchContent({
				query: "lighthouse",
				creation: {
					maker: { kind: "user", id: "owner-1" },
					createdBefore: newer,
				},
			}),
		).resolves.toEqual([
			{
				workItemId: ITEM,
				title: "August lighthouse",
				snippet: "",
				commentId: null,
				at: AT,
				disposition: "proposed",
				completedAt: null,
				replacedBy: null,
			},
		]);
		await expect(
			client("owner").searchContent({
				query: "",
				creation: {
					maker: { kind: "tedi", id: "tedi-nova" },
					createdFrom: newer,
				},
			}),
		).resolves.toEqual([
			{
				workItemId: PARENT,
				title: "September lighthouse",
				snippet: "",
				commentId: null,
				at: newer,
				disposition: "proposed",
				completedAt: null,
				replacedBy: null,
			},
		]);
	});

	it("filters task titles and comment hits by task completion, independently of creation", async () => {
		const from = "2027-01-01T00:00:00.000Z";
		const before = "2028-01-01T00:00:00.000Z";
		const foreign = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		const cancelled = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
		await seed({ id: ITEM, title: "Checkout total", disposition: "completed" });
		await seed({
			id: PARENT,
			title: "Checkout total",
			disposition: "completed",
		});
		await seed({
			id: foreign,
			orgId: OTHER_ORG_ID,
			title: "Checkout total",
			disposition: "completed",
		});
		await seed({
			id: cancelled,
			title: "Checkout total",
			disposition: "cancelled",
		});
		await sql("UPDATE work_items SET completed_at=$1 WHERE id<>$2", [
			from,
			PARENT,
		]);
		await sql("UPDATE work_items SET completed_at=$1 WHERE id=$2", [
			before,
			PARENT,
		]);
		await sql(
			"INSERT INTO work_item_comments (id,org_id,work_item_id,author_type,author_id,body,metadata,created_at) VALUES ('checkout-note',$1,$2,'user','owner-1','Delivery fee included','{}',$3)",
			[ORG_ID, ITEM, AT],
		);
		const owner = client("owner");
		const completion = { completedFrom: from, completedBefore: before };
		await expect(
			owner.searchContent({ query: "checkout total", completion }),
		).resolves.toEqual([
			expect.objectContaining({ workItemId: ITEM, at: AT, completedAt: from }),
		]);
		await expect(
			owner.searchContent({ query: "delivery fee", completion }),
		).resolves.toEqual([
			expect.objectContaining({ workItemId: ITEM, commentId: "checkout-note" }),
		]);
		await expect(
			owner.searchContent({ query: "", completion }),
		).resolves.toEqual([expect.objectContaining({ workItemId: ITEM })]);
		await expect(
			owner.searchContent({
				query: "checkout total",
				completion,
				creation: { createdFrom: from, createdBefore: before },
			}),
		).resolves.toEqual([]);
	});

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
		await sql(
			"INSERT INTO work_resource_pools (id,org_id,resource_key,allocation_mode,capacity,enabled,created_at) VALUES ($1,$2,'disabled','exclusive',1,false,$3)",
			[ITEM, ORG_ID, AT],
		);
		await expect(
			client("owner").putResourcePool({
				resourceKey: "disabled",
				allocationMode: "exclusive",
				capacity: 1,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			(
				await sql(
					"SELECT enabled FROM work_resource_pools WHERE resource_key='disabled'",
				)
			)[0],
		).toMatchObject({ enabled: false });
	});

	it("requires bounded purpose and rejects an inactive objective", async () => {
		await seedProject({ objective: OBJECTIVE_ID });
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
		await pauseObjective();
		await expect(
			c.create({ ...PURPOSE, title: "Objective work" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("returns the same create error for missing and foreign Work context IDs", async () => {
		const c = client();
		const projectInput = { title: "Project work", projectId: PROJECT_ID };
		const projectError = { code: "NOT_FOUND", message: "Project not found" };
		await expect(c.create(projectInput)).rejects.toMatchObject(projectError);
		await seedProject({ org: OTHER_ORG_ID });
		await expect(c.create(projectInput)).rejects.toMatchObject(projectError);

		const objectiveInput = { title: "Objective work", objectiveId: ITEM };
		const objectiveError = {
			code: "NOT_FOUND",
			message: "Objective not found",
		};
		await expect(c.create(objectiveInput)).rejects.toMatchObject(
			objectiveError,
		);
		await sql("UPDATE tedi_objectives SET id=$1, org_id=$2 WHERE id=$3", [
			ITEM,
			OTHER_ORG_ID,
			OBJECTIVE_ID,
		]);
		await expect(c.create(objectiveInput)).rejects.toMatchObject(
			objectiveError,
		);
	});

	it("maps a refused child delegation on create to a client error, not a 500", async () => {
		await seed({ id: ITEM, disposition: "accepted" });
		// The running Attempt lacks an admission.
		await allowDirectAttemptSeeds();
		await exec(`UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner-1',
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
			await sql("UPDATE organization_members SET kind=$1 WHERE id='m1'", [
				kind,
			]);
			await expect(
				verifiedActiveWorkActor(context("owner"), ORG_ID),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);

	it("persists planning dates without starting Work and lists only overdue open tasks", async () => {
		const owner = client("owner");
		const yesterday = await owner.create({
			...PURPOSE,
			title: "Yesterday",
			dueDate: "2026-12-28",
		});
		await owner.create({ ...PURPOSE, title: "Today", dueDate: "2026-12-29" });
		const undated = await owner.create({ ...PURPOSE, title: "Undated" });
		const projectList = await owner.list({ objectiveId: OBJECTIVE_ID });
		expect(
			projectList.data.find(({ id }) => id === yesterday.id),
		).toMatchObject({
			dueDate: "2026-12-28",
			disposition: "proposed",
			startAt: null,
			durationDays: null,
		});
		const overdue = () =>
			owner.list({
				objectiveId: OBJECTIVE_ID,
				overdueBefore: {
					day: "2026-12-29",
					instant: "2026-12-29T08:00:00.000Z",
				},
			});
		expect((await overdue()).data.map(({ id }) => id)).toEqual([yesterday.id]);
		await owner.updateSpecification({
			id: yesterday.id,
			expectedWorkItemVersion: yesterday.version,
			dueDate: null,
		});
		await owner.updateSpecification({
			id: undated.id,
			expectedWorkItemVersion: undated.version,
			dueDate: "2026-12-28",
		});
		expect((await owner.getById({ id: yesterday.id })).workItem).toMatchObject({
			dueDate: null,
			disposition: "proposed",
			startAt: null,
			durationDays: null,
		});
		expect((await overdue()).data.map(({ id }) => id)).toEqual([undated.id]);
	});

	it("returns strict MCP Work schemas and reports intervening changes on a stale update", async () => {
		await exec(
			"UPDATE organization_members SET name = 'Morgan Reed' WHERE id = 'm1'",
		);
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
				savedByName: "Morgan Reed",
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

	it("returns task presence identities only to the room for current task editors", async () => {
		const task = await client().create({
			...PURPOSE,
			title: "Private editing roster",
		});
		await exec(`
			INSERT INTO organization_members (id, organization_id, user_id, email, name, role, status) VALUES
			('room-author', '${ORG_ID}', 'room-author', 'author@example.test', 'Jo Reed', 'member', 'active'),
			('room-bystander', '${ORG_ID}', 'room-bystander', 'bystander@example.test', 'Outside editor', 'member', 'active');
			UPDATE organization_members SET name = 'Morgan Reed' WHERE id = 'm1';
			UPDATE work_items SET accountable_owner_type = 'user', accountable_owner_id = 'room-author' WHERE id = '${task.id}';
		`);
		const env = {
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: core.url,
		} as CloudflareEnv;
		const read = async (organizationId: string) => {
			const request = new Request(
				"https://api/__internal/workspace-session-access",
				{
					method: "POST",
					body: JSON.stringify({
						task: { organizationId, workItemId: task.id },
						userIds: ["owner-1", "room-author", "room-bystander"],
						includeNames: true,
					}),
				},
			);
			const response = await withCoreStore(env, () =>
				workspaceSessionAccess(request, env),
			);
			return response.json();
		};
		await expect(read(ORG_ID)).resolves.toEqual({
			roles: { "owner-1": "build", "room-author": "build" },
			names: { "owner-1": "Morgan Reed", "room-author": "Jo Reed" },
		});
		await expect(read(OTHER_ORG_ID)).resolves.toEqual({ roles: {} });
		await exec(
			"UPDATE organization_members SET status = 'deactivated' WHERE id = 'room-author'",
		);
		await expect(read(ORG_ID)).resolves.toEqual({
			roles: { "owner-1": "build" },
			names: { "owner-1": "Morgan Reed" },
		});
	});

	it("resolves Work prefixes within the caller organization and returns ambiguity candidates", async () => {
		const first = "abcdef01-0000-4000-8000-000000000001";
		const second = "abcdef01-0000-4000-8000-000000000002";
		await seed({ id: first, orgId: ORG_ID });
		await seed({ id: second, orgId: OTHER_ORG_ID });
		const c = client();
		await expect(c.getById({ id: second })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect((await c.getById({ id: "ABCDEF01" })).workItem.id).toBe(first);
		await expect(c.getById({ id: "ffffffff" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await sql("UPDATE work_items SET org_id = $1 WHERE id = $2", [
			ORG_ID,
			second,
		]);
		for (const procedure of [
			"getById",
			"listAttempts",
			"listComments",
		] as const)
			await expect(c[procedure]({ id: "abcdef01" })).rejects.toThrow(
				new RegExp(
					`Ambiguous Work prefix.*(?:${first}.*${second}|${second}.*${first})`,
				),
			);
	});

	it("answers foreign Work and Attempt ids exactly like unknown ids", async () => {
		const ownAttempt = "a1000000-0000-4000-8000-000000000001";
		const foreignAttempt = "a1000000-0000-4000-8000-000000000002";
		const unknown = "a1000000-0000-4000-8000-000000000003";
		await seed({ id: ITEM });
		await seed({ id: PARENT, orgId: OTHER_ORG_ID });
		await allowDirectAttemptSeeds();
		const insertAttempt = (id: string, workItemId: string, orgId: string) =>
			sql(
				"INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,attempt_number,started_at,heartbeat_at) VALUES ($1,$2,$3,'tedi','tedi-nova',1,$4,$5)",
				[id, workItemId, orgId, AT, AT],
			);
		await insertAttempt(ownAttempt, ITEM, ORG_ID);
		await insertAttempt(foreignAttempt, PARENT, OTHER_ORG_ID);

		const handler = new RPCHandler(workItemsContractRouter);
		const ctx = context();
		const cases = [
			[
				ownAttempt,
				`That id is an Attempt of Work Item ${ITEM}; pass the Work Item id`,
			],
			[
				foreignAttempt,
				"Work Item not found in this organization. Search by title with work.list_work_items using titleContains, then use the returned id.",
			],
			[
				PARENT,
				"Work Item not found in this organization. Search by title with work.list_work_items using titleContains, then use the returned id.",
			],
			[
				unknown,
				"Work Item not found in this organization. Search by title with work.list_work_items using titleContains, then use the returned id.",
			],
		];
		for (const [id, message] of cases) {
			const result = await handler.handle(
				new Request("https://api.test/rpc/listAttempts", {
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
	});

	it("files unassigned proposals in the same organization Inbox on acceptance", async () => {
		await sql(
			"INSERT INTO projects(id,org_id,key,name,created_at) VALUES ($1,$2,'INBOX','Inbox',$3)",
			[PROJECT_ID, OTHER_ORG_ID, "2026-08-20T00:00:00.000Z"],
		);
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
			await sql("SELECT id, name FROM projects WHERE org_id=$1", [ORG_ID]),
		).toEqual([{ id: accepted.projectId, name: "Inbox" }]);
	});
	// Org keys are not accountable principals. Scoped tedi and external-agent
	// acceptance is covered separately by work-acceptance-scope.test.ts.
	it("lets an owner decline a proposal but not an organization key accept or decline it", async () => {
		const waiting = "00000000-0000-4000-8000-000000000004";
		await seed({ id: ITEM });
		await seed({
			id: waiting,
			objectiveId: OBJECTIVE_ID,
			workClass: "objective",
		});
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
		await seedProject();
		await seedProject({ id: reviewProjectId, key: "REVIEW" });
		await seed({ id: ITEM });
		await seed({ id: PARENT, projectId: PROJECT_ID });
		await seed({ id: privateProposal, projectId: reviewProjectId });
		await seed({ id: privateSnoozed, projectId: reviewProjectId });
		await sql("UPDATE work_items SET metadata=$1 WHERE id=$2", [
			JSON.stringify({ triageSnoozedUntil: inDays(1) }),
			privateSnoozed,
		]);

		const member = context("owner");
		member.user = { sub: "member-1" };
		member.userId = "member-1";
		member.userRole = "member";
		member.userMembershipKind = "human";
		member.env.AGENT_REVIEW_PROJECT_ID = reviewProjectId;
		const memberClient = clientFor(member);
		const inbox = await memberClient.listTriage();
		expect(inbox).toMatchObject({
			data: [{ id: ITEM }],
			pagination: { total: 1 },
			snoozed: 0,
		});
		expect(inbox.queues).toEqual(
			expect.arrayContaining([
				{ projectId: null, count: 1 },
				{ projectId: PROJECT_ID, count: 1 },
			]),
		);
		expect(inbox.queues).toHaveLength(2);
		await expect(
			memberClient.listTriage({ projectId: PROJECT_ID }),
		).resolves.toMatchObject({
			data: [{ id: PARENT }],
		});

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
		file?: Awaited<ReturnType<typeof fileable>>,
		workKind?: "stewardship",
	) {
		return client("owner").create({
			...(file ?? (await fileable())),
			title: "Nova",
			workKind,
			[`${role}Type`]: "tedi",
			[`${role}Id`]: "tedi-nova",
		});
	}
	const actorOf = async (id: string, eventType: string) =>
		(
			await sql(
				"SELECT actor_type, actor_id FROM work_events WHERE work_item_id=$1 AND event_type=$2",
				[id, eventType],
			)
		)[0];
	const NOVA = { actor_type: "tedi", actor_id: "tedi-nova" };
	it.each(["accountableOwner", "steward"] as const)(
		"lets the tedi %s cancel its proposal, and edit and complete accepted Work, under its own identity",
		async (role) => {
			const file = await fileable();
			const tedi = client("tedi");
			const proposal = await ownedItem(role, file);
			await expect(tedi.cancel({ id: proposal.id })).resolves.toMatchObject({
				disposition: "cancelled",
			});
			expect(await actorOf(proposal.id, "work.cancelled")).toEqual(NOVA);

			const item = await ownedItem(role, file);
			await client("owner").accept({
				id: item.id,
				acceptanceContract: ACCEPTANCE,
			});
			await expect(
				tedi.updateSpecification({
					id: item.id,
					description: "Verified report",
					priority: "high",
					dueDate: "2026-12-29",
				}),
			).resolves.toMatchObject({ description: "Verified report" });
			expect(
				(await client("owner").getById({ id: item.id })).workItem.dueDate,
			).toBe("2026-12-29");
			await expect(tedi.complete({ id: item.id })).resolves.toMatchObject({
				disposition: "completed",
			});
			expect(await actorOf(item.id, "work.completed")).toEqual(NOVA);
		},
	);
	it("lets a verified steward accept routine stewardship Work without a separate acceptance scope", async () => {
		const item = await ownedItem("steward", await fileable(), "stewardship");
		await expect(
			client("tedi").accept({ id: item.id, acceptanceContract: ACCEPTANCE }),
		).resolves.toMatchObject({
			disposition: "accepted",
			executorId: "any-local",
			dispatchState: "ready",
		});
	});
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
	async function staleItem(org = ORG_ID, lead = "tedi-nova") {
		if (lead !== "tedi-nova")
			await exec(
				`INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('${lead}','${ORG_ID}','${lead}','${lead}','active')`,
			);
		await seedProject({ org, lead });
		await seed({ id: ITEM, projectId: PROJECT_ID, disposition: "accepted" });
		return ITEM;
	}
	it("lets a project lead cancel stale work with an attributed reason", async () => {
		const id = await staleItem();
		await expect(
			client("tedi").cancel({ id, reason: "Superseded by the Nova report" }),
		).resolves.toMatchObject({ disposition: "cancelled" });
		const [event] = await sql(
			"SELECT actor_type,actor_id,payload FROM work_events WHERE work_item_id=$1",
			[id],
		);
		expect(event).toMatchObject({ actor_type: "tedi", actor_id: "tedi-nova" });
		expect(JSON.stringify(event?.payload)).toContain(
			"Superseded by the Nova report",
		);
	});
	it.each([
		"reason",
		"fresh",
		"other lead",
		"other organization",
		"no project",
		"live attempt",
	])("rejects cancellation with %s boundary", async (boundary) => {
		const id = await staleItem(
			boundary === "other organization" ? OTHER_ORG_ID : ORG_ID,
			boundary === "other lead" ? "tedi-orbit" : "tedi-nova",
		);
		if (boundary === "fresh")
			await setItem("updated_at", new Date().toISOString());
		if (boundary === "no project")
			await sql(
				"UPDATE work_items SET project_id=NULL,version=version+1,admission_spec_revision='unscoped' WHERE id=$1",
				[id],
			);
		if (boundary === "live attempt") {
			await allowDirectAttemptSeeds();
			await sql(
				"INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at) VALUES ('busy',$1,$2,'tedi','tedi-orbit','running',1,$3,$4)",
				[ORG_ID, id, new Date().toISOString(), new Date().toISOString()],
			);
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
		await seedProject({ objective: OBJECTIVE_ID });
		await seed({
			id: ITEM,
			disposition: "accepted",
			workClass: "maintenance",
			projectId: PROJECT_ID,
		});
		await setItem("purpose_exception_expires_at", AT);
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
			(
				await sql(
					"SELECT count(*)::int AS n FROM work_events WHERE work_item_id=$1 AND event_type='work.specification_updated'",
					[ITEM],
				)
			)[0]?.n,
		).toBe(1);
	});

	const setItem = (column: string, value: string) =>
		sql(`UPDATE work_items SET ${column}=$1 WHERE id=$2`, [value, ITEM]);
	const expiresInAWeek = () =>
		setItem("purpose_exception_expires_at", inDays(7));
	it.each<{
		label: string;
		project?: true;
		arrange?: () => Promise<unknown>;
		change: {
			workClass?: "objective" | "incident";
			purposeExceptionExpiresAt?: string;
		};
		message?: string;
	}>([
		{
			label: "an objective it already serves",
			project: true,
			arrange: () =>
				seedUnchecked(
					core.engine,
					`UPDATE work_items SET objective_id='other-objective' WHERE id='${ITEM}'`,
				),
			change: { workClass: "objective" },
			message: "cannot replace an objective",
		},
		{ label: "no project", change: { workClass: "objective" } },
		{
			label: "a parent of another purpose",
			project: true,
			arrange: async () => {
				await seed({ id: PARENT, workClass: "maintenance" });
				await setItem("parent_work_item_id", PARENT);
			},
			change: { workClass: "objective" },
			message: "PURPOSE_CONFLICT",
		},
		{
			label: "an expiry while linking an objective",
			project: true,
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
	])(
		"rejects purpose repair with $label and leaves the item unchanged",
		async ({ project, arrange, change, message }) => {
			if (project) await seedProject({ objective: OBJECTIVE_ID });
			await seed({
				id: ITEM,
				workClass: "maintenance",
				projectId: project && PROJECT_ID,
			});
			await arrange?.();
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
		await seed({ id: ITEM, disposition: "accepted" });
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
	async function confirmations(
		id: string,
	): Promise<{ id: string; [key: string]: unknown }[]> {
		return (
			await sql(
				"SELECT payload FROM work_events WHERE org_id=$1 AND work_item_id=$2 AND event_type='work.observation_recorded' ORDER BY sequence",
				[ORG_ID, id],
			)
		).map((row) => (row.payload as { record: { id: string } }).record);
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
		return (await confirmations(input.id)).findLast(
			(row) => row.id === comment.metadata?.observationId,
		)!;
	}

	const inbox = (userId: string, organizationId = ORG_ID) =>
		createRouterClient(workspaceUnreadRouter, {
			context: {
				...context("owner"),
				env: {
					CORE_STORE: "postgres",
					CORE_DATABASE_URL: core.url,
				} as CloudflareEnv,
				organizationId,
				userId,
				user: { sub: userId },
				userRole: "member",
			},
			interceptors: [workspaceTestRequest],
		});

	it("counts a failed Tedi run as task news until its Activity comment is read", async () => {
		await seed({ id: ITEM, title: "Plan a walk", disposition: "accepted" });
		await sql(
			`UPDATE work_items SET executor_type='tedi', executor_id='tedi',
				accountable_owner_type='user', accountable_owner_id='owner-1' WHERE id=$1`,
			[ITEM],
		);
		await allowDirectAttemptSeeds();
		const now = new Date().toISOString();
		async function fail(number: number) {
			const attempt = `attempt-${number}`;
			const run = `run-${number}`;
			const event = `event-${number}`;
			const comment = `comment-${number}`;
			await sql(
				`INSERT INTO work_attempts
					(id,org_id,work_item_id,executor_type,executor_id,run_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at)
					VALUES ($1,$2,$3,'tedi','tedi-nova',$4,'failed','failed',$5,$6,$6,$6)`,
				[attempt, ORG_ID, ITEM, run, number, now],
			);
			await sql(
				`INSERT INTO work_events (id,org_id,work_item_id,attempt_id,event_type,actor_type,actor_id,payload,occurred_at)
					VALUES ($1,$2,$3,$4,'attempt.settled','tedi','tedi-nova','{"outcome":"failed"}',$5)`,
				[event, ORG_ID, ITEM, attempt, now],
			);
			await sql(
				`INSERT INTO work_item_comments (id,org_id,work_item_id,author_type,author_id,body,metadata,created_at)
					VALUES ($1,$2,$3,'tedi','tedi-nova','The run stopped.',$4,$5)`,
				[
					comment,
					ORG_ID,
					ITEM,
					{ source: "kernelRuntime.directDelegation", childRunId: run },
					now,
				],
			);
			return { event, comment };
		}
		const reader = inbox("owner-1");
		const first = await fail(1);
		const second = await fail(2);
		const update = await client("owner").addComment({
			id: ITEM,
			body: "I’m checking the credit balance.",
		});
		await reader.markTaskNewsRead({
			workItemId: ITEM,
			commentIds: [first.comment, update.id],
		});
		expect(await reader.list({})).toMatchObject({
			total: 1,
			groups: [],
			taskNews: [
				{
					id: second.event,
					workItemId: ITEM,
					kind: "task_failed",
					title: "Plan a walk",
				},
			],
		});
		await reader.markTaskNewsRead({
			workItemId: ITEM,
			commentIds: [second.comment],
		});
		expect((await reader.summary({})).total).toBe(0);
	});

	it("delivers followed task news and only one notice for a picked mention", async () => {
		await seed({ id: ITEM, title: "Test task" });
		await seed({ id: PARENT });
		await exec(`INSERT INTO organization_members(id, organization_id, user_id, email, role, status) VALUES
			('recipient','${ORG_ID}','recipient','recipient@test','member','active'),
			('bystander','${ORG_ID}','bystander','bystander@test','member','active'),
			('inactive','${ORG_ID}','inactive','inactive@test','member','deactivated'),
			('outside','${OTHER_ORG_ID}','outside','outside@test','member','active')`);
		const author = client("owner");
		const recipient = inbox("recipient");
		const target = { type: "task", id: ITEM } as const;
		await author.addComment({ id: ITEM, body: "Before following" });
		await expect(
			recipient.setResourceNews({ target, choice: "follow" }),
		).resolves.toEqual({ choice: "follow", getsUpdates: true });
		expect((await recipient.summary({})).total).toBe(0);
		const post = {
			id: ITEM,
			body: "@Member @Again @Inactive @Outside",
			pickedMentions: [
				{ start: 0, end: 7, userId: "recipient" },
				{ start: 8, end: 14, userId: "recipient" },
				{ start: 15, end: 24, userId: "inactive" },
				{ start: 25, end: 33, userId: "outside" },
			],
			idempotencyKey: "mention-post",
		};
		const comment = await author.addComment(post);
		expect((await author.addComment(post)).id).toBe(comment.id);
		expect((await recipient.summary({})).total).toBe(1);
		expect((await recipient.list({})).workMentions).toEqual([
			{
				id: comment.id,
				workItemId: ITEM,
				kind: "work_mention",
				title: "Test task",
				actorId: "owner-1",
				actorName: "owner@test",
				byAgent: false,
				occurredAt: comment.createdAt,
			},
		]);
		expect(
			(await inbox("outside", OTHER_ORG_ID).list({})).workMentions,
		).toBeUndefined();
		expect(await sql("SELECT user_id FROM work_comment_mentions")).toEqual([
			{ user_id: "recipient" },
		]);
		const bystander = inbox("bystander");
		await bystander.markWorkMentionRead({ commentId: comment.id });
		expect((await bystander.list({})).workMentions).toBeUndefined();
		expect((await recipient.summary({})).total).toBe(1);

		const later = await author.addComment({
			id: ITEM,
			body: "A later comment",
		});
		expect((await recipient.list({})).taskNews).toMatchObject([
			{ id: later.id, workItemId: ITEM, kind: "task_comment" },
		]);
		const readAsRecipient = clientFor({
			...context("owner"),
			user: { sub: "recipient" },
			userId: "recipient",
			userRole: "member",
		});
		const hits = await readAsRecipient.searchContent({
			query: "again inactive",
		});
		expect(hits).toEqual([
			{
				workItemId: ITEM,
				title: "Test task",
				commentId: comment.id,
				snippet: post.body,
				at: comment.createdAt,
				disposition: "proposed",
				completedAt: null,
				replacedBy: null,
			},
		]);
		const page = await readAsRecipient.listComments({
			id: ITEM,
			focusCommentId: hits[0]!.commentId!,
			limit: 1,
		});
		expect(page.comments.map(({ id }) => id)).toEqual([comment.id]);
		await expect(
			readAsRecipient.listComments({ id: PARENT, focusCommentId: comment.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await recipient.markTaskNewsRead({
			workItemId: ITEM,
			commentIds: [comment.id],
		});
		expect((await recipient.list({})).workMentions).toBeUndefined();
		expect((await recipient.summary({})).total).toBe(1);
		await recipient.markTaskNewsRead({
			workItemId: ITEM,
			commentIds: [later.id],
		});
		expect((await recipient.summary({})).total).toBe(0);
		await recipient.setResourceNews({ target, choice: "mute" });
		await author.addComment({ id: ITEM, body: "While muted" });
		await recipient.setResourceNews({ target, choice: "follow" });
		expect((await recipient.summary({})).total).toBe(0);

		const commentKind = { type: "inbox_kind", kind: "task_comment" } as const;
		expect(await recipient.resourceNews(commentKind)).toEqual({
			choice: "default",
			getsUpdates: true,
		});
		await recipient.setResourceNews({ target: commentKind, choice: "mute" });
		await recipient.setResourceNews({
			target: { type: "task", id: PARENT },
			choice: "follow",
		});
		await author.addComment({ id: ITEM, body: "Muted on the first task" });
		await author.addComment({ id: PARENT, body: "Muted on the second task" });
		const mentionWhileMuted = await author.addComment({
			id: ITEM,
			body: "@Member please check this.",
			pickedMentions: [{ start: 0, end: 7, userId: "recipient" }],
		});
		expect(await recipient.list({})).toMatchObject({
			total: 1,
			workMentions: [{ id: mentionWhileMuted.id, kind: "work_mention" }],
		});
		expect((await recipient.list({})).taskNews).toBeUndefined();
		expect((await bystander.resourceNews(commentKind)).getsUpdates).toBe(true);

		const proposal = await readAsRecipient.create({
			...(await fileable()),
			title: "Member's proposal",
			accountableOwnerId: "recipient",
		});
		const proposedTarget = { type: "task", id: proposal.id } as const;
		await recipient.setResourceNews({
			target: proposedTarget,
			choice: "follow",
		});
		await author.cancel({ id: proposal.id, reason: "Plans changed" });
		expect((await recipient.list({})).taskNews).toMatchObject([
			{ workItemId: proposal.id, kind: "task_cancelled" },
		]);
		const accepted = await author.create({
			title: "Task to finish",
			projectId: PROJECT_ID,
			accountableOwnerType: "tedi",
			accountableOwnerId: "tedi-nova",
		});
		await author.accept({ id: accepted.id, acceptanceContract: ACCEPTANCE });
		await recipient.setResourceNews({
			target: { type: "task", id: accepted.id },
			choice: "follow",
		});
		await client("tedi").complete({ id: accepted.id });
		const { taskNews: terminalUpdates } = await recipient.list({});
		expect(terminalUpdates).toMatchObject([
			{ workItemId: accepted.id, kind: "task_completed" },
			{ workItemId: proposal.id, kind: "task_cancelled" },
		]);
		await recipient.markInboxUpdatesRead({
			updates: terminalUpdates!.map(({ id, kind, occurredAt }) => ({
				id,
				kind,
				occurredAt,
			})),
		});
		const afterClearing = await recipient.list({});
		expect(afterClearing.taskNews).toBeUndefined();
		expect(afterClearing.workMentions).toMatchObject([
			{ id: mentionWhileMuted.id },
		]);
		await recipient.markWorkMentionRead({ commentId: mentionWhileMuted.id });
		expect((await recipient.summary({})).total).toBe(0);

		// A task someone gives the reader shows up without following it.
		const given = await author.create({
			title: "Hang the signs",
			projectId: PROJECT_ID,
			accountableOwnerType: "user",
			accountableOwnerId: "bystander",
			executorReference: { type: "human", id: "human" },
		});
		const open = await author.accept({
			id: given.id,
			acceptanceContract: ACCEPTANCE,
		});
		expect((await recipient.list({})).taskNews).toBeUndefined();
		const mine = await author.updateSpecification({
			id: given.id,
			expectedWorkItemVersion: open.version,
			accountableOwnerType: "user",
			accountableOwnerId: "recipient",
		});
		const readAsFormerOwner = clientFor({
			...context("owner"),
			user: { sub: "bystander" },
			userId: "bystander",
			userRole: "member",
		});
		const handoff = {
			eventType: "work.specification_updated",
			actorType: "user",
			actorId: "owner-1",
			occurredAt: mine.updatedAt,
			payload: {
				ownerChange: {
					from: { type: "user", id: "bystander" },
					to: { type: "user", id: "recipient" },
				},
			},
		};
		for (const reader of [readAsFormerOwner, readAsRecipient]) {
			expect((await reader.listEvents({ id: given.id })).events).toContainEqual(
				expect.objectContaining({
					...handoff,
					payload: expect.objectContaining(handoff.payload),
				}),
			);
		}
		const news = (await recipient.list({})).taskNews;
		expect(news).toMatchObject([
			{ workItemId: given.id, kind: "task_assigned", title: "Hang the signs" },
		]);
		expect((await recipient.summary({})).total).toBe(1);
		expect((await bystander.list({})).taskNews).toBeUndefined();
		await recipient.markTaskNewsRead({
			workItemId: given.id,
			eventId: news![0]!.id,
		});
		expect((await recipient.summary({})).total).toBe(0);
		await author.addComment({ id: ITEM, body: "Still muted" });
		await recipient.setResourceNews({ target: commentKind, choice: "default" });
		expect((await recipient.summary({})).total).toBe(0);
		const resumed = await author.addComment({
			id: ITEM,
			body: "After restoring",
		});
		await recipient.setResourceNews({ target: commentKind, choice: "default" });
		expect((await recipient.list({})).taskNews).toMatchObject([
			{ id: resumed.id, kind: "task_comment" },
		]);
		await recipient.markTaskNewsRead({ workItemId: ITEM, eventId: resumed.id });
		// Filing the task differently is no news; asking for more is.
		const filed = await author.updateSpecification({
			id: given.id,
			expectedWorkItemVersion: mine.version,
			priority: "high",
		});
		expect((await recipient.summary({})).total).toBe(0);
		const changed = await author.updateSpecification({
			id: given.id,
			expectedWorkItemVersion: filed.version,
			description: "Also on the stairs",
		});
		expect((await recipient.list({})).taskNews).toMatchObject([
			{ workItemId: given.id, kind: "task_changed" },
		]);
		const handedIn = await readAsRecipient.handInHumanTask({
			id: given.id,
			expectedVersion: changed.version,
			note: "Three doors done",
		});
		await author.sendBackHandIn({
			id: given.id,
			expectedHandInVersion: handedIn.version,
			reason: "Add the kitchen",
		});
		expect((await recipient.list({})).taskNews).toMatchObject([
			{ workItemId: given.id, kind: "task_sent_back" },
		]);
		await recipient.setResourceNews({
			target: { type: "task", id: given.id },
			choice: "mute",
		});
		expect((await recipient.summary({})).total).toBe(0);

		// Given on creation: accepting it is the news, then stopping it.
		const direct = await author.create({
			title: "Count the lamps",
			projectId: PROJECT_ID,
			accountableOwnerType: "user",
			accountableOwnerId: "recipient",
			executorReference: { type: "human", id: "human" },
		});
		await author.accept({ id: direct.id, acceptanceContract: ACCEPTANCE });
		expect((await recipient.list({})).taskNews).toMatchObject([
			{ workItemId: direct.id, kind: "task_assigned" },
		]);
		await author.cancel({ id: direct.id, reason: "Plans changed" });
		expect((await recipient.list({})).taskNews).toMatchObject([
			{ workItemId: direct.id, kind: "task_cancelled" },
		]);
		expect((await bystander.list({})).taskNews).toBeUndefined();
	});

	it("tells the person who does a task once when its due day comes, and again when it moves", async () => {
		const author = clientFor(context("owner"));
		const file = await fileable();
		await exec(`INSERT INTO organization_members(id, organization_id, user_id, email, role, status) VALUES
			('recipient','${ORG_ID}','recipient','recipient@test','member','active'),
			('bystander','${ORG_ID}','bystander','bystander@test','member','active')`);
		const recipient = inbox("recipient");
		const create = async (dueDate: string, tedi = false) => {
			const { id } = await author.create({
				...file,
				title: `Due ${dueDate}`,
				dueDate,
				accountableOwnerType: "user",
				accountableOwnerId: "recipient",
				executorReference: tedi
					? { type: "tedi", id: "tedi-nova" }
					: { type: "human", id: "human" },
			});
			return author.accept({ id, acceptanceContract: ACCEPTANCE });
		};
		const task = await create("2031-05-10");
		await create("2031-05-11");
		await create("2031-05-01");
		await create("2031-05-10", true);
		await recipient.markAllRead({});
		// The day begins for the reader after everything above happened.
		const on = async (day: string) => {
			const today = { day, instant: new Date().toISOString() };
			const { taskNews, total } = await recipient.list({ today });
			expect((await recipient.summary({ today })).total).toBe(total);
			return (taskNews ?? []).map(({ id, kind, workItemId, dueDate }) => ({
				id,
				kind,
				workItemId,
				dueDate,
			}));
		};
		// Eight days late is no longer news; the task stays in the lists.
		expect(await on("2031-05-09")).toEqual([]);
		const [due, ...rest] = await on("2031-05-10");
		expect(rest).toEqual([]);
		expect(due).toMatchObject({
			kind: "task_due",
			workItemId: task.id,
			dueDate: "2031-05-10",
		});
		const today = { day: "2031-05-10", instant: new Date().toISOString() };
		expect((await inbox("bystander").list({ today })).taskNews).toBeUndefined();
		expect((await recipient.list({})).taskNews).toBeUndefined();
		await recipient.markTaskNewsRead({ workItemId: task.id, eventId: due!.id });
		expect((await recipient.list({ today })).taskNews).toBeUndefined();

		// Moving it is news at once, and again on its new day.
		await author.updateSpecification({
			id: task.id,
			expectedWorkItemVersion: task.version,
			dueDate: "2031-05-12",
		});
		expect((await recipient.list({})).taskNews).toMatchObject([
			{ workItemId: task.id, kind: "task_changed" },
		]);
		await recipient.markAllRead({});
		expect((await on("2031-05-11")).map((row) => row.dueDate)).toEqual([
			"2031-05-11",
		]);
		// The other task was accepted after its due day began: no reminder.
		expect((await on("2031-05-12")).map((row) => row.dueDate)).toEqual([
			"2031-05-12",
		]);
	});

	it("lets the member who does a task move only its dates, and tells the giver once", async () => {
		const author = clientFor(context("owner"));
		const file = await fileable();
		await exec(`INSERT INTO organization_members(id, organization_id, user_id, email, role, status) VALUES
			('recipient','${ORG_ID}','recipient','recipient@test','member','active'),
			('bystander','${ORG_ID}','bystander','bystander@test','member','active')`);
		const as = (id: string) =>
			clientFor({
				...context("owner"),
				user: { sub: id },
				userId: id,
				userRole: "member",
			});
		const { id } = await author.create({
			...file,
			title: "Water the plants",
			dueDate: "2031-05-10",
			accountableOwnerId: "recipient",
			executorReference: { type: "human", id: "human" },
		});
		const { version } = await author.accept({
			id,
			acceptanceContract: ACCEPTANCE,
		});
		const move = {
			id,
			expectedWorkItemVersion: version,
			dueDate: "2031-05-12",
		};
		await expect(as("bystander").updateSpecification(move)).rejects.toThrow();
		await expect(
			as("recipient").updateSpecification({ ...move, deadline: "2031-06-01" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const first = await as("recipient").updateSpecification({
			...move,
			dueDate: "2031-05-11",
		});
		const moved = await as("recipient").updateSpecification({
			...move,
			expectedWorkItemVersion: first.version,
		});
		const giver = inbox("owner-1");
		const news = (await giver.list({})).taskNews;
		expect(news).toMatchObject([
			{
				workItemId: id,
				kind: "task_dates_moved",
				actorId: "recipient",
				dates: { dueDate: { from: "2031-05-10", to: "2031-05-12" } },
			},
		]);
		expect((await inbox("bystander").list({})).taskNews).toBeUndefined();
		await giver.markTaskNewsRead({ workItemId: id, eventId: news![0]!.id });
		expect((await giver.summary({})).total).toBe(0);
		// The giver moving it is news for the person who does it, not for them.
		await author.updateSpecification({
			id,
			expectedWorkItemVersion: moved.version,
			dueDate: "2031-05-13",
		});
		expect((await giver.summary({})).total).toBe(0);
	});

	it("keeps one open copy of a repeating task and stops when told", async () => {
		const author = clientFor(context("owner"));
		const file = await fileable();
		await exec(`INSERT INTO organization_members(id, organization_id, user_id, email, role, status) VALUES
			('recipient','${ORG_ID}','recipient','recipient@test','member','active')`);
		const day = (offset: number) => moveDay(dayIn("UTC", new Date()), offset);
		const openCopies = async () =>
			(
				await listRepeatingTasks(context("owner").db, {
					orgId: ORG_ID,
					limit: 10,
					offset: 0,
				})
			).map((item) => ({
				id: item.id,
				title: item.title,
				dueDate: item.dueDate,
				owner: item.accountableOwnerId,
				projectId: item.projectId,
				version: item.version,
				startAt: item.startAt,
			}));
		const { id } = await author.create({
			...file,
			title: "Water the plants",
			description: "All of them.",
			dueDate: day(-3),
			startAt: `${day(-4)}T00:00:00.000Z`,
			accountableOwnerId: "recipient",
			executorReference: { type: "human", id: "human" },
			repeats: { cron: "0 0 * * *", timeZone: "UTC" },
		});
		await author.accept({ id, acceptanceContract: ACCEPTANCE });
		const today = { day: day(0), instant: new Date().toISOString() };
		const tick = () => continueRepeatingTasks(context("owner").db, new Date());
		// Three missed days: the same copy is due today, not three copies.
		expect(await tick()).toEqual({ moved: 1, filed: 0, failed: 0 });
		expect(await tick()).toEqual({ moved: 0, filed: 0, failed: 0 });
		expect(await openCopies()).toMatchObject([
			{ id, dueDate: day(0), startAt: `${day(-1)}T00:00:00.000Z` },
		]);
		// The move itself is no reason to leave out today's reminder.
		expect((await inbox("recipient").list({ today })).taskNews).toMatchObject(
			expect.arrayContaining([
				expect.objectContaining({ kind: "task_due", workItemId: id }),
			]),
		);
		await author.complete({ id });
		expect(await tick()).toEqual({ moved: 0, filed: 0, failed: 0 });
		const [next, ...others] = await openCopies();
		expect(others).toEqual([]);
		expect(next).toMatchObject({
			title: "Water the plants",
			dueDate: day(1),
			startAt: `${day(0)}T00:00:00.000Z`,
			owner: "recipient",
			projectId: file.projectId,
		});
		expect(next!.id).not.toBe(id);
		// The new copy is not told as a task somebody just gave.
		expect(
			((await inbox("recipient").list({})).taskNews ?? []).filter(
				(row) => row.workItemId === next!.id,
			),
		).toEqual([]);
		await author.updateSpecification({
			id: next!.id,
			planning: { repeats: null },
		});
		await author.complete({ id: next!.id });
		expect(await openCopies()).toEqual([]);
		await expect(
			author.create({
				...file,
				title: "For a tedi",
				dueDate: day(1),
				executorReference: { type: "tedi", id: "tedi-nova" },
				repeats: { cron: "0 0 * * *", timeZone: "UTC" },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("hands off a human repeat without losing its first new date after an interruption", async () => {
		const author = clientFor(context("owner"));
		const db = context("owner").db;
		const today = dayIn("UTC", new Date());
		const day = (offset: number) => moveDay(today, offset);
		const { id } = await author.create({
			...(await fileable()),
			title: "Check the weekly report",
			description: "Use the old source.",
			dueDate: day(-1),
			executorReference: { type: "human", id: "human" },
			repeats: { cron: "0 0 * * *", timeZone: "UTC" },
		});
		const accepted = await author.accept({
			id,
			acceptanceContract: ACCEPTANCE,
		});
		const firstDue = day(4);
		const weekday = new Date(firstDue).getUTCDay();
		const request = {
			id,
			expectedWorkItemVersion: accepted.version,
			requestId: crypto.randomUUID(),
			confirmedTargets: true as const,
			periodStart: today,
			firstDue,
			repeats: { cron: `0 0 * * ${weekday}`, timeZone: "UTC" },
			description: "Use https://example.test/new-source",
			doneLooksLike: "Save to https://example.test/new-output",
		};
		await expect(
			author.handOffRepeat({ ...request, periodStart: day(1) }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const saved = await author.handOffRepeat(request);
		expect(await author.handOffRepeat(request)).toMatchObject({
			version: saved.version,
		});
		const list = () =>
			listRepeatingTasks(db, { orgId: ORG_ID, limit: 10, offset: 0 });
		const afterInterruption = new Date(`${day(40)}T12:00:00.000Z`);
		await continueRepeatingTasks(db, afterInterruption);
		expect(await list()).toMatchObject([{ id, dueDate: day(-1) }]);

		// End the old task but interrupt before the API's next-copy call.
		await completeWorkItem(db, {
			orgId: ORG_ID,
			workItemId: id,
			actor: { type: "user", id: "owner-1" },
			expectedWorkItemVersion: saved.version,
		});
		expect(await list()).toEqual([]);
		expect(await continueRepeatingTasks(db, afterInterruption)).toEqual({
			moved: 0,
			filed: 1,
			failed: 0,
		});
		expect(await continueRepeatingTasks(db, afterInterruption)).toEqual({
			moved: 0,
			filed: 0,
			failed: 0,
		});
		const opened = await list();
		expect(opened).toHaveLength(1);
		expect(opened[0]).toMatchObject({
			dueDate: firstDue,
			executorType: "human",
			description: request.description,
			acceptanceContract: { doneLooksLike: request.doneLooksLike },
			metadata: { repeatOf: id, repeats: request.repeats },
		});
		expect((await author.getById({ id, view: "item" })).workItem).toMatchObject(
			{
				disposition: "completed",
				description: "Use the old source.",
				metadata: { repeatHandoff: { nextId: opened[0]!.id } },
			},
		);
	});

	it("has the same tedi do a finished task again, once for each due day", async () => {
		const owner = clientFor(context("owner"));
		const db = context("owner").db;
		const starts: { person: unknown; atDesk: boolean; input: unknown }[] = [];
		proposalStartTestHooks.use({
			async delegate(person, input) {
				starts.push({
					person: person.userId,
					atDesk: isStartedByPerson(person),
					input,
				});
				return {
					runId: input.idempotencyKey,
					status: "queued",
					conversationId: null,
				};
			},
			planFactory: vi.fn(),
			createDocument: vi.fn(),
		});
		onTestFinished(() => proposalStartTestHooks.reset());
		await exec(`${signInIdentities({ "owner-1": "owner-1", recipient: "recipient" })}
			INSERT INTO organization_members(id, organization_id, user_id, email, role, status) VALUES
			('recipient','${ORG_ID}','recipient','recipient@test','member','active');
			UPDATE tedis SET scope='organization' WHERE id='tedi-nova'`);
		const { id } = await owner.create({
			...(await fileable()),
			title: "Weekly summary",
			description: "Sum up the week.",
			executorReference: { type: "tedi", id: "tedi-nova" },
		});
		await owner.accept({ id, acceptanceContract: ACCEPTANCE });
		await owner.complete({ id });
		starts.length = 0;
		const zone = "America/New_York";
		const day = (offset: number) => moveDay(dayIn(zone, new Date()), offset);
		const daily = {
			id,
			repeats: { cron: "0 0 * * *", timeZone: zone },
			dueDate: day(1),
		};
		const member = clientFor({
			...context("owner"),
			user: { sub: "recipient" },
			userId: "recipient",
			userRole: "member",
		} as BaseContext);
		for (const caller of [member, client("tedi")])
			await expect(caller.repeat(daily)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		expect((await owner.getById({ id })).canRepeat).toBe(true);
		const next = await owner.repeat(daily);
		await expect(owner.repeat(daily)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(next).toMatchObject({
			title: "Weekly summary",
			description: "Sum up the week.",
			disposition: "accepted",
			executorType: "tedi",
			executorId: "tedi-nova",
			dueDate: day(1),
			acceptanceContract: { doneLooksLike: "Report saved" },
		});
		// It starts as its day begins where the person is, not in UTC.
		expect(dayIn(zone, new Date(next.startAt!))).toBe(day(1));
		expect(dayIn(zone, new Date(Date.parse(next.startAt!) - 1))).toBe(day(0));
		const finished = await owner.getById({ id });
		expect(finished.canRepeat).toBe(false);
		expect(finished.repeatRuns?.map((run) => run.id)).toEqual([next.id, id]);
		const env = {} as CloudflareEnv;
		const tick = async () => {
			await continueRepeatingTasks(db, new Date());
			return startRepeatingTediTasks(env, db, new Date());
		};
		const idle = { started: 0, waiting: 0, notStarted: 0 };
		expect(await tick()).toEqual(idle);
		// Paused: its day comes and goes, and nothing starts.
		await owner.updateSpecification({
			id: next.id,
			dueDate: day(0),
			planning: { repeatsPaused: true },
		});
		await sql("UPDATE work_items SET due_date=$2 WHERE id=$1", [
			next.id,
			day(-2),
		]);
		expect(await tick()).toEqual(idle);
		const resumed = await owner.updateSpecification({
			id: next.id,
			planning: { repeatsPaused: null },
		});
		expect(resumed.dueDate).toBe(day(0));
		expect(await tick()).toEqual({ ...idle, started: 1 });
		expect(await tick()).toEqual(idle);
		expect(starts).toMatchObject([
			{
				person: "owner-1",
				// Nobody is there, so a write cannot borrow the person's account.
				atDesk: false,
				input: { tediId: "tedi-nova", workItemId: next.id },
			},
		]);
		// Its result closes it, and the next run is a task of its own.
		await owner.complete({ id: next.id });
		const [open] = await listRepeatingTasks(db, {
			orgId: ORG_ID,
			limit: 10,
			offset: 0,
		});
		expect(open).toMatchObject({
			executorType: "tedi",
			executorId: "tedi-nova",
			dueDate: day(1),
		});
		// The person who set it is gone: say so on the task, start nothing.
		await owner.updateSpecification({ id: open!.id, dueDate: day(0) });
		await exec(
			"UPDATE organization_members SET role='member' WHERE user_id='owner-1'",
		);
		expect(await tick()).toEqual({ ...idle, notStarted: 1 });
		expect(starts).toHaveLength(1);
		await exec(
			"UPDATE organization_members SET role='owner' WHERE user_id='owner-1'",
		);
		expect((await owner.getById({ id: open!.id })).tediStart?.failure).toMatch(
			/can no longer start it/,
		);
		// Stopping takes back the run that has not started.
		const stopped = await owner.updateSpecification({
			id: open!.id,
			planning: { repeats: null },
		});
		expect(stopped.disposition).toBe("cancelled");
		expect((await owner.getById({ id: next.id })).canRepeat).toBe(true);
		// Every run stays within reach, also those filed at the same moment.
		await sql(
			`INSERT INTO work_items (id, org_id, title, disposition, executor_type, executor_id, metadata, admission_spec_revision, created_at, updated_at)
			SELECT ('b1000000-0000-4000-8000-' || lpad(n::text, 12, '0')), org_id, title, 'completed', executor_type, executor_id, metadata, admission_spec_revision, created_at, updated_at
			FROM work_items, generate_series(1, 45) AS n WHERE id = $1`,
			[next.id],
		);
		const newest = await owner.getById({ id: next.id });
		const seen = newest.repeatRuns!.map((run) => run.id);
		expect(seen).toHaveLength(20);
		let cursor = newest.repeatRunsNextCursor;
		while (cursor) {
			const page = await owner.listRepeatRuns({ id: next.id, cursor });
			seen.push(...page.runs.map((run) => run.id));
			cursor = page.nextCursor;
		}
		expect(seen).toHaveLength(48);
		expect(new Set(seen).size).toBe(48);
		expect(seen.at(-1)).toBe(id);
	});

	it("lets a member repeat only a task they made for themselves", async () => {
		const file = await fileable();
		await exec(`INSERT INTO organization_members(id, organization_id, user_id, email, role, status) VALUES
			('recipient','${ORG_ID}','recipient','recipient@test','member','active')`);
		const owner = clientFor(context("owner"));
		const member = clientFor({
			...context("owner"),
			user: { sub: "recipient" },
			userId: "recipient",
			userRole: "member",
		} as BaseContext);
		const task = {
			...file,
			title: "Water the plants",
			dueDate: dayIn("UTC", new Date()),
			accountableOwnerId: "recipient",
			executorReference: { type: "human" as const, id: "human" },
		};
		const daily = { repeats: { cron: "0 0 * * *", timeZone: "UTC" } };
		const [own, given] = [await member.create(task), await owner.create(task)];
		for (const { id } of [own, given])
			await owner.accept({ id, acceptanceContract: ACCEPTANCE });
		await member.updateSpecification({ id: own.id, planning: daily });
		await owner.complete({ id: own.id });
		const [copy] = await listRepeatingTasks(context("owner").db, {
			orgId: ORG_ID,
			limit: 10,
			offset: 0,
		});
		expect((await member.getById({ id: copy!.id })).canSetRepeat).toBe(true);
		await member.updateSpecification({
			id: copy!.id,
			planning: { repeats: null },
		});
		expect((await member.getById({ id: given.id })).canSetRepeat).toBe(false);
		for (const change of [
			{ id: given.id, planning: daily },
			{ id: copy!.id, planning: { ...daily, size: "small" as const } },
		])
			await expect(member.updateSpecification(change)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
	});

	it("brings a list in once, and takes back only what nobody touched", async () => {
		const { projectId } = await fileable();
		await exec(`INSERT INTO organization_members(id, organization_id, user_id, email, role, status) VALUES
			('recipient','${ORG_ID}','recipient','recipient@test','member','active')`);
		const owner = clientFor(context("owner"));
		const member = clientFor({
			...context("owner"),
			user: { sub: "recipient" },
			userId: "recipient",
			userRole: "member",
		} as BaseContext);
		const tasks = ["one", "two", "three"].map((title) => ({
			key: `trello:${title}`,
			title,
			dueDate: "2027-01-15",
			...(title !== "three" ? { ownerId: "recipient" } : {}),
			...(title === "two"
				? {
						comments: [
							{
								body: "Earlier @recipient",
								author: "Sam River",
								date: "2026-12-12T13:45:00Z",
							},
							{ body: "Undated follow-up" },
						],
					}
				: {}),
		}));
		const first = { importId: crypto.randomUUID(), name: "board.csv" };
		const added = await owner.importTasks({ ...first, projectId, tasks });
		expect(added).toMatchObject({
			accepted: true,
			results: tasks.map(() => ({ status: "added" })),
		});
		// Sent again after a cut connection, and the same file another day.
		expect(await owner.importTasks({ ...first, projectId, tasks })).toEqual(
			added,
		);
		const second = { importId: crypto.randomUUID(), name: "board.csv" };
		expect(
			(await member.importTasks({ ...second, projectId, tasks })).results,
		).toEqual(added.results.map((row) => ({ ...row, status: "already_here" })));
		expect(
			await owner.findImportedTasks({ keys: ["trello:two", "trello:new"] }),
		).toEqual({ known: ["trello:two"] });
		const rows = await sql(
			"SELECT title, disposition, executor_type, accountable_owner_id FROM work_items ORDER BY title",
		);
		expect(rows).toEqual(
			[
				["one", "recipient"],
				["three", "owner-1"],
				["two", "recipient"],
			].map(([title, accountable_owner_id]) => ({
				title,
				disposition: "accepted",
				executor_type: "human",
				accountable_owner_id,
			})),
		);
		expect((await inbox("recipient").list({})).taskNews ?? []).toEqual([]);
		const history = await owner.listComments({
			id: added.results[1]!.workItemId,
			order: "oldest",
		});
		expect(
			history.comments.filter(({ authorType }) => authorType === "imported"),
		).toMatchObject([
			{
				body: "Earlier @recipient",
				authorType: "imported",
				authorId: null,
				metadata: {
					sourceAuthor: "Sam River",
					sourceDate: "2026-12-12T13:45:00Z",
				},
				createdAt: "2026-12-12T13:45:00.000Z",
			},
			{ authorType: "imported", body: "Undated follow-up" },
		]);
		expect(history.ownCommentIds ?? []).toEqual([]);

		await member.addComment({ id: added.results[0]!.workItemId, body: "Mine" });
		// A member cannot take back tasks an owner brought in.
		expect(await member.undoTaskImport({ importId: first.importId })).toEqual({
			undone: 0,
			remaining: 0,
			kept: 3,
		});
		expect(await owner.listTaskImports()).toMatchObject({
			imports: [{ importId: first.importId, total: 3, open: 2 }],
		});
		expect(await owner.undoTaskImport({ importId: first.importId })).toEqual({
			undone: 2,
			remaining: 0,
			kept: 1,
		});
		const again = await member.importTasks({ ...second, projectId, tasks });
		expect(again.accepted).toBe(false);
		expect(again.results.map(({ status }) => status)).toEqual([
			"already_here",
			"added",
			"added",
		]);
		expect(await member.undoTaskImport({ importId: second.importId })).toEqual({
			undone: 2,
			remaining: 0,
			kept: 0,
		});
	});

	it("saves a whole preview or refuses it when another import takes a row", async () => {
		const { projectId } = await fileable();
		const otherProjectId = crypto.randomUUID();
		await seedProject({ id: otherProjectId, key: "OTHER" });
		const owner = clientFor(context("owner"));
		const shared = Array.from({ length: 21 }, (_, index) => ({
			key: `shared:${index}`,
			title: `Shared task ${index + 1}`,
		}));
		const books = [projectId, otherProjectId].map((destination, index) => ({
			importId: crypto.randomUUID(),
			name: "Tasks",
			projectId: destination,
			matchPreview: true,
			tasks: [
				{ key: `unique:${index}`, title: "Project-specific task" },
				...shared,
			],
		}));
		const keys = books.flatMap(({ tasks }) => tasks.map(({ key }) => key));
		expect(await owner.findImportedTasks({ keys })).toEqual({ known: [] });

		const results = await Promise.allSettled(
			books.map((book) => owner.importTasks(book)),
		);
		const winnerIndex = results.findIndex(
			({ status }) => status === "fulfilled",
		);
		const winner = results[winnerIndex];
		if (winner?.status !== "fulfilled")
			throw new Error("Neither preview was saved");
		const winnerBook = books[winnerIndex]!;
		expect(winner.value.results).toHaveLength(22);
		expect(results[1 - winnerIndex]).toMatchObject({
			status: "rejected",
			reason: {
				code: "CONFLICT",
				message: expect.stringContaining("Check the updated list"),
			},
		});
		expect(
			await sql(
				"SELECT project_id, disposition, count(*)::int AS tasks FROM work_items GROUP BY 1, 2",
			),
		).toEqual([
			{ project_id: winnerBook.projectId, disposition: "accepted", tasks: 22 },
		]);
		expect(await owner.importTasks(winnerBook)).toEqual(winner.value);
		expect(
			await owner.findImportedTasks({ keys: shared.map(({ key }) => key) }),
		).toEqual({
			known: shared.map(({ key }) => key),
		});
	});

	it("maps a preview to an open group only in the destination project", async () => {
		const { projectId } = await fileable();
		const owner = clientFor(context("owner"));
		const { id: groupId } = await owner.createCase({
			projectId,
			title: "In review",
			kind: "delivery",
			accountableOwnerType: "user",
			accountableOwnerId: "owner-1",
		});
		const request = {
			importId: crypto.randomUUID(),
			name: "Board",
			projectId,
			matchPreview: true,
			tasks: [
				{
					key: "board:1",
					title: "Check the quote",
					priority: "high" as const,
					groupId,
					comments: [{ body: "Imported once" }],
				},
			],
		};
		await expect(
			owner.importTasks({ ...request, projectId: crypto.randomUUID() }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		const result = await owner.importTasks(request);
		expect(await owner.importTasks(request)).toEqual(result);
		expect(
			await sql("SELECT case_id, work_item_id FROM work_case_items"),
		).toEqual([
			{ case_id: groupId, work_item_id: result.results[0]!.workItemId },
		]);
		expect(
			await owner.getById({ id: result.results[0]!.workItemId }),
		).toMatchObject({
			workItem: { priority: "high", disposition: "accepted", handedInAt: null },
			epics: [{ id: groupId }],
		});
		expect(
			(
				await owner.listComments({ id: result.results[0]!.workItemId })
			).comments.filter(({ authorType }) => authorType === "imported"),
		).toHaveLength(1);

		const tediContext = context("tedi");
		tediContext.tediScopes = [
			"mcp:messaging.read",
			"mcp:messaging.write",
			"mcp:work.read",
			"mcp:work.write",
		];
		const tedi = clientFor(tediContext);
		expect((await tedi.listCases({ projectId })).data).toMatchObject([
			{ id: groupId },
		]);
		const named = await tedi.importTasks({
			...request,
			importId: crypto.randomUUID(),
			tasks: [{ ...request.tasks[0]!, key: "board:2", ownerId: "owner-1" }],
		});
		expect(named.accepted).toBe(false);
		expect(
			await owner.getById({ id: named.results[0]!.workItemId }),
		).toMatchObject({
			workItem: { priority: "high", disposition: "proposed" },
			epics: [{ id: groupId }],
			comments: expect.arrayContaining([
				expect.objectContaining({ authorType: "imported", authorId: null }),
			]),
		});
	});

	it.each(["new", "existing", "with other work"] as const)(
		"undo archives an empty project created by the import only (%s)",
		async (kind) => {
			const ownerContext = context("owner");
			const owner = clientFor(ownerContext);
			const projects = createRouterClient(projectsContractRouter, {
				context: ownerContext,
			});
			const importId = crypto.randomUUID();
			const importProject = await projects.create({
				key: "BOARD",
				name: "Team board",
				objectiveId: OBJECTIVE_ID,
				taskImportId: kind === "existing" ? undefined : importId,
			});
			const tasks = Array.from({ length: 21 }, (_, index) => ({
				key: `board:${index}`,
				title: `Task ${index}`,
			}));
			const batch = {
				importId,
				name: "board.csv",
				projectId: importProject.id,
			};
			await owner.importTasks({ ...batch, tasks: tasks.slice(0, 20) });
			await owner.importTasks({ ...batch, tasks: tasks.slice(20) });
			if (kind === "with other work")
				await seed({
					id: ITEM,
					projectId: importProject.id,
					disposition: "completed",
				});

			expect(await owner.listTaskImports()).toMatchObject({
				imports: [{ importId, open: 21 }],
			});
			expect(await owner.undoTaskImport({ importId })).toEqual({
				undone: 20,
				remaining: 1,
				kept: 0,
			});
			expect(await projects.get({ id: importProject.id })).toMatchObject({
				status: "active",
			});
			expect(await owner.undoTaskImport({ importId })).toEqual({
				undone: 1,
				remaining: 0,
				kept: 0,
				...(kind === "new" ? { archivedProjectName: importProject.name } : {}),
			});
			expect(await projects.get({ id: importProject.id })).toMatchObject({
				status: kind === "new" ? "archived" : "active",
			});
		},
	);

	it("wakes picked and typed tedis without matching picked text by name", async () => {
		const id = "5e313537-f308-4839-8699-6cf78d255619";
		await seed({ id });
		await exec(`UPDATE tedis SET name='Harbor Ops', scope='organization' WHERE id='tedi-nova';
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
		expect(requests).toHaveLength(2);
		expect(requests).toEqual(
			expect.arrayContaining(
				["tedi-nova", "scout"].map((tediId) =>
					expect.objectContaining({
						client_request_id: `work-comment-mention:${mixed.id}:${tediId}`,
						// The runtime refuses a Work Item id without its Home run.
						metadata: {
							source: "work_comment_mention",
							commentId: mixed.id,
						},
					}),
				),
			),
		);
	});

	it.each([
		{
			kind: "run.failed" as const,
			payload: {
				reason: "llm_error",
				error:
					"workflow errored before terminal: Inference blocked by billing policy: monthly_credit_limit_reached — 3 credits left\nprivate diagnostic",
			},
			authorType: "system",
			body: "Nova couldn’t answer because the organization doesn’t have enough Tedix credits. Ask an owner to add credits in Billing, then mention the tedi again.",
		},
		{
			kind: "message.completed" as const,
			payload: {
				role: "assistant",
				content: "Yes, it looks right to me.",
			},
			authorType: "tedi",
			body: "Yes, it looks right to me.",
		},
	])(
		"shows a mentioned tedi's $kind on the original task once after replay",
		async ({ kind, payload, authorType, body }) => {
			await seed({ id: ITEM });
			await seed({ id: PARENT });
			await exec("UPDATE tedis SET scope='organization' WHERE id='tedi-nova'");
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
			const task = clientFor(owner);
			const mention = await task.addComment({
				id: ITEM,
				body: "@Nova Can you check this?",
			});
			await Promise.all(wakes);
			const request = await fetch.mock.calls[0]![0].json<{
				client_request_id: string;
				session_key: string;
			}>();
			const runtimeContext = context("tedi");
			runtimeContext.authType = "service-binding";
			runtimeContext.tediScopes = ["tedis:write"];
			runtimeContext.headers.set("X-Tedix-Caller", "brain-bridge");
			runtimeContext.headers.set(
				"X-Tedix-Caller-Source",
				"http-platform-client",
			);
			const runtime = createRouterClient(cognitiveRuntimeContractRouter, {
				context: runtimeContext,
			});
			const outcome = {
				tediId: "tedi-nova",
				kind,
				runId: buildRuntimeRunId({
					tediId: "tedi-nova",
					turnKey: request.client_request_id,
					surface: "mcp",
				}),
				conversationId: `nova:${request.session_key}`,
				payload,
			};
			if (kind === "message.completed") {
				const untrusted = createRouterClient(cognitiveRuntimeContractRouter, {
					context: context("tedi"),
				});
				// Only the runtime itself may speak for the tedi on the task.
				await untrusted
					.recordEvent({ ...outcome, payload: { ...payload, content: "No" } })
					.catch(() => {});
				expect((await task.listComments({ id: ITEM })).comments).toHaveLength(
					1,
				);
			}
			await runtime.recordEvent({
				...outcome,
				conversationId: `nova:work:${PARENT}`,
			});
			expect((await task.listComments({ id: PARENT })).comments).toEqual([]);
			if (kind === "run.failed")
				// The runtime also completes a message for a failed turn.
				await runtime.recordEvent({
					...outcome,
					kind: "message.completed",
					payload: {
						role: "assistant",
						status: "failed",
						content: "I couldn't complete that turn.",
					},
				});
			await runtime.recordEvent(outcome);
			await runtime.recordEvent(outcome);
			const { comments } = await task.listComments({
				id: ITEM,
				order: "oldest",
			});
			expect(comments).toMatchObject([
				{ id: mention.id },
				{
					authorType,
					body,
					metadata: { commentId: mention.id, runId: outcome.runId },
				},
			]);
		},
	);

	it("saves progress and ordinary owner tool comments without steering the active Attempt", async () => {
		await seed({ id: ITEM, disposition: "accepted" });
		await allowDirectAttemptSeeds();
		await sql(
			"UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner-1' WHERE id=$1",
			[ITEM],
		);
		await exec(`
			INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id,metadata,created_at,updated_at)
			VALUES ('agent','${ORG_ID}','fixture','Fixture','active','api_key','fixture-key','user','owner-1','{}','${AT}','${AT}');
			INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
			VALUES ('session','${ORG_ID}','agent','codex:fixture','codex','fixture','fixture','fixture','fixture','explicit','${AT}','${AT}');
		`);
		await sql(
			"INSERT INTO work_attempts (id, work_item_id, org_id, executor_type, executor_id, executor_session_id, external_session_key, runtime_state, attempt_number, started_at, heartbeat_at, expires_at) VALUES ('attempt', $1, $2, 'external_agent', 'agent', 'session', 'codex:fixture', 'running', 1, $3, $4, $5)",
			[ITEM, ORG_ID, AT, AT, inDays(1)],
		);
		const owner = context("owner");
		owner.headers.set("X-Tedix-Mcp-Tool-Id", "add_work_item_comment");
		const ownerTool = clientFor(owner);

		const note = await ownerTool.addComment({
			id: ITEM,
			body: "Checks started",
		});
		const progress = await ownerTool.addComment({
			id: ITEM,
			body: "Checks passed",
			metadata: { decisionImpact: "progress" },
			requestOwnerUpdate: true,
		});
		const agent = await client("tedi").addComment({
			id: ITEM,
			body: "Peer review started",
			requestOwnerUpdate: true,
		});
		expect(note).toMatchObject({ authorType: "user", authorId: "owner-1" });
		expect(agent.authorType).toBe("tedi");

		const update = await ownerTool.addComment({
			id: ITEM,
			body: "Check the second workspace too",
			requestOwnerUpdate: true,
		});
		const saved = await ownerTool.listComments({ id: ITEM });
		expect(saved.comments.map(({ id }) => id).sort()).toEqual(
			[note.id, progress.id, agent.id, update.id].sort(),
		);
		expect(
			await sql("SELECT id FROM work_interactions WHERE work_item_id=$1", [
				ITEM,
			]),
		).toEqual([{ id: update.id }]);
		expect(
			await sql(
				"SELECT id, kind FROM work_attempt_messages WHERE attempt_id='attempt'",
			),
		).toEqual([{ id: update.id, kind: "follow_up" }]);
	});

	it("keeps lifecycle events server-authored and comment identity credential-derived", async () => {
		await seed({ id: ITEM });
		await client().addComment({
			id: ITEM,
			body: "Caller cannot forge a lifecycle event",
			metadata: { eventType: "work.completed", actorId: "owner-1" },
		});
		const rows = await sql(
			"SELECT event_type, actor_type, actor_id FROM work_events WHERE work_item_id=$1",
			[ITEM],
		);
		expect(rows).toEqual([
			{ event_type: "comment", actor_type: "system", actor_id: "apikey:key-1" },
		]);
	});
	it("treats an owner and their owner-host agent as one party for corroboration", async () => {
		const ownerHost = "77777777-7777-4777-8777-777777777777";
		const codex = "88888888-8888-4888-8888-888888888888";
		await exec(`INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id,metadata,created_at,updated_at) VALUES
			('${ownerHost}','${ORG_ID}','owner-host-0123456789ab','Plugin hosts of owner','active','owner_user','owner-1','user','owner-1','{}','${AT}','${AT}'),
			('${codex}','${ORG_ID}','codex','Codex','active','api_key','key-other','user','owner-1','{}','${AT}','${AT}')`);
		await allowDirectAttemptSeeds();
		// A finished Attempt records its outcome and finish time.
		const attempt = (
			workItemId: string,
			executorId: string,
			runtimeState: string,
		) =>
			sql(
				`INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,outcome,finished_at,attempt_number,started_at,heartbeat_at) VALUES (gen_random_uuid()::text,$1,'${ORG_ID}','external_agent',$2,'99999999-9999-4999-8999-999999999999','codex:fixture',$3::text,CASE $3::text WHEN 'finished' THEN 'succeeded' END,CASE $3::text WHEN 'finished' THEN '2026-08-20T00:30:00.000Z'::timestamptz END,1,'${AT}','${AT}')`,
				[workItemId, executorId, runtimeState],
			);
		for (const runtimeState of ["running", "finished"]) {
			const created = await client().create({
				...PURPOSE,
				title: `Owner-host ${runtimeState}`,
			});
			await attempt(created.id, ownerHost, runtimeState);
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
		await attempt(independent.id, codex, "running");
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
				`INSERT INTO work_item_comments (id, work_item_id, org_id, author_type, author_id, body, metadata, created_at) VALUES ($1, '${id}', '${ORG_ID}', 'user', 'owner-1', 'Note', $2, $3)`,
				[commentId, JSON.stringify(metadata), at],
			);
		const ids = Array.from(
			{ length: WORK_ITEM_COMMENT_PAGE_SIZE + 2 },
			(_, index) => `comment-${String(index).padStart(3, "0")}`,
		);
		const key = `0:${description}`;
		for (const [index, commentId] of ids.entries())
			await insert(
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
		expect(detail.readiness).toBeUndefined();
		// Held Work carries an internal reason that neither read may return.
		await sql(
			"UPDATE work_items SET disposition = 'accepted', dispatch_state = 'held' WHERE id = $1",
			[id],
		);
		const runState = await c.getById({ id, includeRunState: true });
		expect(runState.latestAttempt).toBeNull();
		expect(runState.readiness).toEqual({
			...(await c.getReadiness({ id })),
			derivedAt: expect.any(String),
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

		await insert("later-comment", {}, inDays(1));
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

		await seed({ id: ITEM, orgId: OTHER_ORG_ID });
		await expect(c.listComments({ id: ITEM })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	it("keeps one comment per idempotency key when writers race", async () => {
		await seed({ id: ITEM });
		const note = {
			id: ITEM,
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
			(await c.listComments({ id: ITEM })).comments.map(({ id }) => id),
		).toEqual([first.id]);
		// A losing racer must not leave evidence behind, so keys take no observation.
		await expect(
			c.addComment({
				...note,
				idempotencyKey: "routing-hold:2",
				observation: { evidenceRef: "output://proof", stance: "corroborates" },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(
			await sql(
				"SELECT count(*)::int AS n FROM work_events WHERE work_item_id = $1",
				[ITEM],
			),
		).toEqual([{ n: 1 }]);
	});
	it("uses the canonical user identity to filter personal activity", async () => {
		await seed({ id: "personal-work", title: "Personal finding" });
		await exec(`UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner-1' WHERE id='personal-work';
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
	it("uses the signed chat viewer's report scope for counts, buckets and evidence", async () => {
		await seedProject({ objective: OBJECTIVE_ID });
		await seed({ id: ITEM, projectId: PROJECT_ID, objectiveId: OBJECTIVE_ID });
		await seed({
			id: PARENT,
			projectId: PROJECT_ID,
			objectiveId: OBJECTIVE_ID,
		});
		await exec(`INSERT INTO organization_members(id,organization_id,user_id,email,role,status)
			VALUES ('m2','${ORG_ID}','member-id','member@test','member','active');
		${signInIdentities({ "member-id": "member-sub" })}
			INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
			VALUES ('agent','${ORG_ID}','agent-key','Fixture agent','api_key','fixture','user','owner-1');
			UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner-1' WHERE id='${ITEM}';
			INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at,project_id,objective_id) VALUES
			('person-owned-event','${ORG_ID}','${ITEM}','work.completed','external_agent','agent','{}','${AT}','${PROJECT_ID}','${OBJECTIVE_ID}'),
			('other-actor','${ORG_ID}','${PARENT}','work.completed','external_agent','other','{}','${AT}','${PROJECT_ID}','${OBJECTIVE_ID}')`);
		const input = {
			projectId: PROJECT_ID,
			objectiveId: OBJECTIVE_ID,
			insights: {
				from: AT,
				until: "2026-08-21T00:00:00.000Z",
				actorId: "agent",
			},
		};
		const chartInput = { ...input, limit: 3 };
		const owner = context("owner");
		const member: BaseContext = {
			...context("owner"),
			user: { sub: "member-sub", exp: Number.MAX_SAFE_INTEGER, iss: "test" },
			userId: "member-id",
			userRole: "member",
		};
		for (const viewer of [member, owner]) {
			await expect(
				clientFor(viewer).getById({ id: ITEM }),
			).resolves.toMatchObject({
				workItem: { id: ITEM },
			});
			const homeRunId = `home-${viewer.userId}`;
			const childRunId = `child-${viewer.userId}`;
			await sql(
				`INSERT INTO kernel_runtime_runs (id,organization_id,conversation_id,status,delegated_tedi_id,child_run_id,metadata)
				 VALUES ($1,$2,'chat','running','tedi-nova',$3,$4::jsonb)`,
				[homeRunId, ORG_ID, childRunId, JSON.stringify({ workItemId: PARENT })],
			);
			await admitPersonalRequest(viewer, {
				organizationId: ORG_ID,
				runId: homeRunId,
				conversationId: "chat",
				createdAt: new Date().toISOString(),
			});
			const tedi = context("tedi");
			tedi.serviceBindingPrincipal = "mcp-edge";
			tedi.headers.set("X-Tedix-Home-Run-Id", homeRunId);
			tedi.headers.set("X-Tedix-Request-Run-Id", childRunId);
			tedi.headers.set("X-Tedix-Request-Work-Item-Id", PARENT);
			const reply = await clientFor(tedi).listActivity({
				...input,
				insights: { ...input.insights, actorId: "agent-key" },
				limit: 1,
			});
			const chart = await clientFor(viewer).listActivity(chartInput);
			const report = await clientFor(viewer).listActivity({
				...input,
				eventTypes: chart.insightCards!.map(({ eventType }) => eventType),
				limit: 1,
			});
			expect(reply).toEqual(chart);
			expect(reply.insightCountsScope).toBe(
				"These counts cover recorded activity on Work you can open, within the selected filters.",
			);
			expect(reply.insightCards).toEqual(report.insightCards);
			expect(reply.insights).toEqual(report.insights);
			expect(reply.insightCards?.map((card) => card.count).sort()).toEqual([
				0, 0, 0, 0, 0, 1,
			]);
			expect(reply.events.map(({ id }) => id)).toEqual(["person-owned-event"]);
			expect(reply.insightReportUrl).toContain(
				`project=${PROJECT_ID}&goal=${OBJECTIVE_ID}&actor=%22agent%22`,
			);

			tedi.headers.set("X-Tedix-Request-Run-Id", "other-child");
			await expect(clientFor(tedi).listActivity({})).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			tedi.headers.set("X-Tedix-Request-Run-Id", childRunId);
			tedi.serviceBindingPrincipal = undefined;
			await expect(clientFor(tedi).listActivity(input)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
	});
	it("counts a workspace chat's Insights as its signed sender and refuses any other proof", async () => {
		const REVIEW = "55555555-5555-4555-8555-555555555555";
		const secret = "test-master-key";
		await seedProject();
		await seedProject({ id: REVIEW, key: "REVIEWS" });
		await seed({ id: ITEM, projectId: PROJECT_ID });
		await seed({ id: PARENT, projectId: REVIEW });
		await exec(`INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES
			('m2','${ORG_ID}','member-id','member@test','member','active'),
			('m3','${ORG_ID}','former-id','former@test','member','suspended');
		${signInIdentities({ "member-id": "member-sub", "former-id": "former-sub" })}
			INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at,project_id) VALUES
			('open-event','${ORG_ID}','${ITEM}','work.completed','tedi','tedi-nova','{}','${AT}','${PROJECT_ID}'),
			('review-event','${ORG_ID}','${PARENT}','work.completed','tedi','tedi-nova','{}','${AT}','${REVIEW}'),
			('person-event','${ORG_ID}','${ITEM}','work.completed','user','member-id','{}','${AT}','${PROJECT_ID}');
			UPDATE organization_members SET name='River Smith' WHERE id='m2';
			UPDATE tedis SET display_name='Nova Lead' WHERE id='tedi-nova'`);
		const env = {
			AGENT_REVIEW_PROJECT_ID: REVIEW,
			SECRETS_MASTER_KEY: secret,
		} as CloudflareEnv;
		const input = {
			insights: {
				from: AT,
				until: "2026-08-21T00:00:00.000Z",
				actorId: "tedi-nova",
			},
		};
		const viewer = {
			organizationId: ORG_ID,
			tediId: "tedi-nova",
			viewerSubject: "member-sub",
			workspaceId: "ws",
			conversationId: "chat",
		};
		const ask = (
			token: string,
			request: Parameters<ReturnType<typeof clientFor>["listActivity"]>[0],
			change: (tedi: BaseContext) => void = () => {},
		) => {
			const tedi = context("tedi");
			tedi.env = env;
			tedi.serviceBindingPrincipal = "mcp-edge";
			tedi.headers.set(WORKSPACE_VIEWER_HEADER, token);
			change(tedi);
			return clientFor(tedi).listActivity(request);
		};
		const refused = { code: "FORBIDDEN" };
		const token = await issueWorkspaceViewerToken(secret, viewer);

		const member: BaseContext = {
			...context("owner"),
			env,
			user: { sub: "member-sub", exp: Number.MAX_SAFE_INTEGER, iss: "test" },
			userId: "member-id",
			userRole: "member",
		};
		// Sign-in names a person without a name after their address.
		await exec(`INSERT INTO organization_members(id,organization_id,user_id,email,name,role,status)
			VALUES ('m4','${ORG_ID}','nova-person','nova@test','nova','admin','active');
		${signInIdentities({ "nova-person": "nova-sub" })}`);
		const reply = await ask(token, {
			insights: { ...input.insights, actorId: "Nova Lead" },
		});
		expect(reply).toEqual(await clientFor(member).listActivity(input));
		for (const name of ["nova", "NOVA", "@nova", "Nova tedi"])
			expect(
				await ask(token, {
					insights: { ...input.insights, actorId: name },
				}),
			).toEqual(reply);
		expect(reply.events.map(({ id }) => id)).toEqual(["open-event"]);
		expect(reply.insightReportUrl).toContain("actor=%22tedi-nova%22");

		const actorReport = (actorId: string) => ({
			insights: { ...input.insights, actorId },
		});
		const personReport = await clientFor(member).listActivity(
			actorReport("member-id"),
		);
		expect(personReport.events.map(({ id }) => id)).toEqual(["person-event"]);
		expect(personReport.insightReportUrl).toContain("actor=%22member-id%22");
		for (const name of ["River", "river SMITH"]) {
			expect(await ask(token, actorReport(name))).toEqual(personReport);
			expect(await clientFor(member).listActivity(actorReport(name))).toEqual(
				personReport,
			);
		}
		await exec(
			`UPDATE organization_members SET name='River Jones' WHERE id='m1'`,
		);
		for (const [name, message] of [
			[
				"River",
				/River Jones \(person, .+\); River Smith \(person, member-id\)/,
			],
			["former", /name was not found/],
			["no such actor", /name was not found/],
		] as const) {
			await expect(ask(token, actorReport(name))).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringMatching(message),
			});
		}

		await expect(
			ask(token, { ...input, projectId: REVIEW }),
		).rejects.toMatchObject(refused);
		// The owner can see the review project but this tedi cannot. The tedi gets
		// only the owner's own report link, which the chat chart then reads as them.
		const ownerToken = await issueWorkspaceViewerToken(secret, {
			...viewer,
			viewerSubject: "owner-1",
		});
		const owner: BaseContext = {
			...context("owner"),
			env,
			userMembershipKind: "human",
		};
		const ownReport = await clientFor(owner).listActivity(input);
		expect(ownReport.events).toHaveLength(2);
		expect(
			await ask(ownerToken, {
				insights: { ...input.insights, actorId: "nova" },
			}),
		).toEqual({
			events: [],
			truncated: false,
			insightReportUrl: ownReport.insightReportUrl,
			insightReportNotice: expect.any(String),
		});
		const personLink = await ask(ownerToken, actorReport("River Smith"));
		expect(personLink.insightReportUrl).toBe(personReport.insightReportUrl);
		expect(personLink.insightCards).toBeUndefined();
		await expect(
			ask(ownerToken, actorReport("no such actor")),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		// Where both can read the project, the tedi may quote matching counts.
		const shared = { ...input, projectId: PROJECT_ID };
		expect(await ask(ownerToken, shared)).toEqual(
			await clientFor(owner).listActivity(shared),
		);
		for (const request of [
			{ ...input, projectId: REVIEW },
			{ ...input, workItemId: PARENT },
			{ insights: { ...input.insights, until: "2026-08-20T12:00:00.000Z" } },
		])
			await expect(ask(ownerToken, request)).rejects.toMatchObject(refused);

		for (const untrusted of [
			"member-sub",
			await issueWorkspaceViewerToken("another-key", viewer),
			await issueWorkspaceViewerToken(
				secret,
				viewer,
				Math.floor(Date.now() / 1000) - 600,
			),
			...(await Promise.all(
				[
					{ tediId: "tedi-other" },
					{ organizationId: OTHER_ORG_ID },
					{ viewerSubject: "former-sub" },
					{ viewerSubject: "stranger" },
				].map((other) =>
					issueWorkspaceViewerToken(secret, { ...viewer, ...other }),
				),
			)),
		])
			for (const request of [input, {}])
				await expect(ask(untrusted, request)).rejects.toMatchObject(refused);
		await expect(
			ask(token, input, (tedi) => {
				tedi.tediId = undefined;
			}),
		).rejects.toMatchObject(refused);
		await expect(
			ask(token, input, (tedi) => {
				tedi.serviceBindingPrincipal = undefined;
			}),
		).rejects.toMatchObject(refused);
		await expect(
			ask(token, input, (tedi) => {
				tedi.headers.set("X-Tedix-Home-Run-Id", "home");
			}),
		).rejects.toMatchObject(refused);

		// Even a tedi with direct review access answers these reads as the sender.
		await sql("UPDATE projects SET lead_tedi_id = $1 WHERE id = $2", [
			"tedi-nova",
			REVIEW,
		]);
		const workAs = (viewerToken: string) => {
			const tedi = context("tedi");
			tedi.env = env;
			tedi.serviceBindingPrincipal = "mcp-edge";
			tedi.headers.set(WORKSPACE_VIEWER_HEADER, viewerToken);
			return createRouterClient(workItemsContractRouter, {
				context: tedi,
				path: ["workItems"],
			});
		};
		await expect(
			workAs(ownerToken).getById({ id: PARENT }),
		).resolves.toMatchObject({
			workItem: { id: PARENT },
		});
		await expect(workAs(token).getById({ id: PARENT })).rejects.toMatchObject(
			refused,
		);
		await expect(workAs(token).list({})).resolves.toMatchObject({
			data: [{ id: ITEM }],
			pagination: { total: 1 },
		});
	});
	it("polls activity forward only within the requested project and organization", async () => {
		const foreign = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const otherProject = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		await seedProject();
		await seed({ id: ITEM, projectId: PROJECT_ID, disposition: "accepted" });
		await seed({ id: foreign, orgId: OTHER_ORG_ID, projectId: PROJECT_ID });
		await seed({ id: otherProject });
		await exec(`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at,project_id) VALUES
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
	it("returns exact named Insights cards and a scoped Desktop report by default", async () => {
		await seedProject({ objective: OBJECTIVE_ID });
		await seed({ id: ITEM, projectId: PROJECT_ID, objectiveId: OBJECTIVE_ID });
		await exec(`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at,project_id,objective_id) VALUES
			('closed','${ORG_ID}','${ITEM}','work.completed','external_agent','agent','{}','${AT}','${PROJECT_ID}','${OBJECTIVE_ID}'),
			('closed-again','${ORG_ID}','${ITEM}','work.completed','external_agent','agent','{}','${AT}','${PROJECT_ID}','${OBJECTIVE_ID}'),
			('comment','${ORG_ID}','${ITEM}','comment','external_agent','agent','{}','${AT}','${PROJECT_ID}','${OBJECTIVE_ID}'),
			('other-actor','${ORG_ID}','${ITEM}','work.reopened','external_agent','other','{}','${AT}','${PROJECT_ID}','${OBJECTIVE_ID}'),
			('next-day','${ORG_ID}','${ITEM}','work.reopened','external_agent','agent','{}','2026-08-21T00:00:00.000Z','${PROJECT_ID}','${OBJECTIVE_ID}')`);
		const input = {
			projectId: PROJECT_ID,
			objectiveId: OBJECTIVE_ID,
			insights: {
				from: AT,
				until: "2026-08-21T00:00:00.000Z",
				actorId: "agent",
			},
			limit: 1,
		};
		const c = client();
		const result = await c.listActivity(input);
		expect(result.events).toMatchObject([
			{
				workItemId: ITEM,
				workItemUrl: `https://example.os.tedix.tech/work/items/${ITEM}`,
			},
		]);
		expect(
			result.insightCards?.map(({ label, count }) => [label, count]),
		).toEqual([
			["Changes released", 0],
			["Changes saved", 0],
			["Tasks closed", 2],
			["Runs started", 0],
			["Reviews failed", 0],
			["Tasks reopened", 0],
		]);
		expect(result.insightReportUrl).toBe(
			`https://example.os.tedix.tech/work?tab=insights&period=custom&from=2026-08-20&until=2026-08-20&project=${PROJECT_ID}&goal=${OBJECTIVE_ID}&actor=%22agent%22`,
		);
		await expect(
			c.listActivity({ ...input, eventTypes: ["work.reopened", "comment"] }),
		).resolves.toMatchObject({
			insightCards: [
				{ eventType: "work.reopened", label: "Tasks reopened", count: 0 },
			],
			insightTotals: [
				{ eventType: "work.reopened", count: 0 },
				{ eventType: "comment", count: 1 },
			],
			events: [{ id: "comment" }],
		});
		expect(result.insightCountsScope).toBeUndefined();
		const itemReport = await c.listActivity({ ...input, workItemId: ITEM });
		expect(itemReport.insightReportUrl).toBeUndefined();
	});
	it("leaves private reviews out of a tedi's feed and declines Insights without a viewer", async () => {
		const REVIEW = "55555555-5555-4555-8555-555555555555";
		const reviewItem = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		await exec(
			`INSERT INTO projects (id,org_id,key,name,created_at) VALUES ('${REVIEW}','${ORG_ID}','REVIEWS','Private reviews','${AT}')`,
		);
		await seedProject();
		await seed({ id: ITEM, projectId: PROJECT_ID });
		await seed({ id: reviewItem, projectId: REVIEW });
		await exec(`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at,project_id) VALUES
			('public-event','${ORG_ID}','${ITEM}','comment','external_agent','agent','{}','${AT}','${PROJECT_ID}'),
			('review-event','${ORG_ID}','${reviewItem}','work.completed','external_agent','agent','{}','2026-08-20T00:01:00.000Z','${REVIEW}'),
			('older-review-event','${ORG_ID}','${reviewItem}','work.completed','external_agent','agent','{}','${AT}',NULL),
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
		const input = { insights: { from: AT, until: "2026-08-21T00:00:00.000Z" } };
		const closedCount = async (ctx: BaseContext) =>
			(await clientFor(ctx).listActivity(input)).insightCards?.find(
				(card) => card.eventType === "work.completed",
			)?.count;
		await expect(closedCount(tedi)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(await closedCount(owner)).toBe(2);
	});
	it("assigns the executor an owner delegates to in a comment, but not one an organization key requests", async () => {
		const created = await client().create({
			...(await fileable()),
			title: "Guide",
		});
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
		await seed({ id: ITEM, objectiveId: OBJECTIVE_ID });
		const delegate = { id: ITEM, body: "Delegated to Codex" };
		await expect(
			client().addComment({ ...delegate, requestDelegation: true }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect((await client().getById({ id: ITEM })).comments).toHaveLength(0);
	});
	it("adds one typed dependency edge on repeated writes and reads it from the source", async () => {
		const to = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		await seed({ id: ITEM });
		await seed({ id: to });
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
	it("reports relation truncation only when more relations exist, up to the 500 cap, and pages by Work Item", async () => {
		await seed({ id: ITEM });
		await seed({ id: PARENT });
		// The targets are irrelevant to truncation, so they are left unseeded.
		await seedUnchecked(
			core.engine,
			`INSERT INTO work_item_relations (id, org_id, from_work_item_id, to_work_item_id, relation_type, created_at)
			SELECT '00000000-0000-4000-8000-' || lpad(i::text, 12, '0'), '${ORG_ID}', CASE WHEN i=502 THEN '${PARENT}' ELSE '${ITEM}' END,
				'dddddddd-dddd-4ddd-8ddd-' || lpad(i::text, 12, '0'), 'references', '${AT}' FROM generate_series(1, 502) AS n(i)`,
		);
		const c = client("owner");
		const capped = await c.listRelations({ workItemId: ITEM, limit: 501 });
		expect(capped.relations).toHaveLength(500);
		expect(capped.truncated).toBe(true);
		const last = await c.listRelations({
			workItemId: ITEM,
			limit: 1,
			offset: 500,
		});
		expect(last).toMatchObject({
			relations: [{ fromWorkItemId: ITEM }],
			truncated: false,
		});
		expect(capped.relations.every((edge) => edge.fromWorkItemId === ITEM)).toBe(
			true,
		);
		expect(
			new Set([...capped.relations, ...last.relations].map(({ id }) => id))
				.size,
		).toBe(501);
	});
	it("filters relation pages by the source Work Item's project", async () => {
		const otherProject = "55555555-5555-4555-8555-555555555555";
		const unassigned = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		await seedProject();
		await seedProject({ id: otherProject, key: "OTHER" });
		await seed({ id: ITEM, projectId: PROJECT_ID });
		await seed({ id: PARENT, projectId: otherProject });
		await seed({ id: unassigned });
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
	it("deduplicates organization corroboration across API key rotations", async () => {
		await seed({ id: ITEM });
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
			(await confirmations(ITEM)).map(({ id, evidenceRef }) => ({
				id,
				evidenceRef,
			})),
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
		for (const id of [localId, cloudId, codexId]) await seed({ id });
		await exec(`UPDATE work_items SET executor_type='external_agent', executor_id='tedi' WHERE id='${localId}';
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
			await seed({ id: row });
		await exec(`UPDATE work_items SET parent_work_item_id='${parent}' WHERE id IN ('${first}','${second}');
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
		await fileable();
		const id = (n: number) => `00000000-0000-4000-8000-00000000003${n}`;
		const [inArea, inGoal, outside, deferred, older] = [1, 2, 3, 4, 5].map(id);
		const [caseId, otherGoal] = [id(6), id(7)];
		// The other goal stays unseeded, as before.
		await exec("SET session_replication_role = replica");
		try {
			for (const [id, objectiveId, projectId, createdAt] of [
				[inArea, otherGoal, PROJECT_ID, AT],
				[inGoal, OBJECTIVE_ID, undefined, AT],
				[outside, otherGoal, undefined, AT],
				[deferred, OBJECTIVE_ID, PROJECT_ID, "2026-08-20T00:00:02.000Z"],
				[older, otherGoal, undefined, "2026-08-20T00:00:01.000Z"],
			] as const)
				await seed({
					id,
					disposition: "accepted",
					workClass: "objective",
					objectiveId,
					projectId,
					createdAt,
				});
		} finally {
			await exec("SET session_replication_role = origin");
		}
		await seed({ id: ITEM });
		await exec(`UPDATE work_items SET start_at='2999-01-01T00:00:00.000Z' WHERE id IN ('${deferred}','${older}');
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
		await sql(
			`UPDATE work_items SET start_at=NULL, work_kind='coding',
			metadata=jsonb_build_object('runBlock',jsonb_build_object('kind','capability','version',version,'reroute',false,'detail','Waiting for an executor with inventory access'))
			WHERE id IN ($1,$2)`,
			[deferred, older],
		);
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
		await exec(`UPDATE work_items SET metadata=jsonb_set(metadata, '{runBlock}',
				metadata->'runBlock' || jsonb_build_object(
				'capability', 'inventory access',
				'firstBlockedAt', '2026-08-21T00:00:00.000Z',
				'settledAt', '2026-08-22T00:00:00.000Z')) WHERE id='${older}'`);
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
	it("lists and counts waiting Checks by their open request recipient", async () => {
		await seed({ id: PARENT });
		await exec(`INSERT INTO external_agent_principals
			(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
			VALUES ('local-runner','${ORG_ID}','local-runner','Local runner','active','owner_user','owner-1','user','owner-1')`);
		const id = (n: number) => `00000000-0000-4000-8000-00000000005${n}`;
		const [person, tedi, localAgent, expired] = [id(1), id(2), id(3), id(4)];
		for (const [check, request, targetType, targetId, expiresAt] of [
			[person, id(5), "user", "owner-1", null],
			[tedi, id(6), "tedi", "tedi-nova", null],
			[localAgent, id(7), "external_agent", "local-runner", null],
			[expired, id(8), "tedi", "tedi-nova", AT],
		] as const) {
			await seed({
				id: check,
				disposition: "accepted",
				workClass: "objective",
				objectiveId: OBJECTIVE_ID,
			});
			await sql(
				`INSERT INTO work_interactions
					(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,source,created_at,expires_at)
				VALUES ($1,$2,$3,'question','Check prerequisite','Please provide the receipt','system','tedix',$4,$5,'work-run-block',$6,$7)`,
				[request, ORG_ID, check, targetType, targetId, AT, expiresAt],
			);
			// Legacy supplier metadata can disagree with the current recipient.
			await sql(
				`UPDATE work_items SET review_of_work_item_id=$2,
					metadata=jsonb_build_object('reviewStep','check','runBlock',
						jsonb_build_object('kind','person','version',version,'interactionId',$3::text,
						'checkPrerequisite',true,'supplierKind','person','detail','Please provide the receipt'))
				WHERE id=$1`,
				[check, PARENT, request],
			);
		}

		const c = projectionClient();
		for (const [waitingFor, ids] of [
			["person", [person]],
			["agent", [tedi, localAgent]],
			["other", [expired]],
		] as const) {
			const page = await c.list({ waitingFor });
			expect(page.pagination.total, waitingFor).toBe(ids.length);
			expect(page.data.map((item) => item.id).sort()).toEqual(ids);
			expect(page.data.map((item) => item.readiness?.waitingFor)).toEqual(
				ids.map(() => waitingFor),
			);
		}
		const cli = await c.listCliProjection({
			view: "board",
			disposition: "accepted",
			includeReadiness: true,
		});
		expect(cli.data).toHaveLength(4);
		expect(cli.data).toEqual(
			expect.arrayContaining(
				(
					[
						[person, "person"],
						[tedi, "agent"],
						[localAgent, "agent"],
						[expired, "other"],
					] as const
				).map(([id, waitingFor]) =>
					expect.objectContaining({
						id,
						readiness: expect.objectContaining({ waitingFor }),
					}),
				),
			),
		);
	});
	it("retains org and scope refusals instead of returning empty data", async () => {
		const id = "00000000-0000-4000-8000-000000000009";
		await seedUnchecked(
			core.engine,
			`INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES ('${id}','00000000-0000-4000-8000-000000000099','Seed','${AT}','test')`,
		);
		await expect(
			projectionClient().getCheckpointProjection({ id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			projectionClient(["mcp:messaging.read"]).listCliProjection({
				view: "board",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("pages compact Attempts and preserves full rows in batch reads", async () => {
		const id = "00000000-0000-4000-8000-000000000010";
		await seed({ id });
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
		await allowDirectAttemptSeeds();
		// Only the latest Attempt may still be active.
		const failed = "00000000-0000-4000-8000-000000000011";
		const paused = "00000000-0000-4000-8000-000000000012";
		await exec(`INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,outcome,finished_at,attempt_number,started_at,heartbeat_at,metadata) VALUES
			('${failed}','${id}','${ORG_ID}','tedi','actor','failed','failed','${at}',1,'${at}','${at}','{"detail":"internal"}'),
			('${paused}','${id}','${ORG_ID}','tedi','actor','waiting',NULL,NULL,2,'${at}','${at}','${JSON.stringify(metadata)}')`);
		const c = projectionClient();
		const a = await c.listAttemptCliProjection({ id, limit: 1 });
		expect(a.data).toHaveLength(1);
		expect(a.data[0]).not.toHaveProperty("metadata");
		expect(a.data[0]?.route).toEqual(route);
		expect(a.data[0]?.checkoutRepository).toBe("example/web");
		const other = "00000000-0000-4000-8000-000000000022";
		await seed({ id: other });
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
		).resolves.toMatchObject({ data: [{ id: failed }], nextCursor: null });
	});
	it("shows run costs, estimates and plan readings only to a signed-in person with billing access", async () => {
		const id = "00000000-0000-4000-8000-000000000010";
		const attempt = "00000000-0000-4000-8000-000000000011";
		await seed({ id, disposition: "accepted", workKind: "coding" });
		const at = "2026-10-07T00:00:00.000Z";
		// Synthetic figures.
		const reading = { windows: [{ name: "Weekly", usedPercent: 41.7 }] };
		const metadata = {
			runnerSubscription: { window: "Weekly", before: 41.7, after: 58.3 },
			runnerPlanUsageAtStart: reading,
			runnerCostMicros: 7_190_000,
			expectedCostUsd: 7.19,
			runnerMetrics: {
				modelId: "example-model",
				tokensIn: 1200,
				estimatedCostUsd: 7.19,
				planUsageAtStart: reading,
			},
		};
		await allowDirectAttemptSeeds();
		await sql(
			"INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,outcome,finished_at,attempt_number,started_at,heartbeat_at,metadata) VALUES ($1,$2,$3,'tedi','actor','finished','succeeded',$4,1,$4,$4,$5)",
			[attempt, id, ORG_ID, at, JSON.stringify(metadata)],
		);
		await sql(
			"INSERT INTO work_item_comments (id,work_item_id,org_id,author_type,author_id,body,metadata,created_at) VALUES ('note',$1,$2,'user','owner-1',$3,'{}',$4)",
			[
				id,
				ORG_ID,
				"Clef chose Codex: Allowance pacing chose codex (Weekly within pace: 41.7% used). About $7.19 per run.",
				at,
			],
		);
		// Clock times are masked: 08:39:41.735Z would match a figure below.
		const time = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
		const read = async (ctx: BaseContext) => {
			const c = clientFor(ctx);
			const answers = [
				await c.listAttempts({ id, limit: 5 }),
				await c.listAttemptCliProjection({ id, limit: 5 }),
				await c.listAttemptCliProjection({ workItemIds: [id], limit: 2 }),
				await c.listAttemptProjection({ workItemId: id, limit: 5 }),
				await c.listComments({ id }),
				await c.getById({ id }),
				await c.list({ includeCost: true }),
				await c.getAttemptOutcomeSummary({
					since: "2026-10-01T00:00:00.000Z",
					until: "2026-10-08T00:00:00.000Z",
				}),
			];
			return JSON.stringify(answers, (_key, value) =>
				typeof value === "string" && time.test(value) ? "<time>" : value,
			);
		};
		const figures = /41\.7|58\.3|7\.19|7190000/;
		const gateway = (scopes: string, agent: Record<string, string>) => ({
			...context("api"),
			authType: undefined,
			apiKey: undefined,
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": ORG_ID,
				"X-Tedix-Mcp-Tool-Id": "work__list_work_item_attempts",
				"X-Tedix-Tedi-Scopes": scopes,
				...agent,
			}),
		});
		const scopes = "mcp:work.read mcp:messaging.write mcp:messaging.read";
		const connected = {
			"X-Tedix-Caller-Type": "mcp-edge-external-agent",
			"X-Tedix-External-Agent-Principal-Id":
				"00000000-0000-4000-8000-000000000004",
			"X-Tedix-External-Agent-Session-Id":
				"00000000-0000-4000-8000-000000000005",
			"X-Tedix-External-Agent-Client-Record-Id": "client-1",
		};
		await exec(
			`INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES ('m2','${ORG_ID}','member-1','member@test','member','active')`,
		);
		const member = {
			...context("owner"),
			user: { sub: "member-1" },
			userId: "member-1",
			userRole: "member",
		} as BaseContext;
		const owner = context("owner");
		const [runs, , , , comments, , , outcomes] = JSON.parse(await read(owner));
		expect(runs.data[0].metadata).toMatchObject(metadata);
		expect(outcomes).toBeDefined();
		// A note is copied to other readers, so it quotes a figure to nobody.
		expect(comments.comments[0].body).toContain("Clef chose Codex");
		expect(JSON.stringify(comments)).not.toMatch(figures);
		const granted = {
			...member,
			userPermissionOverrides: ["billing:read"],
		} as BaseContext;
		expect(await read(granted)).toMatch(figures);
		for (const caller of [
			member,
			// A remembered membership can be older than a change to billing access.
			{ ...owner, identityIsRemembered: true },
			{ ...owner, userRole: "member" },
			{ ...owner, workspaceAgentTurnId: "turn-1" },
			{ ...owner, ownerHostSessionId: "session-1" },
			{ ...owner, headers: new Headers({ "X-Tedix-Mcp-Tool-Id": "work" }) },
			context("api"),
			gateway(`${scopes} billing:read`, { "X-Tedix-Tedi-Id": "tedi-nova" }),
			gateway(scopes, connected),
			gateway(`${scopes} billing:read`, connected),
		]) {
			const answer = await read(caller);
			expect(answer).toContain("example-model");
			expect(answer).toContain("Clef chose Codex");
			expect(answer).not.toMatch(figures);
		}
	});

	it("filters the evidence ledger by claim key and disposition before paging", async () => {
		await seed({ id: ITEM });
		const insert = (id: string, claimKey: string, uri: string) =>
			sql(
				`INSERT INTO work_evidence(id,work_item_id,org_id,claim_key,kind,uri,submitted_by_type,submitted_by_id,submitted_at)
			VALUES ($1,'${ITEM}','${ORG_ID}',$2,'citation',$3,'user','owner','${AT}')`,
				[id, claimKey, uri],
			);
		const evidenceId = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
		for (const n of [1, 2, 3, 4])
			await insert(
				evidenceId(n),
				n === 4 ? "other" : "wanted",
				`https://evidence.test/${n}`,
			);
		await sql(
			`UPDATE work_evidence SET disposition='accepted', reviewed_at=$1,
			reviewed_by_type='user', reviewed_by_id='owner-1' WHERE id=$2`,
			[AT, evidenceId(3)],
		);
		const c = projectionClient();
		const filter = {
			id: ITEM,
			limit: 1,
			claimKey: "wanted",
			disposition: "pending",
		} as const;
		const first = await c.listEvidenceCliProjection(filter);
		expect(first.data.map(({ id }) => id)).toEqual([evidenceId(2)]);
		expect(first.data[0]).not.toHaveProperty("reference");
		await expect(
			c.listEvidenceCliProjection({ ...filter, cursor: first.nextCursor! }),
		).resolves.toMatchObject({
			data: [{ id: evidenceId(1) }],
			nextCursor: null,
		});
	});
	it("validates CLI and API event projections for non-UUID event ids on Postgres", async () => {
		const workItemId = "00000000-0000-4000-8000-000000000091";
		const uuidEventId = "00000000-0000-4000-8000-000000000092";
		const observationEventId =
			"work-observation:verification:00000000-0000-4000-8000-000000000093";
		const outboundEventId = "00000000-0000-4000-8000-000000000094:email";
		await core.engine.query(
			`INSERT INTO work_items (id, org_id, title, disposition, work_kind, created_at, admission_spec_revision)
			 VALUES ($1, $2, 'Postgres event item', 'accepted', 'coding', '2026-11-26T15:00:00.000Z', 'test')`,
			[workItemId, ORG_ID],
		);
		await core.engine.query(
			`INSERT INTO work_events (id, org_id, work_item_id, event_type, actor_type, actor_id, payload, occurred_at)
			 VALUES
			 ($1, $4, $5, 'work.accepted', 'user', 'owner', '{"note":"accepted"}'::jsonb, '2026-11-26T15:10:00.000Z'),
			 ($2, $4, $5, 'work.observation_recorded', 'system', 'work-observation-migration', '{"schema":"tedix.work-observation.v1","kind":"verification"}'::jsonb, '2026-11-26T15:39:06.000Z'),
			 ($3, $4, $5, 'personal_agent.outcome_email', 'system', 'personal-agent-outbound', '{"status":"sent"}'::jsonb, '2026-11-26T15:40:00.000Z')`,
			[uuidEventId, observationEventId, outboundEventId, ORG_ID, workItemId],
		);
		const pgClient = clientFor({
			...context("api"),
			db: core.db,
			scopes: ["mcp:work.read"],
		} as BaseContext);

		const cliPage = await pgClient.listEventCliProjection({
			id: workItemId,
			limit: 2,
		});
		expect(cliPage.events.map(({ id }) => id)).toEqual([
			uuidEventId,
			observationEventId,
		]);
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
			nextSequence: null,
		});
		const newest = await pgClient.listEvents({
			id: workItemId,
			order: "newest_first",
			limit: 2,
		});
		expect(newest.events.map(({ id }) => id)).toEqual([
			outboundEventId,
			observationEventId,
		]);
		await expect(
			pgClient.listEvents({
				id: workItemId,
				order: "newest_first",
				beforeSequence: newest.nextSequence!,
				limit: 1,
			}),
		).resolves.toMatchObject({
			events: [{ id: uuidEventId }],
			nextSequence: null,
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
		await core.db.batch([
			lifecycleEventInsert(core.db, {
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
			listWorkItemVersionChanges(core.db, {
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
	});
});

it("persists the full executor reference even when IDs collide", async () => {
	const owner = client("owner");
	const file = await fileable();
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
			"UPDATE work_cases SET stage='closed', closed_at=$1, version=version+1 WHERE id=$2",
			[closedAt, CASE_ID],
		);
	beforeEach(async () => {
		await fileable();
		await seedProject({ id: TARGET, key: "DEST" });
		await exec(
			`INSERT INTO work_cases(id,org_id,project_id,objective_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES ('${CASE_ID}','${ORG_ID}','${PROJECT_ID}','${OBJECTIVE_ID}','Orchard delivery','delivery','executing','user','owner-1','${AT}','${AT}')`,
		);
	});

	it.each(["api", "member"] as const)(
		"refuses epic reopen and move from an organization %s",
		async (caller) => {
			await closeCase(inDays(-1));
			if (caller === "member")
				await exec(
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
		await closeCase(inDays(-1));
		const owner = client("owner");
		await expect(
			owner.reopenCase({ ...reopen, expectedVersion: 1 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(owner.reopenCase(reopen)).resolves.toMatchObject({
			stage: "executing",
			closedAt: null,
			version: 3,
		});
		await closeCase(inDays(-31));
		await expect(
			owner.reopenCase({ ...reopen, expectedVersion: 4 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("moves an epic to a project in its organization without moving linked Work", async () => {
		const foreignId = "77777777-7777-4777-8777-777777777777";
		await seedProject({ id: foreignId, org: OTHER_ORG_ID });
		await seed({ id: ITEM, projectId: PROJECT_ID, objectiveId: OBJECTIVE_ID });
		await sql(
			"INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES ('link',$1,$2,$3,$4)",
			[ORG_ID, CASE_ID, ITEM, AT],
		);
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
			await sql(
				"SELECT i.project_id, l.work_item_id FROM work_case_items l JOIN work_items i ON i.id=l.work_item_id WHERE l.case_id=$1",
				[CASE_ID],
			),
		).toEqual([{ project_id: PROJECT_ID, work_item_id: ITEM }]);
	});
});

it("shows the stored result in the attempt page used by Overview and Runs", async () => {
	await seed({ id: ITEM, disposition: "completed" });
	await allowDirectAttemptSeeds();
	const attempts = [
		"I used Tedix to add up the picnic receipts: total spent EUR 85, with EUR 35 left.",
		"get_org_usage returned — [see /usage]; [see /usage]; derived total EUR 61. Picnic EUR 85, with EUR 35 left.",
	];
	for (const [index, summary] of attempts.entries()) {
		await sql(
			`INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,summary,metadata) VALUES (gen_random_uuid()::text,$1,$2,'tedi','tedi-nova','finished','succeeded',$3,$4,$4,$4,$5,'{"showsAnswer":true}')`,
			[ITEM, ORG_ID, index + 1, inDays(-index), summary],
		);
	}
	const project = await client("api").listAttemptProjection({
		workItemId: ITEM,
	});
	expect(project.data.map((row) => row.attempt.summary)).toEqual(attempts);
	for (const kind of ["owner", "api"] as const) {
		const { data } = await client(kind).listAttempts({
			id: ITEM,
			limit: attempts.length,
		});
		expect(data.map((row) => row.summary)).toEqual(attempts);
	}
});

it("withholds figures quoted in Work notes from everyone and leaves the stored records whole", async () => {
	await seed({ id: ITEM, disposition: "accepted" });
	await allowDirectAttemptSeeds();
	const note =
		'Clef chose Codex: balance: 98765\nRunner choice: {"workVersion":1,"scoring":{"choices":[{"expectedCostUsd":98765}]}}';
	const metadata = JSON.stringify({
		status: "kept",
		runnerMetrics: { modelId: "example", estimatedCostUsd: 98765 },
		routing: { executor: "codex", clef: { reason: note } },
		nested: [
			{ note: "The runner has 98765 credits left" },
			{ label: "Plan usage", value: "98765%" },
		],
	});
	await sql("UPDATE work_items SET metadata=$1 WHERE id=$2", [metadata, ITEM]);
	await sql(
		`INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,summary,metadata) VALUES ('99999999-9999-4999-8999-999999999999',$1,$2,'tedi','tedi-nova','finished','succeeded',1,$3,$3,$3,'Done. Plan usage: [see /usage].',$4)`,
		[ITEM, ORG_ID, AT, metadata],
	);
	await sql(
		`INSERT INTO work_item_comments(id,work_item_id,org_id,author_type,author_id,body,metadata,created_at) VALUES ('old-note',$1,$2,'user','owner-1',$3,$4,$5)`,
		[ITEM, ORG_ID, note, metadata, AT],
	);
	await sql(
		`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES (gen_random_uuid()::text,$1,$2,'comment','user','owner-1',$3,$4)`,
		[ORG_ID, ITEM, JSON.stringify({ note, costMicros: 98765 }), AT],
	);

	for (const kind of ["owner", "api"] as const) {
		const reader = client(kind);
		const reads = await Promise.all([
			reader.getById({ id: ITEM }),
			reader.getMany({ ids: [ITEM] }),
			reader.list({ includeCost: true }),
			reader.listComments({ id: ITEM }),
			reader.listEvents({ id: ITEM }),
			reader.listAttempts({ id: ITEM }),
			reader.listAttemptProjection({ workItemId: ITEM }),
			reader.listActivity({ workItemId: ITEM }),
		]);
		// The owner has billing access, so a run's own cost field stays.
		const notes = (value: unknown) =>
			JSON.stringify(value, (key, entry) =>
				kind === "owner" && /^(?:clef|estimatedCostUsd|costMicros)$/.test(key)
					? undefined
					: entry,
			);
		for (const [index, read] of reads.entries())
			expect(notes(read), `${kind} read ${index}`).not.toContain("98765");
		expect(reads[0].workItem.metadata).toMatchObject({
			status: "kept",
			routing: { executor: "codex" },
		});
		expect(reads[3].comments[0]?.body).toContain("Clef chose Codex.");
	}
	const stored = await sql("SELECT metadata FROM work_attempts");
	expect(JSON.stringify(stored)).toContain("98765");

	// Usage > Budgets reads through Work: a person with billing access keeps it.
	await sql(
		`INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,mode,created_at) VALUES ('99999999-9999-4999-8999-999999999998',$1,'work_item',$2,98765,43210,'USD','alert',$3)`,
		[ORG_ID, ITEM, AT],
	);
	const budgets = await client("owner").listBudgetEnvelopes({});
	expect(budgets.data).toMatchObject([
		{
			envelope: { limitMicros: 98765 },
			workCost: { expectedMicros: 43210 },
			availableMicros: 98765,
		},
	]);
	for (const refused of [
		context("api"),
		{ ...context("owner"), workspaceAgentTurnId: "turn-1" },
		{ ...context("owner"), userRole: "member" },
	])
		await expect(
			clientFor(refused).listBudgetEnvelopes({}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("preserves request order and keeps other organizations private in batch reads", async () => {
	const first = "55555555-5555-4555-8555-555555555555";
	const second = "66666666-6666-4666-8666-666666666666";
	const foreign = "77777777-7777-4777-8777-777777777777";
	const missing = "88888888-8888-4888-8888-888888888888";
	for (const id of [first, second]) await seed({ id });
	await seed({ id: foreign, orgId: OTHER_ORG_ID });
	const result = await projectionClient().getMany({
		ids: [second, foreign, first, missing, second],
	});
	expect(result.items.map(({ id }) => id)).toEqual([second, first]);
	expect(result.missingIds).toEqual([foreign, missing]);
	await expect(
		projectionClient(["mcp:skills.read"]).getMany({ ids: [first] }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});
