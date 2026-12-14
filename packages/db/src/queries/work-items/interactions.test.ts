import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { workHasUnresolvedHumanInteraction } from "./human-wait";
import { workItems } from "../../schema/work-items";
import { routeWorkOwnershipRequest } from "./route-ownership-request";
import { retireStaleLaneDelegationRequests } from "./lane-delegation-requests";
import { auditEvents } from "../../schema/audit-events";
import { parseKernelGovernancePolicy } from "@tedix/api-contract/utils/kernel-write-approval";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../../client";
import { searchAuditEvents } from "../audit";
import { createDbQueryClient } from "../../query-client";
import { coreDb } from "../../core-store/scope";
import { drainAuditDeliveryOutbox } from "../audit-delivery";
import type { OrganizationAuditEvent } from "../durable-sqlite/organization-log-rpc";
import { createD1Facade } from "../../test/d1-facade";
import { deployedWorkInteractionGuards } from "../../test/work-interaction-guards";
import { schemaDdl } from "../../test/schema-ddl";
import { settleRecoveredRepositoryCiObservations } from "../repository-observer";
import {
	snoozeWorkInteraction,
	createWorkInteraction,
	delegateWorkInteraction,
	respondToWorkInteraction,
} from "./interactions";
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

const NOW = "2026-08-21T12:00:00.000Z";

async function expiryReceipts(sqlite: DatabaseSync, organizationId = "org") {
	const { data } = await searchAuditEvents(
		createDbClient(createD1Facade(sqlite)),
		{
			organizationId,
			action: "interaction.expiry.run",
		},
	);
	return data;
}

const armed = new WeakSet<DatabaseSync>();
/** Install the deployed update guards once, after a test's setup writes. */
function armInteractionGuards(sqlite: DatabaseSync) {
	if (armed.has(sqlite)) return;
	for (const guard of deployedWorkInteractionGuards("update"))
		sqlite.exec(guard);
	armed.add(sqlite);
}

function fixture() {
	const sqlite = createMigratedSqlite();
	// Seeds include legacy rows; tests arm the deployed guards after seeding.
	for (const { name } of sqlite
		.prepare(
			"SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='work_interactions' AND (sql LIKE '%BEFORE INSERT ON%' OR sql LIKE '%BEFORE UPDATE ON%')",
		)
		.all())
		sqlite.exec(`DROP TRIGGER "${String(name)}"`);
	sqlite
		.prepare(
			"INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org')",
		)
		.run();
	sqlite
		.prepare(
			"INSERT INTO work_items (id,org_id,title,admission_spec_revision,created_at) VALUES ('work','org','Work','test',?)",
		)
		.run(NOW);
	const insert = sqlite.prepare(`INSERT INTO work_interactions
		(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
	insert.run(
		"mine",
		"org",
		"work",
		"question",
		"Mine",
		"?",
		"user",
		"author-a",
		"tedi",
		"cto",
		"2026-08-21T11:04:00.000Z",
	);
	insert.run(
		"other-target",
		"org",
		"work",
		"question",
		"Other",
		"?",
		"user",
		"author-a",
		"tedi",
		"cfo",
		"2026-08-21T11:03:00.000Z",
	);
	insert.run(
		"other-type",
		"org",
		"work",
		"question",
		"Type",
		"?",
		"user",
		"author-b",
		"user",
		"cto",
		"2026-08-21T11:02:00.000Z",
	);
	insert.run(
		"untargeted",
		"org",
		"work",
		"question",
		"Legacy",
		"?",
		"system",
		"tedix",
		null,
		null,
		"2026-08-21T11:01:00.000Z",
	);
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)) };
}

describe("Work interaction inbox", () => {
	it("uses D1-safe joined projections and scopes an inbox to the exact target", async () => {
		const { db } = fixture();
		const result = await listWorkInteractionInbox(db, {
			orgId: "org",
			targetType: "tedi",
			targetId: "cto",
			observedAt: NOW,
		});

		expect(result.data.map((row) => row.request.id)).toEqual(["mine"]);
		expect(result.data[0]?.workItem).toMatchObject({
			id: "work",
			title: "Work",
		});
	});

	it("keeps historical Check and Fix deadline cards out of the owner's inbox page", async () => {
		const { sqlite, db } = fixture();
		const insertWork = sqlite.prepare(
			"INSERT INTO work_items (admission_spec_revision,id,org_id,title,review_of_work_item_id,metadata,created_at) VALUES ('test',?,'org',?,?,?,?)",
		);
		insertWork.run("check", "Check: Work", "work", "{}", NOW);
		insertWork.run("fix", "Fix: Work", null, '{"reviewStep":"fix"}', NOW);
		const insertAsk = sqlite.prepare(`
			INSERT INTO work_interactions
				(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			VALUES (?,'org',?,'question','Review','?','system','tedix','user','owner',?,?)`);
		const deadline = JSON.stringify({ source: "deadline-decisions" });
		insertAsk.run("check-deadline", "check", NOW, deadline);
		insertAsk.run("check-deadline-duplicate", "check", NOW, deadline);
		insertAsk.run("fix-deadline", "fix", NOW, deadline);
		insertAsk.run("check-question", "check", "2026-08-21T11:00:00.000Z", "{}");
		insertAsk.run(
			"work-deadline",
			"work",
			"2026-08-21T11:00:00.000Z",
			deadline,
		);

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
		const { sqlite, db } = fixture();
		sqlite
			.prepare(
				"INSERT INTO organizations (id,name,slug) VALUES ('foreign','Foreign','foreign')",
			)
			.run();
		const project = sqlite.prepare(
			"INSERT INTO projects (id,org_id,key,name,created_at) VALUES (?,?,?,?,?)",
		);
		project.run("project", "org", "ONE", "First", NOW);
		project.run("other-project", "org", "TWO", "Second", NOW);
		project.run("foreign-project", "foreign", "THREE", "Third", NOW);
		const work = sqlite.prepare(
			"INSERT INTO work_items (admission_spec_revision,id,org_id,project_id,title,created_at) VALUES ('test',?,?,?,?,?)",
		);
		work.run("project-work", "org", "project", "First Work", NOW);
		work.run("other-work", "org", "other-project", "Second Work", NOW);
		work.run("foreign-work", "foreign", "foreign-project", "Third Work", NOW);
		const interaction = sqlite.prepare(`INSERT INTO work_interactions
			(id,org_id,work_item_id,project_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
			VALUES (?,?,?,?,'question','Review','?','system','tedix','user',?,?)`);
		interaction.run("work-parent", "org", "project-work", null, "reader", NOW);
		interaction.run("project-parent", "org", null, "project", "reader", NOW);
		interaction.run(
			"other-project-ask",
			"org",
			"other-work",
			null,
			"reader",
			NOW,
		);
		interaction.run(
			"other-recipient",
			"org",
			"project-work",
			null,
			"someone-else",
			NOW,
		);
		interaction.run(
			"foreign-ask",
			"foreign",
			"foreign-work",
			null,
			"reader",
			NOW,
		);
		const ids = async (projectId: string) =>
			(
				await listWorkInteractionInbox(db, {
					orgId: "org",
					projectId,
					targetType: "user",
					targetId: "reader",
					observedAt: NOW,
				})
			).data
				.map((row) => row.request.id)
				.sort();
		expect(await ids("project")).toEqual(["project-parent", "work-parent"]);
		expect(await ids("other-project")).toEqual(["other-project-ask"]);
		expect(await ids("foreign-project")).toEqual([]);
		sqlite.close();
	});

	it("scopes an outbox to the exact creator and keeps omitted actor filters audit-wide", async () => {
		const { db } = fixture();
		const outbox = await listWorkInteractionInbox(db, {
			orgId: "org",
			creatorType: "user",
			creatorId: "author-a",
			observedAt: NOW,
		});
		const audit = await listWorkInteractionInbox(db, {
			orgId: "org",
			observedAt: NOW,
		});

		expect(outbox.data.map((row) => row.request.id)).toEqual([
			"mine",
			"other-target",
		]);
		expect(audit.data.map((row) => row.request.id)).toEqual([
			"mine",
			"other-target",
			"other-type",
			"untargeted",
		]);
	});

	it("partitions the inbox by triage urgency, treating untriaged rows as later", async () => {
		const { sqlite, db } = fixture();
		const setMetadata = sqlite.prepare(
			"UPDATE work_interactions SET metadata=? WHERE id=?",
		);
		setMetadata.run(
			JSON.stringify({
				schema: "tedix.decision-capture.v1",
				triage: {
					status: "ok",
					urgency: "now",
					urgentLabels: ["blocker_or_failure"],
				},
			}),
			"mine",
		);
		setMetadata.run(
			JSON.stringify({ triage: { status: "ok", urgency: "later" } }),
			"other-target",
		);
		setMetadata.run(
			JSON.stringify({ triage: { status: "unavailable" } }),
			"other-type",
		);
		const ids = async (
			urgency: "now" | "later" | undefined,
			cursor?: { at: string; id: string },
		) =>
			(
				await listWorkInteractionInbox(db, {
					orgId: "org",
					urgency,
					cursor,
					observedAt: NOW,
				})
			).data.map((row) => row.request.id);

		expect(await ids("now")).toEqual(["mine"]);
		expect(await ids("later")).toEqual([
			"other-target",
			"other-type",
			"untargeted",
		]);
		expect(await ids(undefined)).toHaveLength(4);
		expect(
			await ids("later", {
				at: "2026-08-21T11:03:00.000Z",
				id: "other-target",
			}),
		).toEqual(["other-type", "untargeted"]);
		const page = await listWorkInteractionInbox(db, {
			orgId: "org",
			urgency: "later",
			limit: 1,
			observedAt: NOW,
		});
		expect(page.nextCursor).toEqual({
			at: "2026-08-21T11:03:00.000Z",
			id: "other-target",
		});
	});

	it("rejects creating or responding to an untargeted interaction", async () => {
		const { sqlite, db } = fixture();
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
			sqlite
				.prepare("SELECT id FROM work_interactions WHERE id='new-untargeted'")
				.get(),
		).toBeUndefined();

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

describe("question delegation", () => {
	function question() {
		const f = fixture();
		f.sqlite.exec(
			"INSERT INTO organization_members (id,organization_id,user_id,descope_user_id,email,status) VALUES ('member','org','human','human','human@example.test','active'); INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('worker','org','Worker','worker','active'); UPDATE work_interactions SET target_type='user',target_id='human' WHERE id='mine';",
		);
		return f;
	}
	const input = {
		orgId: "org",
		interactionId: "mine",
		expectedVersion: 1,
		actor: { type: "user" as const, id: "human" },
		tediId: "worker",
		now: NOW,
	};
	it("lists a question routed to the lead agent for its owner and refuses another member at the trigger", async () => {
		const { db, sqlite } = question();
		const LEAD = "2592da7a-0000-4000-8000-000000000001";
		sqlite.exec(`INSERT INTO organization_members (id,organization_id,user_id,descope_user_id,email,status) VALUES ('member-2','org','other','other','other@example.test','active');
			INSERT INTO external_agent_principals (id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES ('${LEAD}','org','lead','Lead','active','api_key','key','user','human');
			UPDATE organizations SET metadata='{"delegatedApprovals":{"enabled":false,"leadAgents":{"human":"${LEAD}"}}}' WHERE id='org';
			UPDATE work_interactions SET target_type='external_agent',target_id='${LEAD}' WHERE id='mine';`);
		// The trigger is the boundary, not only the query owner's check;
		// ported-work.core-store.test.ts covers the answer on both stores.
		expect(() =>
			sqlite.exec(
				`INSERT INTO work_interaction_responses (id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at) VALUES ('raw','org','mine',2,'f','user','other','x','answer',1,'{}','${NOW}')`,
			),
		).toThrow("interaction response is stale or unauthorized");
		const page = await listWorkInteractionInbox(db, {
			orgId: "org",
			targetType: "user",
			targetId: "human",
			alsoTarget: { type: "external_agent", id: LEAD },
			observedAt: NOW,
		});
		expect(page.data.map((row) => row.request.id)).toEqual(["mine"]);
	});
	it("hands an ownerless proposal to an active human admin on the original open request", async () => {
		const { db, sqlite } = question();
		sqlite.exec(`UPDATE work_items SET steward_type='tedi',steward_id='worker' WHERE id='work';
			UPDATE work_interactions SET kind='coordination',target_type='tedi',target_id='worker' WHERE id='mine';`);
		armInteractionGuards(sqlite);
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
		sqlite.exec(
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
		const inbox = await listWorkInteractionInbox(db, {
			orgId: "org",
			targetType: "user",
			targetId: "human",
			states: ["open"],
			observedAt: NOW,
		});
		expect(inbox.data.filter((row) => row.request.id === "mine")).toHaveLength(
			1,
		);
		expect(
			sqlite
				.prepare(
					"SELECT disposition,accountable_owner_id FROM work_items WHERE id='work'",
				)
				.get(),
		).toMatchObject({ disposition: "proposed", accountable_owner_id: null });
	});
	it("ledgers an answer sent with delivery none as needing no delivery", async () => {
		const { db, sqlite } = question();
		const response = await respondToWorkInteraction(db, {
			id: "closure",
			orgId: "org",
			interactionId: "mine",
			expectedVersion: 1,
			responder: input.actor,
			responseKind: "answer",
			body: "Status update, not an ask — closed",
			resolvesRequest: true,
			metadata: { delivery: "none" },
			now: NOW,
		});
		expect(response.metadata).toEqual({ delivery: "none" });
		expect(
			sqlite
				.prepare(
					"SELECT delivered_at, delivered_via, acknowledged_at FROM work_interaction_deliveries WHERE response_id='closure'",
				)
				.get(),
		).toEqual({
			delivered_at: NOW,
			delivered_via: null,
			acknowledged_at: null,
		});
	});
	it("releases the canonical human hold only after a resolving answer and ledgers no delivery", async () => {
		const sqlite = createMigratedSqlite();
		const db = createDbQueryClient(createD1Facade(sqlite));
		sqlite.exec(`INSERT INTO organizations(id,name,slug) VALUES ('org','Fixture','fixture');
  INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status) VALUES ('member','org','human','human','human@example.test','active');
  INSERT INTO work_items(id,org_id,title,disposition,admission_spec_revision,acceptance_contract,metadata,created_at) VALUES ('work','org','Work','accepted','fixture-spec','{"version":1,"doneLooksLike":"Record the answer"}','{"executor":"codex"}','${NOW}');
  INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES ('mine','org','work','question','Choose','Choose an input','user','human','user','human','${NOW}');`);
		const held = async () =>
			Boolean(
				(
					await db
						.select({ held: workHasUnresolvedHumanInteraction(db, NOW) })
						.from(workItems)
				)[0]?.held,
			);
		expect(await held()).toBe(true);
		await respondToWorkInteraction(db, {
			id: "clarify",
			orgId: "org",
			interactionId: "mine",
			expectedVersion: 1,
			responder: input.actor,
			responseKind: "answer",
			body: "I need more context",
			resolvesRequest: false,
			now: NOW,
		});
		expect(await held()).toBe(true);
		await respondToWorkInteraction(db, {
			id: "plain",
			orgId: "org",
			interactionId: "mine",
			expectedVersion: 2,
			responder: input.actor,
			responseKind: "answer",
			body: "Yes",
			resolvesRequest: true,
			now: NOW,
		});
		expect(
			sqlite
				.prepare(
					"SELECT 1 FROM work_interaction_deliveries WHERE response_id='plain'",
				)
				.get(),
		).toBeUndefined();
		expect(await held()).toBe(false);
		const work = sqlite
			.prepare("SELECT version,metadata FROM work_items WHERE id='work'")
			.get()!;
		expect(work.version).toBe(1);
		expect(JSON.parse(String(work.metadata))).toMatchObject({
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
	it("keeps the question identity and attributes the actual tedi reply", async () => {
		const { db } = question();
		const delegated = await delegateWorkInteraction(db, input);
		expect(delegated).toMatchObject({
			id: "mine",
			targetType: "tedi",
			targetId: "worker",
			version: 2,
			metadata: { delegation: { fromId: "human", toTediId: "worker" } },
		});
		await expect(
			respondToWorkInteraction(db, {
				id: "wrong",
				orgId: "org",
				interactionId: "mine",
				expectedVersion: 2,
				responder: input.actor,
				responseKind: "answer",
				body: "A",
				resolvesRequest: true,
				now: NOW,
			}),
		).rejects.toThrow("Responder is not the request target");
		const response = await respondToWorkInteraction(db, {
			id: "reply",
			orgId: "org",
			interactionId: "mine",
			expectedVersion: 2,
			responder: { type: "tedi", id: "worker" },
			responseKind: "answer",
			body: "A",
			resolvesRequest: true,
			now: NOW,
		});
		expect(response).toMatchObject({
			responderType: "tedi",
			responderId: "worker",
			interactionId: "mine",
		});
	});
	it.each([
		"stale",
		"expired",
		"resolved",
		"input",
		"foreign-worker",
		"wrong-target",
		"machine",
		"paused",
		"retired",
	])("rejects %s without changing the target", async (condition) => {
		const { sqlite, db } = question();
		if (condition === "expired")
			sqlite.exec(
				"UPDATE work_interactions SET expires_at='2026-08-20T00:00:00Z' WHERE id='mine'",
			);
		if (condition === "resolved")
			sqlite.exec(
				"UPDATE work_interactions SET status='resolved' WHERE id='mine'",
			);
		if (condition === "input")
			sqlite.exec("UPDATE work_interactions SET kind='input' WHERE id='mine'");
		if (condition === "foreign-worker")
			sqlite.exec(
				"INSERT INTO organizations (id,name,slug) VALUES ('other','Other','other'); INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('foreign','other','Foreign','foreign','active')",
			);
		if (condition === "paused")
			sqlite.exec("UPDATE tedis SET status='paused' WHERE id='worker'");
		if (condition === "retired")
			sqlite.exec(
				"UPDATE tedis SET retired_at='2026-08-20T00:00:00Z' WHERE id='worker'",
			);
		if (condition === "wrong-target")
			sqlite.exec(
				"UPDATE work_interactions SET target_id='other' WHERE id='mine'",
			);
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
			sqlite
				.prepare(
					"SELECT target_type,target_id,version FROM work_interactions WHERE id='mine'",
				)
				.get(),
		).toMatchObject({ target_type: "user", version: 1 });
	});
});

describe("obsolete Work interactions", () => {
	it.each(["open", "resolved", "cancelled", "expired"])(
		"keeps a reminder only while its original ask is open: %s",
		async (status) => {
			const f = sweepFixture();
			f.sqlite
				.prepare("UPDATE work_interactions SET status=? WHERE id='mine'")
				.run(status);
			f.sqlite
				.prepare(`INSERT INTO work_interactions
			(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,metadata,created_at,expires_at)
			VALUES ('reminder','org','work','coordination','Needs you: Mine','Open original ask','system','tedix','tedi','cto',?,?,'2026-08-22T12:00:00.000Z')`)
				.run(JSON.stringify({ laneNudge: { requestId: "mine" } }), NOW);
			const inbox = await listWorkInteractionInbox(f.db, {
				orgId: "org",
				targetType: "tedi",
				targetId: "cto",
				states: ["open"],
				observedAt: NOW,
			});
			expect(inbox.data.some((row) => row.request.id === "reminder")).toBe(
				status === "open",
			);
			expect((await sweep(f)).expired).toBe(status === "open" ? 0 : 1);
			expect(statusOf(f.sqlite, "reminder")).toBe(
				status === "open" ? "open" : "expired",
			);
			const history = await listWorkInteractionInbox(f.db, {
				orgId: "org",
				targetType: "tedi",
				targetId: "cto",
				states: ["expired"],
				observedAt: NOW,
			});
			expect(history.data.some((row) => row.request.id === "reminder")).toBe(
				status !== "open",
			);
			f.sqlite.close();
		},
	);
	function sweepFixture() {
		const f = fixture();
		return f;
	}
	/** Sweep under the deployed update guards, armed after the test's setup writes. */
	const sweep = (f: ReturnType<typeof fixture>, now = NOW) => {
		armInteractionGuards(f.sqlite);
		return sweepObsoleteWorkInteractions(f.db, {
			now,
			limit: 100,
			dryRun: false,
		});
	};
	const noteFor = (sqlite: DatabaseSync, id: string) =>
		sqlite
			.prepare(
				"SELECT author_type, body, json_extract(metadata,'$.cause') AS cause FROM work_item_comments WHERE json_extract(metadata,'$.requestId')=?",
			)
			.get(id);
	const statusOf = (sqlite: DatabaseSync, id: string) =>
		sqlite.prepare("SELECT status FROM work_interactions WHERE id=?").get(id)
			?.status;

	it("expires a delegated Work handoff one request window after its last refresh", async () => {
		const f = sweepFixture();
		f.sqlite
			.prepare(
				`UPDATE work_interactions SET kind='handoff', metadata=?, created_at='2026-08-01T12:00:00.000Z' WHERE id='mine'`,
			)
			.run(
				JSON.stringify({
					source: "work-run-block",
					refreshedAt: "2026-08-14T12:00:00.000Z",
				}),
			);
		await sweep(f, "2026-08-21T11:59:59.999Z");
		expect(statusOf(f.sqlite, "mine")).toBe("open");
		await sweep(f);
		expect(statusOf(f.sqlite, "mine")).toBe("expired");
		expect(noteFor(f.sqlite, "mine")?.cause).toBe("handoff_idle");
	});

	it("closes question, input and handoff requests on terminal Work at any age, recording the reason", async () => {
		for (const disposition of ["completed", "cancelled"]) {
			const f = sweepFixture();
			const { sqlite } = f;
			sqlite
				.prepare("UPDATE work_items SET disposition=? WHERE id='work'")
				.run(disposition);
			sqlite
				.prepare(
					"UPDATE work_interactions SET kind='input' WHERE id='other-target'",
				)
				.run();
			sqlite
				.prepare(
					"UPDATE work_interactions SET kind='handoff' WHERE id='other-type'",
				)
				.run();
			sqlite
				.prepare(
					"UPDATE work_interactions SET kind='coordination', target_type='tedi', target_id='cto' WHERE id='untargeted'",
				)
				.run();
			expect(await sweep(f)).toMatchObject({ observed: 3, expired: 3 });
			for (const id of ["mine", "other-target", "other-type"]) {
				expect(statusOf(sqlite, id)).toBe("expired");
				expect(noteFor(sqlite, id)).toMatchObject({
					author_type: "system",
					cause: "work_closed",
				});
			}
			expect(statusOf(sqlite, "untargeted")).toBe("open");
			expect(String(noteFor(sqlite, "mine")?.body)).toContain(
				"Its Work is completed or cancelled.",
			);
			expect(
				sqlite
					.prepare("SELECT COUNT(*) AS n FROM work_interaction_responses")
					.get()?.n,
			).toBe(0);
			expect(await sweep(f)).toMatchObject({ observed: 0, expired: 0 });
		}
	});
	it("keeps an old lane permission answerable until its task changes", async () => {
		const f = sweepFixture();
		f.sqlite
			.exec(`UPDATE work_items SET disposition='accepted', version=3, metadata='{"executor":"codex"}';
			UPDATE work_interactions SET created_at='2026-08-01T00:00:00.000Z',
			metadata='{"source":"lane-dispatch-blocker","laneBlocker":{"kind":"owner_delegation","executor":"codex","workVersion":3}}'
			WHERE id='other-type'`);
		expect((await sweep(f)).expired).toBe(0);
		const inbox = await listWorkInteractionInbox(f.db, {
			orgId: "org",
			targetType: "user",
			targetId: "cto",
			states: ["open"],
			observedAt: NOW,
		});
		expect(inbox.data.some((row) => row.request.id === "other-type")).toBe(
			true,
		);
		f.sqlite.exec("UPDATE work_items SET version=4 WHERE id='work'");
		expect(await retireStaleLaneDelegationRequests(f.db, { now: NOW })).toBe(1);
		expect(statusOf(f.sqlite, "other-type")).toBe("cancelled");
		f.sqlite.close();
	});
	it("expires old asks to people on active Work and keeps resolved requests", async () => {
		for (const finished of [false, true]) {
			const f = sweepFixture();
			f.sqlite
				.prepare(
					"UPDATE work_interactions SET created_at='2026-08-01T00:00:00.000Z'",
				)
				.run();
			if (finished) {
				f.sqlite.prepare("UPDATE work_items SET disposition='completed'").run();
				f.sqlite
					.prepare("UPDATE work_interactions SET status='resolved'")
					.run();
			}
			expect((await sweep(f)).expired).toBe(finished ? 0 : 1);
		}
	});
	it("expires a status update to a person once its coordination window passes since creation or refresh", async () => {
		const f = sweepFixture();
		const { sqlite } = f;
		sqlite
			.prepare(
				"UPDATE work_interactions SET kind='coordination', target_type='user', target_id='sam'",
			)
			.run();
		const at = (id: string, createdAt: string, metadata = "{}") =>
			sqlite
				.prepare(
					"UPDATE work_interactions SET created_at=?, metadata=? WHERE id=?",
				)
				.run(createdAt, metadata, id);
		at("mine", "2026-08-19T12:00:00.000Z"); // exactly 48 h old
		at("other-target", "2026-08-19T12:00:00.001Z"); // just inside 48 h
		at(
			"other-type",
			"2026-08-19T00:00:00.000Z",
			JSON.stringify({ refreshedAt: "2026-08-21T06:00:00.000Z" }),
		);
		sqlite
			.prepare(
				"UPDATE work_interactions SET created_at='2026-08-01T00:00:00.000Z', target_type='tedi' WHERE id='untargeted'",
			)
			.run();
		expect(await sweep(f)).toMatchObject({ observed: 1, expired: 1 });
		expect(statusOf(sqlite, "mine")).toBe("expired");
		expect(noteFor(sqlite, "mine")?.cause).toBe("coordination_stale");
		for (const id of ["other-target", "other-type", "untargeted"])
			expect(statusOf(sqlite, id)).toBe("open");
	});
	it("reads the coordination window from the organization's active policy pack", async () => {
		const f = sweepFixture();
		const { sqlite } = f;
		sqlite
			.prepare(
				"UPDATE work_interactions SET kind='coordination', target_type='user', target_id='sam', created_at='2026-08-21T05:00:00.000Z'",
			)
			.run();
		const pack = sqlite.prepare(
			"INSERT INTO policy_packs (id,organization_id,name,slug,scope,status,version,definition) VALUES (?,?,?,?,?,?,?,?)",
		);
		pack.run(
			"old",
			"org",
			"Org",
			"org",
			"organization",
			"active",
			1,
			JSON.stringify({ governancePolicy: { coordinationTtlHours: 100 } }),
		);
		expect((await sweep(f)).expired).toBe(0);
		pack.run(
			"new",
			"org",
			"Org",
			"org-2",
			"organization",
			"active",
			2,
			JSON.stringify({ governancePolicy: { coordinationTtlHours: 6 } }),
		);
		expect((await sweep(f, "2026-08-21T12:01:00.000Z")).expired).toBe(4);
	});
	it("expires due proposals and legacy unanswered proposals after fourteen days", async () => {
		const f = sweepFixture();
		const { sqlite } = f;
		const metadata = JSON.stringify({ schema: "tedix.work-proposal.v1" });
		sqlite
			.prepare(
				"UPDATE work_interactions SET kind='handoff',metadata=?,expires_at=? WHERE id='mine'",
			)
			.run(metadata, NOW);
		sqlite
			.prepare(
				"UPDATE work_interactions SET kind='handoff',metadata=?,created_at=? WHERE id='other-target'",
			)
			.run(metadata, "2026-08-07T12:00:00.000Z");
		sqlite
			.prepare(
				"UPDATE work_interactions SET kind='handoff',metadata=?,created_at=? WHERE id='other-type'",
			)
			.run(metadata, "2026-08-07T12:00:00.001Z");
		expect((await sweep(f)).expired).toBe(3);
		const open = await listWorkInteractionInbox(f.db, {
			orgId: "org",
			states: ["open"],
			observedAt: NOW,
		});
		expect(open.data.map((r) => r.request.id)).not.toContain("mine");
	});
	it("retires legacy unavailable captures but preserves classified requests", async () => {
		const f = sweepFixture();
		const { sqlite } = f;
		for (const [id, status] of [
			["mine", "unavailable"],
			["other-target", "ok"],
		])
			sqlite.prepare("UPDATE work_interactions SET metadata=? WHERE id=?").run(
				JSON.stringify({
					schema: "tedix.decision-capture.v1",
					triage: { status },
				}),
				id!,
			);
		expect((await sweep(f)).expired).toBe(1);
		expect(
			sqlite.prepare("SELECT COUNT(*) AS n FROM work_item_comments").get()?.n,
		).toBe(0);
	});
	function oldPerson(f: ReturnType<typeof fixture>, kind = "question") {
		f.sqlite
			.prepare(
				"UPDATE work_interactions SET target_type='user', target_id='human',kind=?,created_at='2026-08-01T00:00:00.000Z'",
			)
			.run(kind);
	}
	const tick = (f: ReturnType<typeof fixture>, minute = 0, limit = 100) => {
		armInteractionGuards(f.sqlite);
		return sweepObsoleteWorkInteractions(f.db, {
			now: new Date(Date.parse(NOW) + minute * 60000).toISOString(),
			limit,
		});
	};
	it("builds expiry receipts with exact-ID probes instead of scanning tenant history", async () => {
		const f = sweepFixture();
		oldPerson(f);
		const plans: string[] = [];
		f.db = createDbQueryClient(
			createD1Facade(f.sqlite, {
				onPrepare(query) {
					if (!query.startsWith('insert into "audit_events"')) return;
					plans.push(
						...f.sqlite
							.prepare(`EXPLAIN QUERY PLAN ${query}`)
							.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
							.map((row) => String(row.detail)),
					);
				},
			}),
		);
		expect((await tick(f)).expired).toBe(0);
		expect((await tick(f, 1)).expired).toBe(4);
		expect(plans).toContainEqual(
			expect.stringMatching(
				/SEARCH expired USING INDEX .* \(org_id=\? AND id=\?\)/,
			),
		);
		expect(
			plans.some(
				(plan) =>
					/(?:SCAN|SEARCH) (?:expired|work_interactions)\b/.test(plan) &&
					!/\bid=\?\)/.test(plan),
			),
		).toBe(false);
	});
	it.each(["question", "input", "handoff"])(
		"stages %s expiry with exact durable ids, then enforces once",
		async (kind) => {
			const f = sweepFixture();
			oldPerson(f, kind);
			expect(await tick(f)).toMatchObject({
				expired: 0,
				candidates: 4,
				dryRun: 1,
				writes: 3,
			});
			let receipts = await expiryReceipts(f.sqlite);
			expect(receipts[0]?.metadata).toMatchObject({
				mode: "dry_run",
				expiredIds: [],
				candidateIds: expect.arrayContaining([
					"mine",
					"other-type",
					"other-target",
					"untargeted",
				]),
			});
			expect(await tick(f, 1)).toMatchObject({
				expired: 4,
				dryRun: 0,
				writes: 11,
			});
			receipts = await expiryReceipts(f.sqlite);
			expect(receipts[0]?.metadata).toMatchObject({
				mode: "enforce",
				expiredIds: expect.arrayContaining([
					"mine",
					"other-type",
					"other-target",
					"untargeted",
				]),
			});
			expect(await tick(f, 1)).toMatchObject({ expired: 0, writes: 0 });
			expect(await expiryReceipts(f.sqlite)).toHaveLength(2);
			expect(await expiryReceipts(f.sqlite, "other")).toEqual([]);
		},
	);
	it.each([
		[{ protectedEffects: ["consent"] }, "Review"],
		[{ protectedEffects: ["money"] }, "Review"],
		[{ protectedEffects: ["production"] }, "Review"],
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
			const f = sweepFixture();
			oldPerson(f, "handoff");
			f.sqlite
				.prepare(
					"UPDATE work_interactions SET metadata=?, subject=?, expires_at=?",
				)
				.run(JSON.stringify(metadata), subject, NOW);
			expect((await sweep(f)).expired).toBe(0);
			expect(
				f.sqlite
					.prepare(
						"SELECT COUNT(*) n FROM work_interactions WHERE status='open'",
					)
					.get()?.n,
			).toBe(4);
		},
	);
	it.each([
		["due_at", "2026-08-20T00:00:00.000Z", {}],
		["due_at", "2026-08-22T00:00:00.000Z", {}],
		["due_at", null, { scheduledFor: "2026-08-22T00:00:00.000Z" }],
		["due_at", null, { showAfter: "2026-08-21T13:00:00.000Z" }],
		["due_at", null, { deadline: "2026-08-22" }],
		[
			"due_at",
			null,
			{ followThrough: { snoozedUntil: "2026-08-22T00:00:00.000Z" } },
		],
	])(
		"preserves due-dated and future scheduled requests: %s %s %j",
		async (_field, dueAt, metadata) => {
			const f = sweepFixture();
			oldPerson(f);
			f.sqlite
				.prepare(
					"UPDATE work_interactions SET due_at=?,metadata=?,expires_at=?",
				)
				.run(dueAt, JSON.stringify(metadata), NOW);
			expect((await sweep(f)).expired).toBe(0);
		},
	);
	it("uses seven days exactly, accepts per-org request settings, and ignores invalid settings", async () => {
		expect(
			parseKernelGovernancePolicy({
				requestTtlHours: 6,
				coordinationTtlHours: 48,
			}),
		).toMatchObject({ requestTtlHours: 6, coordinationTtlHours: 48 });
		expect(
			parseKernelGovernancePolicy({ requestTtlHours: Infinity }),
		).not.toHaveProperty("requestTtlHours");
		const f = sweepFixture();
		oldPerson(f);
		f.sqlite.exec(
			"UPDATE work_interactions SET created_at='2026-08-14T12:00:00.001Z'; UPDATE work_interactions SET created_at='2026-08-14T12:00:00.000Z' WHERE id='mine'",
		);
		expect((await sweep(f)).expired).toBe(1);
		f.sqlite
			.prepare(
				"INSERT INTO policy_packs (id,organization_id,name,slug,scope,status,version,definition) VALUES ('p','org','Org','org','organization','active',1,?)",
			)
			.run(JSON.stringify({ governancePolicy: { requestTtlHours: 6 } }));
		expect((await sweep(f, "2026-08-21T12:01:00.000Z")).expired).toBe(3);
	});
	it("does not retire requests with non-resolving answers, even on terminal Work", async () => {
		const f = sweepFixture();
		oldPerson(f);
		f.sqlite.exec(
			"INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status) VALUES ('m','org','human','human','human@example.test','active')",
		);
		f.sqlite.exec(
			"UPDATE work_items SET disposition='completed'; INSERT INTO work_interaction_responses(id,org_id,interaction_id,responder_type,responder_id,response_kind,body,resolves_request,resolved_request_version,resolution_fence,responded_at) VALUES ('r','org','mine','user','human','answer','Already answered',0,2,'reply','2026-08-02T00:00:00.000Z')",
		);
		expect((await sweep(f)).expired).toBe(3);
		expect(statusOf(f.sqlite, "mine")).toBe("open");
	});
	it("counts every write against one global budget and rotates past more than fifty organizations", async () => {
		const f = sweepFixture();
		oldPerson(f);
		for (let i = 0; i < 55; i++) {
			const id = `tenant-${String(i).padStart(2, "0")}`;
			f.sqlite
				.prepare("INSERT INTO organizations(id,name,slug) VALUES (?,?,?)")
				.run(id, id, id);
			f.sqlite
				.prepare(
					"INSERT INTO work_items(admission_spec_revision,id,org_id,title,created_at) VALUES ('test',?,?,?,?)",
				)
				.run(id, id, id, NOW);
			f.sqlite
				.prepare(
					"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES (?,?,?,'question','Review','?','system','tedix','user','human','2026-08-01T00:00:00.000Z')",
				)
				.run(id, id, id);
		}
		for (let i = 0; i < 120; i++)
			expect((await tick(f, i, 7)).writes).toBeLessThanOrEqual(7);
		expect(statusOf(f.sqlite, "tenant-54")).toBe("expired");
		const receipts = f.sqlite
			.prepare(
				"SELECT metadata FROM audit_events WHERE action='interaction.expiry.run'",
			)
			.all();
		const expired = receipts.flatMap(
			(row) => JSON.parse(String(row.metadata)).expiredIds,
		);
		expect(new Set(expired).size).toBe(59);
		expect(expired).toHaveLength(59);
	});
	it("advances past a full protected page so eligible requests do not starve", async () => {
		const f = sweepFixture();
		oldPerson(f);
		f.sqlite
			.prepare("UPDATE work_interactions SET metadata=?")
			.run(JSON.stringify({ protectedEffects: ["money"] }));
		for (let i = 0; i < 105; i++)
			f.sqlite
				.prepare(
					"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES (?,'org','work','question','Review','?','system','tedix','user','human','2026-08-01T00:00:00.000Z',?)",
				)
				.run(
					`z-${String(i).padStart(3, "0")}`,
					i === 104 ? "{}" : JSON.stringify({ protectedEffects: ["money"] }),
				);
		for (let i = 0; i < 4; i++) await tick(f, i);
		expect(statusOf(f.sqlite, "z-104")).toBe("expired");
	});
	it.each(["answer", "snooze", "version"])(
		"rechecks a racing %s at mutation time and receipts only actual changes",
		async (race) => {
			const f = sweepFixture();
			oldPerson(f);
			f.sqlite.exec(
				"INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status) VALUES ('m','org','human','human','human@example.test','active')",
			);
			f.sqlite.exec(
				"UPDATE work_interactions SET creator_type='external_agent'",
			);
			let raced = false;
			const db = createDbQueryClient(
				createD1Facade(f.sqlite, {
					onPrepare(query) {
						if (!raced && query.startsWith('update "work_interactions"')) {
							raced = true;
							if (race === "answer")
								f.sqlite.exec(
									"INSERT INTO work_interaction_responses(id,org_id,interaction_id,responder_type,responder_id,response_kind,body,resolves_request,resolved_request_version,resolution_fence,responded_at) VALUES ('r','org','mine','user','human','answer','Answered',0,2,'reply','2026-08-02T00:00:00.000Z')",
								);
							if (race === "snooze")
								f.sqlite
									.prepare(
										"UPDATE work_interactions SET metadata=? WHERE id='mine'",
									)
									.run(
										JSON.stringify({
											followThrough: {
												snoozedUntil: "2026-08-22T00:00:00.000Z",
											},
										}),
									);
							if (race === "version")
								f.sqlite.exec(
									"UPDATE work_interactions SET status='cancelled',version=version+1,resolution_fence='cancel',cancelled_at='2026-08-21T11:00:00.000Z' WHERE id='mine'",
								);
						}
					},
				}),
			);
			armInteractionGuards(f.sqlite);
			expect(
				(
					await sweepObsoleteWorkInteractions(db, {
						now: NOW,
						limit: 100,
						dryRun: false,
					})
				).expired,
			).toBe(3);
			const receipt = (await expiryReceipts(f.sqlite))[0]!;
			expect(receipt.metadata?.expiredIds).not.toContain("mine");
		},
	);
	it("fences concurrent fires so their combined writes stay within one budget", async () => {
		const f = sweepFixture();
		oldPerson(f);
		armInteractionGuards(f.sqlite);
		const results = await Promise.all(
			[0, 0].map(() =>
				sweepObsoleteWorkInteractions(f.db, {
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
		expect(await expiryReceipts(f.sqlite)).toHaveLength(1);
	});

	it("rolls back expiration and cursors if durable receipt insertion fails", async () => {
		const f = sweepFixture();
		oldPerson(f);
		await tick(f);
		f.sqlite.exec(
			"CREATE TRIGGER fail_receipt BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'receipt failed'); END",
		);
		await expect(tick(f, 1)).rejects.toThrow();
		expect(statusOf(f.sqlite, "mine")).toBe("open");
		f.sqlite.exec("DROP TRIGGER fail_receipt");
		expect((await tick(f, 1)).expired).toBe(4);
	});
	it("restores only a recent receipted expiry for its recipient, once, retaining terminal history", async () => {
		const f = sweepFixture();
		oldPerson(f);
		f.sqlite.exec(
			"INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status) VALUES ('m','org','human','human','human@example.test','active'),('m2','org','other','other','other@example.test','active')",
		);
		const logs = new DatabaseSync(":memory:");
		logs.exec(schemaDdl(auditEvents));
		const bindings = {
			DB: createD1Facade(f.sqlite),
			LOGS_DB: createD1Facade(logs),
			WORKSPACE_RUNTIME: {
				async organizationAuditAppend(
					_org: string,
					events: OrganizationAuditEvent[],
				) {
					return { status: "live" as const, value: events };
				},
			},
		};
		const db = coreDb(bindings);
		f.db = db;
		await tick(f);
		await tick(f, 1);
		expect(await drainAuditDeliveryOutbox(db, bindings)).toBe(2);
		expect(
			f.sqlite
				.prepare(
					"SELECT count(*) n FROM audit_events WHERE action='interaction.expiry.run'",
				)
				.get(),
		).toEqual({ n: 0 });
		const receipt = (await expiryReceipts(logs))[0]!;
		const input = {
			orgId: "org",
			interactionId: "mine",
			receiptId: receipt.id,
			expectedVersion: 2,
			actor: { type: "user" as const, id: "human" },
			now: "2026-08-21T12:02:00.000Z",
		};
		await expect(
			restoreExpiredWorkInteraction(f.db, {
				...input,
				actor: { type: "user", id: "other" },
			}),
		).rejects.toThrow();
		await expect(
			restoreExpiredWorkInteraction(f.db, { ...input, expectedVersion: 3 }),
		).rejects.toThrow();
		await expect(
			restoreExpiredWorkInteraction(f.db, { ...input, receiptId: "missing" }),
		).rejects.toThrow();
		await expect(
			restoreExpiredWorkInteraction(f.db, {
				...input,
				now: "2026-08-29T00:00:00.000Z",
			}),
		).rejects.toThrow();
		const restored = await restoreExpiredWorkInteraction(f.db, input);
		expect(restored?.id).toMatch(/^[a-f0-9-]{36}$/);
		expect(statusOf(f.sqlite, restored!.id)).toBe("open");
		expect(statusOf(f.sqlite, "mine")).toBe("expired");
		expect(await restoreExpiredWorkInteraction(f.db, input)).toBeNull();
		expect(
			f.sqlite
				.prepare(
					"SELECT json_extract(metadata,'$.restoredFrom.receiptId') receipt FROM work_interactions WHERE id=?",
				)
				.get(restored!.id)?.receipt,
		).toBe(receipt.id);
		logs.close();
	});
	it.each(["question", "coordination"])(
		"offers guarded %s restore through the existing create surface",
		async (kind) => {
			const f = sweepFixture();
			oldPerson(f, kind);
			f.sqlite.exec(
				"INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status) VALUES ('m','org','human','human','human@example.test','active')",
			);
			if (kind === "coordination")
				f.sqlite.prepare("UPDATE work_interactions SET metadata=?").run(
					JSON.stringify({
						notification: { refreshedAt: "2026-08-01T00:00:00.000Z" },
					}),
				);
			await tick(f);
			await tick(f, 1);
			const receipt = (await expiryReceipts(f.sqlite))[0]!;
			for (const guard of deployedWorkInteractionGuards("insert"))
				f.sqlite.exec(guard);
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
			expect(restored.subject).toBe("Mine");
			expect(restored.kind).toBe(kind);
			expect(restored.creatorId).toBe("human");
			expect(restored.metadata.restoredFrom).toEqual({
				id: "mine",
				receiptId: receipt.id,
			});
			await tick(f, 3);
			expect(statusOf(f.sqlite, restored.id)).toBe("open");
		},
	);
	it("refuses to restore after the source Work closes", async () => {
		const f = sweepFixture();
		oldPerson(f);
		f.sqlite.exec(
			"INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status) VALUES ('m','org','human','human','human@example.test','active')",
		);
		await tick(f);
		await tick(f, 1);
		const receipt = (await expiryReceipts(f.sqlite))[0]!;
		f.sqlite.exec("UPDATE work_items SET disposition='completed'");
		await expect(
			restoreExpiredWorkInteraction(f.db, {
				orgId: "org",
				interactionId: "mine",
				receiptId: receipt.id,
				expectedVersion: 2,
				actor: { type: "user", id: "human" },
				now: "2026-08-21T12:02:00.000Z",
			}),
		).rejects.toThrow("active Work");
	});
});

it("reads old typed approvals before LIMIT while preserving the recipient fence", async () => {
	const { db, sqlite } = fixture();
	const insert = sqlite.prepare(
		`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES (?,'org','work','question','Review','?','system','tedix','tedi',?,?,?)`,
	);
	for (let i = 0; i < 60; i++) insert.run(`new-${i}`, "cto", NOW, "{}");
	insert.run(
		"approval",
		"cto",
		"2026-08-20T10:00:00.000Z",
		JSON.stringify({
			approvalOperation: "tests_write.CreateTestLink",
			approvalTarget: "viewer@example.com",
		}),
	);
	insert.run(
		"wrong-recipient",
		"cfo",
		NOW,
		JSON.stringify({
			approvalOperation: "write.Send",
			approvalTarget: "other",
		}),
	);
	insert.run(
		"incomplete",
		"cto",
		NOW,
		JSON.stringify({ approvalOperation: "write.Send" }),
	);
	const input = {
		orgId: "org",
		targetType: "tedi" as const,
		targetId: "cto",
		states: ["open" as const],
		limit: 1,
		observedAt: NOW,
	};
	expect(
		(await listWorkInteractionInbox(db, input)).data[0]?.request.id,
	).not.toBe("approval");
	const page = await listWorkInteractionInbox(db, {
		...input,
		decisionKind: "approval",
	});
	expect(page.data.map((row) => row.request.id)).toEqual(["approval"]);
	expect(page.hasMore).toBe(false);
});

it("refreshes CI alerts in their workflow scope and closes them on recovery", async () => {
	const { sqlite, db } = fixture();
	const event = {
		kind: "ci_red",
		repository: "example/repo",
		branch: "main",
		surface: "full-suite-hourly",
		sha: "a".repeat(40),
		occurredAt: "2026-08-21T11:00:00.000Z",
	};
	sqlite
		.prepare(
			"INSERT INTO projects (id,org_id,key,name,created_at) VALUES ('project','org','ci','Project','2026-08-21T12:00:00.000Z')",
		)
		.run();
	sqlite
		.prepare(
			"UPDATE work_items SET project_id='project',admission_spec_revision='test-project',version=version+1, metadata=? WHERE id='work'",
		)
		.run(JSON.stringify({ repositoryObserver: 1, event }));
	sqlite
		.prepare(
			"INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES ('alert','org','work','coordination','Red CI','Failed','tedi','owner','user','human',?)",
		)
		.run(NOW);
	sqlite.exec(`UPDATE work_interactions SET metadata='{"reason":"Failing checks need a decision after diagnosis","notification":{"state":"deferred","reason":"quiet_batch","deliverAt":"2026-08-21T17:00:00.000Z"}}' WHERE id='alert';
		INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
		SELECT 'real-question',org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,'{"reason":"Please check the diagnosis","refreshedAt":"2026-08-22T12:00:00.000Z"}' FROM work_interactions WHERE id='alert';`);
	// Production's update guards: an edit they reject fails here too.
	armInteractionGuards(sqlite);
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
	// Every red run of the period refreshes the same alert, so the coordination
	// expiry window restarts; subject, reason and version stay as created.
	for (const [sha, now] of [
		["b", "2026-08-21T14:00:00.000Z"],
		["c", "2026-08-21T15:00:00.000Z"],
		["c", "2026-08-21T16:00:00.000Z"],
	] as const) {
		const alerts = await refreshRepositoryCiAlerts(db, {
			...input,
			sha: sha.repeat(40),
			occurredAt: now,
			now,
		});
		expect(alerts).toHaveLength(1);
		expect(alerts[0]).toMatchObject({
			id: "alert",
			status: "open",
			version: 1,
			subject: "Red CI",
			metadata: {
				reason: "Failing checks need a decision after diagnosis",
				notification: { state: "deferred", refreshedAt: now },
			},
		});
	}
	// 25 h after creation but 21 h after the last red: the alert stays open.
	expect(
		await sweepObsoleteWorkInteractions(db, {
			now: "2026-08-22T13:00:00.000Z",
			limit: 100,
		}),
	).toMatchObject({ observed: 0, expired: 0 });
	const [recovered] = await refreshRepositoryCiAlerts(db, {
		...input,
		green: true,
	});
	expect(recovered).toMatchObject({
		id: "alert",
		status: "cancelled",
		cancelledAt: NOW,
		version: 2,
		metadata: {
			reason: "Failing checks need a decision after diagnosis",
			notification: { refreshedAt: "2026-08-21T16:00:00.000Z" },
		},
	});
	expect(await refreshRepositoryCiAlerts(db, input)).toEqual([]);
	expect(
		sqlite
			.prepare("SELECT status FROM work_interactions WHERE id='real-question'")
			.get()?.status,
	).toBe("open");
	sqlite.close();
});

it.each([false, true])(
	"guards concurrent first CI alerts and ignores a late still-red report after green (active attempt: %s)",
	async (active) => {
		const { sqlite, db } = fixture();
		sqlite.exec(
			"INSERT INTO organization_members (id,organization_id,user_id,descope_user_id,email,status) VALUES ('member','org','human','human','human@example.test','active'); INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('owner','org','Worker','worker','active'); INSERT INTO projects (id,org_id,key,name,created_at) VALUES ('project','org','ci','Project','2026-08-21T12:00:00.000Z');",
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
		const metadata = JSON.stringify({
			repositoryObserver: 1,
			event: { ...p, kind: "ci_red" },
		});
		sqlite
			.prepare(
				"UPDATE work_items SET project_id='project',admission_spec_revision='test-project',version=version+1,metadata=? WHERE id='work'",
			)
			.run(metadata);
		sqlite
			.prepare(
				"INSERT INTO work_items (admission_spec_revision,id,org_id,project_id,title,created_at,metadata) VALUES ('test','work-2','org','project','Red CI',?,?)",
			)
			.run(
				NOW,
				JSON.stringify({
					repositoryObserver: 1,
					event: { ...p, sha: "b".repeat(40), kind: "ci_red" },
				}),
			);
		armInteractionGuards(sqlite);
		await Promise.all([
			createRepositoryCiAlert(db, { ...p, id: "first", workItemId: "work" }),
			createRepositoryCiAlert(db, {
				...p,
				sha: "b".repeat(40),
				id: "second",
				workItemId: "work-2",
			}),
		]);
		expect(
			sqlite
				.prepare(
					"SELECT count(*) AS n FROM work_interactions WHERE status='open' AND id IN ('first','second')",
				)
				.get()?.n,
		).toBe(1);
		if (active) {
			// Seeds a running Attempt without replaying admission.
			sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
			sqlite
				.prepare(
					"INSERT INTO work_attempts (id,org_id,work_item_id,attempt_number,runtime_state,started_at,heartbeat_at,executor_type,executor_id) VALUES ('attempt','org','work-2',1,'running',?,?,'tedi','owner')",
				)
				.run(NOW, NOW);
		}
		const later = "2026-08-21T13:00:00.000Z";
		const [refreshed] = await refreshRepositoryCiAlerts(db, {
			...p,
			sha: "c".repeat(40),
			green: false,
			now: later,
		});
		expect(refreshed?.metadata).toMatchObject({
			notification: { refreshedAt: later },
		});
		await settleRecoveredRepositoryCiObservations(db, p);
		expect(
			await refreshRepositoryCiAlerts(db, { ...p, green: true }),
		).toMatchObject([{ id: refreshed?.id, status: "cancelled" }]);
		await createRepositoryCiAlert(db, {
			...p,
			id: "late",
			workItemId: "work-2",
		});
		expect(
			sqlite
				.prepare(
					"SELECT count(*) AS n FROM work_interactions WHERE status='open' AND creator_id='owner'",
				)
				.get()?.n,
		).toBe(0);
		expect(
			sqlite
				.prepare("SELECT disposition FROM work_items WHERE id='work-2'")
				.get()?.disposition,
		).toBe(active ? "proposed" : "cancelled");
		sqlite.close();
	},
);

it.each(["user", "system", "tedi", "external_agent"])(
	"snoozes only the recipient's current open %s card and wakes at the exact time under deployed guards",
	async (creatorType) => {
		const { sqlite, db } = fixture();
		sqlite.exec(
			"INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status) VALUES ('m','org','human','human','human@example.test','active'),('o','org','other','other','other@example.test','active'); UPDATE work_interactions SET target_type='user',target_id='human',metadata='{}' WHERE id='mine'",
		);
		sqlite
			.prepare("UPDATE work_interactions SET metadata=? WHERE id='mine'")
			.run(
				JSON.stringify({
					followThrough: { reviewAt: "2026-08-25T00:00:00.000Z" },
				}),
			);
		sqlite
			.prepare("UPDATE work_interactions SET creator_type=? WHERE id='mine'")
			.run(creatorType);
		armInteractionGuards(sqlite);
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
			expect(() =>
				sqlite.exec(
					"UPDATE work_interactions SET metadata=json_set(metadata,'$.followThrough.reviewAt','2030-01-01T00:00:00Z','$.followThrough.snoozedUntil','2030-01-01T00:00:00Z') WHERE id='mine'",
				),
			).toThrow();
		}
		expect(() =>
			sqlite.exec(
				"UPDATE work_interactions SET prompt='Changed ask',metadata=json_set(metadata,'$.followThrough.snoozedUntil','2030-01-01T00:00:00Z') WHERE id='mine'",
			),
		).toThrow();
		const row = await snoozeWorkInteraction(db, params);
		expect(row.status).toBe("open");
		expect(row.version).toBe(1);
		expect(row.metadata.followThrough).toEqual({
			reviewAt: "2026-08-25T00:00:00.000Z",
			snoozedUntil: params.until,
		});
		const inbox = (at: string) =>
			listWorkInteractionInbox(db, {
				orgId: "org",
				targetType: "user",
				targetId: "human",
				observedAt: at,
				states: ["open"],
				limit: 1,
			});
		expect((await inbox(NOW)).data).toEqual([]);
		expect((await inbox("2026-08-22T08:59:59.999Z")).data).toEqual([]);
		expect((await inbox(params.until)).data.map((r) => r.request.id)).toEqual([
			"mine",
		]);
		expect(
			sqlite
				.prepare("SELECT count(*) AS n FROM work_interaction_responses")
				.get()?.n,
		).toBe(0);
		sqlite.close();
	},
);

it("returns the latest resolved related answer only within the same tenant and recipient", async () => {
	const { sqlite, db } = fixture();
	// Seeds resolved history and flips it directly, bypassing the live response guards.
	sqlite.exec(
		"DROP TRIGGER work_interaction_response_insert_guard; DROP TRIGGER work_interaction_response_immutable_update",
	);
	sqlite.exec(`INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
 VALUES ('previous','org','work','question','resolved','Previous choice','?','system','tedix','tedi','cto','2026-08-20T00:00:00Z'),
 ('private','org','work','question','resolved','Private choice','?','system','tedix','tedi','cfo','2026-08-20T00:00:00Z');
 INSERT INTO work_interaction_responses(id,org_id,interaction_id,response_kind,body,responder_type,responder_id,resolves_request,responded_at,resolved_request_version,resolution_fence)
 VALUES ('answer','org','previous','answer','Use the existing service','tedi','cto',1,'2026-08-21T10:00:00.000Z',1,'a'),
 ('secret','org','private','answer','Private answer','tedi','cfo',1,'2026-08-21T11:00:00.000Z',1,'b');`);
	const readDecision = async () => {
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
	const read = async () => (await readDecision())?.requestId ?? null;
	const first = await readDecision();
	expect(first).toEqual({
		requestId: "previous",
		subject: "Previous choice",
		body: "Use the existing service",
		decidedAt: "2026-08-21T10:00:00.000Z",
	});

	sqlite.exec(
		"INSERT INTO work_items(admission_spec_revision,id,org_id,title,created_at) VALUES ('test','another','org','Other work','2026-08-20T00:00:00Z'); UPDATE work_interactions SET work_item_id='another' WHERE id='previous'",
	);
	expect(await read()).toBeNull();
	for (const id of ["mine", "previous"])
		sqlite.prepare("UPDATE work_interactions SET metadata=? WHERE id=?").run(
			JSON.stringify({
				decisionSources: [
					{ kind: "email_thread", id: "thread", tediId: "owner" },
				],
			}),
			id,
		);
	expect(await read()).toBe("previous");
	sqlite
		.prepare("UPDATE work_interactions SET metadata=? WHERE id='previous'")
		.run(
			JSON.stringify({
				decisionSources: [
					{ kind: "email_thread", id: "thread", tediId: "other-owner" },
				],
			}),
		);
	expect(await read()).toBeNull();
	sqlite.exec(
		"INSERT INTO projects(id,org_id,key,name,created_at) VALUES ('project','org','test','Example','2026-08-20T00:00:00Z'); UPDATE work_interactions SET project_id='project' WHERE id IN ('mine','previous')",
	);
	// A shared project alone does not make an earlier answer related.
	expect(await read()).toBeNull();
	for (const [card, previous, expected] of [
		[
			{ decisionDeck: { sources: [{ kind: "email_thread", id: "thread" }] } },
			{
				decisionSources: [{ kind: "email_thread", id: "thread", tediId: null }],
			},
			"previous",
		],
		[
			{
				decisionSources: [
					null,
					"invalid",
					{ kind: "email_thread", id: "thread" },
				],
			},
			{ decisionSources: [{ kind: "email_thread", id: "thread" }] },
			"previous",
		],
		[{ decisionSources: "invalid" }, { decisionSources: "invalid" }, null],
	] as const) {
		sqlite
			.prepare("UPDATE work_interactions SET metadata=? WHERE id='mine'")
			.run(JSON.stringify(card));
		sqlite
			.prepare("UPDATE work_interactions SET metadata=? WHERE id='previous'")
			.run(JSON.stringify(previous));
		expect(await read()).toBe(expected);
	}
	sqlite.exec(`UPDATE work_interactions
		SET metadata='{"decisionSources":[{"kind":"email_thread","id":"thread"}]}'
		WHERE id IN ('mine','previous')`);
	expect(await read()).toBe("previous");
	for (const [change, expected] of [
		["UPDATE work_interactions SET status='open' WHERE id='previous'", null],
		[
			"UPDATE work_interactions SET status='resolved' WHERE id='previous'",
			"previous",
		],
		["UPDATE work_interactions SET target_id='cfo' WHERE id='previous'", null],
		[
			"UPDATE work_interactions SET target_id='cto' WHERE id='previous'",
			"previous",
		],
		[
			"UPDATE work_interaction_responses SET resolves_request=0 WHERE id='answer'",
			null,
		],
		[
			"UPDATE work_interaction_responses SET resolves_request=1 WHERE id='answer'",
			"previous",
		],
	] as const) {
		sqlite.exec(change);
		expect(await read()).toBe(expected);
	}
	sqlite.close();
});

it("keeps the prior-answer scan out of shared inbox reads", async () => {
	const { sqlite } = fixture();
	const queries: string[] = [];
	const db = createDbQueryClient(
		createD1Facade(sqlite, { onPrepare: (query) => queries.push(query) }),
	);
	await listWorkInteractionInbox(db, {
		orgId: "org",
		targetType: "tedi",
		targetId: "cto",
		observedAt: NOW,
		states: ["open"],
	});
	expect(
		queries.some((query) => query.includes("work_interactions prior")),
	).toBe(false);
	sqlite.close();
});

it("finds older related requests by answer time beyond 500 newer unrelated requests", async () => {
	const { sqlite, db } = fixture();
	sqlite.exec("PRAGMA foreign_keys = OFF");
	// Seeds resolved history directly, bypassing the live response guard.
	sqlite.exec("DROP TRIGGER work_interaction_response_insert_guard");
	sqlite.exec(
		"INSERT INTO work_items(admission_spec_revision,id,org_id,title,created_at) VALUES ('test','unrelated','org','Other work','2026-01-01')",
	);
	const insert = sqlite.prepare(`INSERT INTO work_interactions
		(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
		VALUES (?,'org',?,'question','resolved','Previous choice','?','system','tedix','tedi','cto',?)`);
	insert.run("old-request", "work", "2026-01-01");
	insert.run("new-request", "work", "2026-02-01");
	for (let i = 0; i < 501; i++) {
		insert.run(`unrelated-${i}`, "unrelated", "2026-03-01");
	}
	sqlite.exec(`INSERT INTO work_interaction_responses
		(id,org_id,interaction_id,response_kind,body,responder_type,responder_id,resolves_request,responded_at,resolved_request_version,resolution_fence)
		VALUES ('answer-a','org','new-request','answer','Earlier answer','tedi','cto',1,'2026-08-01',1,'a'),
		('answer-z','org','old-request','answer','Latest answer','tedi','cto',1,'2026-08-20',1,'z')`);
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
	expect(
		decisions.find((row) => row.interactionId === "mine")?.decision,
	).toEqual({
		requestId: "old-request",
		subject: "Previous choice",
		body: "Latest answer",
		decidedAt: "2026-08-20",
	});
	sqlite.close();
});

it("atomically reuses an equivalent open ask without merging different evidence, recipients or answered asks", async () => {
	const { db, sqlite } = fixture();
	sqlite.exec(
		"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('worker','org','Worker','worker','active'),('other','org','Other','other','active')",
	);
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
		createWorkInteraction(db, { ...input, id: "retry" }),
	]);
	expect(a.id).toBe(b.id);
	expect(
		await createWorkInteraction(db, {
			...input,
			id: "other-session",
			creator: { ...input.creator, sessionId: "private-session" },
		}),
	).toMatchObject({ id: "other-session" });
	expect(
		await createWorkInteraction(db, {
			...input,
			id: "different-evidence",
			metadata: { evidenceRefs: ["attempt:two"] },
		}),
	).toMatchObject({ id: "different-evidence" });
	expect(
		await createWorkInteraction(db, {
			...input,
			id: "different-target",
			targetId: "other",
		}),
	).toMatchObject({ id: "different-target" });
	sqlite.exec(
		"UPDATE work_interactions SET status='resolved' WHERE id='repair'",
	);
	expect(
		await createWorkInteraction(db, { ...input, id: "new-ask" }),
	).toMatchObject({ id: "new-ask", status: "open" });
});

describe("structured interaction clearing conditions", () => {
	const blockerId = "00000000-0000-4000-8000-000000000001";
	function clearingFixture(kind = "blocker_resolved") {
		const { sqlite, db } = fixture();
		sqlite.exec(
			"INSERT INTO organizations (id,name,slug) VALUES ('other','Other','other')",
		);
		sqlite
			.prepare(
				"INSERT INTO work_items (admission_spec_revision,id,org_id,title,created_at) VALUES ('test',?,'org','Blocker',?)",
			)
			.run(blockerId, NOW);
		const insert = sqlite.prepare(`INSERT INTO work_interactions
			(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			VALUES (?,'org','work','question','Restore access','Probe the connection',?,'author','user','human',?,?)`);
		for (const creator of ["system", "tedi", "external_agent", "user"])
			insert.run(
				creator,
				creator,
				NOW,
				JSON.stringify({ resolveWhen: { kind, workItemId: blockerId } }),
			);
		return { sqlite, db };
	}

	it("closes machine asks only when the blocker is completed, with one note and receipt each", async () => {
		const { sqlite, db } = clearingFixture();
		armInteractionGuards(sqlite);
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "org",
				now: NOW,
				limit: 25,
			}),
		).toEqual({ closed: 0 });
		sqlite
			.prepare("UPDATE work_items SET disposition='completed' WHERE id=?")
			.run(blockerId);
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "other",
				now: NOW,
				limit: 25,
			}),
		).toEqual({ closed: 0 });
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "org",
				targetId: "other",
				now: NOW,
				limit: 25,
			}),
		).toEqual({ closed: 0 });
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "org",
				targetType: "tedi",
				targetId: "human",
				now: NOW,
				limit: 25,
			}),
		).toEqual({ closed: 0 });
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "org",
				targetType: "user",
				targetId: "human",
				now: NOW,
				limit: 2,
			}),
		).toEqual({ closed: 2 });
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "org",
				now: NOW,
				limit: 25,
			}),
		).toEqual({ closed: 1 });
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "org",
				now: NOW,
				limit: 25,
			}),
		).toEqual({ closed: 0 });
		expect(
			sqlite
				.prepare("SELECT status,version FROM work_interactions WHERE id='user'")
				.get(),
		).toMatchObject({ status: "open", version: 1 });
		expect(
			sqlite
				.prepare(
					"SELECT count(*) n FROM work_item_comments WHERE body LIKE '%blocker Work is completed%'",
				)
				.get()?.n,
		).toBe(3);
		expect(
			sqlite
				.prepare(
					"SELECT count(*) n FROM audit_events WHERE action='work.interaction.condition_cleared'",
				)
				.get()?.n,
		).toBe(3);
		expect(
			sqlite.prepare("SELECT count(*) n FROM work_interaction_responses").get()
				?.n,
		).toBe(0);
		sqlite.close();
	});

	it("requires CI recovery evidence rather than Work completion", async () => {
		const { sqlite, db } = clearingFixture("ci_green");
		sqlite
			.prepare(
				"UPDATE work_items SET disposition='completed',metadata=? WHERE id=?",
			)
			.run(
				JSON.stringify({ repositoryObserver: 1, event: { kind: "ci_red" } }),
				blockerId,
			);
		armInteractionGuards(sqlite);
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "org",
				now: NOW,
				limit: 25,
			}),
		).toEqual({ closed: 0 });
		sqlite.prepare("UPDATE work_items SET metadata=? WHERE id=?").run(
			JSON.stringify({
				repositoryObserver: 1,
				event: { kind: "ci_red" },
				ciRecoveredAt: NOW,
			}),
			blockerId,
		);
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "org",
				now: NOW,
				limit: 25,
			}),
		).toEqual({ closed: 3 });
		expect(
			sqlite
				.prepare(
					"SELECT count(*) n FROM work_item_comments WHERE body LIKE '%CI checks are green%'",
				)
				.get()?.n,
		).toBe(3);
		expect(
			sqlite
				.prepare("SELECT status FROM work_interactions WHERE id='user'")
				.get()?.status,
		).toBe("open");
		sqlite.close();
	});

	it("keeps missing, cancelled and cross-tenant blockers unresolved", async () => {
		const { sqlite, db } = clearingFixture();
		armInteractionGuards(sqlite);
		sqlite
			.prepare("UPDATE work_items SET disposition='cancelled' WHERE id=?")
			.run(blockerId);
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "org",
				now: NOW,
				limit: 25,
			}),
		).toEqual({ closed: 0 });
		sqlite
			.prepare(
				"UPDATE work_items SET org_id='other',disposition='completed' WHERE id=?",
			)
			.run(blockerId);
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "org",
				now: NOW,
				limit: 25,
			}),
		).toEqual({ closed: 0 });
		sqlite.prepare("DELETE FROM work_items WHERE id=?").run(blockerId);
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "org",
				now: NOW,
				limit: 25,
			}),
		).toEqual({ closed: 0 });
		sqlite.close();
	});
});

it("rolls back automatic closure when its note cannot be recorded", async () => {
	const { sqlite, db } = fixture();
	sqlite.exec(
		"INSERT INTO organizations (id,name,slug) VALUES ('other','Other','other')",
	);
	const blockerId = "00000000-0000-4000-8000-000000000002";
	sqlite
		.prepare(
			"INSERT INTO work_items (admission_spec_revision,id,org_id,title,disposition,created_at) VALUES ('test',?,'org','Probe','completed',?)",
		)
		.run(blockerId, NOW);
	sqlite
		.prepare("UPDATE work_interactions SET metadata=? WHERE id='untargeted'")
		.run(
			JSON.stringify({
				resolveWhen: { kind: "blocker_resolved", workItemId: blockerId },
			}),
		);
	sqlite.exec(
		"CREATE TRIGGER reject_closure_note BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'note unavailable'); END",
	);
	armInteractionGuards(sqlite);
	await expect(
		reconcileWorkInteractionConditions(db, {
			orgId: "org",
			now: NOW,
			limit: 25,
		}),
	).rejects.toThrow();
	expect(
		sqlite
			.prepare(
				"SELECT status,version FROM work_interactions WHERE id='untargeted'",
			)
			.get(),
	).toMatchObject({ status: "open", version: 1 });
	expect(
		sqlite.prepare("SELECT count(*) n FROM work_item_comments").get()?.n,
	).toBe(0);
	sqlite.close();
});

it("attaches a condition to a machine blocker ask and rejects foreign conditions", async () => {
	const { db, sqlite } = fixture();
	sqlite.exec(
		"INSERT INTO organizations (id,name,slug) VALUES ('other','Other','other')",
	);
	sqlite.exec(
		"INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('worker','org','Worker','worker','active')",
	);
	const blockerId = "00000000-0000-4000-8000-000000000003";
	sqlite
		.prepare(
			"INSERT INTO work_items (admission_spec_revision,id,org_id,title,created_at) VALUES ('test',?,'org','Access probe',?)",
		)
		.run(blockerId, NOW);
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
	).rejects.toThrow("Invalid interaction clearing condition");
	sqlite
		.prepare("UPDATE work_items SET org_id='other' WHERE id=?")
		.run(blockerId);
	await expect(
		createWorkInteraction(db, { ...input, id: "foreign" }),
	).rejects.toThrow();
	sqlite.close();
});

it.each(["blocker_resolved", "ci_green"])(
	"reconciles legacy machine asks from their structured %s source",
	async (kind) => {
		const { db, sqlite } = fixture();
		const id = "00000000-0000-4000-8000-000000000004";
		sqlite
			.prepare(
				"INSERT INTO work_items (admission_spec_revision,id,org_id,title,disposition,created_at,metadata) VALUES ('test',?,'org','Recovered','completed',?,?)",
			)
			.run(
				id,
				NOW,
				JSON.stringify({
					repositoryObserver: 1,
					event: { kind: "ci_red" },
					ciRecoveredAt: NOW,
				}),
			);
		const meta =
			kind === "ci_green"
				? { reason: "Failing checks need a decision after diagnosis" }
				: { blockerWorkItemId: id };
		const insert = sqlite.prepare(
			"INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES (?,'org',?,'coordination','Recovered source','Details',?,'author','user','human',?,?)",
		);
		insert.run("legacy-machine", id, "system", NOW, JSON.stringify(meta));
		insert.run("legacy-human", id, "user", NOW, JSON.stringify(meta));
		armInteractionGuards(sqlite);
		expect(
			await reconcileWorkInteractionConditions(db, {
				orgId: "org",
				now: NOW,
				limit: 25,
			}),
		).toEqual({ closed: 1 });
		expect(
			sqlite
				.prepare("SELECT status FROM work_interactions WHERE id='legacy-human'")
				.get()?.status,
		).toBe("open");
		expect(
			sqlite.prepare("SELECT body FROM work_item_comments").get()?.body,
		).toContain(
			kind === "ci_green" ? "CI checks are green" : "blocker Work is completed",
		);
		sqlite.close();
	},
);

it("keeps captured ask subjects out of shared Work closure comments", async () => {
	const { db, sqlite } = fixture();
	const id = "00000000-0000-4000-8000-000000000005";
	sqlite
		.prepare(
			"INSERT INTO work_items (admission_spec_revision,id,org_id,title,disposition,created_at) VALUES ('test',?,'org','Blocker','completed',?)",
		)
		.run(id, NOW);
	sqlite
		.prepare(
			"UPDATE work_interactions SET subject='Private captured question',metadata=? WHERE id='untargeted'",
		)
		.run(
			JSON.stringify({
				schema: "tedix.decision-capture.v1",
				resolveWhen: { kind: "blocker_resolved", workItemId: id },
			}),
		);
	armInteractionGuards(sqlite);
	expect(
		await reconcileWorkInteractionConditions(db, {
			orgId: "org",
			now: NOW,
			limit: 25,
		}),
	).toEqual({ closed: 1 });
	expect(
		sqlite.prepare("SELECT count(*) n FROM work_item_comments").get()?.n,
	).toBe(0);
	expect(
		sqlite
			.prepare(
				"SELECT metadata FROM audit_events WHERE action='work.interaction.condition_cleared'",
			)
			.get()?.metadata,
	).toContain("blocker Work is completed");
	sqlite.close();
});

it("rotates bounded organization pages and resumes after wrapping", async () => {
	const { db, sqlite } = fixture();
	const insert = sqlite.prepare(
		"INSERT INTO work_interactions (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,created_at,metadata) VALUES (?,?,?,'question','Blocker cleared','Check Work','system','tedix',?,?)",
	);
	const workIds: string[] = [];
	for (let i = 0; i < 12; i++) {
		const org = `a${String(i).padStart(2, "0")}`;
		const work = `00000000-0000-4000-8000-${String(i + 100).padStart(12, "0")}`;
		workIds.push(work);
		sqlite
			.prepare("INSERT INTO organizations (id,name,slug) VALUES (?,?,?)")
			.run(org, org, org);
		sqlite
			.prepare(
				"INSERT INTO work_items (admission_spec_revision,id,org_id,title,disposition,created_at) VALUES ('test',?,?,'Blocker','completed',?)",
			)
			.run(work, org, NOW);
		insert.run(
			`paged-${org}`,
			org,
			work,
			NOW,
			JSON.stringify({
				resolveWhen: { kind: "blocker_resolved", workItemId: work },
			}),
		);
	}
	armInteractionGuards(sqlite);
	expect(
		await reconcileWorkInteractionConditions(db, { now: NOW, limit: 50 }),
	).toEqual({ closed: 10 });
	expect(
		await reconcileWorkInteractionConditions(db, { now: NOW, limit: 50 }),
	).toEqual({ closed: 0 });
	const firstWork = workIds[0]!;
	insert.run(
		"paged-extra",
		"a00",
		firstWork,
		NOW,
		JSON.stringify({
			resolveWhen: { kind: "blocker_resolved", workItemId: firstWork },
		}),
	);
	expect(
		await reconcileWorkInteractionConditions(db, {
			now: "2026-08-21T12:02:00.000Z",
			limit: 50,
		}),
	).toEqual({ closed: 2 });
	expect(
		await reconcileWorkInteractionConditions(db, {
			now: "2026-08-21T12:04:00.000Z",
			limit: 50,
		}),
	).toEqual({ closed: 1 });
	expect(
		sqlite
			.prepare(
				"SELECT count(*) n FROM work_interactions WHERE id LIKE 'paged-%' AND status='cancelled'",
			)
			.get()?.n,
	).toBe(13);
	sqlite.close();
});
