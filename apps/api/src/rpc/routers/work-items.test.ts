import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import { maintainedTotalsDdl, schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	workCaseItems,
	workCases,
	workInteractions,
} from "@tedix/db/schema/work-factory";
import { tedis } from "@tedix/db/schema/tedis";
import {
	WORK_ITEM_TITLE_SEARCH_DDL,
	workAttemptMessages,
	workItems,
} from "@tedix/db/schema/work-items";
import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { WorkItemListRowSchema } from "@tedix/api-contract/contracts/work-items";
import {
	ListWorkEventCliProjectionResultSchema,
	WorkItemRelationEdgeSchema,
	WorkItemSchema,
} from "@tedix/api-contract/schemas/work-items";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { workItemsContractRouter } from "./work-items";
import { workItemCreationActor } from "./work-items/creation-actor";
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
const DDL = `
CREATE TABLE organizations (id TEXT PRIMARY KEY, metadata TEXT);
CREATE TABLE organization_members (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id TEXT, descope_user_id TEXT NOT NULL, email TEXT NOT NULL, name TEXT, avatar_url TEXT, kind TEXT NOT NULL DEFAULT 'human', represented_user_id TEXT, role TEXT NOT NULL, custom_permissions TEXT, status TEXT NOT NULL DEFAULT 'active', invited_at TEXT, invite_accepted_at TEXT, invited_by TEXT, last_active_at TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE tedi_objectives (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active');
CREATE TABLE projects (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, key TEXT NOT NULL, objective_id TEXT, status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, name TEXT, description TEXT, lead_tedi_id TEXT, owner_user_id TEXT, target_date TEXT, metadata TEXT DEFAULT '{}', updated_at TEXT, archived_from_status TEXT, archived_at TEXT);
CREATE UNIQUE INDEX uniq_projects_org_id ON projects(org_id,id);
CREATE TABLE work_items (
 review_policy TEXT NOT NULL DEFAULT 'check', handed_in_at TEXT, handed_in_attempt_id TEXT,
 review_due_at TEXT, review_work_item_id TEXT, review_of_work_item_id TEXT, review_round INTEGER NOT NULL DEFAULT 0,
 id TEXT PRIMARY KEY, org_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT,
 disposition TEXT NOT NULL DEFAULT 'proposed', work_kind TEXT NOT NULL DEFAULT 'other', risk_level TEXT NOT NULL DEFAULT 'medium', acceptance_contract TEXT,
 required_capabilities TEXT NOT NULL DEFAULT '[]', required_authorities TEXT NOT NULL DEFAULT '[]', resource_scopes TEXT NOT NULL DEFAULT '[]', budget_limit_micros INTEGER,
 priority TEXT NOT NULL DEFAULT 'medium', priority_level TEXT NOT NULL DEFAULT 'normal', accountable_owner_type TEXT, accountable_owner_id TEXT, steward_type TEXT, steward_id TEXT, reviewer_type TEXT, reviewer_id TEXT, reviewer_lease_expires_at TEXT,
 objective_id TEXT, work_class TEXT, purpose_exception_expires_at TEXT, project_id TEXT, parent_work_item_id TEXT,
 executor_type TEXT, executor_id TEXT, dispatch_state TEXT, delegation_depth INTEGER, max_attempts INTEGER, root_work_item_id TEXT, root_goal TEXT, budget_share_micros INTEGER,
 source_session_key TEXT, source_intent_id TEXT,
 due_date TEXT, deadline TEXT, start_at TEXT, duration_days INTEGER, provenance TEXT DEFAULT '{}',
 repository_observer INTEGER GENERATED ALWAYS AS (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.repositoryObserver') END) VIRTUAL,
 report TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.report') END) VIRTUAL,
 observer_woken_at TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.observerWokenAt') END) VIRTUAL,
 metadata_executor TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.executor') END) VIRTUAL,
 metadata_source TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.source') END) VIRTUAL,
 delegation_root_id TEXT GENERATED ALWAYS AS (CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.childDelegation.rootId') END) VIRTUAL,
 metadata TEXT DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT, accepted_at TEXT,
 completed_at TEXT, cancelled_at TEXT, landed_at TEXT, admission_spec_revision TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))), version INTEGER NOT NULL DEFAULT 1, UNIQUE (org_id, id));
CREATE UNIQUE INDEX uniq_work_items_org_source_intent ON work_items(org_id, source_intent_id);
CREATE TABLE work_item_comments (id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, org_id TEXT NOT NULL, author_type TEXT NOT NULL, author_id TEXT, body TEXT NOT NULL, metadata TEXT DEFAULT '{}', created_at TEXT NOT NULL);
CREATE TABLE work_item_relations (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, from_work_item_id TEXT NOT NULL, to_work_item_id TEXT NOT NULL, relation_type TEXT NOT NULL, metadata TEXT DEFAULT '{}', created_at TEXT NOT NULL);
CREATE UNIQUE INDEX uniq_work_item_relation ON work_item_relations(from_work_item_id,to_work_item_id,relation_type);
CREATE TABLE work_attempts (id TEXT PRIMARY KEY, admission_id TEXT, work_item_id TEXT NOT NULL, org_id TEXT NOT NULL, executor_type TEXT NOT NULL, executor_id TEXT NOT NULL, executor_session_id TEXT, external_session_key TEXT, run_id TEXT, runtime_state TEXT NOT NULL, outcome TEXT, attempt_number INTEGER NOT NULL, started_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, expires_at TEXT, finished_at TEXT, summary TEXT, version INTEGER NOT NULL DEFAULT 1, metadata TEXT NOT NULL DEFAULT '{}');
CREATE TABLE work_evidence (id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, org_id TEXT NOT NULL, attempt_id TEXT, claim_key TEXT NOT NULL, kind TEXT NOT NULL, uri TEXT NOT NULL, digest TEXT, media_type TEXT, label TEXT, submitted_by_type TEXT NOT NULL, submitted_by_id TEXT NOT NULL, submitted_by_session_id TEXT, disposition TEXT NOT NULL DEFAULT 'pending', reviewed_by_type TEXT, reviewed_by_id TEXT, reviewed_by_session_id TEXT, review_reason TEXT, submitted_at TEXT NOT NULL, reviewed_at TEXT, version INTEGER NOT NULL DEFAULT 1, metadata TEXT NOT NULL DEFAULT '{}');
CREATE TABLE work_events (project_id TEXT, objective_id TEXT, sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, org_id TEXT NOT NULL, work_item_id TEXT NOT NULL, attempt_id TEXT, event_type TEXT NOT NULL, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL, actor_session_id TEXT, payload TEXT NOT NULL DEFAULT '{}', occurred_at TEXT NOT NULL);
CREATE TABLE external_agent_principals (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, key TEXT NOT NULL, display_name TEXT NOT NULL, status TEXT NOT NULL, credential_binding_type TEXT NOT NULL, credential_binding_id TEXT NOT NULL, created_by_type TEXT NOT NULL, created_by_id TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE work_resource_pools (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, resource_key TEXT NOT NULL, allocation_mode TEXT NOT NULL, capacity INTEGER NOT NULL, owner_ref TEXT, enabled INTEGER NOT NULL DEFAULT 1, metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT, version INTEGER NOT NULL DEFAULT 1);
CREATE UNIQUE INDEX uniq_work_resource_pool_org_key ON work_resource_pools(org_id,resource_key);
CREATE TABLE work_resource_reservations (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, admission_id TEXT NOT NULL, work_item_id TEXT NOT NULL, pool_id TEXT NOT NULL, pool_version INTEGER NOT NULL, resource_key TEXT NOT NULL, quantity INTEGER NOT NULL, state TEXT NOT NULL, reserved_at TEXT NOT NULL, expires_at TEXT NOT NULL, settled_at TEXT, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE work_budget_envelopes (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, scope_type TEXT NOT NULL, scope_id TEXT NOT NULL, currency TEXT NOT NULL DEFAULT 'USD', mode TEXT NOT NULL DEFAULT 'stop', alerted_percent INTEGER NOT NULL DEFAULT 0, limit_micros INTEGER NOT NULL, reservation_micros INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT, version INTEGER NOT NULL DEFAULT 1);
CREATE UNIQUE INDEX uniq_work_budget_envelope_scope ON work_budget_envelopes(org_id,scope_type,scope_id);
CREATE TABLE work_budget_reservations (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, admission_id TEXT NOT NULL, work_item_id TEXT NOT NULL, envelope_id TEXT NOT NULL, envelope_version INTEGER NOT NULL, amount_micros INTEGER NOT NULL, consumed_micros INTEGER, state TEXT NOT NULL, reserved_at TEXT NOT NULL, expires_at TEXT NOT NULL, settled_at TEXT, version INTEGER NOT NULL DEFAULT 1);
`;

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
			`INSERT INTO work_items (id,org_id,title,disposition,work_kind,risk_level,required_capabilities,required_authorities,resource_scopes,priority_level,work_class,objective_id,project_id,provenance,metadata,created_at,version) VALUES (?,?,?,?,?,'medium','[]','[]','[]','normal',?,?,?,'{}','{}',?,1)`,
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
			row.createdAt ?? "2026-08-20T00:00:00.000Z",
		);
}

beforeEach(() => {
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec(DDL);
	// The unfiltered list total is read from the trigger-maintained row.
	sqlite.exec(maintainedTotalsDdl(workItems));
	// Title filters read candidates from the trigram index.
	sqlite.exec(WORK_ITEM_TITLE_SEARCH_DDL.join("\n"));
	sqlite.exec(schemaDdl(workAttemptMessages));
	sqlite.exec(schemaDdl(workInteractions));
	sqlite.exec(schemaDdl(workCases));
	sqlite.exec(schemaDdl(workCaseItems));
	sqlite.exec(schemaDdl({ foreignKeys: false }, tedis));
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
		.prepare("INSERT INTO tedi_objectives(id,org_id) VALUES (?,?)")
		.run(OBJECTIVE_ID, ORG_ID);
});

/** What acceptance needs besides a done-when: a project and a named owner. */
function fileable() {
	sqlite
		.prepare(
			"INSERT OR IGNORE INTO projects(id,org_id,key,objective_id,created_at) VALUES (?,?,?,?,?)",
		)
		.run(
			PROJECT_ID,
			ORG_ID,
			"FACTORY",
			OBJECTIVE_ID,
			"2026-08-20T00:00:00.000Z",
		);
	return {
		projectId: PROJECT_ID,
		accountableOwnerType: "user" as const,
		accountableOwnerId: "owner-1",
	};
}

describe("Work Item router canonical specification reads and writes", () => {
	it("maps concurrent resource-pool create and CAS update races to wire conflicts", async () => {
		const createInput = {
			resourceKey: "browser:chrome",
			allocationMode: "exclusive" as const,
			capacity: 1,
		};
		const created = await Promise.allSettled([
			client("owner").putResourcePool(createInput),
			client("owner").putResourcePool(createInput),
		]);
		expect(
			created.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			created.filter((result) => result.status === "rejected")[0],
		).toMatchObject({
			reason: { code: "CONFLICT" },
		});

		const updates = await Promise.allSettled([
			client("owner").putResourcePool({
				...createInput,
				capacity: 2,
				expectedVersion: 1,
			}),
			client("owner").putResourcePool({
				...createInput,
				capacity: 3,
				expectedVersion: 1,
			}),
		]);
		expect(
			updates.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			updates.filter((result) => result.status === "rejected")[0],
		).toMatchObject({
			reason: { code: "CONFLICT" },
		});
		const projection = await client("owner").listResourcePools({ limit: 10 });
		expect(projection.data).toHaveLength(1);
		expect(projection.data[0]).toMatchObject({
			activeReserved: 0,
			effectiveAvailable: expect.any(Number),
		});
	});

	it("passes exact resource filters to the tenant-scoped query and preserves list paging", async () => {
		const key = "file:tedix:src/target.ts";
		const ids = [
			"60000000-0000-4000-8000-000000000001",
			"60000000-0000-4000-8000-000000000002",
			"60000000-0000-4000-8000-000000000003",
			"60000000-0000-4000-8000-000000000004",
		];
		for (const [i, resourceKey, org, enabled] of [
			[0, "unrelated", ORG_ID, 1],
			[1, key, ORG_ID, 1],
			[2, key, OTHER_ORG_ID, 1],
			[3, "disabled", ORG_ID, 0],
		] as const)
			sqlite
				.prepare(
					"INSERT INTO work_resource_pools (id,org_id,resource_key,allocation_mode,capacity,enabled,created_at) VALUES (?,?,?,'exclusive',1,?,?)",
				)
				.run(ids[i], org, resourceKey, enabled, "2026-09-20T00:00:00.000Z");
		const exact = await client().listResourcePools({
			resourceKey: key,
			limit: 1,
		});
		expect(exact.data).toHaveLength(1);
		expect(exact.data[0]).toMatchObject({
			pool: { id: ids[1], orgId: ORG_ID, resourceKey: key },
			activeReserved: 0,
			effectiveAvailable: 1,
		});
		expect(exact.nextCursor).toBeNull();
		for (const resourceKey of ["absent", "disabled", key + ":suffix"])
			expect(
				(await client().listResourcePools({ resourceKey, limit: 1 })).data,
			).toEqual([]);
		const first = await client().listResourcePools({ limit: 1 });
		expect(first.data[0]?.pool.id).toBe(ids[0]);
		expect(first.nextCursor).toBe(ids[0]);
		const second = await client().listResourcePools({
			limit: 1,
			cursor: first.nextCursor!,
		});
		expect(second.data[0]?.pool.id).toBe(ids[1]);
		expect(second.nextCursor).toBeNull();
		await expect(
			client().listResourcePools({ resourceKey: "" }),
		).rejects.toThrow();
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

	it("maps concurrent budget-envelope create and CAS update races to wire conflicts", async () => {
		const createInput = {
			scopeType: "organization" as const,
			scopeId: ORG_ID,
			limitMicros: 1_000,
			reservationMicros: 100,
		};
		const created = await Promise.allSettled([
			client("owner").putBudgetEnvelope(createInput),
			client("owner").putBudgetEnvelope(createInput),
		]);
		expect(
			created.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			created.filter((result) => result.status === "rejected")[0],
		).toMatchObject({
			reason: { code: "CONFLICT" },
		});

		const updates = await Promise.allSettled([
			client("owner").putBudgetEnvelope({
				...createInput,
				limitMicros: 1_100,
				expectedVersion: 1,
			}),
			client("owner").putBudgetEnvelope({
				...createInput,
				limitMicros: 1_200,
				expectedVersion: 1,
			}),
		]);
		expect(
			updates.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			updates.filter((result) => result.status === "rejected")[0],
		).toMatchObject({
			reason: { code: "CONFLICT" },
		});
		const projection = await client("owner").listBudgetEnvelopes({ limit: 10 });
		expect(projection.data).toHaveLength(1);
		expect(projection.data[0]).toMatchObject({
			committedMicros: 0,
			availableMicros: expect.any(Number),
		});
	});

	it("rejects proposed work without a bounded purpose context", async () => {
		await expect(client().create({ title: "Unlinked work" })).rejects.toThrow(
			/PURPOSE_REQUIRED/,
		);
	});
	it("inherits purpose from an in-organization project and rejects a foreign project", async () => {
		const foreignProjectId = "55555555-5555-4555-8555-555555555555";
		sqlite
			.prepare(
				"INSERT INTO projects(id,org_id,key,objective_id,created_at) VALUES (?,?,?,?,?)",
			)
			.run(
				PROJECT_ID,
				ORG_ID,
				"FACTORY",
				OBJECTIVE_ID,
				"2026-08-20T00:00:00.000Z",
			);
		sqlite
			.prepare(
				"INSERT INTO projects(id,org_id,key,objective_id,created_at) VALUES (?,?,?,?,?)",
			)
			.run(
				foreignProjectId,
				OTHER_ORG_ID,
				"FOREIGN",
				null,
				"2026-08-20T00:00:00.000Z",
			);

		const created = await client().create({
			title: "Project-scoped work",
			projectId: PROJECT_ID,
		});
		expect(created).toMatchObject({
			projectId: PROJECT_ID,
			objectiveId: OBJECTIVE_ID,
			workClass: "objective",
		});
		await expect(
			client().create({
				...PURPOSE,
				title: "Cross-organization project",
				projectId: foreignProjectId,
			}),
		).rejects.toThrow(/different organization/);
	});
	it.each(["paused", "completed"])(
		"rejects create and purpose repair onto a %s objective",
		async (status) => {
			sqlite
				.prepare("UPDATE tedi_objectives SET status=? WHERE id=?")
				.run(status, OBJECTIVE_ID);
			await expect(
				client().create({ ...PURPOSE, title: "Objective work" }),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: `Objective ${OBJECTIVE_ID} is ${status}; Work purpose requires an active objective`,
			});

			sqlite
				.prepare(
					"INSERT INTO projects(id,org_id,key,objective_id,created_at) VALUES (?,?,?,?,?)",
				)
				.run(
					PROJECT_ID,
					ORG_ID,
					"PLAN",
					OBJECTIVE_ID,
					"2026-08-20T00:00:00.000Z",
				);
			const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
			seed({
				id,
				disposition: "accepted",
				workClass: "maintenance",
				projectId: PROJECT_ID,
			});
			await expect(
				client("owner").updateSpecification({ id, workClass: "objective" }),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: `Objective ${OBJECTIVE_ID} is ${status}; Work purpose requires an active objective`,
			});
		},
	);

	it("maps a refused child delegation on create to a client error, not a 500", async () => {
		const parentId = "66666666-6666-4666-8666-666666666666";
		const at = "2026-08-20T00:00:00.000Z";
		sqlite
			.prepare(
				`INSERT INTO work_items (id,org_id,title,disposition,work_kind,risk_level,required_capabilities,required_authorities,resource_scopes,priority_level,acceptance_contract,accountable_owner_type,accountable_owner_id,provenance,metadata,created_at,accepted_at,version)
				 VALUES (?,?,?,'accepted','other','medium','[]','[]','[]','normal',?,'user','owner-1','{}','{}',?,?,1)`,
			)
			.run(
				parentId,
				ORG_ID,
				"Parent",
				JSON.stringify({ version: 1, doneLooksLike: "Parent done" }),
				at,
				at,
			);
		// The running Attempt carries no admission, so child creation is a
		// control refusal (WorkControlError), not an internal failure.
		sqlite
			.prepare(
				`INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata)
				 VALUES ('attempt-1',?,?,'tedi','tedi-nova','running',1,?,?,?,'{}')`,
			)
			.run(parentId, ORG_ID, at, at, "2099-01-01T00:00:00.000Z");
		await expect(
			client("tedi").create({
				...PURPOSE,
				title: "Child work",
				parentWorkItemId: parentId,
			}),
		).rejects.toMatchObject({ code: "UNPROCESSABLE_CONTENT" });
	});

	it("keeps Home creation attributed to its tedi rather than the requesting owner", async () => {
		const home = context("tedi");
		home.authType = "service-binding";
		home.serviceBindingPrincipal = "mcp-edge";
		home.headers.set("X-Tedix-Kernel", "true");
		home.headers.set("X-Tedix-Acting-User", "owner-1");
		expect(await workItemCreationActor(home, ORG_ID)).toEqual({
			type: "tedi",
			id: "tedi-nova",
		});
		expect(await workItemCreationActor(context("owner"), ORG_ID)).toEqual({
			type: "user",
			id: "owner-1",
		});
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

	it("creates a proposed artifact-neutral Work Item and reads it back", async () => {
		const created = await client().create({
			...PURPOSE,
			title: "Research suppliers",
			workKind: "research",
			riskLevel: "low",
			priority: "high",
			startAt: "2026-09-22T00:00:00.000Z",
			durationDays: 5,
		});
		expect(created).toMatchObject({
			orgId: ORG_ID,
			disposition: "proposed",
			workKind: "research",
			riskLevel: "low",
			priority: "high",
			startAt: "2026-09-22T00:00:00.000Z",
			durationDays: 5,
		});
		const read = await client().getById({ id: created.id });
		expect(read.workItem.id).toBe(created.id);
		expect(read.comments).toEqual([]);
		expect(read.epics).toEqual([]);
		expect(read.evidence).toEqual([]);
		expect(read.evidenceNextCursor).toBeNull();
	});
	it("returns Work Items without the generated index columns", async () => {
		// MCP checks a tool result against the contract's output schema with no
		// extra properties allowed, so a strict parse is the same check.
		const generated = [
			"repositoryObserver",
			"report",
			"observerWokenAt",
			"metadataExecutor",
			"metadataSource",
		];
		const created = await client().create({
			...PURPOSE,
			title: "Read by an agent",
			metadata: { source: "example", executor: "codex" },
		});
		const read = await client().getById({ id: created.id });
		const listed = await client().list({});
		const updated = await client("owner").updateSpecification({
			id: created.id,
			title: "Read by an agent again",
		});
		expect(listed.data).toHaveLength(1);
		for (const [item, schema] of [
			[created, WorkItemSchema],
			[read.workItem, WorkItemSchema],
			[updated, WorkItemSchema],
			[listed.data[0], WorkItemListRowSchema],
		] as const) {
			for (const field of generated) {
				expect(schema.shape).not.toHaveProperty(field);
			}
			expect(Object.keys(item ?? {})).not.toEqual(
				expect.arrayContaining([expect.stringMatching(generated.join("|"))]),
			);
			expect(schema.strict().safeParse(item).error?.issues).toBeUndefined();
		}
	});
	it("includes attached epics in the exact Work Item read", async () => {
		const created = await client().create({
			...PURPOSE,
			title: "Ship the trusted export",
		});
		const epicId = "55555555-5555-4555-8555-555555555555";
		sqlite
			.prepare("INSERT OR IGNORE INTO organizations(id) VALUES (?)")
			.run(ORG_ID);
		sqlite
			.prepare(
				"INSERT INTO work_cases(id,org_id,objective_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES (?,?,?,?,?,'executing','user','owner-1',?,?)",
			)
			.run(
				epicId,
				ORG_ID,
				OBJECTIVE_ID,
				"Verified export rollout",
				"operations",
				"2026-11-01T00:00:00.000Z",
				"2026-11-01T00:00:00.000Z",
			);
		sqlite
			.prepare(
				"INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES (?,?,?,?,?)",
			)
			.run(
				"66666666-6666-4666-8666-666666666666",
				ORG_ID,
				epicId,
				created.id,
				"2026-11-01T00:00:00.000Z",
			);

		const read = await client().getById({ id: created.id });
		expect(read.epics).toHaveLength(1);
		expect(read.epics[0]).toMatchObject({
			id: epicId,
			title: "Verified export rollout",
			stage: "executing",
		});
	});
	it("resolves Work prefixes within the caller organization and returns ambiguity candidates", async () => {
		const first = "abcdef01-0000-4000-8000-000000000001";
		const second = "abcdef01-0000-4000-8000-000000000002";
		seed({ id: first, orgId: ORG_ID });
		seed({ id: second, orgId: OTHER_ORG_ID });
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
	it("includes the bounded evidence ledger in the exact Work Item read", async () => {
		const created = await client().create({
			...PURPOSE,
			title: "Review delivery receipts",
		});
		const evidenceId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
		sqlite
			.prepare(
				"INSERT INTO work_evidence(id,work_item_id,org_id,claim_key,kind,uri,submitted_by_type,submitted_by_id,submitted_at) VALUES (?,?,?,?,?,?,?,?,?)",
			)
			.run(
				evidenceId,
				created.id,
				ORG_ID,
				"production",
				"deployment",
				"deployment://api/commit",
				"external_agent",
				"agent-1",
				"2026-09-01T00:00:00.000Z",
			);

		const read = await client().getById({ id: created.id });
		expect(read.evidence).toHaveLength(1);
		expect(read.evidence[0]).toMatchObject({
			id: evidenceId,
			claimKey: "production",
			kind: "deployment",
			uri: "deployment://api/commit",
		});
		expect(read.evidenceNextCursor).toBeNull();
	});
	it("filters by canonical disposition, work kind, project, id and title", async () => {
		seed({
			id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			title: "Browser verification",
			disposition: "accepted",
			workKind: "browser",
			projectId: PROJECT_ID,
		});
		seed({
			id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
			title: "Research memo",
			workKind: "research",
			projectId: PROJECT_ID,
		});
		const all = await client().list({});
		expect(all.pagination.total).toBe(2);
		for (const filter of [
			{ disposition: "accepted" as const },
			{ workKind: "browser" as const },
			{ projectId: PROJECT_ID },
			{ idPrefix: "aaaaaaaa" },
			{ titleContains: "VERIFICATION" },
		]) {
			const listed = await client().list(filter);
			expect(
				listed.data.map((item) => item.title),
				JSON.stringify(filter),
			).toContain("Browser verification");
		}
	});
	it("filters, counts and pages in SQL past the old 1,000-row window", async () => {
		// 1,200 rows: the read used to prefetch 1,000 and filter/page them in
		// memory, so `total` reported the window size and the 40 oldest rows were
		// unreachable by any filter. Both are now SQL-side.
		const SCALE = 1_200;
		const ancient = 40;
		for (let index = 0; index < SCALE; index += 1) {
			seed({
				id: `${index.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
				// index 0 is the oldest row, index 1,199 the newest.
				createdAt: new Date(
					Date.UTC(2020, 0, 1) + index * 86_400_000,
				).toISOString(),
				title:
					index < ancient ? `Cohort remediation ${index}` : `Recent ${index}`,
				workClass: index < ancient ? "maintenance" : undefined,
				objectiveId: index < ancient ? OBJECTIVE_ID : undefined,
			});
		}

		const unfiltered = await client().list({ limit: 10 });
		expect(unfiltered.pagination.total).toBe(SCALE);
		expect(unfiltered.data).toHaveLength(10);
		expect(unfiltered.pagination.hasMore).toBe(true);

		for (const filter of [
			{ workClass: "maintenance" as const },
			{ objectiveId: OBJECTIVE_ID },
			{ titleContains: "Cohort remediation" },
		]) {
			const listed = await client().list({ ...filter, limit: 100 });
			expect(listed.pagination.total, JSON.stringify(filter)).toBe(ancient);
			expect(listed.data, JSON.stringify(filter)).toHaveLength(ancient);
			expect(listed.pagination.hasMore, JSON.stringify(filter)).toBe(false);
		}

		// The oldest row in the org resolves by id prefix regardless of its age.
		const oldest = "00000000-0000-4000-8000-000000000000";
		const resolved = await client().list({ idPrefix: oldest.slice(0, 8) });
		expect(resolved.pagination.total).toBe(1);
		expect(resolved.data.map((item) => item.id)).toEqual([oldest]);

		// Offset pages over the filtered set are disjoint and exhaustive.
		const first = await client().list({ workClass: "maintenance", limit: 25 });
		const second = await client().list({
			workClass: "maintenance",
			limit: 25,
			offset: 25,
		});
		expect(first.data).toHaveLength(25);
		expect(second.data).toHaveLength(15);
		expect(second.pagination.hasMore).toBe(false);
		expect(
			new Set([...first.data, ...second.data].map((item) => item.id)).size,
		).toBe(ancient);
	});
	it("updates specification fields without changing disposition", async () => {
		const created = await client().create({ ...PURPOSE, title: "Draft" });
		const updated = await client("owner").updateSpecification({
			id: created.id,
			title: "Reviewed",
			workKind: "document",
			accountableOwnerType: "user",
			accountableOwnerId: "owner-1",
			startAt: "2026-09-24T00:00:00.000Z",
			durationDays: 3,
		});
		expect(updated).toMatchObject({
			title: "Reviewed",
			workKind: "document",
			disposition: "proposed",
			accountableOwnerId: "owner-1",
			startAt: "2026-09-24T00:00:00.000Z",
			durationDays: 3,
		});
	});
	it("accepts only with a nonempty typed acceptance contract", async () => {
		const created = await client().create({
			...fileable(),
			title: "Ship report",
		});
		const accepted = await client("owner").accept({
			id: created.id,
			priority: "urgent",
			acceptanceContract: {
				version: 1,
				doneLooksLike: "The report is published and linked from the board.",
			},
		});
		expect(accepted.disposition).toBe("accepted");
		expect(accepted.priority).toBe("urgent");
		const empty = await client().create({ ...fileable(), title: "Empty" });
		await expect(
			client("owner").accept({
				id: empty.id,
				acceptanceContract: { version: 1 },
			}),
		).rejects.toThrow(/what done looks like/);
	});
	// Acceptance is what makes a Work Item executable. An org API key is not an
	// accountable principal for it, and never was; since acceptance became
	// principal-typed the refusal comes from the canonical actor resolver rather
	// than the owner/admin membership check, so the message changed while the
	// boundary did not. A gateway-verified agent or tedi may accept only with the
	// explicitly granted work:accept scope — see work-acceptance-scope.test.ts.
	it("refuses to accept a proposal with no project or no accountable owner", async () => {
		const unfiled = await client().create({ ...PURPOSE, title: "Unfiled" });
		await expect(
			client("owner").accept({
				id: unfiled.id,
				acceptanceContract: { version: 1, doneLooksLike: "Shipped" },
			}),
		).rejects.toThrow(/Missing: a project, an accountable owner\./);
		expect(
			(await client().getById({ id: unfiled.id })).workItem.disposition,
		).toBe("proposed");
	});
	it("refuses acceptance from a principal that is not accountable for it", async () => {
		const created = await client().create({
			...PURPOSE,
			title: "Governed acceptance",
		});
		await expect(
			client().accept({
				id: created.id,
				acceptanceContract: {
					version: 1,
					doneLooksLike: "Done when the named outcome is delivered",
				},
			}),
		).rejects.toThrow(/active user, tedi, or external-agent credential/);
		// The refusal must leave the item unexecutable, not merely error.
		expect(
			(await client().getById({ id: created.id })).workItem.disposition,
		).toBe("proposed");
	});
	it("cancels through the terminal specification operation", async () => {
		const created = await client().create({ ...PURPOSE, title: "Obsolete" });
		const cancelled = await client("owner").cancel({
			id: created.id,
			reason: "superseded",
		});
		expect(cancelled.disposition).toBe("cancelled");
		expect(cancelled.cancelledAt).not.toBeNull();
	});
	it("leaves triage by decline, duplicate or snooze, and lists what still waits", async () => {
		const file = fileable();
		const unfiled = (title: string) => client().create({ ...PURPOSE, title });
		const [declined, copy, later, waiting] = await Promise.all(
			["Declined", "Copy", "Later", "Waiting"].map(unfiled),
		);
		const original = await client().create({ ...file, title: "Original" });
		await expect(
			client("owner").decline({ id: declined!.id, reason: "   " }),
		).rejects.toThrow();
		await expect(
			client("owner").decline({ id: declined!.id, reason: "Not this year" }),
		).resolves.toMatchObject({ disposition: "cancelled" });
		await expect(
			client("owner").markDuplicate({
				id: copy!.id,
				duplicateOfWorkItemId: copy!.id,
			}),
		).rejects.toThrow(/cannot duplicate itself/);
		await expect(
			client("owner").markDuplicate({
				id: copy!.id,
				duplicateOfWorkItemId: original.id,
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
				from_work_item_id: copy!.id,
				to_work_item_id: original.id,
				relation_type: "duplicates",
			},
		]);
		await expect(
			client("owner").snooze({
				id: later!.id,
				until: "2020-01-01T00:00:00.000Z",
			}),
		).rejects.toThrow(/future time/);
		await expect(
			client("owner").snooze({
				id: later!.id,
				until: new Date(Date.now() + 86_400_000).toISOString(),
			}),
		).resolves.toMatchObject({ disposition: "proposed" });
		// Declining and snoozing are owner decisions, like cancelling.
		await expect(
			client().decline({ id: waiting!.id, reason: "No" }),
		).rejects.toThrow();
		const organization = await client().listTriage();
		expect(organization.data.map((item) => item.id)).toEqual([waiting!.id]);
		expect(organization.pagination.total).toBe(1);
		expect(organization.snoozed).toBe(1);
		expect(
			organization.queues.sort((a, b) =>
				String(a.projectId).localeCompare(String(b.projectId)),
			),
		).toEqual([
			{ projectId: PROJECT_ID, count: 1 },
			{ projectId: null, count: 1 },
		]);
		const project = await client().listTriage({ projectId: PROJECT_ID });
		expect(project.data.map((item) => item.id)).toEqual([original.id]);
		await client("owner").snooze({ id: later!.id, until: null });
		expect((await client().listTriage()).pagination.total).toBe(2);
	});
	it("rejects cross-organization reads", async () => {
		const id = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		seed({ id, orgId: OTHER_ORG_ID });
		await expect(client().getById({ id })).rejects.toThrow();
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
	async function staleItem(projectOrg = ORG_ID, lead = "tedi-nova") {
		sqlite
			.prepare(
				"INSERT INTO projects(id,org_id,key,lead_tedi_id,created_at) VALUES (?,?,?,?,?)",
			)
			.run(PROJECT_ID, projectOrg, "NOVA", lead, "2026-01-01T00:00:00Z");
		const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		seed({ id, projectId: PROJECT_ID, disposition: "accepted" });
		return id;
	}
	it("lets a project lead cancel stale work with an attributed reason", async () => {
		const id = await staleItem();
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
		const id = await staleItem(
			boundary === "other organization" ? OTHER_ORG_ID : ORG_ID,
			boundary === "other lead" ? "tedi-orbit" : "tedi-nova",
		);
		if (boundary === "fresh")
			sqlite
				.prepare("UPDATE work_items SET updated_at=? WHERE id=?")
				.run(new Date().toISOString(), id);
		if (boundary === "no project")
			sqlite
				.prepare("UPDATE work_items SET project_id=NULL WHERE id=?")
				.run(id);
		if (boundary === "live attempt")
			sqlite
				.prepare(
					"INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at) VALUES ('busy',?,?,'tedi','tedi-orbit','running',1,?,?)",
				)
				.run(ORG_ID, id, new Date().toISOString(), new Date().toISOString());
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
	it.each(["maintenance", "incident", "hygiene"])(
		"links %s work to its project's objective and clears its expiry",
		async (workClass) => {
			const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
			sqlite
				.prepare(
					"INSERT INTO projects(id,org_id,key,objective_id,created_at) VALUES (?,?,?,?,?)",
				)
				.run(
					PROJECT_ID,
					ORG_ID,
					"PLAN",
					OBJECTIVE_ID,
					new Date().toISOString(),
				);
			seed({ id, disposition: "accepted", workClass, projectId: PROJECT_ID });
			sqlite
				.prepare(
					"UPDATE work_items SET purpose_exception_expires_at=? WHERE id=?",
				)
				.run("2026-01-01T00:00:00.000Z", id);
			await expect(
				client("owner").updateSpecification({
					id,
					workClass: "objective",
					purposeExceptionExpiresAt: new Date(
						Date.now() + 86400000,
					).toISOString(),
					expectedWorkItemVersion: 1,
				}),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: "An objective link cannot carry an exception expiry",
			});
			const result = await client("owner").updateSpecification({
				id,
				workClass: "objective",
				expectedWorkItemVersion: 1,
			});
			expect(result).toMatchObject({
				workClass: "objective",
				objectiveId: OBJECTIVE_ID,
				purposeExceptionExpiresAt: null,
				disposition: "accepted",
				version: 2,
			});
			expect((await client().getById({ id })).workItem).toMatchObject(result);
			await expect(
				client("owner").updateSpecification({
					id,
					workClass: "objective",
					expectedWorkItemVersion: 1,
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(
				sqlite
					.prepare(
						"SELECT count(*) AS n FROM work_events WHERE work_item_id=? AND event_type='work.specification_updated'",
					)
					.get(id)?.n,
			).toBe(1);
		},
	);

	it("never replaces an objective the item already serves", async () => {
		const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		sqlite
			.prepare(
				"INSERT INTO projects(id,org_id,key,objective_id,created_at) VALUES (?,?,?,?,?)",
			)
			.run(PROJECT_ID, ORG_ID, "PLAN", OBJECTIVE_ID, new Date().toISOString());
		seed({ id, workClass: "maintenance", projectId: PROJECT_ID });
		sqlite
			.prepare("UPDATE work_items SET objective_id=? WHERE id=?")
			.run("other-objective", id);
		await expect(
			client("owner").updateSpecification({ id, workClass: "objective" }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "Purpose repair cannot replace an objective",
		});
	});

	it.each(["no project", "no objective"])(
		"rejects objective classification with %s",
		async (missing) => {
			const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
			if (missing === "no objective")
				sqlite
					.prepare(
						"INSERT INTO projects(id,org_id,key,created_at) VALUES (?,?,?,?)",
					)
					.run(PROJECT_ID, ORG_ID, "PLAN", new Date().toISOString());
			seed({
				id,
				workClass: "maintenance",
				projectId: missing === "no project" ? undefined : PROJECT_ID,
			});
			await expect(
				client("owner").updateSpecification({ id, workClass: "objective" }),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message:
					missing === "no project"
						? "This Work item must belong to a project with an objective"
						: "This project's objective must be set before linking this Work item to it",
			});
			expect((await client().getById({ id })).workItem).toMatchObject({
				workClass: "maintenance",
				objectiveId: null,
				version: 1,
			});
		},
	);

	it("keeps parent purpose validation when linking work to its project's objective", async () => {
		const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const parentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		sqlite
			.prepare(
				"INSERT INTO projects(id,org_id,key,objective_id,created_at) VALUES (?,?,?,?,?)",
			)
			.run(PROJECT_ID, ORG_ID, "PLAN", OBJECTIVE_ID, new Date().toISOString());
		seed({ id: parentId, workClass: "maintenance" });
		seed({ id, workClass: "maintenance", projectId: PROJECT_ID });
		sqlite
			.prepare("UPDATE work_items SET parent_work_item_id=? WHERE id=?")
			.run(parentId, id);
		await expect(
			client("owner").updateSpecification({ id, workClass: "objective" }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("PURPOSE_CONFLICT"),
		});
		expect((await client().getById({ id })).workItem).toMatchObject({
			workClass: "maintenance",
			objectiveId: null,
			version: 1,
		});
	});

	it("preserves operational class and expiry repair restrictions", async () => {
		const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		seed({ id, workClass: "maintenance" });
		const expiry = new Date(Date.now() + 7 * 86400000).toISOString();
		sqlite
			.prepare(
				"UPDATE work_items SET purpose_exception_expires_at=? WHERE id=?",
			)
			.run(expiry, id);
		for (const change of [
			{ workClass: "incident" as const },
			{
				purposeExceptionExpiresAt: new Date(
					Date.now() + 86400000,
				).toISOString(),
			},
		])
			await expect(
				client("owner").updateSpecification({ id, ...change }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("repairs an undeclared purpose without changing acceptance and rejects out-of-window renewal", async () => {
		const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		seed({ id, disposition: "accepted" });
		const expiry = new Date(Date.now() + 7 * 86400000).toISOString();
		const result = await client("owner").updateSpecification({
			id,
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
				id,
				purposeExceptionExpiresAt: new Date(
					Date.now() + 31 * 86400000,
				).toISOString(),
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
		expect(comment).toMatchObject({
			authorType: "system",
			authorId: "apikey:key-1",
		});
		const events = sqlite
			.prepare(
				"SELECT event_type, actor_type, actor_id FROM work_events WHERE work_item_id = ?",
			)
			.all(created.id);
		expect(events).toEqual([
			{ event_type: "comment", actor_type: "system", actor_id: "apikey:key-1" },
		]);
	});
	it("rejects a bound external-agent API key without immutable gateway session identity", async () => {
		const created = await client().create({
			...PURPOSE,
			title: "External corroboration",
		});
		sqlite
			.prepare(
				"INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id,metadata,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
			)
			.run(
				"66666666-6666-4666-8666-666666666666",
				ORG_ID,
				"codex",
				"Codex",
				"active",
				"api_key",
				"key-1",
				"user",
				"owner-1",
				"{}",
				"2026-08-20T00:00:00.000Z",
				"2026-08-20T00:00:00.000Z",
			);
		await expect(
			observe(client(), {
				id: created.id,
				evidenceRef: "artifact://self-claim",
				body: "Attempted direct corroboration",
			}),
		).rejects.toThrow(/active immutable MCP session/);
		expect(await confirmations(created.id)).toEqual([]);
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
		const attempt = sqlite.prepare(
			"INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,runtime_state,attempt_number,started_at,heartbeat_at) VALUES (?,?,?,'external_agent',?,'99999999-9999-4999-8999-999999999999',?,1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z')",
		);
		for (const runtimeState of ["running", "succeeded"]) {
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
	it("appends authenticated comments and returns them on canonical read", async () => {
		const created = await client().create({ ...PURPOSE, title: "Discuss" });
		const comment = await client().addComment({
			id: created.id,
			body: "Needs legal review",
			metadata: { source: "test" },
		});
		expect(comment).toMatchObject({
			body: "Needs legal review",
			authorType: "system",
			authorId: "apikey:key-1",
		});
		expect((await client().getById({ id: created.id })).comments).toHaveLength(
			1,
		);
		const activity = await client().listActivity({ workItemId: created.id });
		expect(activity.events).toEqual([
			expect.objectContaining({
				id: comment.id,
				eventType: "comment",
				body: "Needs legal review",
				authorType: "system",
				authorId: "apikey:key-1",
			}),
		]);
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

		const activity = await ownerClient.listActivity({});

		expect(activity.events).toEqual([
			expect.objectContaining({
				id: "personal-event",
				workItemId: "personal-work",
			}),
		]);
	});
	it("turns an authorized delegation mention into executor data and a dispatch receipt", async () => {
		const created = await client().create({
			...fileable(),
			title: "Fictional guide",
		});
		await client("owner").accept({
			id: created.id,
			acceptanceContract: { version: 1, doneLooksLike: "A summary exists" },
		});
		await client("owner").addComment({
			id: created.id,
			body: "Delegated to the Mac Lead",
			requestDelegation: true,
		});
		const current = await client().getById({ id: created.id });
		expect(current.workItem).toMatchObject({
			executorType: "external_agent",
			executorId: "codex",
			dispatchState: "ready",
		});
		expect(
			current.comments.some((c) =>
				c.body.startsWith("Dispatched to codex at "),
			),
		).toBe(true);
		const other = await client().create({
			...PURPOSE,
			title: "Other fictional guide",
		});
		await expect(
			client().addComment({
				id: other.id,
				body: "Delegated to Codex",
				requestDelegation: true,
			}),
		).rejects.toThrow();
		expect((await client().getById({ id: other.id })).comments).toHaveLength(0);
	});
	it("adds and lists typed dependency relations", async () => {
		const from = await client().create({ ...PURPOSE, title: "Dependent" });
		const to = await client().create({ ...PURPOSE, title: "Blocker" });
		const relation = await client().addRelation({
			id: from.id,
			toWorkItemId: to.id,
			relationType: "blocks",
		});
		expect(relation).toMatchObject({
			fromWorkItemId: from.id,
			toWorkItemId: to.id,
			relationType: "blocks",
		});
		const listed = await client().listRelations({});
		expect(listed.relations).toHaveLength(1);
		expect(() =>
			WorkItemRelationEdgeSchema.strict().parse(listed.relations[0]),
		).not.toThrow();
		expect(listed.truncated).toBe(false);
	});
	it("deduplicates organization corroboration across API key rotations", async () => {
		const created = await client().create({
			...PURPOSE,
			title: "Reproduce incident",
		});
		const first = await observe(client(), {
			id: created.id,
			evidenceRef: "artifact://repro-1",
			body: "Reproduced",
		});
		expect(first).toMatchObject({
			principalType: "organization",
			principalId: `organization:${ORG_ID}`,
		});
		await expect(
			observe(client(), {
				id: created.id,
				evidenceRef: "artifact://repro-1",
				body: "Reproduced",
			}),
		).resolves.toMatchObject({ id: first.id });
		await expect(
			observe(client(), {
				id: created.id,
				evidenceRef: "artifact://repro-2",
				body: "Different payload",
			}),
		).resolves.toMatchObject({
			id: first.id,
			evidenceRef: "artifact://repro-2",
			body: "Different payload",
		});
		expect(confirmations(created.id)).toEqual([
			expect.objectContaining({
				id: first.id,
				evidenceRef: "artifact://repro-1",
				body: "Reproduced",
			}),
			expect.objectContaining({
				id: first.id,
				evidenceRef: "artifact://repro-2",
				body: "Different payload",
			}),
		]);
	});
});

describe("bounded CLI projections using owning D1 reads", () => {
	function projectionClient(scopes = ["mcp:work.read"]) {
		const ctx = context();
		const facade = createD1Facade(sqlite);
		ctx.db = createDbClient(facade);
		ctx.env = { ...ctx.env, DB: facade };
		ctx.apiKey!.scopes = scopes;
		return createRouterClient(workItemsContractRouter, { context: ctx });
	}
	it("preserves SQL filters, totals, last page and resolve fields without full records", async () => {
		for (let i = 1; i <= 3; i++)
			seed({
				id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
				title: `CLI ${i}`,
			});
		sqlite
			.prepare(
				"UPDATE work_items SET description=?,metadata=?,acceptance_contract=?",
			)
			.run(
				"x".repeat(20000),
				JSON.stringify({ large: "x".repeat(20000) }),
				JSON.stringify({ version: 1, doneLooksLike: "x".repeat(2000) }),
			);
		const c = projectionClient();
		const first = await c.listCliProjection({
			view: "board",
			titleContains: "CLI",
			limit: 2,
		});
		expect(first.data).toHaveLength(2);
		expect(first.pagination).toMatchObject({ total: 3, hasMore: true });
		expect(first.data[0]).not.toHaveProperty("metadata");
		expect(first.data[0]).not.toHaveProperty("acceptanceContract");
		expect(first.data[0]).toHaveProperty("activeAttempt", null);
		const last = await c.listCliProjection({
			view: "resolve",
			titleContains: "CLI",
			limit: 2,
			offset: 2,
		});
		expect(last.pagination).toMatchObject({ total: 3, hasMore: false });
		expect(last.data).toHaveLength(1);
		expect(last.data[0]).not.toHaveProperty("activeAttempt");
		expect(await c.getCheckpointProjection({ id: first.data[0]!.id })).toEqual({
			id: first.data[0]!.id,
			orgId: ORG_ID,
			projectId: null,
			disposition: "proposed",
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
	it("projects exact ledger rows and continuation while leaving metadata/payload out", async () => {
		const id = "00000000-0000-4000-8000-000000000010";
		seed({ id });
		const at = "2026-10-07T00:00:00.000Z";
		for (let i = 1; i <= 2; i++) {
			const rowId = `00000000-0000-4000-8000-${String(i + 10).padStart(12, "0")}`;
			sqlite
				.prepare(
					"INSERT INTO work_attempts (id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,metadata) VALUES (?,?,?,'tedi','actor','running',?,?,?,'{}')",
				)
				.run(rowId, id, ORG_ID, i, at, at);
			sqlite
				.prepare(
					"INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES (?,?,?,'observed','user','owner',?,?)",
				)
				.run(
					rowId,
					ORG_ID,
					id,
					JSON.stringify({ large: "x".repeat(20000) }),
					at,
				);
			sqlite
				.prepare(
					"INSERT INTO work_evidence(id,work_item_id,org_id,claim_key,kind,uri,submitted_by_type,submitted_by_id,submitted_at,metadata) VALUES (?,?,?,'claim','citation','https://evidence.test/receipt','user','owner',?,'{}')",
				)
				.run(rowId, id, ORG_ID, at);
		}
		const c = projectionClient();
		const a = await c.listAttemptCliProjection({ id, limit: 1 });
		expect(a.data).toHaveLength(1);
		expect(a.data[0]).not.toHaveProperty("metadata");
		expect(a.nextCursor).not.toBeNull();
		expect(
			(
				await c.listAttemptCliProjection({
					id,
					limit: 1,
					cursor: a.nextCursor!,
				})
			).nextCursor,
		).toBeNull();
		const e = await c.listEvidenceCliProjection({ id, limit: 1 });
		expect(e.data[0]).not.toHaveProperty("reference");
		expect(e.nextCursor).not.toBeNull();
		expect(
			(
				await c.listEvidenceCliProjection({
					id,
					limit: 1,
					cursor: e.nextCursor!,
				})
			).nextCursor,
		).toBeNull();
		const events = await c.listEventCliProjection({ id, limit: 1 });
		expect(events.events[0]).not.toHaveProperty("payload");
		expect(events.nextSequence).not.toBeNull();
		expect(
			(
				await c.listEventCliProjection({
					id,
					limit: 1,
					afterSequence: events.nextSequence!,
				})
			).events,
		).toHaveLength(1);
	});
	it("validates CLI and API event projections for non-UUID event ids on Postgres", async () => {
		const pg = await createPGliteFacade();
		try {
			await pg.engine.exec(`
				CREATE TABLE work_items (
 review_policy TEXT NOT NULL DEFAULT 'check', handed_in_at TEXT, handed_in_attempt_id TEXT,
 review_due_at TEXT, review_work_item_id TEXT, review_of_work_item_id TEXT, review_round INTEGER NOT NULL DEFAULT 0,
					id TEXT PRIMARY KEY, org_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT,
					disposition TEXT NOT NULL DEFAULT 'proposed', work_kind TEXT NOT NULL DEFAULT 'other',
					risk_level TEXT NOT NULL DEFAULT 'medium', acceptance_contract JSONB,
					required_capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
					required_authorities JSONB NOT NULL DEFAULT '[]'::jsonb,
					resource_scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
					budget_limit_micros BIGINT, priority TEXT NOT NULL DEFAULT 'medium',
					priority_level TEXT NOT NULL DEFAULT 'normal',
					accountable_owner_type TEXT, accountable_owner_id TEXT,
					steward_type TEXT, steward_id TEXT, reviewer_type TEXT, reviewer_id TEXT,
					reviewer_lease_expires_at TEXT, objective_id TEXT, work_class TEXT,
					purpose_exception_expires_at TEXT, project_id TEXT, parent_work_item_id TEXT,
					executor_type TEXT, executor_id TEXT, dispatch_state TEXT, delegation_depth BIGINT,
					max_attempts BIGINT, root_work_item_id TEXT, root_goal TEXT,
					budget_share_micros BIGINT, source_session_key TEXT, source_intent_id TEXT,
					due_date TEXT, deadline TEXT, start_at TEXT, duration_days BIGINT,
					provenance JSONB DEFAULT '{}'::jsonb, metadata JSONB DEFAULT '{}'::jsonb,
					created_at TEXT NOT NULL, updated_at TEXT, accepted_at TEXT,
					completed_at TEXT, cancelled_at TEXT, landed_at TEXT,
					admission_spec_revision TEXT NOT NULL DEFAULT 'rev-1',
					version BIGINT NOT NULL DEFAULT 1
				);
				CREATE TABLE work_events (
					sequence BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
					id TEXT NOT NULL UNIQUE, org_id TEXT NOT NULL, work_item_id TEXT NOT NULL,
					project_id TEXT, objective_id TEXT, attempt_id TEXT,
					event_type TEXT NOT NULL, actor_type TEXT NOT NULL, actor_id TEXT NOT NULL,
					actor_session_id TEXT, payload JSONB NOT NULL DEFAULT '{}'::jsonb,
					occurred_at TEXT NOT NULL
				);
				CREATE TABLE git_commit_aliases (
					old_sha TEXT PRIMARY KEY,
					new_sha TEXT NOT NULL
				);
			`);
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

			const cliNext = await pgClient.listEventCliProjection({
				id: workItemId,
				afterSequence: cliPage.nextSequence!,
				limit: 2,
			});
			expect(cliNext.events.map((e) => e.id)).toEqual([outboundEventId]);
			expect(cliNext.nextSequence).toBeNull();

			const apiPage = await pgClient.listEvents({
				id: workItemId,
				limit: 10,
			});
			expect(apiPage.events.map((e) => e.id)).toEqual([
				uuidEventId,
				observationEventId,
				outboundEventId,
			]);
			expect(apiPage.events[1]?.payload).toEqual({
				schema: "tedix.work-observation.v1",
				kind: "verification",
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
			const activitySecond = await pgClient.listActivity({
				workItemId,
				cursor: activityFirst.nextCursor!,
				limit: 2,
			});
			expect(activitySecond.events.map((e) => e.id)).toEqual([uuidEventId]);
		} finally {
			await pg.close();
		}
	});
});

describe("Work activity forward polling", () => {
	it("passes the checkpoint and filters to the ledger and normalizes event disposition", async () => {
		const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const foreignId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		seed({ id, projectId: PROJECT_ID, disposition: "accepted" });
		seed({ id: foreignId, orgId: OTHER_ORG_ID, projectId: PROJECT_ID });
		const insert = sqlite.prepare(
			"INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at,project_id,objective_id) SELECT ?,?,?,'comment','external_agent','agent','{}',?, project_id, objective_id FROM work_items WHERE id = ?",
		);
		insert.run(
			"11111111-1111-4111-8111-111111111111",
			ORG_ID,
			id,
			"2026-10-19T01:00:00.000Z",
			id,
		);
		insert.run(
			"22222222-2222-4222-8222-222222222222",
			OTHER_ORG_ID,
			foreignId,
			"2026-10-19T01:00:00.000Z",
			foreignId,
		);
		insert.run(
			"33333333-3333-4333-8333-333333333333",
			ORG_ID,
			id,
			"2026-10-18T01:00:00.000Z",
			id,
		);
		const c = client();
		const first = await c.listActivity({
			afterSequence: 0,
			projectId: PROJECT_ID,
			limit: 1,
		});
		expect(first).toMatchObject({
			nextSequence: 1,
			truncated: true,
			nextCursor: null,
		});
		expect(first.events[0]).toMatchObject({
			workItemId: id,
			workItemDisposition: "accepted",
		});
		const next = await c.listActivity({
			afterSequence: first.nextSequence,
			projectId: PROJECT_ID,
			limit: 1,
		});
		expect(next).toMatchObject({ nextSequence: 3, truncated: false });
		expect(next.events.map((e) => e.id)).toEqual([
			"33333333-3333-4333-8333-333333333333",
		]);
		expect(
			await c.listActivity({
				afterSequence: next.nextSequence,
				projectId: PROJECT_ID,
			}),
		).toMatchObject({ events: [], nextSequence: 3 });
	});
});

it("does not assign an executor from retired metadata", async () => {
	const created = await client("owner").create({
		...fileable(),
		title: "Current assignment only",
		metadata: { executor: "codex" },
	});
	expect(created).toMatchObject({
		executorType: null,
		executorId: null,
		dispatchState: null,
	});
	expect(created.metadata).not.toHaveProperty("executor");
});

it("persists the full executor reference even when IDs collide", async () => {
	const created = await client("owner").create({
		...fileable(),
		title: "Human review with a colliding ID",
		executorReference: { type: "human", id: "codex" },
	});
	expect(created).toMatchObject({
		executorType: "human",
		executorId: "codex",
		dispatchState: "ready",
	});
	const updated = await client("owner").updateSpecification({
		id: created.id,
		expectedWorkItemVersion: created.version,
		executorReference: { type: "organization", id: "fictional-studio" },
		delegationDepth: 1,
		maxAttempts: 4,
		rootGoal: "Publish the fictional guide",
		budgetShareMicros: 250_000,
	});
	expect(updated).toMatchObject({
		executorType: "organization",
		executorId: "fictional-studio",
		dispatchState: "held",
		delegationDepth: 1,
		maxAttempts: 4,
		rootGoal: "Publish the fictional guide",
		budgetShareMicros: 250_000,
	});
});

it("accepts an executor set and forwards it to the paged SQL filter", async () => {
	for (const [index, executor] of [
		"human",
		"codex",
		"claude-code",
		"devin",
	].entries()) {
		const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, "0")}`;
		seed({ id, disposition: "accepted" });
		sqlite
			.prepare("UPDATE work_items SET executor_type=?,executor_id=? WHERE id=?")
			.run(executor === "human" ? "human" : "external_agent", executor, id);
	}
	const collidingHuman = "bbbbbbbb-bbbb-4bbb-8bbb-000000000000";
	seed({ id: collidingHuman, disposition: "accepted" });
	sqlite
		.prepare(
			"UPDATE work_items SET executor_type='human',executor_id='codex' WHERE id=?",
		)
		.run(collidingHuman);
	const page = await client("owner").list({
		executor: ["codex", "claude-code", "devin"],
		limit: 2,
	});
	expect(page.pagination).toMatchObject({ total: 3, hasMore: true });
	expect(page.data.map((row) => row.executorId)).toEqual([
		"devin",
		"claude-code",
	]);
});

it("reopens a recent epic for an owner, preserves proof, and enforces version and close-date bounds", async () => {
	sqlite.prepare("INSERT INTO organizations(id) VALUES (?)").run(ORG_ID);
	const caseId = "55555555-5555-4555-8555-555555555555";
	const closedAt = new Date(Date.now() - 86_400_000).toISOString();
	sqlite
		.prepare(
			"INSERT INTO work_cases(id,org_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at,closed_at,proof_ref) VALUES (?,?,'Orchard delivery','delivery','closed','user','owner-1',?,?,?,'Signed handover')",
		)
		.run(caseId, ORG_ID, closedAt, closedAt, closedAt);
	const input = { caseId, expectedVersion: 1, stage: "executing" as const };
	await expect(client("api").reopenCase(input)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	sqlite.exec("UPDATE organization_members SET role='member' WHERE id='m1'");
	await expect(client("owner").reopenCase(input)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	sqlite.exec("UPDATE organization_members SET role='owner' WHERE id='m1'");
	await expect(
		client("owner").reopenCase({ ...input, expectedVersion: 2 }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	const reopened = await client("owner").reopenCase(input);
	expect(reopened).toMatchObject({
		id: caseId,
		stage: "executing",
		closedAt: null,
		proofRef: "Signed handover",
		version: 2,
	});
	const expired = new Date(Date.now() - 31 * 86_400_000).toISOString();
	sqlite
		.prepare("UPDATE work_cases SET stage='closed', closed_at=? WHERE id=?")
		.run(expired, caseId);
	await expect(
		client("owner").reopenCase({ ...input, expectedVersion: 2 }),
	).rejects.toMatchObject({ code: "CONFLICT" });
});

it("moves an epic to a project in its organization without moving linked Work", async () => {
	sqlite.prepare("INSERT INTO organizations(id) VALUES (?)").run(ORG_ID);
	fileable();
	const caseId = "55555555-5555-4555-8555-555555555555";
	const targetId = "66666666-6666-4666-8666-666666666666";
	const foreignId = "77777777-7777-4777-8777-777777777777";
	const itemId = "88888888-8888-4888-8888-888888888888";
	const now = new Date().toISOString();
	sqlite
		.prepare(
			"INSERT INTO projects(id,org_id,key,name,created_at) VALUES (?,?,'DEST','Orchard',?)",
		)
		.run(targetId, ORG_ID, now);
	sqlite
		.prepare(
			"INSERT INTO projects(id,org_id,key,name,created_at) VALUES (?,?,'OTHER','Other',?)",
		)
		.run(foreignId, OTHER_ORG_ID, now);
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

it("reads Work in one bounded batch, preserves request order and keeps other organizations private", async () => {
	const first = "55555555-5555-4555-8555-555555555555";
	const second = "66666666-6666-4666-8666-666666666666";
	const foreign = "77777777-7777-4777-8777-777777777777";
	const missing = "88888888-8888-4888-8888-888888888888";
	seed({ id: first, title: "First" });
	seed({ id: second, title: "Second" });
	seed({ id: foreign, orgId: OTHER_ORG_ID, title: "Private" });
	const reader = context("api");
	reader.apiKey!.scopes = ["mcp:work.read"];
	const batch = createRouterClient(workItemsContractRouter, {
		context: reader,
	});
	const result = await batch.getMany({
		ids: [second, foreign, first, missing, second],
	});
	expect(result.items.map((item) => [item.id, item.title])).toEqual([
		[second, "Second"],
		[first, "First"],
	]);
	expect(result.missingIds).toEqual([foreign, missing]);
	reader.apiKey!.scopes = ["mcp:skills.read"];
	await expect(batch.getMany({ ids: [first] })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
});
