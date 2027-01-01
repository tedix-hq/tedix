import {
	createMigratedPostgres,
	createPostgresSessionStore,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import { workHasUnresolvedHumanInteraction } from "./human-wait";
import { routeWorkOwnershipRequest } from "./route-ownership-request";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { eq, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { configureLogStore, createLogPartitionClient } from "../../log-stores";
import { searchAuditEvents } from "../audit/search";
import type { DbQueryClient } from "../../query-client";
import { postgresClientView } from "../../core-store/client";
import { configureAuditDelivery } from "../audit-delivery-context";
import { drainAuditDeliveryOutbox } from "../audit-delivery/drain";
import type { OrganizationAuditEvent } from "../durable-sqlite/organization-log-rpc";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { settleRecoveredRepositoryCiObservations } from "../repository-observer-settlement";
import {
	snoozeWorkInteraction,
	delegateWorkInteraction,
} from "./interaction-transitions";
import { createWorkInteraction } from "./interaction-creation";
import { respondToWorkInteraction } from "./interaction-responses";
import {
	coverForRequest,
	listCoveredPeriods,
	setAwayPeriod,
} from "./away-cover";
import { getWorkRunBlockWait } from "./run-block-waits";
import { deriveWorkItemReadiness } from "./readiness";
import { acceptWorkItem } from "./work-item-accept";
import {
	createRepositoryCiAlert,
	refreshRepositoryCiAlerts,
} from "@tedix/db/queries/work-items/interaction-ci-alerts";
import { reconcileWorkInteractionConditions } from "@tedix/db/queries/work-items/interaction-conditions";
import {
	listWorkInteractionInboxEnrichment,
	listWorkInteractionInbox,
} from "@tedix/db/queries/work-items/interaction-inbox";
import {
	sweepObsoleteWorkInteractions,
	restoreExpiredWorkInteraction,
} from "@tedix/db/queries/work-items/interaction-expiry";
import { closeRequestsOfClosedWork } from "@tedix/db/queries/work-items/closed-work-requests";
import { auditEvents as logAuditEvents } from "../../schema/audit-events";
import { workItems } from "../../schema-pg/tables/work";

const NOW = "2026-08-21T12:00:00.000Z";
type Db = DbQueryClient;
type Engine = PostgresTestEngine;
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function expiryReceipts(db: DbClient, organizationId = "org") {
	const { data } = await searchAuditEvents(db, {
		organizationId,
		action: "interaction.expiry.run",
	});
	return data;
}

/** Toggle the deployed BEFORE guards on work_interactions; its store projection always runs. */
async function interactionGuards(
	engine: Engine,
	action: "ENABLE" | "DISABLE",
	event?: "insert" | "update",
) {
	const { rows } = await engine.query<{ name: string }>(
		`SELECT tgname AS name FROM pg_trigger WHERE tgrelid='work_interactions'::regclass
		AND NOT tgisinternal AND tgtype & 2 = 2 AND tgtype & $1 <> 0
		AND tgname <> 'work_interaction_00_store_projection'`,
		[event === "insert" ? 4 : event === "update" ? 16 : 20],
	);
	expect(rows.length).toBeGreaterThan(0);
	for (const { name } of rows)
		await engine.exec(
			`ALTER TABLE work_interactions ${action} TRIGGER "${name}"`,
		);
}

const armed = new WeakSet<Engine>();
/** Enable the deployed update guards once, after a test's setup writes. */
async function armInteractionGuards({ engine }: { engine: Engine }) {
	if (armed.has(engine)) return;
	await interactionGuards(engine, "ENABLE", "update");
	armed.add(engine);
}

const statusOf = async (engine: Engine, id: string) =>
	(
		await engine.query<{ status: string }>(
			"SELECT status FROM work_interactions WHERE id=$1",
			[id],
		)
	).rows[0]?.status;
/** Counts rows of `from`, e.g. "work_item_comments WHERE ...". */
const count = async (engine: Engine, from: string) =>
	(await engine.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${from}`))
		.rows[0]?.n;

async function addMembers(engine: Engine, ...userIds: string[]) {
	for (const id of userIds) {
		await engine.query("INSERT INTO users (id,email) VALUES ($1,$2)", [
			id,
			`${id}@example.test`,
		]);
		await engine.query(
			"INSERT INTO organization_members (id,organization_id,user_id,email,status) VALUES ($1,'org',$2,$3,'active')",
			[`member-${id}`, id, `${id}@example.test`],
		);
	}
}

async function inboxIds(
	db: Db,
	input: Partial<Parameters<typeof listWorkInteractionInbox>[1]>,
) {
	const page = await listWorkInteractionInbox(db, {
		orgId: "org",
		observedAt: NOW,
		...input,
	});
	return page.data.map((row) => row.request.id);
}

const reconcile = (
	db: Db,
	scope: Partial<Parameters<typeof reconcileWorkInteractionConditions>[1]> = {},
) =>
	reconcileWorkInteractionConditions(db, {
		orgId: "org",
		now: NOW,
		limit: 25,
		...scope,
	});

const FIXTURE_ASKS = [
	["mine", "Mine", "user", "author-a", "tedi", "cto", "11:04"],
	["other-target", "Other", "user", "author-a", "tedi", "cfo", "11:03"],
	["other-type", "Type", "user", "author-b", "user", "cto", "11:02"],
	["untargeted", "Legacy", "system", "tedix", null, null, "11:01"],
] as const;

async function fixture(observe?: (query: string, params: unknown[]) => void) {
	const { db, engine, url, close } = await createMigratedPostgres(observe);
	onTestFinished(close);
	// Seeds include legacy rows; tests arm the deployed guards after seeding.
	await interactionGuards(engine, "DISABLE");
	await engine.exec(
		`INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org');
		INSERT INTO work_items (id,org_id,title,admission_spec_revision,created_at) VALUES ('work','org','Work','test','${NOW}');`,
	);
	for (const [id, subject, ct, cid, tt, tid, at] of FIXTURE_ASKS)
		await engine.query(
			`INSERT INTO work_interactions
			(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
			VALUES ($1,'org','work','question',$2,'?',$3,$4,$5,$6,$7)`,
			[id, subject, ct, cid, tt, tid, `2026-08-21T${at}:00.000Z`],
		);
	return { db, engine, url };
}

async function inboxFixture(metadata: Record<string, object> = {}) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org');
		INSERT INTO work_items (id,org_id,title,admission_spec_revision,created_at)
		VALUES ('work','org','Work','test','${NOW}');
		INSERT INTO tedis (id,organization_id,name,slug)
		VALUES ('cto','org','CTO','cto'), ('cfo','org','CFO','cfo');
	`);
	for (const id of [
		"author-a",
		"author-b",
		"cto",
		"owner",
		"reader",
		"someone-else",
	]) {
		await engine.query("INSERT INTO users (id,email) VALUES ($1,$2)", [
			id,
			`${id}@example.test`,
		]);
		await engine.query(
			"INSERT INTO organization_members (id,organization_id,user_id,email,status) VALUES ($1,'org',$2,$3,'active')",
			[`member-${id}`, id, `${id}@example.test`],
		);
	}
	for (const [id, subject, ct, cid, tt, tid, at] of FIXTURE_ASKS) {
		await engine.query(
			`INSERT INTO work_interactions
				(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			VALUES ($1,'org','work','question',$2,'?',$3,$4,$5,$6,$7,$8)`,
			[
				id,
				subject,
				ct,
				cid,
				tt,
				tid,
				`2026-08-21T${at}:00.000Z`,
				metadata[id] ?? {},
			],
		);
	}
	return { db, engine };
}

describe("Work interaction inbox", () => {
	it("scopes an inbox to the exact target, an outbox to the exact creator, and keeps omitted actor filters audit-wide", async () => {
		const { db } = await inboxFixture();
		const inbox = await listWorkInteractionInbox(db, {
			orgId: "org",
			targetType: "tedi",
			targetId: "cto",
			observedAt: NOW,
		});
		expect(inbox.data.map((row) => row.request.id)).toEqual(["mine"]);
		expect(inbox.data[0]?.workItem).toMatchObject({ id: "work" });
		expect(
			await inboxIds(db, { creatorType: "user", creatorId: "author-a" }),
		).toEqual(["mine", "other-target"]);
		expect(await inboxIds(db, {})).toEqual(FIXTURE_ASKS.map(([id]) => id));
	});

	it("keeps historical Check and Fix deadline cards out of the owner's inbox page", async () => {
		const { engine, db } = await inboxFixture();
		const insertWork = (...params: unknown[]) =>
			engine.query(
				"INSERT INTO work_items (admission_spec_revision,id,org_id,title,review_of_work_item_id,metadata,created_at) VALUES ('test',$1,'org',$2,$3,$4,$5)",
				params,
			);
		await insertWork("check", "Check: Work", "work", {}, NOW);
		await insertWork("fix", "Fix: Work", null, { reviewStep: "fix" }, NOW);
		const insertAsk = (...params: unknown[]) =>
			engine.query(
				`
			INSERT INTO work_interactions
				(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			VALUES ($1,'org',$2,'question','Review','?','system','tedix','user','owner',$3,$4)`,
				params,
			);
		const deadline = { source: "deadline-decisions" };
		const earlier = "2026-08-21T11:00:00.000Z";
		await insertAsk("check-deadline", "check", NOW, deadline);
		await insertAsk("fix-deadline", "fix", NOW, deadline);
		await insertAsk("check-question", "check", earlier, {});
		await insertAsk("work-deadline", "work", earlier, deadline);

		const inbox = await listWorkInteractionInbox(db, {
			orgId: "org",
			targetType: "user",
			targetId: "owner",
			observedAt: NOW,
			limit: 2,
		});
		expect(inbox.data.map((row) => row.request.id)).toEqual([
			"work-deadline",
			"check-question",
		]);
		expect(inbox.hasMore).toBe(false);
	});

	it("includes Work-parented asks in their project without crossing recipients or organizations", async () => {
		const { engine, db } = await inboxFixture();
		await engine.exec(
			`INSERT INTO organizations (id,name,slug) VALUES ('foreign','Foreign','foreign');
			INSERT INTO organization_members (id,organization_id,user_id,email,status)
			VALUES ('foreign-reader','foreign','reader','reader@example.test','active');`,
		);
		const project = (...params: unknown[]) =>
			engine.query(
				"INSERT INTO projects (id,org_id,key,name,created_at) VALUES ($1,$2,$3,$4,$5)",
				params,
			);
		await project("project", "org", "ONE", "First", NOW);
		await project("other-project", "org", "TWO", "Second", NOW);
		await project("foreign-project", "foreign", "THREE", "Third", NOW);
		const work = (...params: unknown[]) =>
			engine.query(
				"INSERT INTO work_items (admission_spec_revision,id,org_id,project_id,title,created_at) VALUES ('test',$1,$2,$3,$4,$5)",
				params,
			);
		await work("project-work", "org", "project", "First Work", NOW);
		await work("other-work", "org", "other-project", "Second Work", NOW);
		await work("foreign-work", "foreign", "foreign-project", "Third Work", NOW);
		const interaction = (...params: unknown[]) =>
			engine.query(
				`INSERT INTO work_interactions
			(id,org_id,work_item_id,project_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
			VALUES ($1,$2,$3,$4,'question','Review','?','system','tedix','user',$5,$6)`,
				params,
			);
		for (const [id, org, workId, projectId, target] of [
			["work-parent", "org", "project-work", null, "reader"],
			["project-parent", "org", null, "project", "reader"],
			["other-project-ask", "org", "other-work", null, "reader"],
			["other-recipient", "org", "project-work", null, "someone-else"],
			["foreign-ask", "foreign", "foreign-work", null, "reader"],
		] as const)
			await interaction(id, org, workId, projectId, target, NOW);
		const ids = async (projectId: string) =>
			(
				await inboxIds(db, {
					projectId,
					targetType: "user",
					targetId: "reader",
				})
			).sort();
		expect(await ids("project")).toEqual(["project-parent", "work-parent"]);
		expect(await ids("other-project")).toEqual(["other-project-ask"]);
		expect(await ids("foreign-project")).toEqual([]);
	});

	it("partitions the inbox by triage urgency, treating untriaged rows as later", async () => {
		const { db } = await inboxFixture({
			mine: {
				schema: "tedix.decision-capture.v1",
				triage: {
					status: "ok",
					urgency: "now",
					urgentLabels: ["blocker_or_failure"],
				},
			},
			"other-target": { triage: { status: "ok", urgency: "later" } },
			"other-type": { triage: { status: "unavailable" } },
		});
		expect(await inboxIds(db, { urgency: "now" })).toEqual(["mine"]);
		const page = await listWorkInteractionInbox(db, {
			orgId: "org",
			urgency: "later",
			limit: 1,
			observedAt: NOW,
		});
		expect(page.data.map((row) => row.request.id)).toEqual(["other-target"]);
		expect(page.nextCursor).toBeTruthy();
		expect(
			await inboxIds(db, {
				urgency: "later",
				cursor: page.nextCursor ?? undefined,
			}),
		).toEqual(["other-type", "untargeted"]);
	});

	it("rejects creating or responding to an untargeted interaction", async () => {
		const { engine, db } = await inboxFixture();
		await expect(
			createWorkInteraction(db, {
				id: "new-untargeted",
				orgId: "org",
				workItemId: "work",
				kind: "question",
				subject: "Unsafe",
				prompt: "?",
				creator: { type: "system", id: "tedix" },
				targetType: null,
				targetId: null,
				now: NOW,
			} as never),
		).rejects.toThrow("Interaction requires an exact target type and id");
		expect(
			(
				await engine.query(
					"SELECT id FROM work_interactions WHERE id='new-untargeted'",
				)
			).rows,
		).toEqual([]);

		await expect(
			respondToWorkInteraction(db, {
				id: "response",
				orgId: "org",
				interactionId: "untargeted",
				expectedVersion: 1,
				responder: { type: "system", id: "tedix" },
				responseKind: "answer",
				body: "unsafe",
				resolvesRequest: false,
				now: NOW,
			} as never),
		).rejects.toThrow("Responder is not the request target");
	});
});

describe("cover while a person is away", () => {
	it("lets the named admin answer what they may, in their own name, until the period ends", async () => {
		const { db, engine } = await inboxFixture();
		await engine.query(
			"UPDATE organization_members SET role='admin', name='Ada' WHERE user_id='reader'",
		);
		await engine.query(
			"UPDATE organization_members SET name='Sam' WHERE user_id='owner'",
		);
		for (const [id, subject] of [
			["plain", "Which day suits the launch review?"],
			["reserved", "Approve the production data deletion"],
		])
			await engine.query(
				`INSERT INTO work_interactions
				(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
				VALUES ($1,'org','work','question',$2,$2,'tedi','cto','user','owner',$3)`,
				[id, subject, NOW],
			);
		const until = "2026-08-28T00:00:00.000Z";
		await setAwayPeriod(db, {
			orgId: "org",
			userId: "owner",
			period: {
				from: "2026-08-20T00:00:00.000Z",
				until,
				coverUserId: "reader",
			},
		});
		const [period] = await listCoveredPeriods(db, "org", "reader", NOW);
		expect(
			await inboxIds(db, {
				targetType: "user",
				targetId: "reader",
				covering: ["owner"],
			}),
		).toEqual(expect.arrayContaining(["plain", "reserved"]));
		const answer = (interactionId: string, now: string) =>
			respondToWorkInteraction(db, {
				id: `answer-${interactionId}`,
				orgId: "org",
				interactionId,
				expectedVersion: 1,
				responder: { type: "user", id: "reader" },
				responseKind: "answer",
				body: "Tuesday",
				resolvesRequest: true,
				// A caller cannot say whom the answer was for.
				metadata: { coveredFor: { userId: "someone-else", name: "Eve" } },
				now,
			});
		await expect(answer("reserved", NOW)).rejects.toThrow(
			"Responder is not the request target",
		);
		await expect(answer("plain", until)).rejects.toThrow(
			"Responder is not the request target",
		);
		expect(await listCoveredPeriods(db, "org", "reader", until)).toEqual([]);
		expect((await answer("plain", NOW)).metadata).toEqual({
			coveredFor: { userId: "owner", name: "Sam" },
		});
		await expect(
			coverForRequest(
				db,
				"org",
				{
					id: "x",
					kind: "question",
					subject: "Which day?",
					prompt: "Which day?",
					metadata: {},
					workItemId: null,
					creatorType: "user",
					creatorId: "reader",
					targetType: "user",
					targetId: "owner",
				},
				period!,
				"reader",
			),
		).resolves.toMatchObject({
			stays: "The covering teammate asked it.",
		});
	});
});

describe("question delegation", () => {
	async function postgresQuestion({
		kind = "question",
		targetType = "user",
		targetId = "human",
		creatorId = "author-a",
		expiresAt = null,
		leadId,
	}: {
		kind?: "question" | "coordination" | "input";
		targetType?: "user" | "tedi" | "external_agent";
		targetId?: string;
		creatorId?: string;
		expiresAt?: string | null;
		leadId?: string;
	} = {}) {
		const { db, engine, close } = await createMigratedPostgres();
		onTestFinished(close);
		await engine.exec(`
			INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org');
			INSERT INTO work_items (id,org_id,title,admission_spec_revision,created_at)
			VALUES ('work','org','Work','test','${NOW}');
			INSERT INTO tedis (id,organization_id,name,slug,status)
			VALUES ('worker','org','Worker','worker','active');
		`);
		for (const person of ["human", "author-a", "other"]) {
			await engine.query("INSERT INTO users (id,email) VALUES ($1,$2)", [
				person,
				`${person}@example.test`,
			]);
			await engine.query(
				"INSERT INTO organization_members (id,organization_id,user_id,email,status) VALUES ($1,'org',$2,$3,'active')",
				[`member-${person}`, person, `${person}@example.test`],
			);
		}
		if (leadId) {
			await engine.query(
				`INSERT INTO external_agent_principals
					(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
				VALUES ($1,'org','lead','Lead','active','api_key','key','user','human')`,
				[leadId],
			);
			await engine.query(
				"UPDATE organizations SET metadata=$1 WHERE id='org'",
				[
					{
						delegatedApprovals: {
							enabled: false,
							leadAgents: { human: leadId },
						},
					},
				],
			);
		}
		await engine.query(
			`INSERT INTO work_interactions
				(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,expires_at)
			VALUES ('mine','org','work',$1,'Mine','?','user',$2,$3,$4,'2026-08-19T00:00:00Z',$5)`,
			[kind, creatorId, targetType, targetId, expiresAt],
		);
		return { db, engine };
	}
	const input = {
		orgId: "org",
		interactionId: "mine",
		expectedVersion: 1,
		actor: { type: "user" as const, id: "human" },
		tediId: "worker",
		now: NOW,
	};
	it("reports a reply that loses its resolution race to a concurrent answer as a conflict", async () => {
		const { db, engine } = await postgresQuestion();
		const reply = {
			...input,
			responder: input.actor,
			responseKind: "answer" as const,
			resolvesRequest: true,
		};
		const runBatch = db.batch.bind(db);
		vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
			await respondToWorkInteraction(db, {
				...reply,
				id: "winner",
				body: "No",
			});
			return runBatch(statements);
		});
		await expect(
			respondToWorkInteraction(db, { ...reply, id: "reply", body: "Yes" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "CONFLICT: Interaction response lost its resolution race",
		});
		expect(
			(
				await engine.query(
					"SELECT id,body FROM work_interaction_responses WHERE org_id='org'",
				)
			).rows,
		).toEqual([{ id: "winner", body: "No" }]);
		expect(
			(
				await engine.query(
					"SELECT status,version::int FROM work_interactions WHERE id='mine'",
				)
			).rows,
		).toEqual([{ status: "resolved", version: 2 }]);
	});
	it("lists a question routed to the lead agent for its owner and refuses another member at the trigger", async () => {
		const LEAD = "2592da7a-0000-4000-8000-000000000001";
		const { db, engine } = await postgresQuestion({
			leadId: LEAD,
			targetType: "external_agent",
			targetId: LEAD,
		});
		await expect(
			engine.query(
				`INSERT INTO work_interaction_responses
				(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at)
			VALUES ('raw','org','mine',2,'f','user','other','x','answer',true,$1,$2)`,
				[{}, NOW],
			),
		).rejects.toMatchObject({
			code: "23514",
			message: "interaction response is stale or unauthorized",
		});
		expect(
			await inboxIds(db, {
				targetType: "user",
				targetId: "human",
				alsoTarget: { type: "external_agent", id: LEAD },
			}),
		).toEqual(["mine"]);
	});
	it("hands an ownerless proposal to an active human admin on the original open request", async () => {
		const { db, engine } = await postgresQuestion({
			kind: "coordination",
			targetType: "tedi",
			targetId: "worker",
		});
		await engine.exec(
			"UPDATE work_items SET steward_type='tedi',steward_id='worker' WHERE id='work'",
		);
		const request = {
			requestId: "mine",
			expectedRequestVersion: 1,
			orgId: "org",
			actor: { type: "tedi" as const, id: "worker" },
			now: NOW,
		};
		await expect(
			routeWorkOwnershipRequest(db, {
				...request,
				actor: { type: "tedi", id: "other" },
			}),
		).rejects.toThrow("Only the requester");
		await expect(routeWorkOwnershipRequest(db, request)).rejects.toThrow(
			"No eligible",
		);
		await engine.exec(
			"UPDATE organization_members SET role='admin' WHERE user_id='human'",
		);
		const routed = await routeWorkOwnershipRequest(db, request);
		expect(routed).toMatchObject({
			id: "mine",
			status: "open",
			targetType: "user",
			targetId: "human",
			version: 2,
			metadata: {
				ownershipRoute: {
					recipientRole: "admin",
					workLink: "/work/items/work",
				},
			},
		});
		expect(await routeWorkOwnershipRequest(db, request)).toEqual(routed);
		const inbox = await inboxIds(db, {
			targetType: "user",
			targetId: "human",
			states: ["open"],
		});
		expect(inbox.filter((id) => id === "mine")).toHaveLength(1);
		expect(
			(
				await engine.query(
					"SELECT disposition,accountable_owner_id FROM work_items WHERE id='work'",
				)
			).rows[0],
		).toMatchObject({ disposition: "proposed", accountable_owner_id: null });
	});
	it("releases the canonical human hold only after a resolving answer and ledgers no delivery", async () => {
		const { db, engine } = await postgresQuestion({ creatorId: "human" });
		await engine.query(
			"UPDATE work_items SET disposition='accepted', acceptance_contract=$1, metadata=$2 WHERE id='work'",
			[
				{ version: 1, doneLooksLike: "Record the answer" },
				{ executor: "codex" },
			],
		);
		const held = async () =>
			Boolean(
				(
					await db
						.select({ held: workHasUnresolvedHumanInteraction(db, NOW) })
						.from(workItems)
				)[0]?.held,
			);
		const answer = (id: string, version: number, resolves: boolean) =>
			respondToWorkInteraction(db, {
				id,
				orgId: "org",
				interactionId: "mine",
				expectedVersion: version,
				responder: input.actor,
				responseKind: "answer",
				body: resolves ? "Yes" : "I need more context",
				resolvesRequest: resolves,
				now: NOW,
			});
		expect(await held()).toBe(true);
		await answer("clarify", 1, false);
		expect(await held()).toBe(true);
		await answer("plain", 2, true);
		expect(
			(
				await engine.query(
					"SELECT count(*)::int AS n FROM work_interaction_deliveries WHERE response_id='plain'",
				)
			).rows[0]?.n,
		).toBe(0);
		expect(await held()).toBe(false);
		const work = (
			await engine.query(
				"SELECT version::int,metadata FROM work_items WHERE id='work'",
			)
		).rows[0];
		expect(work?.version).toBe(1);
		expect(work?.metadata).toMatchObject({
			executor: "codex",
			decisionContinuation: {
				kind: "answer",
				requestId: "mine",
				responseId: "plain",
				at: NOW,
				body: "Yes",
			},
		});
	});
	it("ends only the hold an accepted request for help caused and hands the answer to the next run", async () => {
		const { db, engine } = await postgresQuestion();
		const startAt = "2027-01-04T08:00:00.000Z";
		const detail = "Waiting for an executor with demo-web";
		const ask = async (id: string, kind = "capability") => {
			await engine.query(
				`INSERT INTO work_items (id,org_id,title,admission_spec_revision,created_at,disposition,start_at,metadata)
				VALUES ($1,'org','Work','test',$2,'accepted',$3,$4)`,
				[
					id,
					NOW,
					startAt,
					{
						runBlock: {
							kind,
							capability: "demo-web",
							version: 1,
							reroute: false,
							interactionId: `${id}-ask`,
							detail,
						},
					},
				],
			);
			await engine.query(
				`INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
				VALUES ($1,'org',$2,'handoff','Review a Work blocker',$3,'system','tedix','tedi','worker',$4,$5)`,
				[`${id}-ask`, id, detail, NOW, { source: "work-run-block" }],
			);
		};
		const answer = (
			id: string,
			responseKind: "handoff_accepted" | "handoff_declined",
			body: string,
		) =>
			respondToWorkInteraction(db, {
				id: `${id}-answer`,
				orgId: "org",
				interactionId: `${id}-ask`,
				expectedVersion: 1,
				responder: { type: "tedi", id: "worker" },
				responseKind,
				body,
				resolvesRequest: true,
				now: NOW,
			});
		const wait = (id: string) => getWorkRunBlockWait(db, "org", id, NOW);
		const row = async (id: string) =>
			(
				await engine.query<{ start_at: string; metadata: object }>(
					"SELECT start_at,metadata FROM work_items WHERE id=$1",
					[id],
				)
			).rows[0]!;
		const released = (id: string) => ({
			start_at: startAt,
			metadata: {
				runBlock: { kind: "answered", answeredKind: "capability" },
				decisionContinuation: {
					requestId: `${id}-ask`,
					responseId: `${id}-answer`,
					body: "Use the test account.",
				},
			},
		});

		await ask("accepted");
		await ask("untouched");
		await ask("finished", "done");
		expect(await wait("accepted")).toBe(detail);
		await answer("accepted", "handoff_accepted", "Use the test account.");
		await answer("finished", "handoff_accepted", "Confirmed.");
		expect(await wait("accepted")).toBeNull();
		expect(await wait("finished")).toBeNull();
		expect(await wait("untouched")).toBe(detail);
		expect(await row("accepted")).toMatchObject(released("accepted"));

		await ask("refused");
		await answer("refused", "handoff_declined", "No browser for this one.");
		expect(await wait("refused")).toContain("No browser for this one.");
		expect(
			await count(
				engine,
				"work_item_comments WHERE work_item_id='refused' AND body LIKE '%refused: No browser%stays on hold%'",
			),
		).toBe(1);

		// Work answered before the release existed: saved answer, hold still set.
		const before = await row("untouched");
		await answer("untouched", "handoff_accepted", "Use the test account.");
		await engine.query(
			"UPDATE work_items SET metadata=$1 WHERE id='untouched'",
			[before.metadata],
		);
		expect(await wait("untouched")).toBe(detail);
		const refused = await row("refused");
		await engine.exec(
			readFileSync(
				new URL(
					"../../../drizzle-pg/20261226045439_release_answered_run_blocks/migration.sql",
					import.meta.url,
				),
				"utf8",
			),
		);
		expect(await wait("untouched")).toBeNull();
		expect(await row("untouched")).toMatchObject(released("untouched"));
		expect(await row("refused")).toEqual(refused);
	});
	it("keeps the question identity and attributes the actual tedi reply", async () => {
		const { db } = await postgresQuestion();
		const delegated = await delegateWorkInteraction(db, input);
		expect(delegated).toMatchObject({
			id: "mine",
			targetType: "tedi",
			targetId: "worker",
			version: 2,
			metadata: { delegation: { fromId: "human", toTediId: "worker" } },
		});
		const reply = {
			id: "reply",
			orgId: "org",
			interactionId: "mine",
			expectedVersion: 2,
			responder: { type: "tedi" as const, id: "worker" },
			responseKind: "answer" as const,
			body: "A",
			resolvesRequest: true,
			now: NOW,
		};
		await expect(
			respondToWorkInteraction(db, {
				...reply,
				id: "wrong",
				responder: input.actor,
			}),
		).rejects.toThrow("Responder is not the request target");
		expect(await respondToWorkInteraction(db, reply)).toMatchObject({
			responderType: "tedi",
			responderId: "worker",
			interactionId: "mine",
		});
	});
	it.each([
		["stale", ""],
		[
			"expired",
			"UPDATE work_interactions SET expires_at='2026-08-20T00:00:00Z'",
		],
		["resolved", "UPDATE work_interactions SET status='resolved'"],
		["input", "UPDATE work_interactions SET kind='input'"],
		[
			"foreign-worker",
			"INSERT INTO organizations (id,name,slug) VALUES ('other','Other','other'); INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('foreign','other','Foreign','foreign','active')",
		],
		["wrong-target", "UPDATE work_interactions SET target_id='other'"],
		["machine", ""],
		["paused", "UPDATE tedis SET status='paused'"],
		["retired", "UPDATE tedis SET retired_at='2026-08-20T00:00:00Z'"],
	])("rejects %s without changing the target", async (condition, setup) => {
		const { engine, db } = await postgresQuestion();
		if (setup) {
			await interactionGuards(engine, "DISABLE");
			await engine.exec(setup);
			await interactionGuards(engine, "ENABLE");
		}
		await expect(
			delegateWorkInteraction(db, {
				...input,
				tediId: condition === "foreign-worker" ? "foreign" : input.tediId,
				expectedVersion: condition === "stale" ? 9 : 1,
				actor:
					condition === "machine"
						? { type: "tedi", id: "worker" }
						: input.actor,
			}),
		).rejects.toThrow();
		expect(
			(
				await engine.query(
					"SELECT target_type,target_id,version::int FROM work_interactions WHERE id='mine'",
				)
			).rows[0],
		).toMatchObject({ target_type: "user", version: 1 });
	});
});

describe("obsolete Work interactions", () => {
	/** Sweep under the deployed update guards, armed after the test's setup writes. */
	const sweep = async (f: Fixture, now = NOW) => {
		await armInteractionGuards(f);
		return sweepObsoleteWorkInteractions(f.db, {
			now,
			limit: 100,
			dryRun: false,
		});
	};
	const noteFor = async (engine: Engine, id: string) =>
		(
			await engine.query<{ author_type: string; cause: string }>(
				"SELECT author_type, metadata->>'cause' AS cause FROM work_item_comments WHERE metadata->>'requestId'=$1",
				[id],
			)
		).rows[0];
	const oldPerson = (f: Fixture, kind = "question") =>
		f.engine.query(
			"UPDATE work_interactions SET target_type='user', target_id='human',kind=$1,created_at='2026-08-01T00:00:00.000Z'",
			[kind],
		);
	/** Default-mode sweep: the first fire stages a dry run, the next enforces. */
	const tick = async (f: Fixture, minute = 0, limit = 100) => {
		await armInteractionGuards(f);
		return sweepObsoleteWorkInteractions(f.db, {
			now: new Date(Date.parse(NOW) + minute * 60000).toISOString(),
			limit,
		});
	};
	const openCto = (f: Fixture, states: ("open" | "expired")[]) =>
		inboxIds(f.db, { targetType: "tedi", targetId: "cto", states });

	it.each(["open", "resolved", "cancelled", "expired"])(
		"keeps a reminder only while its original ask is open: %s",
		async (status) => {
			const f = await fixture();
			await f.engine.query(
				"UPDATE work_interactions SET status=$1 WHERE id='mine'",
				[status],
			);
			await f.engine.query(
				`INSERT INTO work_interactions
			(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,metadata,created_at,expires_at)
			VALUES ('reminder','org','work','coordination','Needs you: Mine','Open original ask','system','tedix','tedi','cto',$1,$2,'2026-08-22T12:00:00.000Z')`,
				[{ laneNudge: { requestId: "mine" } }, NOW],
			);
			const open = status === "open";
			expect((await openCto(f, ["open"])).includes("reminder")).toBe(open);
			await sweep(f);
			expect(await statusOf(f.engine, "reminder")).toBe(
				open ? "open" : "expired",
			);
			expect((await openCto(f, ["expired"])).includes("reminder")).toBe(!open);
		},
	);

	it("expires a delegated Work handoff one request window after its last refresh", async () => {
		const f = await fixture();
		await f.engine.query(
			`UPDATE work_interactions SET kind='handoff', metadata=$1, created_at='2026-08-01T12:00:00.000Z' WHERE id='mine'`,
			[{ source: "work-run-block", refreshedAt: "2026-08-14T12:00:00.000Z" }],
		);
		await sweep(f, "2026-08-21T11:59:59.999Z");
		expect(await statusOf(f.engine, "mine")).toBe("open");
		await sweep(f);
		expect(await statusOf(f.engine, "mine")).toBe("expired");
		expect((await noteFor(f.engine, "mine"))?.cause).toBe("handoff_idle");
	});

	it("closes question, input and handoff requests on terminal Work at any age, recording the reason", async () => {
		for (const disposition of ["completed", "cancelled"]) {
			const f = await fixture();
			const { engine } = f;
			await engine.query(
				"UPDATE work_items SET disposition=$1 WHERE id='work'",
				[disposition],
			);
			await engine.exec(`UPDATE work_interactions SET kind='input' WHERE id='other-target';
				UPDATE work_interactions SET kind='handoff' WHERE id='other-type';
				UPDATE work_interactions SET kind='coordination', target_type='tedi', target_id='cto' WHERE id='untargeted';`);
			await sweep(f);
			for (const id of ["mine", "other-target", "other-type"]) {
				expect(await statusOf(engine, id)).toBe("expired");
				expect(await noteFor(engine, id)).toMatchObject({
					author_type: "system",
					cause: "work_closed",
				});
			}
			expect(await statusOf(engine, "untargeted")).toBe("open");
			expect(await count(engine, "work_interaction_responses")).toBe(0);
		}
	});
	it("keeps an old lane permission answerable while its task version is current", async () => {
		const f = await fixture();
		await f.engine
			.exec(`UPDATE work_items SET disposition='accepted', version=3, metadata='{"executor":"codex"}';
			UPDATE work_interactions SET created_at='2026-08-01T00:00:00.000Z',
			metadata='{"source":"lane-dispatch-blocker","laneBlocker":{"kind":"owner_delegation","executor":"codex","workVersion":3}}'
			WHERE id='other-type'`);
		expect((await sweep(f)).expired).toBe(0);
		expect(
			await inboxIds(f.db, {
				targetType: "user",
				targetId: "cto",
				states: ["open"],
			}),
		).toContain("other-type");
	});
	it("expires a status update to a person once its coordination window passes since creation or refresh", async () => {
		const f = await fixture();
		const { engine } = f;
		await engine.exec(
			"UPDATE work_interactions SET kind='coordination', target_type='user', target_id='sam'",
		);
		const at = (id: string, createdAt: string, metadata = {}) =>
			engine.query(
				"UPDATE work_interactions SET created_at=$1, metadata=$2 WHERE id=$3",
				[createdAt, metadata, id],
			);
		await at("mine", "2026-08-19T12:00:00.000Z"); // exactly 48 h old
		await at("other-target", "2026-08-19T12:00:00.001Z"); // just inside 48 h
		await at("other-type", "2026-08-19T00:00:00.000Z", {
			refreshedAt: "2026-08-21T06:00:00.000Z",
		});
		await engine.exec(
			"UPDATE work_interactions SET created_at='2026-08-01T00:00:00.000Z', target_type='tedi' WHERE id='untargeted'",
		);
		await sweep(f);
		expect(await statusOf(engine, "mine")).toBe("expired");
		expect((await noteFor(engine, "mine"))?.cause).toBe("coordination_stale");
		for (const id of ["other-target", "other-type", "untargeted"])
			expect(await statusOf(engine, id)).toBe("open");
	});
	it("reads the coordination window from the organization's newest active policy pack", async () => {
		const f = await fixture();
		await f.engine.exec(
			"UPDATE work_interactions SET kind='coordination', target_type='user', target_id='sam', created_at='2026-08-21T05:00:00.000Z'",
		);
		const pack = (id: string, slug: string, version: number, ttl: number) =>
			f.engine.query(
				"INSERT INTO policy_packs (id,organization_id,name,slug,scope,status,version,definition,published_at) VALUES ($1,'org','Org',$2,'organization','active',$3,$4,'2026-01-01T00:00:00.000Z')",
				[
					id,
					slug,
					version,
					{ governancePolicy: { coordinationTtlHours: ttl } },
				],
			);
		await pack("old", "org", 1, 100);
		expect((await sweep(f)).expired).toBe(0);
		await pack("new", "org-2", 2, 6);
		expect((await sweep(f, "2026-08-21T12:01:00.000Z")).expired).toBe(4);
	});
	it("expires due proposals", async () => {
		const f = await fixture();
		await f.engine.query(
			"UPDATE work_interactions SET kind='handoff',metadata=$1,expires_at=$2 WHERE id='mine'",
			[{ schema: "tedix.work-proposal.v1" }, NOW],
		);
		expect((await sweep(f)).expired).toBe(1);
		expect(await statusOf(f.engine, "mine")).toBe("expired");
		expect(await inboxIds(f.db, { states: ["open"] })).not.toContain("mine");
	});
	it("retires legacy unavailable captures but preserves classified requests", async () => {
		const f = await fixture();
		for (const [id, status] of [
			["mine", "unavailable"],
			["other-target", "ok"],
		])
			await f.engine.query(
				"UPDATE work_interactions SET metadata=$1 WHERE id=$2",
				[{ schema: "tedix.decision-capture.v1", triage: { status } }, id],
			);
		expect((await sweep(f)).expired).toBe(1);
		expect(await statusOf(f.engine, "mine")).toBe("expired");
		expect(await statusOf(f.engine, "other-target")).toBe("open");
		expect(await count(f.engine, "work_item_comments")).toBe(0);
	});
	it("stages expiry with exact durable IDs, then enforces once without scanning tenant history", async () => {
		const receipts: { query: string; params: unknown[] }[] = [];
		const f = await fixture((query, params) => {
			if (query.startsWith('insert into "audit_events"'))
				receipts.push({ query, params });
		});
		await oldPerson(f);
		const ids = FIXTURE_ASKS.map(([id]) => id).sort();
		expect(await tick(f)).toMatchObject({ expired: 0, dryRun: 1 });
		const staged = (await expiryReceipts(f.db))[0]?.metadata;
		expect(staged?.mode).toBe("dry_run");
		expect(staged?.expiredIds).toEqual([]);
		expect(
			Array.isArray(staged?.candidateIds) && [...staged.candidateIds].sort(),
		).toEqual(ids);

		expect(await tick(f, 1)).toMatchObject({ expired: 4, dryRun: 0 });
		const enforced = (await expiryReceipts(f.db))[0]?.metadata;
		expect(enforced?.mode).toBe("enforce");
		expect(
			Array.isArray(enforced?.expiredIds) && [...enforced.expiredIds].sort(),
		).toEqual(ids);
		expect(await tick(f, 1)).toMatchObject({ expired: 0, writes: 0 });
		expect(await expiryReceipts(f.db)).toHaveLength(2);
		expect(await expiryReceipts(f.db, "other")).toEqual([]);

		// Plans with sequential scans priced out: any remaining scan has no usable index.
		expect(receipts).toHaveLength(2);
		await f.engine.exec("SET enable_seqscan = off");
		type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };
		const nodes: PlanNode[] = [];
		const walk = (node: PlanNode) => {
			nodes.push(node);
			node.Plans?.forEach(walk);
		};
		for (const { query, params } of receipts) {
			const { rows } = await f.engine.query<{
				"QUERY PLAN": { Plan: PlanNode }[];
			}>(`EXPLAIN (FORMAT JSON) ${query}`, params);
			walk(rows[0]!["QUERY PLAN"][0]!.Plan);
		}
		const probes = nodes.filter((node) => node.Alias === "expired");
		expect(probes).toHaveLength(2);
		for (const probe of probes) {
			expect(probe["Node Type"]).toMatch(/^Index (?:Only )?Scan$/);
			expect(String(probe["Index Cond"])).toMatch(
				/^\(\(org_id = 'org'::text\) AND .*\(id = ANY \(/,
			);
		}
		expect(
			nodes.filter((node) => node["Relation Name"] === "work_interactions"),
		).toEqual(probes);
	});
	it.each([
		[{ protectedEffects: ["consent"] }, "Review"],
		[{ protectedEffects: "invalid" }, "Review"],
		[{ decisionDeck: { protectedEffects: ["contract"] } }, "Review"],
		[{ secureAction: true }, "Review"],
		[{ approvalOperation: "write.Send" }, "Review"],
		[{ riskLevel: "critical" }, "Review"],
		[{ schema: "tedix.outbound.v1" }, "Review"],
		[{}, "Sign in with OAuth"],
		[{}, "Rotate credentials"],
		[{}, "Pay the supplier"],
		[{}, "Review tax expenses"],
	])(
		"never expires protected requests, including explicit elapsed expiry: %j %s",
		async (metadata, subject) => {
			const f = await fixture();
			await oldPerson(f, "handoff");
			await f.engine.query(
				"UPDATE work_interactions SET metadata=$1, subject=$2, expires_at=$3",
				[metadata, subject, NOW],
			);
			await sweep(f);
			expect(
				await count(f.engine, "work_interactions WHERE status='open'"),
			).toBe(4);
		},
	);
	it.each([
		["2026-08-20T00:00:00.000Z", {}],
		["2026-08-22T00:00:00.000Z", {}],
		[null, { scheduledFor: "2026-08-22T00:00:00.000Z" }],
		[null, { showAfter: "2026-08-21T13:00:00.000Z" }],
		[null, { deadline: "2026-08-22" }],
		[null, { followThrough: { snoozedUntil: "2026-08-22T00:00:00.000Z" } }],
	])(
		"preserves due-dated and future scheduled requests: due_at %s %j",
		async (dueAt, metadata) => {
			const f = await fixture();
			await oldPerson(f);
			await f.engine.query(
				"UPDATE work_interactions SET due_at=$1,metadata=$2,expires_at=$3",
				[dueAt, metadata, NOW],
			);
			expect((await sweep(f)).expired).toBe(0);
			expect(
				await count(f.engine, "work_interactions WHERE status='open'"),
			).toBe(4);
		},
	);
	it("expires unanswered asks at seven days by default and honors per-org request settings", async () => {
		const f = await fixture();
		await oldPerson(f);
		await f.engine.exec(
			`UPDATE work_interactions SET created_at='2026-08-14T12:00:00.001Z';
			UPDATE work_interactions SET created_at='2026-08-14T12:00:00.000Z' WHERE id='mine';
			UPDATE work_interactions SET status='resolved', created_at='2026-08-01T00:00:00.000Z' WHERE id='other-type';`,
		);
		await sweep(f);
		expect(await statusOf(f.engine, "mine")).toBe("expired");
		expect(await statusOf(f.engine, "other-target")).toBe("open");
		await f.engine.query(
			"INSERT INTO policy_packs (id,organization_id,name,slug,scope,status,version,definition,published_at) VALUES ('p','org','Org','org','organization','active',1,$1,'2026-01-01T00:00:00.000Z')",
			[{ governancePolicy: { requestTtlHours: 6 } }],
		);
		await sweep(f, "2026-08-21T12:01:00.000Z");
		expect(await statusOf(f.engine, "other-target")).toBe("expired");
		expect(await statusOf(f.engine, "other-type")).toBe("resolved");
	});
	it("closes a request that only had non-final replies once its Work closes, and says so", async () => {
		const f = await fixture();
		await oldPerson(f);
		await addMembers(f.engine, "human");
		await f.engine.exec(
			"UPDATE work_items SET disposition='completed'; INSERT INTO work_interaction_responses(id,org_id,interaction_id,responder_type,responder_id,response_kind,body,resolves_request,resolved_request_version,resolution_fence,responded_at) VALUES ('r','org','mine','user','human','answer','Already answered',false,2,'reply','2026-08-02T00:00:00.000Z')",
		);
		expect((await sweep(f)).expired).toBe(4);
		expect(
			await count(
				f.engine,
				"work_item_comments WHERE metadata->>'requestId'='mine' AND body LIKE '%had replies but no final answer.'",
			),
		).toBe(1);
	});
	it("schedules Work that closes and expires only what was asked for that Work", async () => {
		const f = await fixture();
		const { engine, db } = f;
		const ask = (id: string, columns: Record<string, unknown>) => {
			const row = {
				id,
				org_id: "org",
				work_item_id: "work",
				kind: "question",
				subject: "Answer needed for Work",
				prompt: "?",
				creator_type: "system",
				creator_id: "tedix",
				target_type: "external_agent",
				target_id: "lead",
				created_at: NOW,
				metadata: { source: "work-run-block" },
				...columns,
			};
			const names = Object.keys(row);
			return engine.query(
				`INSERT INTO work_interactions (${names.join(",")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(",")})`,
				Object.values(row),
			);
		};
		const gate = (answerer: string) => ({
			source: "work-run-block",
			triage: { gate: "work-question-gate.v1", answerer },
		});
		await ask("prerequisite", {
			subject: "Verify a prerequisite for an independent Check",
			prompt:
				"The independent Check could not judge: rotate credentials, then sign in. Reply with evidence.",
		});
		await ask("delegate", {
			prompt:
				"Which build has the fix? If only the accountable person can settle this (approval, sign-in or consent, money), say so.",
			metadata: gate("delegate"),
		});
		await ask("lead-dated", {
			creator_type: "user",
			creator_id: "human",
			due_at: "2026-08-22T00:00:00.000Z",
			metadata: { leadQuestionOwner: "human" },
		});
		await ask("money", {
			prompt: "Should we pay the supplier invoice?",
			target_type: "user",
			target_id: "human",
			metadata: gate("owner"),
		});
		await ask("credentials", {
			creator_type: "user",
			creator_id: "human",
			subject: "Rotate credentials",
			target_type: "user",
			target_id: "human",
			metadata: {},
		});
		await ask("update", { kind: "coordination", metadata: {} });
		await armInteractionGuards(f);
		const due = async () =>
			(
				await engine.query<{ orgId: string; objectId: string }>(
					`SELECT org_id AS "orgId", object_id AS "objectId" FROM work_due WHERE kind='closed-work-requests'`,
				)
			).rows;
		expect(await due()).toEqual([]);
		await engine.exec(
			"UPDATE work_items SET disposition='cancelled' WHERE id='work'",
		);
		expect(await due()).toEqual([{ orgId: "org", objectId: "work" }]);
		await closeRequestsOfClosedWork(db, await due(), NOW);
		for (const id of ["prerequisite", "delegate", "lead-dated"]) {
			expect(await statusOf(engine, id)).toBe("expired");
			expect(await noteFor(engine, id)).toMatchObject({ cause: "work_closed" });
			expect(
				await count(
					engine,
					`work_item_comments WHERE metadata->>'requestId'='${id}' AND body LIKE '%Nobody answered it.'`,
				),
			).toBe(1);
		}
		// The slower sweep keeps the same requests open.
		await sweep(f);
		for (const id of ["money", "credentials", "update"])
			expect(await statusOf(engine, id)).toBe("open");
	});
	it("counts every write against one global budget and rotates past more than fifty organizations", async () => {
		const f = await fixture();
		await oldPerson(f);
		await f.engine.exec(`
			INSERT INTO organizations(id,name,slug)
			SELECT id,id,id FROM (SELECT 'tenant-' || lpad(i::text,2,'0') AS id FROM generate_series(0,54) i) t;
			INSERT INTO work_items(admission_spec_revision,id,org_id,title,created_at)
			SELECT 'test',id,id,id,'${NOW}' FROM organizations WHERE id LIKE 'tenant-%';
			INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
			SELECT id,id,id,'question','Review','?','system','tedix','user','human','2026-08-01T00:00:00.000Z' FROM organizations WHERE id LIKE 'tenant-%';`);
		for (let i = 0; i < 120; i++)
			expect((await tick(f, i, 7)).writes).toBeLessThanOrEqual(7);
		expect(await statusOf(f.engine, "tenant-54")).toBe("expired");
		const expired = (
			await f.engine.query<{ metadata: { expiredIds: string[] } }>(
				"SELECT metadata FROM audit_events WHERE action='interaction.expiry.run'",
			)
		).rows.flatMap((row) => row.metadata.expiredIds);
		expect(new Set(expired).size).toBe(59);
		expect(expired).toHaveLength(59);
		expect(
			await count(f.engine, "work_interactions WHERE status='expired'"),
		).toBe(59);
	});
	it("advances past a full protected page so eligible requests do not starve", async () => {
		const f = await fixture();
		await oldPerson(f);
		const money = { protectedEffects: ["money"] };
		await f.engine.query("UPDATE work_interactions SET metadata=$1", [money]);
		await f.engine.query(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			SELECT 'z-' || lpad(i::text,3,'0'),'org','work','question','Review','?','system','tedix','user','human','2026-08-01T00:00:00.000Z',
				CASE WHEN i = 104 THEN '{}'::jsonb ELSE $1::jsonb END
			FROM generate_series(0,104) i`,
			[money],
		);
		for (let i = 0; i < 4; i++) await tick(f, i);
		expect(await statusOf(f.engine, "z-104")).toBe("expired");
		expect(
			await count(f.engine, "work_interactions WHERE status='expired'"),
		).toBe(1);
	});
	it.each([
		[
			"answer",
			"INSERT INTO work_interaction_responses(id,org_id,interaction_id,responder_type,responder_id,response_kind,body,resolves_request,resolved_request_version,resolution_fence,responded_at) VALUES ('r','org','mine','user','human','answer','Answered',false,2,'reply','2026-08-02T00:00:00.000Z')",
		],
		[
			"snooze",
			`UPDATE work_interactions SET metadata='{"followThrough":{"snoozedUntil":"2026-08-22T00:00:00.000Z"}}' WHERE id='mine'`,
		],
		[
			"version",
			"UPDATE work_interactions SET status='cancelled',version=version+1,resolution_fence='cancel',cancelled_at='2026-08-21T11:00:00.000Z' WHERE id='mine'",
		],
	])(
		"rechecks a racing %s at mutation time and receipts only actual changes",
		async (_race, raceSql) => {
			let race: (() => void) | undefined;
			let raced: Promise<void> | undefined;
			const f = await fixture((query) => {
				if (raced || !race || !query.startsWith('update "work_interactions"'))
					return;
				race();
			});
			await oldPerson(f);
			await addMembers(f.engine, "human");
			await f.engine.exec(
				"UPDATE work_interactions SET creator_type='external_agent'",
			);
			// Queued on the same session, so it commits before the sweep's batch.
			race = () => {
				raced = f.engine.exec(raceSql);
			};
			expect((await sweep(f)).expired).toBe(3);
			await raced;
			const receipt = (await expiryReceipts(f.db))[0]!;
			expect(receipt.metadata?.expiredIds).not.toContain("mine");
			expect(await statusOf(f.engine, "mine")).not.toBe("expired");
		},
	);
	it("fences concurrent fires so their combined writes stay within one budget", async () => {
		const f = await fixture();
		await oldPerson(f);
		await armInteractionGuards(f);
		const other = await createPostgresSessionStore(f.url);
		onTestFinished(other.close);
		const results = await Promise.all(
			[f.db, other.db].map((db) =>
				sweepObsoleteWorkInteractions(db, {
					now: NOW,
					limit: 7,
					dryRun: false,
				}),
			),
		);
		expect(results.reduce((sum, r) => sum + r.writes, 0)).toBeLessThanOrEqual(
			7,
		);
		expect(results.reduce((sum, r) => sum + r.expired, 0)).toBe(2);
		expect(await expiryReceipts(f.db)).toHaveLength(1);
		expect(
			await count(f.engine, "work_interactions WHERE status='expired'"),
		).toBe(2);
	});

	it("rolls back expiration and cursors if durable receipt insertion fails", async () => {
		const f = await fixture();
		await oldPerson(f);
		await tick(f);
		const checkpoints = async () =>
			(
				await f.engine.query(
					"SELECT schedule_id,through,cursor FROM platform_cron_checkpoints ORDER BY schedule_id",
				)
			).rows;
		const staged = await checkpoints();
		await f.engine
			.exec(`CREATE FUNCTION fail_receipt_fn() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'receipt failed'; END $$;
			CREATE TRIGGER fail_receipt BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fail_receipt_fn();`);
		await expect(tick(f, 1)).rejects.toThrow();
		expect(await statusOf(f.engine, "mine")).toBe("open");
		expect(await count(f.engine, "work_item_comments")).toBe(0);
		expect(await checkpoints()).toEqual(staged);
		await f.engine.exec("DROP TRIGGER fail_receipt ON audit_events");
		expect((await tick(f, 1)).expired).toBe(4);
	});
	it("restores only a recent receipted expiry on active Work for its recipient, once, retaining terminal history (receipts delivered to D1 LOGS_DB)", async () => {
		const f = await fixture();
		await oldPerson(f);
		await addMembers(f.engine, "human", "other");
		const logs = new DatabaseSync(":memory:");
		onTestFinished(() => logs.close());
		logs.exec(schemaDdl(logAuditEvents));
		const prepareLogs = vi.fn();
		const bindings = {
			LOGS_DB: createD1Facade(logs, {
				onPrepare: prepareLogs,
			}),
			WORKSPACE_RUNTIME: {
				async organizationAuditAppend(
					_org: string,
					events: OrganizationAuditEvent[],
				) {
					return { status: "live" as const, value: events };
				},
			},
		};
		// As withCoreStore binds a Postgres core: audit queues on the core outbox.
		configureLogStore(f.db, bindings, [], postgresClientView(f.db));
		configureAuditDelivery(f.db, bindings);
		expect((await tick(f)).expired).toBe(0);
		expect((await tick(f, 1)).expired).toBe(4);
		expect(prepareLogs).not.toHaveBeenCalled();
		expect(await drainAuditDeliveryOutbox(f.db, bindings)).toBe(2);
		expect(
			await count(
				f.engine,
				"audit_events WHERE action='interaction.expiry.run'",
			),
		).toBe(0);
		expect(await count(f.engine, "audit_delivery_outbox")).toBe(0);
		const receipt = (
			await expiryReceipts(
				createLogPartitionClient(createD1Facade(logs)) as DbClient,
			)
		)[0]!;
		const input = {
			orgId: "org",
			interactionId: "mine",
			receiptId: receipt.id,
			expectedVersion: 2,
			actor: { type: "user" as const, id: "human" },
			now: "2026-08-21T12:02:00.000Z",
		};
		for (const change of [
			{ actor: { type: "user" as const, id: "other" } },
			{ expectedVersion: 3 },
			{ receiptId: "missing" },
			{ now: "2026-08-29T00:00:00.000Z" },
			{ orgId: "foreign" },
		])
			await expect(
				restoreExpiredWorkInteraction(f.db, { ...input, ...change }),
			).rejects.toThrow();
		const { disposition } = (
			await f.engine.query<{ disposition: string | null }>(
				"SELECT disposition FROM work_items WHERE id='work'",
			)
		).rows[0]!;
		await f.engine.exec("UPDATE work_items SET disposition='completed'");
		await expect(restoreExpiredWorkInteraction(f.db, input)).rejects.toThrow(
			"active Work",
		);
		await f.engine.query(
			"UPDATE work_items SET disposition=$1 WHERE id='work'",
			[disposition],
		);
		const restored = await restoreExpiredWorkInteraction(f.db, input);
		expect(await statusOf(f.engine, restored!.id)).toBe("open");
		expect(await statusOf(f.engine, "mine")).toBe("expired");
		expect(await restoreExpiredWorkInteraction(f.db, input)).toBeNull();
		expect(await count(f.engine, "work_interactions WHERE status='open'")).toBe(
			1,
		);
	});
	it("restores a coordination update through the create surface under deployed guards", async () => {
		const f = await fixture();
		await oldPerson(f, "coordination");
		await addMembers(f.engine, "human");
		await f.engine.exec(`UPDATE work_interactions
				SET metadata='{"notification":{"refreshedAt":"2026-08-01T00:00:00.000Z"}}'`);
		await tick(f);
		await tick(f, 1);
		const receipt = (await expiryReceipts(f.db))[0]!;
		await interactionGuards(f.engine, "ENABLE", "insert");
		const restored = await createWorkInteraction(f.db, {
			id: crypto.randomUUID(),
			orgId: "org",
			workItemId: "work",
			kind: "question",
			subject: "Restore",
			prompt: "Restore the original content",
			creator: { type: "user", id: "human" },
			targetType: "user",
			targetId: "human",
			now: "2026-08-21T12:02:00.000Z",
			metadata: {
				restoreExpiry: {
					interactionId: "mine",
					receiptId: receipt.id,
					expectedVersion: 2,
				},
			},
		});
		expect(restored).toMatchObject({
			subject: "Mine",
			kind: "coordination",
			creatorId: "human",
			metadata: { restoredFrom: { id: "mine", receiptId: receipt.id } },
		});
		await tick(f, 3);
		expect(await statusOf(f.engine, restored.id)).toBe("open");
	});
});

it("reads old typed approvals before LIMIT while preserving the recipient fence", async () => {
	const { db, engine } = await fixture();
	const insert = (id: string, target: string, at: string, metadata: object) =>
		engine.query(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES ($1,'org','work','question','Review','?','system','tedix','tedi',$2,$3,$4)`,
			[id, target, at, metadata],
		);
	await engine.query(
		`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
		SELECT 'new-' || i,'org','work','question','Review','?','system','tedix','tedi','cto',$1,'{}' FROM generate_series(0,59) i`,
		[NOW],
	);
	const approval = (approvalTarget?: string) => ({
		approvalOperation: "write.Send",
		approvalTarget,
	});
	await insert("approval", "cto", "2026-08-20T10:00:00.000Z", approval("x"));
	await insert("wrong-recipient", "cfo", NOW, approval("other"));
	await insert("incomplete", "cto", NOW, approval());
	const input = {
		targetType: "tedi" as const,
		targetId: "cto",
		states: ["open" as const],
		limit: 1,
	};
	expect((await inboxIds(db, input))[0]).not.toBe("approval");
	const page = await listWorkInteractionInbox(db, {
		...input,
		orgId: "org",
		observedAt: NOW,
		decisionKind: "approval",
	});
	expect(page.data.map((row) => row.request.id)).toEqual(["approval"]);
	expect(page.hasMore).toBe(false);
});

it.each([
	{ blocker: "none", role: "owner" },
	{ blocker: "question", role: "admin" },
	{ blocker: "approval", role: "owner" },
])(
	"records the CI decision on acceptance with blocker=$blocker",
	async ({ blocker, role }) => {
		const { engine, db, close } = await createMigratedPostgres();
		onTestFinished(close);
		await engine.exec(
			"INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org')",
		);
		await addMembers(engine, "approver", "recipient");
		await engine.query(
			"UPDATE organization_members SET role=$1 WHERE user_id='approver'",
			[role],
		);
		await engine.exec(`
		INSERT INTO projects (id,org_id,key,name,created_at) VALUES ('project','org','ci','Project','${NOW}');
		INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('watcher','org','Watcher','watcher','active');
		INSERT INTO work_items (id,org_id,title,admission_spec_revision,created_at)
		VALUES ('work','org','Red CI','test','${NOW}');
	`);
		const event = {
			kind: "ci_red",
			repository: "example/repo",
			branch: "main",
			surface: "hourly",
			sha: "a".repeat(40),
		};
		await db
			.update(workItems)
			.set({
				projectId: "project",
				accountableOwnerType: "user",
				accountableOwnerId: "approver",
				workKind: "coding",
				requiredAuthorities: blocker === "approval" ? ["deploy"] : [],
				admissionSpecRevision: "ci-proposal",
				version: sql`${workItems.version}+1`,
				metadata: { repositoryObserver: 1, event },
			})
			.where(eq(workItems.id, "work"));
		await createRepositoryCiAlert(db, {
			...event,
			id: "ci-alert",
			orgId: "org",
			projectId: "project",
			workItemId: "work",
			ownerTediId: "watcher",
			escalationUserId: "recipient",
			subject: "Red CI",
			prompt: "Decide what to do about the failing checks.",
			now: NOW,
		});
		expect(await statusOf(engine, "ci-alert")).toBe("open");
		if (blocker === "question") {
			await createWorkInteraction(db, {
				id: "other-question",
				orgId: "org",
				workItemId: "work",
				kind: "question",
				subject: "Release owner",
				prompt: "Who owns the release?",
				creator: { type: "user", id: "approver" },
				targetType: "user",
				targetId: "recipient",
				now: NOW,
			});
		}
		const doneLooksLike =
			"Fix the failing check and verify the hourly workflow.";
		await acceptWorkItem(db, {
			orgId: "org",
			workItemId: "work",
			actor: { type: "user", id: "approver" },
			acceptanceContract: { version: 1, doneLooksLike },
			acceptedAt: NOW,
		});
		expect(await statusOf(engine, "ci-alert")).toBe("cancelled");
		const decision = await engine.query<{ body: string; metadata: object }>(
			"SELECT body, metadata FROM work_item_comments WHERE metadata->>'requestId'='ci-alert'",
		);
		expect(decision.rows).toEqual([
			{
				body: expect.stringContaining(doneLooksLike),
				metadata: {
					source: "ci-diagnosis-acceptance",
					requestId: "ci-alert",
					acceptedBy: "approver",
				},
			},
		]);
		const readiness = await deriveWorkItemReadiness(db, {
			orgId: "org",
			workItemId: "work",
			derivedAt: NOW,
			budgetAdmissible: true,
			resourcesAvailable: true,
		});
		if (blocker === "question") {
			expect(await statusOf(engine, "other-question")).toBe("open");
			expect(readiness.ready).toBe(false);
			expect(readiness.reassignmentWait).toContain("other-question");
		} else {
			expect(readiness.reassignmentWait).toBeUndefined();
			expect(readiness.state).toBe(
				blocker === "approval" ? "approval_blocked" : "ready",
			);
		}
	},
);

it("refreshes CI alerts in their workflow scope and closes them on recovery", async () => {
	const f = await fixture();
	const { engine, db } = f;
	const event = {
		kind: "ci_red",
		repository: "example/repo",
		branch: "main",
		surface: "full-suite-hourly",
		sha: "a".repeat(40),
		occurredAt: "2026-08-21T11:00:00.000Z",
	};
	const reason = "Failing checks need a decision after diagnosis";
	await engine.exec(
		`INSERT INTO projects (id,org_id,key,name,created_at) VALUES ('project','org','ci','Project','${NOW}')`,
	);
	await engine.query(
		"UPDATE work_items SET project_id='project',admission_spec_revision='test-project',version=version+1, metadata=$1 WHERE id='work'",
		[{ repositoryObserver: 1, event }],
	);
	await engine.exec(`INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES ('alert','org','work','coordination','Red CI','Failed','tedi','owner','user','human','${NOW}','{"reason":"${reason}","notification":{"state":"deferred","reason":"quiet_batch","deliverAt":"2026-08-21T17:00:00.000Z"}}');
		INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
		SELECT 'real-question',org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,'{"reason":"Please check the diagnosis","refreshedAt":"2026-08-22T12:00:00.000Z"}' FROM work_interactions WHERE id='alert';`);
	// Production's update guards: an edit they reject fails here too.
	await armInteractionGuards(f);
	const input = {
		...event,
		orgId: "org",
		projectId: "project",
		ownerTediId: "owner",
		escalationUserId: "human",
		sha: "b".repeat(40),
		occurredAt: NOW,
		green: false,
		now: NOW,
	};
	for (const other of [
		{ orgId: "other" },
		{ projectId: "other" },
		{ repository: "other/repo" },
		{ branch: "other" },
		{ surface: "other" },
		{ escalationUserId: "other" },
		{ ownerTediId: "other" },
	]) {
		expect(await refreshRepositoryCiAlerts(db, { ...input, ...other })).toEqual(
			[],
		);
	}
	// A new commit and a rerun of that commit both extend the alert's life.
	const firstRed = "2026-08-21T15:00:00.000Z";
	const rerun = "2026-08-21T16:00:00.000Z";
	for (const now of [firstRed, rerun]) {
		expect(
			await refreshRepositoryCiAlerts(db, {
				...input,
				occurredAt: now,
				now,
			}),
		).toMatchObject([
			{
				id: "alert",
				status: "open",
				version: 1,
				subject: "Red CI",
				metadata: {
					reason,
					notification: { state: "deferred", refreshedAt: now },
				},
			},
		]);
	}
	// Past the 48-hour window for both creation and the first red, but not the rerun.
	await sweepObsoleteWorkInteractions(db, {
		now: "2026-08-23T15:30:00.000Z",
		limit: 100,
		dryRun: false,
	});
	expect(await statusOf(engine, "alert")).toBe("open");
	const [recovered] = await refreshRepositoryCiAlerts(db, {
		...input,
		green: true,
	});
	expect(recovered).toMatchObject({
		id: "alert",
		status: "cancelled",
		cancelledAt: NOW,
		version: 2,
	});
	expect(await refreshRepositoryCiAlerts(db, input)).toEqual([]);
	expect(await statusOf(engine, "real-question")).toBe("open");
});

it("guards concurrent first CI alerts and ignores late still-red reports even on Work with an active attempt", async () => {
	const f = await fixture();
	const { engine, db } = f;
	await addMembers(engine, "human");
	await engine.exec(
		"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('owner','org','Worker','worker','active'); INSERT INTO projects (id,org_id,key,name,created_at) VALUES ('project','org','ci','Project','2026-08-21T12:00:00.000Z');",
	);
	const p = {
		orgId: "org",
		projectId: "project",
		repository: "example/repo",
		branch: "main",
		surface: "hourly",
		sha: "a".repeat(40),
		occurredAt: NOW,
		now: NOW,
		ownerTediId: "owner",
		escalationUserId: "human",
		subject: "Red CI",
		prompt: "Tests failed",
	};
	const observed = (sha: string) => ({
		repositoryObserver: 1,
		event: { ...p, sha, kind: "ci_red" },
	});
	await engine.query(
		"UPDATE work_items SET project_id='project',admission_spec_revision='test-project',version=version+1,metadata=$1 WHERE id='work'",
		[observed(p.sha)],
	);
	await engine.query(
		"INSERT INTO work_items (admission_spec_revision,id,org_id,project_id,title,created_at,metadata) VALUES ('test','work-2','org','project','Red CI',$1,$2)",
		[NOW, observed("b".repeat(40))],
	);
	await armInteractionGuards(f);
	const other = await createPostgresSessionStore(f.url);
	onTestFinished(other.close);
	await Promise.all([
		createRepositoryCiAlert(db, { ...p, id: "first", workItemId: "work" }),
		createRepositoryCiAlert(other.db, {
			...p,
			sha: "b".repeat(40),
			id: "second",
			workItemId: "work-2",
		}),
	]);
	expect(
		await count(
			engine,
			"work_interactions WHERE status='open' AND id IN ('first','second')",
		),
	).toBe(1);
	// Seeds a running Attempt without replaying admission.
	await engine.exec(
		"ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard",
	);
	await engine.query(
		"INSERT INTO work_attempts (id,org_id,work_item_id,attempt_number,runtime_state,started_at,heartbeat_at,executor_type,executor_id) VALUES ('attempt','org','work-2',1,'running',$1,$1,'tedi','owner')",
		[NOW],
	);
	await engine.exec(
		"ALTER TABLE work_attempts ENABLE TRIGGER work_attempt_admission_insert_guard",
	);
	const [, cancelled] = await settleRecoveredRepositoryCiObservations(db, p);
	expect(cancelled).toEqual([{ id: "work" }]);
	await refreshRepositoryCiAlerts(db, { ...p, green: true });
	for (const workItemId of ["work", "work-2"])
		await createRepositoryCiAlert(db, {
			...p,
			id: `late-${workItemId}`,
			workItemId,
		});
	expect(
		await count(
			engine,
			"work_interactions WHERE status='open' AND creator_id='owner'",
		),
	).toBe(0);
	expect(
		(await engine.query("SELECT disposition FROM work_items WHERE id='work-2'"))
			.rows[0]?.disposition,
	).toBe("proposed");
});

it.each(["user", "system", "tedi", "external_agent"])(
	"snoozes only the recipient's current open %s card and wakes at the exact time under deployed guards",
	async (creatorType) => {
		const f = await fixture();
		const { engine, db } = f;
		await addMembers(engine, "human", "other");
		await engine.query(
			"UPDATE work_interactions SET target_type='user',target_id='human',creator_type=$1,metadata=$2 WHERE id='mine'",
			[
				creatorType,
				{ followThrough: { reviewAt: "2026-08-25T00:00:00.000Z" } },
			],
		);
		await armInteractionGuards(f);
		const params = {
			orgId: "org",
			interactionId: "mine",
			actor: { type: "user" as const, id: "human" },
			expectedVersion: 1,
			now: NOW,
			until: "2026-08-22T09:00:00.000Z",
		};
		for (const change of [
			{ actor: { type: "user" as const, id: "other" } },
			{ expectedVersion: 2 },
			{ until: NOW },
			{ orgId: "foreign" },
		]) {
			await expect(
				snoozeWorkInteraction(db, { ...params, ...change }),
			).rejects.toThrow();
		}
		if (creatorType === "user" || creatorType === "system") {
			await expect(
				engine.exec(
					`UPDATE work_interactions SET metadata=jsonb_set(jsonb_set(metadata,'{followThrough,reviewAt}','"2030-01-01T00:00:00Z"'),'{followThrough,snoozedUntil}','"2030-01-01T00:00:00Z"') WHERE id='mine'`,
				),
			).rejects.toMatchObject({ code: "23514" });
		}
		await expect(
			engine.exec(
				`UPDATE work_interactions SET prompt='Changed ask',metadata=jsonb_set(metadata,'{followThrough,snoozedUntil}','"2030-01-01T00:00:00Z"') WHERE id='mine'`,
			),
		).rejects.toMatchObject({ code: "23514" });
		const row = await snoozeWorkInteraction(db, params);
		expect(row.status).toBe("open");
		expect(row.version).toBe(1);
		expect(row.metadata.followThrough).toEqual({
			reviewAt: "2026-08-25T00:00:00.000Z",
			snoozedUntil: params.until,
		});
		const inbox = (observedAt: string) =>
			inboxIds(db, {
				targetType: "user",
				targetId: "human",
				observedAt,
				states: ["open"],
				limit: 1,
			});
		expect(await inbox("2026-08-22T08:59:59.999Z")).toEqual([]);
		expect(await inbox(params.until)).toEqual(["mine"]);
		expect(await count(engine, "work_interaction_responses")).toBe(0);
	},
);

describe("related prior answers", () => {
	const decisionFor = async (db: Db) => {
		const page = await listWorkInteractionInbox(db, {
			orgId: "org",
			targetType: "tedi",
			targetId: "cto",
			observedAt: NOW,
			states: ["open"],
		});
		const { decisions } = await listWorkInteractionInboxEnrichment(db, {
			orgId: "org",
			personId: null,
			requests: page.data.map((r) => r.request),
			shortIds: [],
		});
		return decisions.find((row) => row.interactionId === "mine")?.decision;
	};
	/** Seeds resolved history directly, bypassing the live response guards. */
	const responseGuards = (engine: Engine, action: "ENABLE" | "DISABLE") =>
		engine.exec(`ALTER TABLE work_interaction_responses ${action} TRIGGER work_interaction_response_insert_guard;
			ALTER TABLE work_interaction_responses ${action} TRIGGER work_interaction_response_immutable_update;`);

	// 441a642e7b: running this lookup on every shared inbox read overloaded production D1.
	it("keeps the related-answer lookup out of shared inbox reads", async () => {
		const queries: string[] = [];
		const { db } = await fixture((query) => queries.push(query));
		const readsHistory = () =>
			queries.some((q) => q.includes("work_interaction_decision_history"));
		await listWorkInteractionInbox(db, {
			orgId: "org",
			targetType: "tedi",
			targetId: "cto",
			observedAt: NOW,
			states: ["open"],
		});
		expect(queries.length).toBeGreaterThan(0);
		expect(readsHistory()).toBe(false);
		await decisionFor(db);
		expect(readsHistory()).toBe(true);
	});

	it("matches prior answers by Work or source, never another recipient", async () => {
		const { engine, db } = await fixture();
		await responseGuards(engine, "DISABLE");
		await engine.exec(`INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
 VALUES ('previous','org','work','question','resolved','Previous choice','?','system','tedix','tedi','cto','2026-08-20T00:00:00Z'),
 ('private','org','work','question','resolved','Private choice','?','system','tedix','tedi','cfo','2026-08-20T00:00:00Z');
 INSERT INTO work_interaction_responses(id,org_id,interaction_id,response_kind,body,responder_type,responder_id,resolves_request,responded_at,resolved_request_version,resolution_fence)
 VALUES ('answer','org','previous','answer','Use the existing service','tedi','cto',true,'2026-08-21T10:00:00.000Z',1,'a'),
 ('secret','org','private','answer','Private answer','tedi','cfo',true,'2026-08-21T11:00:00.000Z',1,'b');`);
		const read = async () => (await decisionFor(db))?.requestId ?? null;
		expect(await decisionFor(db)).toEqual({
			requestId: "previous",
			subject: "Previous choice",
			body: "Use the existing service",
			decidedAt: "2026-08-21T10:00:00.000Z",
		});
		const sources = (ids: string[], tediId?: string) =>
			engine.query(
				"UPDATE work_interactions SET metadata=$1 WHERE id = ANY($2)",
				[
					{
						decisionSources: [{ kind: "email_thread", id: "thread", tediId }],
					},
					ids,
				],
			);

		await engine.exec(`INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('project','org','test','Example','${NOW}');
			INSERT INTO work_items(admission_spec_revision,id,org_id,title,created_at) VALUES ('test','another','org','Other work','${NOW}');
			UPDATE work_interactions SET work_item_id='another' WHERE id='previous';
			UPDATE work_interactions SET project_id='project' WHERE id IN ('mine','previous');`);
		// A shared project alone does not make an earlier answer related.
		expect(await read()).toBeNull();
		await sources(["mine", "previous"], "owner");
		expect(await read()).toBe("previous");
		await sources(["previous"], "other-owner");
		expect(await read()).toBeNull();
		await sources(["mine", "previous"]);
		expect(await read()).toBe("previous");
		for (const [change, expected] of [
			["UPDATE work_interactions SET status='open' WHERE id='previous'", null],
			[
				"UPDATE work_interactions SET status='resolved' WHERE id='previous'",
				"previous",
			],
			[
				"UPDATE work_interaction_responses SET resolves_request=false WHERE id='answer'",
				null,
			],
		] as const) {
			await engine.exec(change);
			expect(await read()).toBe(expected);
		}
	});

	it("finds older related requests by answer time beyond 500 newer unrelated requests", async () => {
		const { engine, db } = await fixture();
		await responseGuards(engine, "DISABLE");
		await engine.exec(
			"INSERT INTO work_items(admission_spec_revision,id,org_id,title,created_at) VALUES ('test','unrelated','org','Other work','2026-01-01')",
		);
		await engine.exec(`INSERT INTO work_interactions
			(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
			SELECT id,'org',work,'question','resolved','Previous choice','?','system','tedix','tedi','cto',at
			FROM (VALUES ('old-request','work','2026-01-01'),('new-request','work','2026-02-01')) v(id,work,at)
			UNION ALL
			SELECT 'unrelated-' || i,'org','unrelated','question','resolved','Previous choice','?','system','tedix','tedi','cto','2026-03-01'
			FROM generate_series(0,500) i;
			INSERT INTO work_interaction_responses
			(id,org_id,interaction_id,response_kind,body,responder_type,responder_id,resolves_request,responded_at,resolved_request_version,resolution_fence)
			VALUES ('answer-a','org','new-request','answer','Earlier answer','tedi','cto',true,'2026-08-01',1,'a'),
			('answer-z','org','old-request','answer','Latest answer','tedi','cto',true,'2026-08-20',1,'z')`);
		expect(await decisionFor(db)).toEqual({
			requestId: "old-request",
			subject: "Previous choice",
			body: "Latest answer",
			decidedAt: "2026-08-20",
		});
	});
});

it("atomically reuses an equivalent open ask without merging different evidence, recipients or answered asks", async () => {
	const f = await fixture();
	const { db, engine } = f;
	await engine.exec(
		"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('worker','org','Worker','worker','active'),('other','org','Other','other','active')",
	);
	await interactionGuards(engine, "ENABLE");
	const other = await createPostgresSessionStore(f.url);
	onTestFinished(other.close);
	const input = {
		id: "repair",
		orgId: "org",
		workItemId: "work",
		kind: "question" as const,
		subject: "Inspect the lane?",
		prompt: "Check the failed Attempt.",
		creator: { type: "tedi" as const, id: "worker" },
		targetType: "tedi" as const,
		targetId: "worker",
		metadata: { evidenceRefs: ["attempt:one"] },
		now: NOW,
	};
	const [a, b] = await Promise.all([
		createWorkInteraction(db, input),
		createWorkInteraction(other.db, { ...input, id: "retry" }),
	]);
	expect(a.id).toBe(b.id);
	expect(
		await count(
			engine,
			"work_interactions WHERE id IN ('repair','retry') AND status='open'",
		),
	).toBe(1);
	for (const distinct of [
		{
			id: "other-session",
			creator: { ...input.creator, sessionId: "private-session" },
		},
		{ id: "different-evidence", metadata: { evidenceRefs: ["attempt:two"] } },
		{ id: "different-target", targetId: "other" },
	])
		expect(
			await createWorkInteraction(db, { ...input, ...distinct }),
		).toMatchObject({ id: distinct.id });
	await respondToWorkInteraction(db, {
		id: "answer",
		orgId: "org",
		interactionId: a.id,
		expectedVersion: 1,
		responder: { type: "tedi", id: "worker" },
		responseKind: "answer",
		body: "Done",
		resolvesRequest: true,
		now: NOW,
	});
	expect(await statusOf(engine, a.id)).toBe("resolved");
	expect(
		await createWorkInteraction(db, { ...input, id: "new-ask" }),
	).toMatchObject({ id: "new-ask", status: "open" });
});

describe("structured interaction clearing conditions", () => {
	const blockerId = "00000000-0000-4000-8000-000000000001";
	/** One ask per creator type on Work `work`, cleared when `blockerId` resolves. */
	async function clearingFixture(kind = "blocker_resolved", setup = "") {
		const f = await fixture();
		const { engine } = f;
		await engine.exec(
			`INSERT INTO organizations (id,name,slug) VALUES ('other','Other','other');
			INSERT INTO work_items (admission_spec_revision,id,org_id,title,created_at) VALUES ('test','${blockerId}','org','Blocker','${NOW}');`,
		);
		for (const creator of ["system", "tedi", "external_agent", "user"])
			await engine.query(
				`INSERT INTO work_interactions
			(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			VALUES ($1,'org','work','question','Restore access','Probe the connection',$1,'author','user','human',$2,$3)`,
				[creator, NOW, { resolveWhen: { kind, workItemId: blockerId } }],
			);
		if (setup) await engine.exec(setup);
		await armInteractionGuards(f);
		return f;
	}
	/** Mark a Work Item completed; `metadata` replaces its metadata when given. */
	const complete = (engine: Engine, id: string, metadata?: object) =>
		engine.query(
			"UPDATE work_items SET disposition='completed',metadata=coalesce($1,metadata) WHERE id=$2",
			[metadata ?? null, id],
		);

	it("closes machine asks only when the blocker is completed, with one note and receipt each", async () => {
		const { engine, db } = await clearingFixture();
		expect(await reconcile(db)).toEqual({ closed: 0 });
		await complete(engine, blockerId);
		for (const scope of [
			{ orgId: "other" },
			{ targetId: "other" },
			{ targetType: "tedi" as const, targetId: "human" },
		])
			expect(await reconcile(db, scope)).toEqual({ closed: 0 });
		expect(
			await reconcile(db, { targetType: "user", targetId: "human", limit: 2 }),
		).toEqual({ closed: 2 });
		expect(await reconcile(db)).toEqual({ closed: 1 });
		expect(await reconcile(db)).toEqual({ closed: 0 });
		expect(
			(
				await engine.query(
					"SELECT status,version::int FROM work_interactions WHERE id='user'",
				)
			).rows[0],
		).toMatchObject({ status: "open", version: 1 });
		expect(
			await count(
				engine,
				"work_interactions WHERE id IN ('system','tedi','external_agent') AND status='cancelled'",
			),
		).toBe(3);
		expect(
			await count(
				engine,
				"work_item_comments WHERE body LIKE '%blocker Work is completed%'",
			),
		).toBe(3);
		expect(
			await count(
				engine,
				"audit_events WHERE action='work.interaction.condition_cleared'",
			),
		).toBe(3);
		expect(await count(engine, "work_interaction_responses")).toBe(0);
	});

	it("requires CI recovery evidence rather than Work completion", async () => {
		const { engine, db } = await clearingFixture("ci_green");
		const red = { repositoryObserver: 1, event: { kind: "ci_red" } };
		await complete(engine, blockerId, red);
		expect(await reconcile(db)).toEqual({ closed: 0 });
		await complete(engine, blockerId, { ...red, ciRecoveredAt: NOW });
		expect(await reconcile(db)).toEqual({ closed: 3 });
		expect(
			await count(
				engine,
				"work_item_comments WHERE body LIKE '%CI checks are green%'",
			),
		).toBe(3);
		expect(await statusOf(engine, "user")).toBe("open");
	});

	it("keeps missing, cancelled and cross-tenant blockers unresolved", async () => {
		const { engine, db } = await clearingFixture();
		for (const change of [
			"UPDATE work_items SET disposition='cancelled' WHERE id=$1",
			"UPDATE work_items SET org_id='other',disposition='completed' WHERE id=$1",
			"DELETE FROM work_items WHERE id=$1",
		]) {
			expect((await engine.query(change, [blockerId])).affectedRows).toBe(1);
			expect(await reconcile(db)).toEqual({ closed: 0 });
		}
		expect(await count(engine, "work_interactions WHERE status='open'")).toBe(
			FIXTURE_ASKS.length + 4,
		);
	});

	it("rolls back automatic closure when its note cannot be recorded", async () => {
		const { engine, db } = await clearingFixture();
		await complete(engine, blockerId);
		await engine.exec(`CREATE FUNCTION reject_closure_note_fn() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'note unavailable'; END $$;
			CREATE TRIGGER reject_closure_note BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION reject_closure_note_fn();`);
		await expect(reconcile(db)).rejects.toThrow();
		expect(
			(
				await engine.query(
					"SELECT status,version::int FROM work_interactions WHERE id='system'",
				)
			).rows[0],
		).toMatchObject({ status: "open", version: 1 });
		expect(await count(engine, "work_interactions WHERE status='open'")).toBe(
			FIXTURE_ASKS.length + 4,
		);
		expect(await count(engine, "work_item_comments")).toBe(0);
	});

	it("attaches a condition to a machine blocker ask and validates conditions and principals", async () => {
		const { db, engine } = await clearingFixture();
		await engine.exec(
			"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('worker','org','Worker','worker','active')",
		);
		const input = {
			id: "blocker-ask",
			orgId: "org",
			workItemId: "work",
			kind: "question" as const,
			subject: "Inspect access?",
			prompt: "Complete the access probe Work.",
			creator: { type: "tedi" as const, id: "worker" },
			targetType: "tedi" as const,
			targetId: "worker",
			now: NOW,
			metadata: { blockerWorkItemId: blockerId },
		};
		expect(await createWorkInteraction(db, input)).toMatchObject({
			metadata: {
				resolveWhen: { kind: "blocker_resolved", workItemId: blockerId },
			},
		});
		await expect(
			createWorkInteraction(db, {
				...input,
				id: "malformed",
				metadata: { resolveWhen: { kind: "ci_green", workItemId: "missing" } },
			}),
		).rejects.toThrow("metadata.resolveWhen");
		await engine.query("UPDATE work_items SET org_id='other' WHERE id=$1", [
			blockerId,
		]);
		await expect(
			createWorkInteraction(db, { ...input, id: "foreign" }),
		).rejects.toThrow();
		await expect(
			createWorkInteraction(db, {
				...input,
				id: "inactive-recipient",
				targetType: "user",
				targetId: "departed",
				metadata: {},
			}),
		).rejects.toMatchObject({
			code: "NOT_ELIGIBLE",
			message: expect.stringContaining("requestedFrom user:departed"),
		});
		await expect(
			createWorkInteraction(db, {
				...input,
				id: "inactive-creator",
				creator: { type: "tedi", id: "ghost" },
				metadata: {},
			}),
		).rejects.toMatchObject({ code: "INVALID_PRINCIPAL" });
		expect(
			(
				await engine.query(
					"SELECT id FROM work_interactions WHERE id IN ('malformed','foreign','inactive-recipient','inactive-creator')",
				)
			).rows,
		).toEqual([]);
	});

	it.each(["blocker_resolved", "ci_green"])(
		"reconciles legacy machine asks from their structured %s source",
		async (kind) => {
			const f = await fixture();
			const { db, engine } = f;
			const id = "00000000-0000-4000-8000-000000000004";
			await engine.query(
				"INSERT INTO work_items (admission_spec_revision,id,org_id,title,disposition,created_at,metadata) VALUES ('test',$1,'org','Recovered','completed',$2,$3)",
				[
					id,
					NOW,
					{
						repositoryObserver: 1,
						event: { kind: "ci_red" },
						ciRecoveredAt: NOW,
					},
				],
			);
			const meta =
				kind === "ci_green"
					? { reason: "Failing checks need a decision after diagnosis" }
					: { blockerWorkItemId: id };
			for (const [askId, creator] of [
				["legacy-machine", "system"],
				["legacy-human", "user"],
			])
				await engine.query(
					"INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES ($1,'org',$2,'coordination','Recovered source','Details',$3,'author','user','human',$4,$5)",
					[askId, id, creator, NOW, meta],
				);
			await armInteractionGuards(f);
			expect(await reconcile(db)).toEqual({ closed: 1 });
			expect(await statusOf(engine, "legacy-machine")).toBe("cancelled");
			expect(await statusOf(engine, "legacy-human")).toBe("open");
			const { rows } = await engine.query<{ body: string }>(
				"SELECT body FROM work_item_comments",
			);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.body).toContain(
				kind === "ci_green"
					? "CI checks are green"
					: "blocker Work is completed",
			);
		},
	);

	it("keeps captured ask subjects out of shared Work closure comments", async () => {
		const { db, engine } = await clearingFixture(
			"blocker_resolved",
			`UPDATE work_interactions SET status='resolved' WHERE id IN ('tedi','external_agent','user');
			UPDATE work_interactions SET subject='Private captured question',metadata=jsonb_set(metadata,'{schema}','"tedix.decision-capture.v1"') WHERE id='system'`,
		);
		await complete(engine, blockerId);
		expect(await reconcile(db)).toEqual({ closed: 1 });
		expect(await count(engine, "work_item_comments")).toBe(0);
		const { rows } = await engine.query<{ metadata: string }>(
			"SELECT metadata::text AS metadata FROM audit_events WHERE action='work.interaction.condition_cleared'",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.metadata).toContain("blocker Work is completed");
		expect(rows[0]?.metadata).not.toContain("Private captured question");
	});

	it("rotates bounded organization pages and resumes after wrapping", async () => {
		const { db, engine } = await fixture();
		const ask = (id: string, org: string, work: string) =>
			engine.query(
				"INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,created_at,metadata) VALUES ($1,$2,$3,'question','Blocker cleared','Check Work','system','tedix',$4,$5)",
				[
					id,
					org,
					work,
					NOW,
					{ resolveWhen: { kind: "blocker_resolved", workItemId: work } },
				],
			);
		const firstWork = "00000000-0000-4000-8000-000000000100";
		for (let i = 0; i < 12; i++) {
			const org = `a${String(i).padStart(2, "0")}`;
			const work = `00000000-0000-4000-8000-${String(i + 100).padStart(12, "0")}`;
			await engine.exec(`INSERT INTO organizations (id,name,slug) VALUES ('${org}','${org}','${org}');
				INSERT INTO work_items (admission_spec_revision,id,org_id,title,disposition,created_at) VALUES ('test','${work}','${org}','Blocker','completed','${NOW}');`);
			await ask(`paged-${org}`, org, work);
		}
		await armInteractionGuards({ engine });
		const all = (now = NOW) =>
			reconcileWorkInteractionConditions(db, { now, limit: 50 });
		expect(await all()).toEqual({ closed: 10 });
		expect(await all()).toEqual({ closed: 0 });
		await ask("paged-extra", "a00", firstWork);
		expect(await all("2026-08-21T12:02:00.000Z")).toEqual({ closed: 2 });
		expect(await all("2026-08-21T12:04:00.000Z")).toEqual({ closed: 1 });
		expect(
			await count(
				engine,
				"work_interactions WHERE id LIKE 'paged-%' AND status='cancelled'",
			),
		).toBe(13);
	});
});
