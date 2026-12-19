import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import {
	createApprovalRequest,
	ensurePaymentBudgetOverrideRequest,
} from "./approvals/create";
import { resolveApprovalRequest } from "./approvals/resolve";
import { ensureProvisionalPromotionApprovalRequest } from "@tedix/db/queries/provisional-outcomes";
import { instantiateOsBlueprint } from "./os-workspaces/instantiate";
import { saveOutbound } from "./work-items/outbound";
import type { OutboundState } from "@tedix/api-contract/schemas/outbound";
import { getDecisionContext } from "./decision-graph";
import { createFact, createFacts, updateFact } from "./memory-graph/facts";
import { insertSessionFeedbackLesson } from "./memory-graph/session-feedback";
import {
	decideWorkApproval,
	proposeWorkApproval,
} from "./work-items/approvals";
import { createWorkInteraction } from "./work-items/interactions";
import { respondToWorkInteraction } from "./work-items/interaction-responses";
import { addWorkItemRelation } from "./work-items/relations";
import { CARD_NAME_SCAN_LIMIT } from "./decision-graph-writers/card-involvement";

const NOW = "2026-10-21T12:00:00.000Z";
const LATER = "2099-01-01T00:00:00.000Z";
const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

type Edge = Record<"kind" | "from_id" | "to_id" | "to_kind", string> &
	Record<"note" | "occurred_at" | "evidence_ref", string | null>;
const SKIPPED = "[decision-graph] edge write skipped";
// Each row is [kind, from_id, to_id, to_kind?].
const edgeMatch = ([kind, from_id, to_id, to_kind]: string[]) =>
	expect.objectContaining({
		kind,
		from_id,
		to_id,
		...(to_kind && { to_kind }),
	});
const lesson = {
	organizationId: "org",
	content: "Rotate the old key",
	factType: "decision" as const,
	createdAt: NOW,
};

function fixture(broken = false, wrap?: (d1: D1Database) => D1Database) {
	const sqlite = createMigratedSqlite();
	cleanups.push(() => sqlite.close());
	sqlite.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Orchard','orchard'),('foreign','Harbor','harbor');
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,name,status,role) VALUES('member','org','owner','owner','owner@example.test','Morgan','active','owner');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('worker','org','Worker','worker','active');
		INSERT INTO work_items(id,org_id,title,description,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('work','org','Audit Orchard API','Ask Morgan to rotate orchard_token','maintenance','${LATER}','test','${NOW}'),('waiting','org','Release','Wait','maintenance','${LATER}','test','${NOW}'),('foreign-work','foreign','Other','Other','maintenance','${LATER}','test','${NOW}');
		INSERT INTO memory_entities(id,organization_id,entity_type,display_name,normalized_name) VALUES('api','org','service','Orchard API','orchard api'),('foreign-api','foreign','service','Orchard API','orchard api');
		INSERT INTO organization_secrets(id,organization_id,name,encrypted_value,created_at,updated_at) VALUES('key','org','orchard_token','never-read-this','${NOW}','${NOW}'),('foreign-key','foreign','orchard_token','other-secret','${NOW}','${NOW}');
	`);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	if (broken)
		sqlite.exec(
			"CREATE TRIGGER broken_graph BEFORE INSERT ON decision_edges BEGIN SELECT RAISE(ABORT,'graph unavailable'); END;",
		);
	const d1 = createD1Facade(sqlite, { maxBoundParams: 100 });
	const db = createDbClient(wrap ? wrap(d1) : d1);
	const card = (id = "card", metadata?: Record<string, JsonValue>) =>
		createWorkInteraction(db, {
			id,
			orgId: "org",
			workItemId: "work",
			kind: "question",
			subject: "Rotate orchard_token?",
			prompt: "Ask Morgan about Orchard API.",
			creator: { type: "tedi", id: "worker" },
			targetType: "user",
			targetId: "owner",
			metadata,
			now: NOW,
		});
	const approval = (id: string, workItemId = "work") =>
		createApprovalRequest(db, {
			id,
			orgId: "org",
			tediId: "worker",
			actionType: "custom",
			description: "Review",
			payload: { workItemId },
			createdAt: NOW,
			expiresAt: LATER,
		});
	const edges = () =>
		sqlite
			.prepare(
				"SELECT kind,from_id,to_id,to_kind,note,occurred_at,evidence_ref FROM decision_edges ORDER BY kind,to_id",
			)
			.all() as Edge[];
	const to = (id: string) => edges().filter((e) => e.to_id === id);
	const has = (...rows: string[][]) =>
		expect(edges()).toEqual(expect.arrayContaining(rows.map(edgeMatch)));
	const skipped = (source: string) =>
		expect(warn).toHaveBeenCalledWith(SKIPPED, { source });
	const row = (sql: string) => sqlite.prepare(sql).get();
	return { sqlite, db, card, approval, edges, to, has, skipped, row, warn };
}

const lessonEvent = (id: string, answer: string, chat = false) =>
	`INSERT INTO learning_interaction_events(id,organization_id,actor_type,actor_id,client_event_id,event_kind,scope_kind,scope_id,surface,target_type,target_id,metadata,occurred_at,created_at) VALUES('${id}','org','user','owner','${id}','answered','personal','owner',${chat ? "'agent_session_feedback','session_feedback','chat'" : "'decision_capture','work_interaction','card'"},'{"answer":"${answer}"}','${NOW}','${NOW}');`;
const ownerComment = (id: string, org: string, work: string) =>
	`INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,created_at) VALUES('${id}','${org}','${work}','user','owner','Rotate the old key','${NOW}');`;

it("derives resolution edges from the approved payload in one batch", async () => {
	const f = fixture();
	await f.approval("edited", "foreign-work");
	const batch = vi.spyOn(f.db, "batch");
	await resolveApprovalRequest(f.db, "edited", {
		status: "approved",
		resolvedBy: "owner",
		payload: { workItemId: "work" },
		resolution: "Authorization: Bearer fictional-secret-token",
	});
	expect(batch).toHaveBeenCalledTimes(1);
	const sources = f.to("edited").map((e) => e.from_id);
	expect(sources.sort()).toEqual([
		"approval:edited",
		"approval:edited",
		"work",
	]);
	expect(JSON.stringify(f.edges())).not.toContain("fictional-secret-token");
});

it("links a captured chat instruction only to explicit same-organization Work and card references", async () => {
	const f = fixture();
	await f.card();
	f.sqlite.exec(
		lessonEvent(
			"chat-event",
			"Rotate /work/items/work and /work/interactions/card; /work/items/foreign-work is unrelated",
			true,
		),
	);
	await insertSessionFeedbackLesson(f.db, {
		id: "chat-lesson",
		organizationId: "org",
		content: "Rotate the referenced old key",
		factType: "preference",
		reviewStatus: "confirmed",
		createdAt: "2026-10-22T12:00:00.000Z",
		metadata: {
			learningFeed: {
				ownerUserId: "owner",
				evidence: { sources: [{ kind: "correction", id: "chat-event" }] },
			},
		},
	});
	const edges = f.to("chat-lesson");
	expect(edges.map((e) => e.from_id).sort()).toEqual(["card", "work"]);
	expect(edges.every((e) => e.occurred_at === NOW)).toBe(true);
});

it("links only confirmed lessons from a user's same-organization Work comment", async () => {
	const f = fixture();
	f.sqlite.exec(
		ownerComment("comment", "org", "work") +
			ownerComment("foreign-comment", "foreign", "foreign-work"),
	);
	for (const [id, reviewStatus, source] of [
		["confirmed", "confirmed", "work-comment:comment"],
		["foreign", "confirmed", "work-comment:foreign-comment"],
	] as const)
		await createFact(f.db, { ...lesson, id, reviewStatus, source });
	expect(f.edges()).toEqual([
		edgeMatch(["decided_by", "work", "confirmed", "owner_instruction"]),
	]);
	expect(f.edges()[0]?.occurred_at).toBe(NOW);
});

describe.each([false, true])(
	"decision graph writers (graph unavailable: %s)",
	(broken) => {
		it("records outbound review creation and resolution only after a successful CAS", async () => {
			const f = fixture(broken);
			const state: OutboundState = {
				schema: "tedix.outbound.v1",
				draft: {
					channel: "email",
					topic: "operations",
					recipient: "owner@example.test",
					subject: "Review",
					body: "Rotate the old key",
					reasoning: "Review the fictional audit",
					sources: [],
					risks: [],
				},
				draftRevision: 1,
				author: { type: "user", id: "owner" },
				ownerUserId: "owner",
				reviewerTediId: "worker",
				interactionId: "outbound-card",
				status: "reviewing",
				review: null,
			};
			const params = {
				orgId: "org",
				workItemId: "work",
				expectedVersion: 1,
				state,
				actor: { type: "user" as const, id: "owner" },
				action: "submitted",
				now: NOW,
				createInteraction: true,
			};
			expect(await saveOutbound(f.db, params)).toBe(true);
			const lost = { ...state, interactionId: "lost-card" };
			expect(await saveOutbound(f.db, { ...params, state: lost })).toBe(false);
			if (!broken) f.has(["card_from_work", "outbound-card", "work"]);
			expect(
				await saveOutbound(f.db, {
					...params,
					expectedVersion: 2,
					createInteraction: false,
					state: { ...state, status: "approved_manual" },
					action: "approve_manual",
					response: {
						body: state.draft.body,
						before: state.draft.body,
						resolves: true,
					},
				}),
			).toBe(true);
			if (broken) f.skipped("card_resolution");
			else
				expect(f.edges()).toContainEqual(
					expect.objectContaining({
						kind: "card_answers",
						from_id: "outbound-card",
					}),
				);
			expect(f.edges().some((e) => e.from_id === "lost-card")).toBe(false);
		});

		it("records Work links provisioned with a workspace without rolling the workspace back", async () => {
			const f = fixture(broken);
			const result = await instantiateOsBlueprint(f.db, {
				workspace: {
					id: "space",
					organizationId: "org",
					name: "Audit",
					createdByKind: "user",
					createdById: "owner",
					createdAt: NOW,
					updatedAt: NOW,
				},
				gadgets: [],
				revisions: [],
				provisioning: {
					projects: [],
					epics: [],
					items: [],
					relations: [
						{
							id: "provisioned-link",
							orgId: "org",
							fromWorkItemId: "work",
							toWorkItemId: "waiting",
							relationType: "blocks",
							createdAt: NOW,
						},
					],
					epicItems: [],
					outputs: [],
					outputRevisions: [],
					projectLinks: [],
					schedules: [],
				},
			});
			expect(result.workspace.id).toBe("space");
			if (broken) return f.skipped("work_link");
			const context = await getDecisionContext(f.db, "org", "work");
			expect(context.blocksCount).toBe(1);
		});

		it("projects owner instructions after confirmation and bulk persistence", async () => {
			const f = fixture(broken);
			f.sqlite.exec(ownerComment("comment", "org", "work"));
			const fact = {
				...lesson,
				id: "pending-lesson",
				reviewStatus: "pending" as const,
				source: "work-comment:comment",
			};
			await createFact(f.db, fact);
			expect(f.edges()).toEqual([]);
			await updateFact(f.db, { organizationId: "org" }, fact.id, {
				reviewStatus: "confirmed",
			});
			if (broken) f.skipped("owner_instruction_capture");
			else f.has(["decided_by", "work", fact.id]);
			f.warn.mockClear();
			await createFacts(f.db, { organizationId: "org" }, [
				{ ...fact, id: "bulk-lesson", reviewStatus: "confirmed" },
				{ ...fact, id: "bulk-peer", reviewStatus: "confirmed" },
			]);
			if (broken) return f.skipped("owner_instruction_capture");
			f.has(
				["decided_by", "work", "bulk-lesson"],
				["decided_by", "work", "bulk-peer"],
			);
		});

		it("links a new card to its Work and named people, systems and credential metadata", async () => {
			const f = fixture(broken);
			expect((await f.card()).id).toBe("card");
			if (broken) return f.skipped("deck_creation");
			f.has(
				["card_from_work", "card", "work"],
				["involves", "card", "api", "system"],
				["involves", "card", "key", "credential"],
				["involves", "card", "owner", "person"],
			);
			expect(JSON.stringify(f.edges())).not.toMatch(
				/foreign|never-read-this|other-secret/,
			);
		});

		it("records only durable resolving answers, and never a rejected response", async () => {
			const f = fixture(broken);
			await f.card();
			const answer = {
				id: "answer",
				orgId: "org",
				interactionId: "card",
				expectedVersion: 1,
				responder: { type: "user" as const, id: "owner" },
				responseKind: "answer" as const,
				body: "Rotate the old key",
				resolvesRequest: false,
				now: NOW,
			};
			await respondToWorkInteraction(f.db, answer);
			expect(f.edges().filter((e) => e.kind === "card_answers")).toEqual([]);
			await expect(
				respondToWorkInteraction(f.db, {
					...answer,
					id: "rejected",
					expectedVersion: 0,
					resolvesRequest: true,
				}),
			).rejects.toThrow();
			await respondToWorkInteraction(f.db, {
				...answer,
				id: "resolved",
				expectedVersion: 2,
				resolvesRequest: true,
			});
			if (broken) return f.skipped("card_resolution");
			f.has(
				["card_answers", "card", "resolved"],
				["decided_by", "work", "resolved"],
			);
			expect(f.to("rejected")).toEqual([]);
		});

		it("preserves Work blocks direction and records supersession after the relation exists", async () => {
			const f = fixture(broken);
			const relation = (id: string, toWorkItemId = "waiting") =>
				addWorkItemRelation(f.db, {
					id,
					orgId: "org",
					fromWorkItemId: "work",
					toWorkItemId,
					relationType: id === "supersedes" ? "supersedes" : "blocks",
					createdAt: NOW,
				});
			await relation("blocks");
			await relation("supersedes");
			await expect(relation("foreign", "foreign-work")).rejects.toThrow();
			if (broken) return f.skipped("work_link");
			const context = await getDecisionContext(f.db, "org", "work");
			expect(context.blocksCount).toBe(1);
			f.has(["supersedes", "work", "waiting"]);
		});

		it("links resolved runtime approvals, with no edges for a lost CAS", async () => {
			const f = fixture(broken);
			await f.approval("approval");
			const resolve = () =>
				resolveApprovalRequest(f.db, "approval", {
					status: "approved",
					resolvedBy: "owner",
				});
			if (broken) {
				await expect(resolve()).rejects.toThrow("graph unavailable");
				expect(
					f.row(
						"SELECT status, resolved_at FROM tedi_approval_requests WHERE id='approval'",
					),
				).toMatchObject({ status: "pending", resolved_at: null });
			} else {
				f.has(["card_from_work", "approval:approval", "work"]);
				vi.useFakeTimers();
				vi.setSystemTime(new Date(NOW));
				expect(await resolve()).toBeDefined();
				const edges = f.edges();
				expect(await resolve()).toBeUndefined();
				expect(f.edges()).toEqual(edges);
				vi.useRealTimers();
			}
			const payment = await ensurePaymentBudgetOverrideRequest(f.db, {
				id: "payment-approval",
				orgId: "org",
				tediId: "worker",
				actionType: "payment_budget_override",
				description: "Review Orchard API",
				payload: {
					kind: "payment_budget_override",
					rejectedEventId: "rejected-event",
					workItemId: "work",
				},
				createdAt: NOW,
				expiresAt: LATER,
			});
			const promotion = await ensureProvisionalPromotionApprovalRequest(f.db, {
				id: "promotion-approval",
				orgId: "org",
				tediId: "worker",
				provisionalOutcomeId: "provisional",
				provisionalOutcomeHash: "fictional-hash",
				description: "Review Orchard API",
				createdAt: NOW,
				expiresAt: LATER,
				workflowId: "workflow",
			});
			expect(payment.created && promotion.created).toBe(true);
			if (broken) return;
			f.has(
				["card_from_work", "approval:payment-approval", "work"],
				["involves", "approval:promotion-approval", "api"],
				["card_answers", "approval:approval", "approval"],
				["decided_by", "work", "approval"],
			);
		});

		it("batches delegated resolution, tenant-scoped edges and audit, or rolls everything back", async () => {
			const f = fixture(broken);
			await f.approval("delegated", "foreign-work");
			const delegatedApproval = {
				ownerId: "owner",
				actorType: "external_agent" as const,
				actorId: "delegate",
				actorName: "Delegate",
				reason: "Review",
			};
			const params = {
				status: "rejected" as const,
				resolvedBy: "delegate",
				delegatedApproval,
			};
			const audits = () =>
				f.row(
					"SELECT count(*) AS count FROM audit_events WHERE resource_id='delegated'",
				);
			if (broken) {
				f.sqlite.exec(`
					DROP TRIGGER broken_graph;
					CREATE TRIGGER broken_audit BEFORE INSERT ON audit_events
					BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
				`);
				await expect(
					resolveApprovalRequest(f.db, "delegated", params),
				).rejects.toThrow("audit unavailable");
				expect(
					f.row(
						"SELECT status, payload FROM tedi_approval_requests WHERE id='delegated'",
					),
				).toMatchObject({
					status: "pending",
					payload: JSON.stringify({ workItemId: "foreign-work" }),
				});
				expect(audits()).toMatchObject({ count: 0 });
				expect(f.to("delegated")).toEqual([]);
				return;
			}
			const batch = vi.spyOn(f.db, "batch");
			const resolved = await resolveApprovalRequest(f.db, "delegated", params);
			expect(batch).toHaveBeenCalledTimes(1);
			expect(resolved?.payload.delegatedApproval).toEqual(delegatedApproval);
			const edges = f.to("delegated");
			expect(edges).toHaveLength(2);
			expect(edges.every((e) => e.from_id === "approval:delegated")).toBe(true);
			expect(audits()).toMatchObject({ count: 1 });
			await expect(
				resolveApprovalRequest(f.db, "delegated", params),
			).resolves.toBeUndefined();
			expect(f.to("delegated")).toEqual(edges);
			expect(audits()).toMatchObject({ count: 1 });
		});

		it("links the successful Work approval decision", async () => {
			const f = fixture(broken);
			f.sqlite.exec(
				`UPDATE work_items SET required_authorities='["review"]',admission_spec_revision='review-revision',version=version+1 WHERE id='work'`,
			);
			await proposeWorkApproval(f.db, {
				id: "proposal",
				orgId: "org",
				workItemId: "work",
				workItemVersion: 2,
				authorityKey: "review",
				proposal: {},
				requesterType: "tedi",
				requesterId: "worker",
				approverType: "user",
				approverId: "owner",
				rationale: "Review",
				expiresAt: LATER,
				now: NOW,
			});
			if (!broken) f.has(["card_from_work", "work-approval:proposal", "work"]);
			await decideWorkApproval(f.db, {
				id: "decision",
				orgId: "org",
				proposalId: "proposal",
				expectedVersion: 1,
				deciderType: "user",
				deciderId: "owner",
				decision: "approved",
				rationale: "Proceed",
				now: NOW,
			});
			if (broken) return f.skipped("work_approval_resolution");
			f.has(
				["card_answers", "work-approval:proposal", "decision"],
				["decided_by", "work", "decision"],
			);
		});

		it("links captured owner lessons to their evidenced card and Work, idempotently", async () => {
			const f = fixture(broken);
			await f.card();
			f.sqlite.exec(lessonEvent("event", "Rotate the old key"));
			const fact = {
				...lesson,
				id: "instruction",
				reviewStatus: "confirmed" as const,
				usePolicy: "can_use_as_instruction" as const,
				metadata: {
					learningFeed: { ownerUserId: "owner", evidenceEventIds: ["event"] },
				},
			};
			await createFact(f.db, fact);
			await insertSessionFeedbackLesson(f.db, fact);
			if (broken) return f.skipped("owner_instruction_capture");
			expect(f.to("instruction")).toHaveLength(2);
			f.has(
				["decided_by", "card", "instruction", "owner_instruction"],
				["decided_by", "work", "instruction", "owner_instruction"],
			);
			const context = await getDecisionContext(f.db, "org", "card");
			expect(context.priorDecision?.node.id).toBe("instruction");
		});
	},
);

const CANDIDATE_TABLES =
	/\bfrom "(memory_entities|organization_members|organization_secrets)"/i;

function bulkCandidates(
	sqlite: { exec(sql: string): void },
	count: number,
	extra = "",
) {
	const n = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i <= ${count})`;
	sqlite.exec(`
		${n} INSERT INTO memory_entities(id,organization_id,entity_type,display_name,normalized_name)
		SELECT printf('bulk-entity-%04d',i),'org','service',printf('bulk-name-%04d',i),printf('bulk-name-%04d',i) FROM n;
		${n} INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,name,status,role)
		SELECT printf('bulk-member-%04d',i),'org',printf('bulk-user-%04d',i),printf('bulk-user-%04d',i),printf('bulk-%04d@example.test',i),printf('bulk-name-%04d',i),'active','member' FROM n;
		${n} INSERT INTO organization_secrets(id,organization_id,name,encrypted_value,created_at,updated_at)
		SELECT printf('bulk-secret-%04d',i),'org',printf('bulk_name_%04d',i),'x','${NOW}','${NOW}' FROM n;
		${extra}
	`);
}

const involvedIds = (f: { edges(): Edge[] }) =>
	f
		.edges()
		.filter((edge) => edge.kind === "involves")
		.map((edge) => edge.to_id)
		.sort();

it("bounds card name matching to one batched, capped candidate read", async () => {
	const prepared: string[] = [];
	const batches: string[][] = [];
	const f = fixture(
		false,
		(d1) =>
			new Proxy(d1, {
				get(target, property, receiver) {
					if (property === "prepare")
						return (sql: string) => {
							prepared.push(sql);
							return Object.assign(target.prepare(sql), { __laneSql: sql });
						};
					if (property === "batch")
						return (statements: Array<{ __laneSql?: string }>) => {
							batches.push(statements.map((s) => s.__laneSql ?? "<unseen>"));
							return target.batch(statements as D1PreparedStatement[]);
						};
					return Reflect.get(target, property, receiver);
				},
			}),
	);
	// A few hundred active candidates per table, none named in the card text.
	bulkCandidates(f.sqlite, 300);
	await f.card();
	// The member point-lookup that validates the card's target also hits one of
	// these tables; the name-matching reads all project a name column.
	const reads = prepared.filter(
		(sql) =>
			CANDIDATE_TABLES.test(sql) &&
			(sql.includes('"name"') || sql.includes('"display_name"')),
	);
	// One sequential D1 round trip carries every candidate read.
	const carrying = batches.filter((batch) =>
		batch.some((sql) => reads.includes(sql)),
	);
	expect(carrying).toHaveLength(1);
	expect(new Set(carrying[0])).toEqual(new Set(reads));
	// No statement runs an unindexed instr() name predicate per candidate row.
	expect(reads.some((sql) => /instr\s*\(/i.test(sql))).toBe(false);
	// Every read follows an organization index instead of scanning the table.
	for (const sql of reads) {
		const params = Array.from(sql.matchAll(/\?/g), () => null);
		const plan = f.sqlite
			.prepare(`EXPLAIN QUERY PLAN ${sql}`)
			.all(...params) as { detail: string }[];
		expect(plan.map((row) => row.detail).join("\n"), sql).not.toMatch(
			/\bSCAN\b/,
		);
	}
	// Matched graph nodes stay the same on an organization inside the bound.
	expect(involvedIds(f)).toEqual(["api", "key", "owner"]);
});

it("skips name matching past the candidate bound and keeps only the metadata id list", async () => {
	const f = fixture();
	bulkCandidates(
		f.sqlite,
		CARD_NAME_SCAN_LIMIT + 50,
		`INSERT INTO memory_entities(id,organization_id,entity_type,display_name,normalized_name) VALUES('late-api','org','service','Orchard API','orchard api');
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,name,status,role) VALUES('late-member','org','late-user','late-user','late@example.test','Morgan','active','member');
		INSERT INTO organization_secrets(id,organization_id,name,encrypted_value,created_at,updated_at) VALUES('late-secret','org','Audit','x','${NOW}','${NOW}');`,
	);
	await f.card("big-card", {
		entityId: "api",
		personId: "owner",
		credentialId: "key",
	});
	expect(involvedIds(f)).toEqual(["api", "key", "owner"]);
});
