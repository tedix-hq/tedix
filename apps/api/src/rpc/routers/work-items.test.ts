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
import { createDbClient } from "@tedix/db/client";
import { WorkItemListRowSchema } from "@tedix/api-contract/contracts/work-items";
import { ListWorkEventCliProjectionResultSchema } from "@tedix/api-contract/schemas/work-cli-projections";
import {
	WorkItemRelationEdgeSchema,
	WorkItemSchema,
} from "@tedix/api-contract/schemas/work-items";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { workItemsContractRouter } from "./work-items";
import { verifiedActiveWorkActor } from "./work-items-principal";

vi.mock("@tedix/db/queries/tedis", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedis")>()),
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
const inDays = (days: number) =>
	new Date(Date.now() + days * 86_400_000).toISOString();
let sqlite: DatabaseSync;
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
function client(kind: "api" | "owner" | "tedi" = "api") {
	return createRouterClient(workItemsContractRouter, {
		context: context(kind),
	});
}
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
	sqlite
		.prepare(
			`INSERT INTO work_items (id,org_id,title,disposition,work_kind,risk_level,required_capabilities,required_authorities,priority_level,work_class,objective_id,project_id,provenance,metadata,created_at,version,admission_spec_revision) VALUES (?,?,?,?,?,'medium','[]','[]','normal',?,?,?,'{}','{}',?,1,'test')`,
		)
		.run(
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
	sqlite
		.prepare(
			"INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status) VALUES ('m1',?,?,?,'owner@test','owner','active')",
		)
		.run(ORG_ID, "owner-1", "owner-1");
	sqlite
		.prepare(
			"INSERT INTO tedis(id,organization_id,name,slug,status,mcp_capability_profile) VALUES ('tedi-nova',?,'Nova','nova','active','standard')",
		)
		.run(ORG_ID);
	sqlite
		.prepare(
			"INSERT INTO tedi_objectives(id,org_id,tedi_id,title,created_at,accountable_owner_type,accountable_owner_id) VALUES (?,?,'tedi-nova','Objective','2026-08-20T00:00:00.000Z','tedi','tedi-nova')",
		)
		.run(OBJECTIVE_ID, ORG_ID);
});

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
	sqlite
		.prepare(
			"INSERT INTO projects(id,org_id,key,name,objective_id,lead_tedi_id,created_at) VALUES (?,?,?,'Project',?,?,?)",
		)
		.run(id, org, key, objective, lead, AT);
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
		sqlite
			.prepare(
				"INSERT INTO work_resource_pools (id,org_id,resource_key,allocation_mode,capacity,enabled,created_at) VALUES (?,?,'disabled','exclusive',1,0,?)",
			)
			.run(ITEM, ORG_ID, AT);
		await expect(
			client("owner").putResourcePool({
				resourceKey: "disabled",
				allocationMode: "exclusive",
				capacity: 1,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			sqlite
				.prepare(
					"SELECT enabled FROM work_resource_pools WHERE resource_key='disabled'",
				)
				.get(),
		).toMatchObject({ enabled: 0 });
	});

	it("requires bounded purpose and rejects a foreign project", async () => {
		seedProject({ objective: OBJECTIVE_ID });
		seedProject({ id: OTHER_ORG_ID, org: OTHER_ORG_ID });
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
		await expect(
			c.create({
				...PURPOSE,
				title: "Foreign project",
				projectId: OTHER_ORG_ID,
			}),
		).rejects.toThrow(/different organization/);
	});

	it("rejects create and purpose repair onto an inactive objective", async () => {
		sqlite
			.prepare("UPDATE tedi_objectives SET status='paused' WHERE id=?")
			.run(OBJECTIVE_ID);
		seedProject({ objective: OBJECTIVE_ID });
		seed({
			id: ITEM,
			disposition: "accepted",
			workClass: "maintenance",
			projectId: PROJECT_ID,
		});
		await expect(
			client().create({ ...PURPOSE, title: "Objective work" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			client("owner").updateSpecification({ id: ITEM, workClass: "objective" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("maps a refused child delegation on create to a client error, not a 500", async () => {
		const parentId = ITEM;
		seed({ id: parentId, disposition: "accepted" });
		sqlite
			.prepare(`UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner-1',
			acceptance_contract=?, accepted_at=? WHERE id=?`)
			.run(JSON.stringify(ACCEPTANCE), AT, parentId);
		// The running Attempt lacks an admission.
		allowDirectAttemptSeeds();
		sqlite
			.prepare(`INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata)
			VALUES ('attempt-1',?,?,'tedi','tedi-nova','running',1,?,?,?,'{}')`)
			.run(parentId, ORG_ID, AT, AT, "2099-01-01T00:00:00.000Z");
		await expect(
			client("tedi").create({
				...PURPOSE,
				title: "Child work",
				parentWorkItemId: parentId,
			}),
		).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
	});

	it.each(["external_agent", "browser_agent"])(
		"does not treat a %s seat as a human Work owner",
		async (kind) => {
			sqlite
				.prepare("UPDATE organization_members SET kind=? WHERE id='m1'")
				.run(kind);
			await expect(
				verifiedActiveWorkActor(context("owner"), ORG_ID),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);

	it("returns strict MCP Work schemas across create, read, list and update", async () => {
		const c = client();
		const created = await c.create({ ...PURPOSE, title: "Draft" });
		const updated = await client("owner").updateSpecification({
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
	});
	it("returns the current version and intervening changes on a stale specification update", async () => {
		const owner = client("owner");
		const created = await owner.create({ ...PURPOSE, title: "Draft" });
		const updated = await owner.updateSpecification({
			id: created.id,
			title: "Reviewed",
		});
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
		await expect(client().getById({ id: "ffffffff" })).rejects.toThrow(
			"No Work Item",
		);
		sqlite
			.prepare("UPDATE work_items SET org_id = ? WHERE id = ?")
			.run(ORG_ID, second);
		await expect(client().getById({ id: "abcdef01" })).rejects.toThrow(
			new RegExp(
				`Ambiguous Work prefix.*(?:${first}.*${second}|${second}.*${first})`,
			),
		);
	});
	it("requires a nonempty acceptance contract before an owner can accept and cancel", async () => {
		const { id } = await client().create({
			...fileable(),
			title: "Ship report",
		});
		const owner = client("owner");
		await expect(
			owner.accept({ id, acceptanceContract: { version: 1 } }),
		).rejects.toThrow(/what done looks like/);
		expect((await owner.getById({ id })).workItem.disposition).toBe("proposed");
		await expect(
			owner.accept({ id, acceptanceContract: ACCEPTANCE }),
		).resolves.toMatchObject({ disposition: "accepted" });
		await expect(
			owner.cancel({ id, reason: "Superseded" }),
		).resolves.toMatchObject({
			disposition: "cancelled",
			cancelledAt: expect.any(String),
		});
	});
	it("files unassigned proposals in the same organization Inbox on acceptance", async () => {
		sqlite
			.prepare(
				"INSERT INTO projects(id,org_id,key,name,created_at) VALUES (?,?,'INBOX','Inbox',?)",
			)
			.run(PROJECT_ID, OTHER_ORG_ID, "2026-08-20T00:00:00.000Z");
		const unassigned = await client().create({ ...PURPOSE, title: "Unfiled" });
		const assigned = await client().create({
			...PURPOSE,
			title: "Unfiled with owner",
			accountableOwnerType: "tedi",
			accountableOwnerId: "tedi-nova",
		});
		expect(unassigned).toMatchObject({
			disposition: "proposed",
			projectId: null,
			accountableOwnerId: null,
		});
		const owner = client("owner");
		const [accepted, acceptedWithOwner] = await Promise.all(
			[unassigned, assigned].map(({ id }) =>
				owner.accept({
					id,
					acceptanceContract: { version: 1, doneLooksLike: "Shipped" },
				}),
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
			sqlite
				.prepare("SELECT id, name FROM projects WHERE org_id=?")
				.all(ORG_ID),
		).toEqual([{ id: accepted.projectId, name: "Inbox" }]);
	});
	// Org keys are not accountable principals. Scoped tedi and external-agent
	// acceptance is covered separately by work-acceptance-scope.test.ts.
	it("refuses acceptance from a principal that is not accountable for it", async () => {
		seed({ id: ITEM, objectiveId: OBJECTIVE_ID, workClass: "objective" });
		const c = client();
		await expect(
			c.accept({ id: ITEM, acceptanceContract: ACCEPTANCE }),
		).rejects.toThrow(/active user, tedi, or external-agent credential/);
		expect((await c.getById({ id: ITEM })).workItem.disposition).toBe(
			"proposed",
		);
	});
	it("leaves triage by decline, duplicate or snooze, and lists what still waits", async () => {
		seedProject({ objective: OBJECTIVE_ID });
		const [declined, copy, later, waiting, original] = [1, 2, 3, 4, 5].map(
			(n) => `00000000-0000-4000-8000-00000000000${n}`,
		) as [string, string, string, string, string];
		for (const id of [declined, copy, later, waiting]) seed({ id });
		seed({ id: original, projectId: PROJECT_ID });
		const owner = client("owner");
		await expect(
			owner.decline({ id: declined, reason: "   " }),
		).rejects.toThrow();
		await expect(
			owner.decline({ id: declined, reason: "Not this year" }),
		).resolves.toMatchObject({ disposition: "cancelled" });
		await expect(
			owner.markDuplicate({
				id: copy,
				duplicateOfWorkItemId: copy,
			}),
		).rejects.toThrow(/cannot duplicate itself/);
		await expect(
			owner.markDuplicate({
				id: copy,
				duplicateOfWorkItemId: original,
			}),
		).resolves.toMatchObject({ disposition: "cancelled" });
		expect(
			sqlite
				.prepare(
					"SELECT from_work_item_id, to_work_item_id, relation_type FROM work_item_relations",
				)
				.all(),
		).toEqual([
			{
				from_work_item_id: copy,
				to_work_item_id: original,
				relation_type: "duplicates",
			},
		]);
		await expect(
			owner.snooze({
				id: later,
				until: "2020-01-01T00:00:00.000Z",
			}),
		).rejects.toThrow(/future time/);
		await expect(
			owner.snooze({
				id: later,
				until: inDays(1),
			}),
		).resolves.toMatchObject({ disposition: "proposed" });
		await expect(
			client().decline({ id: waiting, reason: "No" }),
		).rejects.toThrow();
		const organization = await client().listTriage();
		expect(organization.data.map((item) => item.id)).toEqual([waiting]);
		expect(organization.pagination.total).toBe(1);
		expect(organization.snoozed).toBe(1);
		const project = await client().listTriage({ projectId: PROJECT_ID });
		expect(project.data.map((item) => item.id)).toEqual([original]);
		await owner.snooze({ id: later, until: null });
		expect((await client().listTriage()).pagination.total).toBe(2);
	});
	it("names each listed row's project, however many projects exist", async () => {
		for (let i = 0; i < 120; i++)
			sqlite
				.prepare(
					"INSERT INTO projects(id,org_id,key,name,created_at) VALUES (?,?,?,?,?)",
				)
				.run(
					`00000000-0000-4000-9000-${String(i).padStart(12, "0")}`,
					ORG_ID,
					`P${i}`,
					`Project ${i}`,
					"2026-08-20T00:00:00.000Z",
				);
		const last = "00000000-0000-4000-8000-000000000119";
		seed({ id: last, projectId: "00000000-0000-4000-9000-000000000119" });
		seed({ id: "00000000-0000-4000-8000-000000000120" });
		const rows = (await client().list({})).data;
		expect(
			Object.fromEntries(rows.map((row) => [row.id, row.projectName])),
		).toMatchObject({
			[last]: "Project 119",
			"00000000-0000-4000-8000-000000000120": null,
		});
	});
});

describe("tedi Work stewardship", () => {
	async function ownedItem(
		role: "accountableOwner" | "steward" = "accountableOwner",
	) {
		const item = await client().create({
			...fileable(),
			title: "Nova report",
		});
		return client("owner").updateSpecification({
			id: item.id,
			[`${role}Type`]: "tedi",
			[`${role}Id`]: "tedi-nova",
		});
	}
	it("lets a verified steward accept routine stewardship Work without a separate acceptance scope", async () => {
		const item = await ownedItem("steward");
		await client("owner").updateSpecification({
			id: item.id,
			workKind: "stewardship",
		});
		await expect(
			client("tedi").accept({
				id: item.id,
				acceptanceContract: {
					version: 1,
					doneLooksLike: "Failure investigated",
				},
			}),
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
				acceptanceContract: { version: 1, doneLooksLike: "Report saved" },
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
			const event = sqlite
				.prepare(
					"SELECT actor_type, actor_id FROM work_events WHERE work_item_id=? AND event_type='work.completed'",
				)
				.get(item.id);
			expect(event).toMatchObject({
				actor_type: "tedi",
				actor_id: "tedi-nova",
			});
		},
	);
	it("refuses unrelated tedis and owner-held spec changes", async () => {
		const unrelated = await client().create({
			...PURPOSE,
			title: "Other report",
		});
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
		const event = sqlite
			.prepare(
				"SELECT actor_type,actor_id,payload FROM work_events WHERE work_item_id=?",
			)
			.get(id);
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
		if (boundary === "fresh")
			sqlite
				.prepare("UPDATE work_items SET updated_at=? WHERE id=?")
				.run(new Date().toISOString(), id);
		if (boundary === "no project")
			sqlite
				.prepare(
					"UPDATE work_items SET project_id=NULL,version=version+1,admission_spec_revision='unscoped' WHERE id=?",
				)
				.run(id);
		if (boundary === "live attempt") {
			allowDirectAttemptSeeds();
			sqlite
				.prepare(
					"INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at) VALUES ('busy',?,?,'tedi','tedi-orbit','running',1,?,?)",
				)
				.run(ORG_ID, id, new Date().toISOString(), new Date().toISOString());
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
		sqlite
			.prepare(
				"UPDATE work_items SET purpose_exception_expires_at=? WHERE id=?",
			)
			.run(AT, ITEM);
		const owner = client("owner");
		const repair = {
			id: ITEM,
			workClass: "objective",
			expectedWorkItemVersion: 1,
		} as const;
		await expect(
			owner.updateSpecification({
				...repair,
				purposeExceptionExpiresAt: inDays(1),
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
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
			sqlite
				.prepare(
					"SELECT count(*) AS n FROM work_events WHERE work_item_id=? AND event_type='work.specification_updated'",
				)
				.get(ITEM)?.n,
		).toBe(1);
	});

	it("never replaces an objective the item already serves", async () => {
		seedProject({ objective: OBJECTIVE_ID });
		seed({ id: ITEM, workClass: "maintenance", projectId: PROJECT_ID });
		sqlite
			.prepare("UPDATE work_items SET objective_id=? WHERE id=?")
			.run("other-objective", ITEM);
		await expect(
			client("owner").updateSpecification({ id: ITEM, workClass: "objective" }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "Purpose repair cannot replace an objective",
		});
	});

	it.each(["no project", "no objective"])(
		"rejects objective classification with %s",
		async (missing) => {
			if (missing === "no objective") seedProject();
			seed({
				id: ITEM,
				workClass: "maintenance",
				projectId: missing === "no project" ? undefined : PROJECT_ID,
			});
			await expect(
				client("owner").updateSpecification({
					id: ITEM,
					workClass: "objective",
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect((await client().getById({ id: ITEM })).workItem).toMatchObject({
				workClass: "maintenance",
				objectiveId: null,
				version: 1,
			});
		},
	);

	it("keeps parent purpose validation when linking work to its project's objective", async () => {
		const parentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		seedProject({ objective: OBJECTIVE_ID });
		seed({ id: parentId, workClass: "maintenance" });
		seed({ id: ITEM, workClass: "maintenance", projectId: PROJECT_ID });
		sqlite
			.prepare("UPDATE work_items SET parent_work_item_id=? WHERE id=?")
			.run(parentId, ITEM);
		await expect(
			client("owner").updateSpecification({ id: ITEM, workClass: "objective" }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("PURPOSE_CONFLICT"),
		});
		expect((await client().getById({ id: ITEM })).workItem).toMatchObject({
			workClass: "maintenance",
			objectiveId: null,
			version: 1,
		});
	});

	it("preserves operational class and expiry repair restrictions", async () => {
		seed({ id: ITEM, workClass: "maintenance" });
		const expiry = inDays(7);
		sqlite
			.prepare(
				"UPDATE work_items SET purpose_exception_expires_at=? WHERE id=?",
			)
			.run(expiry, ITEM);
		for (const change of [
			{ workClass: "incident" as const },
			{
				purposeExceptionExpiresAt: inDays(1),
			},
		])
			await expect(
				client("owner").updateSpecification({ id: ITEM, ...change }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("repairs an undeclared purpose without changing acceptance and rejects out-of-window renewal", async () => {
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
		await expect(
			client("owner").updateSpecification({
				id: ITEM,
				purposeExceptionExpiresAt: inDays(31),
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("Work Item router collaboration ledgers", () => {
	function confirmations(id: string): { id: string; [key: string]: unknown }[] {
		return sqlite
			.prepare(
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
		sqlite.exec(
			"UPDATE tedis SET name='Harbor Ops', scope='organization' WHERE id='tedi-nova'",
		);
		sqlite
			.prepare(`INSERT INTO tedis(id,organization_id,name,slug,status,scope,owner_user_id,retired_at) VALUES
			('scout',?,'Scout','scout','active','organization',NULL,NULL),
			('quinn',?,'Quinn','quinn','active','organization',NULL,NULL),
			('private',?,'Harbor Private','private','active','personal','other-person',NULL),
			('paused',?,'Harbor Paused','paused','paused','organization',NULL,NULL),
			('retired',?,'Harbor Retired','retired','active','organization',NULL,'2026-10-17T10:00:00.000Z'),
			('foreign',?,'Harbor Foreign','foreign','active','organization',NULL,NULL)`)
			.run(ORG_ID, ORG_ID, ORG_ID, ORG_ID, ORG_ID, OTHER_ORG_ID);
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
		const author = createRouterClient(workItemsContractRouter, {
			context: owner,
		});
		const comment = await author.addComment({
			id,
			body: "@Harbor Ops, can you review?",
			mentionedTediIds: ["tedi-nova", "tedi-nova", "private"],
		});
		expect(comment.metadata?.mentionedTediIds).toEqual(["tedi-nova"]);
		const other = await author.addComment({
			id,
			body: "@Harbor Foreign @Harbor Paused @Harbor Retired",
			mentionedTediIds: ["foreign", "paused", "retired"],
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
		const created = await client().create({
			...PURPOSE,
			title: "Reserved event boundary",
		});
		const comment = await client().addComment({
			id: created.id,
			body: "Caller cannot forge a lifecycle event",
			metadata: {
				eventType: "work.completed",
				actorId: "owner-1",
			},
		});
		const rows = sqlite
			.prepare(
				"SELECT event_type, actor_type, actor_id FROM work_events WHERE work_item_id=?",
			)
			.all(created.id);
		expect(rows).toEqual([
			{ event_type: "comment", actor_type: "system", actor_id: "apikey:key-1" },
		]);
		expect(
			(await client().listActivity({ workItemId: created.id })).events,
		).toMatchObject([
			{
				id: comment.id,
				eventType: "comment",
				body: comment.body,
				authorId: "apikey:key-1",
			},
		]);
	});
	it("rejects a bound external-agent API key without immutable gateway session identity", async () => {
		seed({ id: ITEM });
		sqlite
			.prepare(`INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id,metadata,created_at,updated_at)
			VALUES (?,?,'codex','Codex','active','api_key','key-1','user','owner-1','{}',?,?)`)
			.run("66666666-6666-4666-8666-666666666666", ORG_ID, AT, AT);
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
		const insertPrincipal = sqlite.prepare(
			"INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id,metadata,created_at,updated_at) VALUES (?,?,?,?,'active',?,?,'user','owner-1','{}','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z')",
		);
		insertPrincipal.run(
			"77777777-7777-4777-8777-777777777777",
			ORG_ID,
			"owner-host-0123456789ab",
			"Plugin hosts of owner",
			"owner_user",
			"owner-1",
		);
		insertPrincipal.run(
			"88888888-8888-4888-8888-888888888888",
			ORG_ID,
			"codex",
			"Codex",
			"api_key",
			"key-other",
		);
		allowDirectAttemptSeeds();
		const attempt = sqlite.prepare(
			"INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,runtime_state,outcome,finished_at,attempt_number,started_at,heartbeat_at) VALUES (?,?,?,'external_agent',?,'99999999-9999-4999-8999-999999999999',?,?,?,1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z')",
		);
		for (const runtimeState of ["running", "finished"]) {
			const created = await client().create({
				...PURPOSE,
				title: `Owner-host ${runtimeState}`,
			});
			attempt.run(
				crypto.randomUUID(),
				created.id,
				ORG_ID,
				"77777777-7777-4777-8777-777777777777",
				runtimeState,
				runtimeState === "running" ? null : "succeeded",
				runtimeState === "running" ? null : "2026-08-20T00:30:00.000Z",
			);
			await expect(
				observe(client("owner"), {
					id: created.id,
					evidenceRef: "artifact://self",
					body: "My own agent did it",
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(
				observe(client("owner"), {
					id: created.id,
					evidenceRef: "artifact://self",
					body: "My own agent got it wrong",
					stance: "contradicts",
				}),
			).resolves.toMatchObject({ principalType: "user" });
		}
		const independent = await client().create({
			...PURPOSE,
			title: "Another agent's work",
		});
		attempt.run(
			crypto.randomUUID(),
			independent.id,
			ORG_ID,
			"88888888-8888-4888-8888-888888888888",
			"running",
		);
		await expect(
			observe(client("owner"), {
				id: independent.id,
				evidenceRef: "artifact://independent",
				body: "Reproduced independently",
			}),
		).resolves.toMatchObject({ principalType: "user", principalId: "owner-1" });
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
			sqlite
				.prepare("SELECT count(*) AS n FROM work_events WHERE work_item_id = ?")
				.get(created.id),
		).toEqual({ n: 1 });
	});
	it("uses the canonical user identity to filter personal activity", async () => {
		seed({ id: "personal-work", title: "Personal finding" });
		sqlite.exec(`
			UPDATE work_items
			SET accountable_owner_type = 'user', accountable_owner_id = 'owner-1'
			WHERE id = 'personal-work';
			INSERT INTO work_events
				(id, org_id, work_item_id, event_type, actor_type, actor_id, payload, occurred_at)
			VALUES
				('personal-event', '${ORG_ID}', 'personal-work', 'personal_agent.finding_received', 'system', 'personal-agent:test', '{}', '2026-08-20T00:01:00.000Z');
		`);
		const ownerContext = context("owner");
		ownerContext.user = { sub: "descope-owner-1" };
		const ownerClient = createRouterClient(workItemsContractRouter, {
			context: ownerContext,
		});

		await expect(ownerClient.listActivity({})).resolves.toMatchObject({
			events: [{ id: "personal-event", workItemId: "personal-work" }],
		});
	});
	it("authorizes explicit delegation before persisting executor assignment", async () => {
		const created = await client().create({
			...fileable(),
			title: "Fictional guide",
		});
		await client("owner").addComment({
			id: created.id,
			body: "Delegated to the Mac Lead",
			requestDelegation: true,
		});
		await client("owner").accept({
			id: created.id,
			acceptanceContract: { version: 1, doneLooksLike: "A summary exists" },
		});
		const current = await client().getById({ id: created.id });
		expect(current.workItem).toMatchObject({
			executorType: "external_agent",
			executorId: "codex",
			dispatchState: "ready",
		});
		seed({ id: ITEM, objectiveId: OBJECTIVE_ID });
		await expect(
			client().addComment({
				id: ITEM,
				body: "Delegated to Codex",
				requestDelegation: true,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect((await client().getById({ id: ITEM })).comments).toHaveLength(0);
	});
	it("adds one typed dependency edge on repeated writes and reads it from the source", async () => {
		const to = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		seed({ id: ITEM });
		seed({ id: to });
		const c = client();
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
		expect(page.relations).toHaveLength(1);
		WorkItemRelationEdgeSchema.strict().parse(page.relations[0]);
		expect((await c.getById({ id: ITEM })).relationPage).toEqual(page);
		expect((await c.getById({ id: to })).relationPage.relations).toEqual([]);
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
			post(
				"artifact://repro-2",
				createRouterClient(workItemsContractRouter, { context: rotated }),
			),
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
	return createRouterClient(workItemsContractRouter, { context: ctx });
}

describe("bounded CLI projections", () => {
	it("filters local tedi board rows by executor type and ID within the caller's organization", async () => {
		const localId = "00000000-0000-4000-8000-000000000001";
		const cloudId = "00000000-0000-4000-8000-000000000002";
		const otherOrgId = "00000000-0000-4000-8000-000000000003";
		const codexId = "00000000-0000-4000-8000-000000000004";
		seed({ id: localId, title: "Local tedi" });
		seed({ id: cloudId });
		seed({ id: otherOrgId, orgId: "00000000-0000-4000-8000-000000000099" });
		seed({ id: codexId });
		const assign = sqlite.prepare(
			"UPDATE work_items SET executor_type = ?, executor_id = ? WHERE id = ?",
		);
		assign.run("external_agent", "tedi", localId);
		assign.run("tedi", "cloud-agent", cloudId);
		assign.run("external_agent", "tedi", otherOrgId);
		assign.run("external_agent", "codex", codexId);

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

		const resolved = await c.listCliProjection({
			view: "resolve",
			titleContains: "Local tedi",
		});
		expect(resolved.data.map((row) => row.id)).toEqual([localId]);
		expect(resolved.data[0]).not.toHaveProperty("activeAttempt");
	});
	it("filters, pages and counts board rows by readiness, with the reason for the rest", async () => {
		const ids = [1, 2, 3].map(
			(n) => `00000000-0000-4000-8000-0000000000${20 + n}`,
		);
		for (const [index, id] of ids.entries())
			seed({
				id,
				disposition: "accepted",
				workClass: "objective",
				objectiveId: "00000000-0000-4000-8000-000000000020",
				createdAt: `2026-08-20T00:00:0${index}.000Z`,
			});
		seed({ id: "00000000-0000-4000-8000-000000000024" });
		sqlite
			.prepare("UPDATE work_items SET start_at = ? WHERE id IN (?, ?)")
			.run("2999-01-01T00:00:00.000Z", ids[0], ids[1]);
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
			ready: 1,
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
		expect(waiting.data.map((row) => row.id)).toEqual([ids[0]]);
		expect(waiting.data[0]).toMatchObject({
			readiness: { state: "not_before", ready: false },
		});
		expect(waiting.view === "board" && waiting.readinessCounts).toBe(undefined);
		const ready = await c.listCliProjection({
			view: "board",
			readiness: "ready",
		});
		expect(ready.data.map((row) => row.id)).toEqual([ids[2]]);
		const caseId = "00000000-0000-4000-8000-000000000025";
		sqlite
			.prepare(`INSERT INTO work_cases(id,org_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at)
			VALUES (?,?,'Delivery','delivery','executing','user','owner-1',?,?)`)
			.run(caseId, ORG_ID, AT, AT);
		sqlite
			.prepare(`INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at)
			VALUES ('link-1',?,?,?,?),('link-2',?,?,?,?)`)
			.run(ORG_ID, caseId, ids[0]!, AT, ORG_ID, caseId, ids[1]!, AT);

		const epic = await c.listCliProjection({
			view: "board",
			epicId: caseId,
			disposition: "accepted",
			includeReadiness: true,
			limit: 1,
		});
		expect(epic.pagination).toMatchObject({ total: 2, hasMore: true });
		expect(epic.data).toMatchObject([
			{ id: ids[1], readiness: { state: "not_before", ready: false } },
		]);
		expect(epic.view === "board" && epic.readinessCounts).toEqual({
			ready: 0,
			notReady: 2,
			truncated: false,
		});
		const epicReady = await c.listCliProjection({
			view: "board",
			epicId: caseId,
			readiness: "ready",
		});
		expect(epicReady.data).toEqual([]);
		// The two older rows wait for a capability, beyond the first unfiltered row.
		sqlite
			.prepare(`UPDATE work_items SET start_at=NULL,
			metadata=json_object('runBlock',json_object('kind','capability','version',version,'reroute',json('false'),'detail','Waiting for an executor with inventory access'))
			WHERE id IN (?,?)`)
			.run(ids[0], ids[1]);
		const capabilities = await c.list({
			waitingFor: "capability",
			offset: 1,
			limit: 1,
		});
		expect(capabilities.pagination).toMatchObject({ total: 2, hasMore: false });
		expect(capabilities.data[0]).toMatchObject({
			id: ids[0],
			readiness: {
				waitingFor: "capability",
				reason: "Waiting for an executor with inventory access",
			},
		});
		// Backward compatibility: the first row has a structured blocker and
		// a recorded wait; the second still has only the legacy reason.
		sqlite
			.prepare("UPDATE work_items SET work_kind='coding' WHERE id IN (?, ?)")
			.run(ids[0], ids[1]);
		sqlite
			.prepare(`UPDATE work_items SET metadata=json_set(metadata,
				'$.runBlock.capability', 'inventory access',
				'$.runBlock.firstBlockedAt', '2026-08-21T00:00:00.000Z',
				'$.runBlock.settledAt', '2026-08-22T00:00:00.000Z') WHERE id=?`)
			.run(ids[0]);
		for (const report of [
			await c.list({
				readiness: "ready",
				includeCapabilityBlockers: true,
				limit: 1,
			}),
			await c.listCliProjection({
				view: "board",
				disposition: "accepted",
				workKind: "coding",
				includeCapabilityBlockers: true,
				limit: 1,
			}),
		]) {
			expect(report).toMatchObject({
				readinessCounts: {
					capabilityBlockers: [
						{
							capability: "inventory access",
							count: 2,
							oldestWaitSince: "2026-08-21T00:00:00.000Z",
							workItemId: ids[0],
							grantPath: expect.stringContaining("connection owner"),
						},
					],
				},
			});
		}
	});
	it("groups the total ready count by project before paging", async () => {
		const objectiveId = "00000000-0000-4000-8000-000000000020";
		const projectId = "00000000-0000-4000-8000-000000000030";
		for (const [index, project] of [
			projectId,
			projectId,
			undefined,
		].entries()) {
			seed({
				id: `00000000-0000-4000-8000-00000000003${index + 1}`,
				disposition: "accepted",
				workClass: "objective",
				objectiveId,
				projectId: project,
			});
		}
		const result = await projectionClient().list({
			disposition: "accepted",
			readiness: "ready",
			groupReadyByProject: true,
			limit: 1,
		});
		expect(result.data).toHaveLength(1);
		expect(result.readinessCounts?.ready).toBe(3);
		expect(result.readyByProject).toEqual(
			expect.arrayContaining([
				{ projectId, ready: 2 },
				{ projectId: null, ready: 1 },
			]),
		);
	});
	it("counts ready Work before paging in an area, goal, or work group", async () => {
		fileable();
		const inArea = "00000000-0000-4000-8000-000000000031";
		const inGoal = "00000000-0000-4000-8000-000000000032";
		const outside = "00000000-0000-4000-8000-000000000033";
		const deferred = "00000000-0000-4000-8000-000000000034";
		const caseId = "00000000-0000-4000-8000-000000000035";
		const otherGoalId = "00000000-0000-4000-8000-000000000036";
		for (const [id, objectiveId, projectId] of [
			[inArea, otherGoalId, PROJECT_ID],
			[inGoal, OBJECTIVE_ID, undefined],
			[outside, otherGoalId, undefined],
			[deferred, OBJECTIVE_ID, PROJECT_ID],
		] as const)
			seed({
				id,
				disposition: "accepted",
				workClass: "objective",
				objectiveId,
				projectId,
			});
		sqlite
			.prepare("UPDATE work_items SET start_at = ? WHERE id = ?")
			.run("2999-01-01T00:00:00.000Z", deferred);
		sqlite
			.prepare(
				"INSERT INTO work_cases(id,org_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES (?,?,'Orchard delivery','delivery','executing','user','owner-1','2026-08-20','2026-08-20')",
			)
			.run(caseId, ORG_ID);
		for (const itemId of [inGoal, deferred])
			sqlite
				.prepare(
					"INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES (?,?,?,?,'2026-08-20')",
				)
				.run(itemId, ORG_ID, caseId, itemId);

		const c = projectionClient();
		const filters = {
			disposition: "accepted",
			readiness: "ready",
			limit: 1,
		} as const;
		const cli = await c.listCliProjection({
			...filters,
			view: "board",
			projectId: PROJECT_ID,
		});
		const area = await c.list({ ...filters, projectId: PROJECT_ID });
		expect(area.pagination.total).toBe(cli.pagination.total);
		expect(area.readinessCounts).toEqual({
			ready: 1,
			notReady: 1,
			truncated: false,
		});
		const goal = await c.list({ ...filters, goalId: OBJECTIVE_ID });
		expect(goal.readinessCounts).toEqual({
			ready: 2,
			notReady: 1,
			truncated: false,
		});
		expect(goal.data).toHaveLength(1);
		const group = await c.list({ ...filters, epicId: caseId });
		expect(group.data.map((item) => item.id)).toEqual([inGoal]);
		expect(group.readinessCounts).toEqual({
			ready: 1,
			notReady: 1,
			truncated: false,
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
		for (let i = 1; i <= 2; i++) {
			const rowId = `00000000-0000-4000-8000-${String(i + 10).padStart(12, "0")}`;
			// Only the latest Attempt may still be active.
			const state = i === 1 ? "failed" : "running";
			sqlite
				.prepare(`INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,outcome,finished_at,attempt_number,started_at,heartbeat_at,metadata)
				VALUES (?,?,?,'tedi','actor',?,?,?,?,?,?,?)`)
				.run(
					rowId,
					id,
					ORG_ID,
					state,
					i === 1 ? state : null,
					i === 1 ? at : null,
					i,
					at,
					at,
					JSON.stringify(i === 2 ? metadata : { detail: "internal" }),
				);
			sqlite
				.prepare(`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at)
				VALUES (?,?,?,'observed','user','owner','{"detail":"internal"}',?)`)
				.run(rowId, ORG_ID, id, at);
			sqlite
				.prepare(`INSERT INTO work_evidence(id,work_item_id,org_id,claim_key,kind,uri,submitted_by_type,submitted_by_id,submitted_at,metadata)
				VALUES (?,?,?,'claim','citation',?,'user','owner',?,'{}')`)
				.run(rowId, id, ORG_ID, `https://evidence.test/receipt-${i}`, at);
		}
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
				data: [{ id: a.data[0]!.id, workItemId: id }],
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
		const events = await c.listEventCliProjection({ id, limit: 1 });
		expect(events.events[0]).not.toHaveProperty("payload");
		expect(events.nextSequence).not.toBeNull();
		const remaining = await c.listEventCliProjection({
			id,
			limit: 1,
			afterSequence: events.nextSequence!,
		});
		expect(remaining.events).toHaveLength(1);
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
			const pgClient = createRouterClient(workItemsContractRouter, {
				context: {
					...context("api"),
					db: pg.db,
					env: { CORE_STORE: "postgres" } as CloudflareEnv,
					authType: "apikey",
					scopes: ["mcp:work.read"],
				} as BaseContext,
			});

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

it("polls forward within the requested project and organization", async () => {
	const foreign = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	const otherProject = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
	seed({ id: ITEM, projectId: PROJECT_ID, disposition: "accepted" });
	seed({ id: foreign, orgId: OTHER_ORG_ID, projectId: PROJECT_ID });
	seed({ id: otherProject });
	const insert =
		sqlite.prepare(`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at,project_id)
		SELECT ?,org_id,id,'comment','external_agent','agent','{}',?,project_id FROM work_items WHERE id=?`);
	insert.run("checkpoint", AT, ITEM);
	insert.run("foreign", AT, foreign);
	insert.run("other-project", AT, otherProject);
	insert.run("next", AT, ITEM);
	const result = await client().listActivity({
		afterSequence: 1,
		projectId: PROJECT_ID,
	});
	expect(result).toMatchObject({
		events: [{ id: "next", workItemId: ITEM, workItemDisposition: "accepted" }],
		nextSequence: 4,
		nextCursor: null,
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

it("reopens a recent epic for an owner, preserves proof, and enforces version and close-date bounds", async () => {
	sqlite
		.prepare(
			"INSERT INTO organizations(id,name,slug) VALUES (?,'Example','example')",
		)
		.run(ORG_ID);
	const caseId = "55555555-5555-4555-8555-555555555555";
	const closedAt = inDays(-1);
	sqlite
		.prepare(
			"INSERT INTO work_cases(id,org_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at,proof_ref) VALUES (?,?,'Orchard delivery','delivery','executing','user','owner-1',?,?,'Signed handover')",
		)
		.run(caseId, ORG_ID, closedAt, closedAt);
	const closeCase = sqlite.prepare(
		"UPDATE work_cases SET stage='closed', closed_at=?, version=version+1 WHERE id=?",
	);
	closeCase.run(closedAt, caseId);
	const input = { caseId, expectedVersion: 2, stage: "executing" as const };
	await expect(client("api").reopenCase(input)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	sqlite.exec("UPDATE organization_members SET role='member' WHERE id='m1'");
	await expect(client("owner").reopenCase(input)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	sqlite.exec("UPDATE organization_members SET role='owner' WHERE id='m1'");
	await expect(
		client("owner").reopenCase({ ...input, expectedVersion: 1 }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	const reopened = await client("owner").reopenCase(input);
	expect(reopened).toMatchObject({
		id: caseId,
		stage: "executing",
		closedAt: null,
		proofRef: "Signed handover",
		version: 3,
	});
	const expired = inDays(-31);
	closeCase.run(expired, caseId);
	await expect(
		client("owner").reopenCase({ ...input, expectedVersion: 4 }),
	).rejects.toMatchObject({ code: "CONFLICT" });
});

it("moves an epic to a project in its organization without moving linked Work", async () => {
	sqlite
		.prepare(
			"INSERT INTO organizations(id,name,slug) VALUES (?,'Example','example')",
		)
		.run(ORG_ID);
	fileable();
	const caseId = "55555555-5555-4555-8555-555555555555";
	const targetId = "66666666-6666-4666-8666-666666666666";
	const foreignId = "77777777-7777-4777-8777-777777777777";
	const itemId = "88888888-8888-4888-8888-888888888888";
	const now = new Date().toISOString();
	seedProject({ id: targetId, key: "DEST" });
	seedProject({ id: foreignId, org: OTHER_ORG_ID });
	sqlite
		.prepare(
			"INSERT INTO work_cases(id,org_id,project_id,objective_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES (?,?,?,?,'Orchard delivery','delivery','executing','user','owner-1',?,?)",
		)
		.run(caseId, ORG_ID, PROJECT_ID, OBJECTIVE_ID, now, now);
	seed({ id: itemId, projectId: PROJECT_ID, objectiveId: OBJECTIVE_ID });
	sqlite
		.prepare(
			"INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES ('link',?,?,?,?)",
		)
		.run(ORG_ID, caseId, itemId, now);
	const input = { caseId, projectId: targetId, expectedVersion: 1 };
	await expect(client("api").moveCase(input)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	sqlite.exec("UPDATE organization_members SET role='member' WHERE id='m1'");
	await expect(client("owner").moveCase(input)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	sqlite.exec("UPDATE organization_members SET role='owner' WHERE id='m1'");
	await expect(
		client("owner").moveCase({ ...input, projectId: foreignId }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	await expect(
		client("owner").moveCase({ ...input, expectedVersion: 2 }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(await client("owner").moveCase(input)).toMatchObject({
		projectId: targetId,
		objectiveId: null,
		version: 2,
	});
	expect(
		sqlite.prepare("SELECT project_id FROM work_items WHERE id=?").get(itemId),
	).toEqual({ project_id: PROJECT_ID });
	expect(
		sqlite
			.prepare("SELECT work_item_id FROM work_case_items WHERE case_id=?")
			.get(caseId),
	).toEqual({ work_item_id: itemId });
});

it("preserves request order and keeps other organizations private in batch reads", async () => {
	const first = "55555555-5555-4555-8555-555555555555";
	const second = "66666666-6666-4666-8666-666666666666";
	const foreign = "77777777-7777-4777-8777-777777777777";
	const missing = "88888888-8888-4888-8888-888888888888";
	seed({ id: first });
	seed({ id: second });
	seed({ id: foreign, orgId: OTHER_ORG_ID });
	const batch = projectionClient();
	const result = await batch.getMany({
		ids: [second, foreign, first, missing, second],
	});
	expect(result.items.map(({ id }) => id)).toEqual([second, first]);
	expect(result.missingIds).toEqual([foreign, missing]);
	await expect(
		projectionClient(["mcp:skills.read"]).getMany({ ids: [first] }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});
