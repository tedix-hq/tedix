import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../test/test-postgres";
import {
	afterEach,
	describe,
	expect,
	it,
	vi,
	onTestFinished,
} from "vite-plus/test";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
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
import { createWorkInteraction } from "./work-items/interaction-creation";
import { respondToWorkInteraction } from "./work-items/interaction-responses";
import { addWorkItemRelation } from "./work-items/relations";
import { CARD_NAME_SCAN_LIMIT } from "./decision-graph-writers/card-involvement";

const NOW = "2026-10-21T12:00:00.000Z";
const LATER = "2099-01-01T00:00:00.000Z";
afterEach(() => {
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

async function fixture(
	broken = false,
	observe?: Parameters<typeof createMigratedPostgres>[0],
) {
	const { db, engine, close } = await createMigratedPostgres(observe);
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Orchard','orchard'),('foreign','Harbor','harbor');
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,name,status,role) VALUES('member','org','owner','owner','owner@example.test','Morgan','active','owner');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('worker','org','Worker','worker','active');
		INSERT INTO work_items(id,org_id,title,description,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('work','org','Audit Orchard API','Ask Morgan to rotate orchard_token','maintenance','${LATER}','test','${NOW}'),('waiting','org','Release','Wait','maintenance','${LATER}','test','${NOW}'),('foreign-work','foreign','Other','Other','maintenance','${LATER}','test','${NOW}');
		INSERT INTO memory_entities(id,organization_id,entity_type,display_name,normalized_name) VALUES('api','org','service','Orchard API','orchard api'),('foreign-api','foreign','service','Orchard API','orchard api');
		INSERT INTO organization_secrets(id,organization_id,name,encrypted_value,created_at,updated_at) VALUES('key','org','orchard_token','never-read-this','${NOW}','${NOW}'),('foreign-key','foreign','orchard_token','other-secret','${NOW}','${NOW}');
	`);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	if (broken)
		await engine.exec(`
			CREATE FUNCTION fail_graph() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'graph unavailable'; END;
			$$;
			CREATE TRIGGER broken_graph BEFORE INSERT ON decision_edges
				FOR EACH ROW EXECUTE FUNCTION fail_graph();
		`);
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
	const edges = async () =>
		(
			await engine.query<Edge>(
				"SELECT kind,from_id,to_id,to_kind,note,occurred_at,evidence_ref FROM decision_edges ORDER BY kind,to_id",
			)
		).rows;
	const to = async (id: string) =>
		(await edges()).filter((e) => e.to_id === id);
	const has = async (...rows: string[][]) =>
		expect(await edges()).toEqual(expect.arrayContaining(rows.map(edgeMatch)));
	const skipped = (source: string) =>
		expect(warn).toHaveBeenCalledWith(SKIPPED, { source });
	const row = async (query: string) => (await engine.query(query)).rows[0];
	return { engine, db, card, approval, edges, to, has, skipped, row, warn };
}

const lessonEvent = (id: string, answer: string, chat = false) =>
	`INSERT INTO learning_interaction_events(id,organization_id,actor_type,actor_id,client_event_id,event_kind,scope_kind,scope_id,surface,target_type,target_id,metadata,occurred_at,created_at) VALUES('${id}','org','user','owner','${id}','answered','personal','owner',${chat ? "'agent_session_feedback','session_feedback','chat'" : "'decision_capture','work_interaction','card'"},'{"answer":"${answer}"}','${NOW}','${NOW}');`;
const ownerComment = (id: string, org: string, work: string) =>
	`INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,created_at) VALUES('${id}','${org}','${work}','user','owner','Rotate the old key','${NOW}');`;

it("derives resolution edges from the approved payload in one batch", async () => {
	const f = await fixture();
	await f.approval("edited", "foreign-work");
	const batch = vi.spyOn(f.db, "batch");
	await resolveApprovalRequest(f.db, "edited", {
		status: "approved",
		resolvedBy: "owner",
		payload: { workItemId: "work" },
		resolution: "Authorization: Bearer fictional-secret-token",
	});
	expect(batch).toHaveBeenCalledTimes(1);
	const sources = (await f.to("edited")).map((e) => e.from_id);
	expect(sources.sort()).toEqual([
		"approval:edited",
		"approval:edited",
		"work",
	]);
	expect(JSON.stringify(await f.edges())).not.toContain(
		"fictional-secret-token",
	);
});

it("links a captured chat instruction only to explicit same-organization Work and card references", async () => {
	const f = await fixture();
	await f.card();
	await f.engine.exec(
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
	const edges = await f.to("chat-lesson");
	expect(edges.map((e) => e.from_id).sort()).toEqual(["card", "work"]);
	expect(edges.every((e) => e.occurred_at === NOW)).toBe(true);
});

it("links only confirmed lessons from a user's same-organization Work comment", async () => {
	const f = await fixture();
	await f.engine.exec(
		ownerComment("comment", "org", "work") +
			ownerComment("foreign-comment", "foreign", "foreign-work"),
	);
	for (const [id, reviewStatus, source] of [
		["confirmed", "confirmed", "work-comment:comment"],
		["foreign", "confirmed", "work-comment:foreign-comment"],
	] as const)
		await createFact(f.db, { ...lesson, id, reviewStatus, source });
	expect(await f.edges()).toEqual([
		edgeMatch(["decided_by", "work", "confirmed", "owner_instruction"]),
	]);
	expect((await f.edges())[0]?.occurred_at).toBe(NOW);
});

describe.each([false, true])(
	"decision graph writers (graph unavailable: %s)",
	(broken) => {
		it("records outbound review creation and resolution only after a successful CAS", async () => {
			const f = await fixture(broken);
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
			if (!broken) await f.has(["card_from_work", "outbound-card", "work"]);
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
				expect(await f.edges()).toContainEqual(
					expect.objectContaining({
						kind: "card_answers",
						from_id: "outbound-card",
					}),
				);
			expect((await f.edges()).some((e) => e.from_id === "lost-card")).toBe(
				false,
			);
		});

		it("records Work links provisioned with a workspace without rolling the workspace back", async () => {
			const f = await fixture(broken);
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
			const f = await fixture(broken);
			await f.engine.exec(ownerComment("comment", "org", "work"));
			const fact = {
				...lesson,
				id: "pending-lesson",
				reviewStatus: "pending" as const,
				source: "work-comment:comment",
			};
			await createFact(f.db, fact);
			expect(await f.edges()).toEqual([]);
			await updateFact(f.db, { organizationId: "org" }, fact.id, {
				reviewStatus: "confirmed",
			});
			if (broken) f.skipped("owner_instruction_capture");
			else await f.has(["decided_by", "work", fact.id]);
			f.warn.mockClear();
			await createFacts(f.db, { organizationId: "org" }, [
				{ ...fact, id: "bulk-lesson", reviewStatus: "confirmed" },
				{ ...fact, id: "bulk-peer", reviewStatus: "confirmed" },
			]);
			if (broken) return f.skipped("owner_instruction_capture");
			await f.has(
				["decided_by", "work", "bulk-lesson"],
				["decided_by", "work", "bulk-peer"],
			);
		});

		it("links a new card to its Work and named people, systems and credential metadata", async () => {
			const f = await fixture(broken);
			expect((await f.card()).id).toBe("card");
			if (broken) return f.skipped("deck_creation");
			await f.has(
				["card_from_work", "card", "work"],
				["involves", "card", "api", "system"],
				["involves", "card", "key", "credential"],
				["involves", "card", "owner", "person"],
			);
			expect(JSON.stringify(await f.edges())).not.toMatch(
				/foreign|never-read-this|other-secret/,
			);
		});

		it("records only durable resolving answers, and never a rejected response", async () => {
			const f = await fixture(broken);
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
			expect(
				(await f.edges()).filter((e) => e.kind === "card_answers"),
			).toEqual([]);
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
			await f.has(
				["card_answers", "card", "resolved"],
				["decided_by", "work", "resolved"],
			);
			expect(await f.to("rejected")).toEqual([]);
		});

		it("preserves Work blocks direction and records supersession after the relation exists", async () => {
			const f = await fixture(broken);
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
			await f.has(["supersedes", "work", "waiting"]);
		});

		it("links resolved runtime approvals, with no edges for a lost CAS", async () => {
			const f = await fixture(broken);
			await f.approval("approval");
			const resolve = () =>
				resolveApprovalRequest(f.db, "approval", {
					status: "approved",
					resolvedBy: "owner",
				});
			if (broken) {
				await expect(resolve()).rejects.toThrow("graph unavailable");
				expect(
					await f.row(
						"SELECT status, resolved_at FROM tedi_approval_requests WHERE id='approval'",
					),
				).toMatchObject({ status: "pending", resolved_at: null });
			} else {
				await f.has(["card_from_work", "approval:approval", "work"]);
				vi.useFakeTimers({ toFake: ["Date"] });
				vi.setSystemTime(new Date(NOW));
				expect(await resolve()).toBeDefined();
				const edges = await f.edges();
				expect(await resolve()).toBeUndefined();
				expect(await f.edges()).toEqual(edges);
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
			await f.has(
				["card_from_work", "approval:payment-approval", "work"],
				["involves", "approval:promotion-approval", "api"],
				["card_answers", "approval:approval", "approval"],
				["decided_by", "work", "approval"],
			);
		});

		it("batches delegated resolution, tenant-scoped edges and audit, or rolls everything back", async () => {
			const f = await fixture(broken);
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
					"SELECT count(*)::int AS count FROM audit_events WHERE resource_id='delegated'",
				);
			if (broken) {
				await f.engine.exec(`
					DROP TRIGGER broken_graph ON decision_edges;
					CREATE FUNCTION fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN RAISE EXCEPTION 'audit unavailable'; END;
					$$;
					CREATE TRIGGER broken_audit BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION fail_audit();
				`);
				await expect(
					resolveApprovalRequest(f.db, "delegated", params),
				).rejects.toThrow("audit unavailable");
				expect(
					await f.row(
						"SELECT status, payload FROM tedi_approval_requests WHERE id='delegated'",
					),
				).toMatchObject({
					status: "pending",
					payload: { workItemId: "foreign-work" },
				});
				expect(await audits()).toMatchObject({ count: 0 });
				expect(await f.to("delegated")).toEqual([]);
				return;
			}
			const batch = vi.spyOn(f.db, "batch");
			const resolved = await resolveApprovalRequest(f.db, "delegated", params);
			expect(batch).toHaveBeenCalledTimes(1);
			expect(resolved?.payload.delegatedApproval).toEqual(delegatedApproval);
			const edges = await f.to("delegated");
			expect(edges).toHaveLength(2);
			expect(edges.every((e) => e.from_id === "approval:delegated")).toBe(true);
			expect(await audits()).toMatchObject({ count: 1 });
			await expect(
				resolveApprovalRequest(f.db, "delegated", params),
			).resolves.toBeUndefined();
			expect(await f.to("delegated")).toEqual(edges);
			expect(await audits()).toMatchObject({ count: 1 });
		});

		it("links the successful Work approval decision", async () => {
			const f = await fixture(broken);
			await f.engine.exec(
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
			if (!broken)
				await f.has(["card_from_work", "work-approval:proposal", "work"]);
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
			await f.has(
				["card_answers", "work-approval:proposal", "decision"],
				["decided_by", "work", "decision"],
			);
		});

		it("links captured owner lessons to their evidenced card and Work, idempotently", async () => {
			const f = await fixture(broken);
			await f.card();
			await f.engine.exec(lessonEvent("event", "Rotate the old key"));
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
			expect(await f.to("instruction")).toHaveLength(2);
			await f.has(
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

async function bulkCandidates(
	engine: PostgresTestEngine,
	count: number,
	extra = "",
) {
	const series = `FROM generate_series(1, ${count + 1}) AS i`;
	await engine.exec(`
		INSERT INTO memory_entities (id, organization_id, entity_type, display_name, normalized_name)
		SELECT 'bulk-entity-' || i, 'org', 'service', 'bulk-name-' || i, 'bulk-name-' || i ${series};
		INSERT INTO organization_members (id, organization_id, user_id, descope_user_id, email, name, status, role)
		SELECT 'bulk-member-' || i, 'org', 'bulk-user-' || i, 'bulk-user-' || i, 'bulk-' || i || '@example.test', 'bulk-name-' || i, 'active', 'member' ${series};
		INSERT INTO organization_secrets (id, organization_id, name, encrypted_value, created_at, updated_at)
		SELECT 'bulk-secret-' || i, 'org', 'bulk_name_' || i, 'x', '${NOW}', '${NOW}' ${series};
		${extra}
	`);
}

const involvedIds = async (f: { edges(): Promise<Edge[]> }) =>
	(await f.edges())
		.filter((edge) => edge.kind === "involves")
		.map((edge) => edge.to_id)
		.sort();

it("bounds card name matching to one batched, capped candidate read", async () => {
	const batches: { sql: string; params: unknown[] }[][] = [];
	const f = await fixture(false, {
		onBatch: (statements) => batches.push([...statements]),
	});
	await bulkCandidates(f.engine, 300);
	await f.card();
	const carrying = batches
		.map((batch) =>
			batch.filter(
				({ sql }) =>
					CANDIDATE_TABLES.test(sql) &&
					(sql.includes('"name"') || sql.includes('"display_name"')),
			),
		)
		.filter((batch) => batch.length);
	expect(carrying).toHaveLength(1);
	expect(carrying[0]?.map(({ params }) => Number(params.at(-1)))).toEqual([
		CARD_NAME_SCAN_LIMIT + 1,
		CARD_NAME_SCAN_LIMIT + 1,
		CARD_NAME_SCAN_LIMIT + 1,
		50,
		50,
		50,
	]);
	await f.engine.exec("SET enable_seqscan = off");
	for (const { sql, params } of carrying[0]!) {
		expect(sql).not.toMatch(/\b(?:instr|strpos)\s*\(/i);
		expect(sql).toMatch(/\blimit\b/i);
		const plan = await f.engine.query<{ "QUERY PLAN": string }>(
			`EXPLAIN ${sql}`,
			params,
		);
		expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).not.toMatch(
			/Seq Scan/,
		);
	}
	expect(await involvedIds(f)).toEqual(["api", "key", "owner"]);
});

it("skips name matching past the candidate bound and keeps only the metadata id list", async () => {
	const f = await fixture();
	await bulkCandidates(
		f.engine,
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
	expect(await involvedIds(f)).toEqual(["api", "key", "owner"]);
});
