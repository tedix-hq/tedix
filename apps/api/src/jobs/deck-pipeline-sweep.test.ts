import { deckAsk } from "@tedix/api-contract/utils/deck-ask";
import {
	organizations,
	organizationMembers,
} from "@tedix/db/schema-pg/tables/access";
import { workItems } from "@tedix/db/schema-pg/tables/work";
import {
	workInteractionResponses,
	workInteractions,
} from "@tedix/db/schema-pg/tables/work-interactions";
import type { DbClient } from "@tedix/db/client";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";

const models = vi.hoisted(() => ({
	qwen: vi.fn(),
	clef: vi.fn(),
	learning: vi.fn(),
}));
vi.mock("../services/decision-learning", () => ({
	readDecisionLearning: models.learning,
}));
vi.mock("../services/decision-card-copy-model", () => ({
	runDecisionCardCopyModel: models.qwen,
}));
vi.mock("../lib/clef", () => ({ runClef: models.clef }));
const scope = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("@tedix/db/core-store/scope", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/core-store/scope")>()),
	coreDb: () => scope.db,
}));

import { sweepOrganizationDeck } from "./deck-organization-sweep";
import { dispatchInteractionReviews } from "./interaction-follow-through";
import { sweepDeckPipeline } from "./deck-pipeline-sweep";

beforeEach(() => {
	models.qwen.mockReset().mockResolvedValue('{"label":"NOISE"}');
	models.learning.mockReset().mockResolvedValue(undefined);
	models.clef.mockReset().mockResolvedValue({
		ok: true,
		latencyMs: 5,
		answers: {
			value: {
				type: "choice",
				choice: "NOISE",
				probabilities: { NOISE: 0.97, VALUABLE: 0.03 },
				confidence: 0.97,
			},
		},
	});
});

const ORG = "org-sweep";
const USER = "user-1";
const AGENT = "agent-1";
const WORK_DONE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WORK_OPEN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const now = new Date("2026-10-21T07:00:00.000Z");

async function fixture(decisionLearning: Record<string, unknown> = {}) {
	const { db, engine } = await migratedCoreFixture();
	await db.insert(organizations).values({
		id: ORG,
		name: "Sample Co",
		slug: "sample",
		descopeTenantId: "sample",
		metadata: { decisionLearning: decisionLearning as never },
	});
	await db.insert(organizationMembers).values({
		id: "member-1",
		organizationId: ORG,
		userId: USER,
		email: "reviewer@example.com",
		status: "active",
	});
	for (const [id, disposition] of [
		[WORK_DONE, "completed"],
		[WORK_OPEN, "accepted"],
	] as const)
		await db.insert(workItems).values({
			id,
			orgId: ORG,
			title: "Sample work",
			disposition,
			workKind: "task",
			createdAt: "2026-10-01T00:00:00.000Z",
			updatedAt: "2026-10-01T00:00:00.000Z",
			admissionSpecRevision: "test",
		} as never);
	await engine.exec(`INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES('${AGENT}','${ORG}','devin','Devin','oauth_client','client-1','user','${USER}');
		INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES('session-1','${ORG}','${AGENT}','devin:session-1','devin','fixture','fixture','fixture','fixture','explicit','2026-10-01T00:00:00.000Z','2026-10-01T00:00:00.000Z');`);
	return { db, engine };
}

/** The Work's latest Attempt lost its lease; the Work itself stays accepted. */
async function expireAttempt(
	engine: Awaited<ReturnType<typeof migratedCoreFixture>>["engine"],
) {
	await engine.exec(`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) VALUES('admission-1','${ORG}','${WORK_OPEN}',1,'test','external_agent','${AGENT}','session-1','devin:session-1','admitted','2026-10-20T00:00:00.000Z','2026-10-20T01:00:00.000Z','2026-10-20T00:00:00.000Z');
		INSERT INTO work_attempts(id,admission_id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,finished_at,outcome) VALUES('attempt-1','admission-1','${ORG}','${WORK_OPEN}','external_agent','${AGENT}','session-1','devin:session-1','expired',1,'2026-10-20T00:00:00.000Z','2026-10-20T00:00:00.000Z','2026-10-20T01:00:00.000Z','2026-10-20T01:00:00.000Z','expired');`);
}

let seq = 0;
async function card(
	db: DbClient,
	overrides: Partial<typeof workInteractions.$inferInsert> = {},
) {
	seq += 1;
	const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
	await db.insert(workInteractions).values({
		id,
		orgId: ORG,
		workItemId: WORK_OPEN,
		kind: "question",
		subject: `Choose option ${seq}?`,
		prompt: "I recommend the first option.",
		creatorType: "external_agent",
		creatorId: AGENT,
		creatorSessionId: "session-1",
		creatorExternalSessionKey: "devin:session-1",
		targetType: "user",
		targetId: USER,
		createdAt: `2026-10-20T0${seq % 10}:00:00.000Z`,
		metadata: { decisionClass: "relationship" },
		...overrides,
	});
	return id;
}

async function status(db: DbClient, id: string) {
	const [row] = await db
		.select({
			status: workInteractions.status,
			metadata: workInteractions.metadata,
		})
		.from(workInteractions)
		.where(eq(workInteractions.id, id));
	return row!;
}

async function respond(db: DbClient, interactionId: string) {
	await db.insert(workInteractionResponses).values({
		id: `response-${interactionId}`,
		orgId: ORG,
		interactionId,
		resolvedRequestVersion: 2,
		resolutionFence: "fence",
		responderType: "user",
		responderId: USER,
		body: "Ask me again tomorrow.",
		responseKind: "answer",
		resolvesRequest: false,
		respondedAt: "2026-10-21T06:00:00.000Z",
	});
}

describe("deck pipeline sweep", () => {
	it("leaves a request someone already responded to open", async () => {
		const { db } = await fixture();
		const answered = await card(db, { workItemId: WORK_DONE });
		await respond(db, answered);
		const receipt = await sweepOrganizationDeck(db, ORG, now);
		expect(receipt).toMatchObject({ retired: 0, errors: 0 });
		expect((await status(db, answered)).status).toBe("open");
	});

	it("keeps the request open when a response lands during retirement", async () => {
		const { db } = await fixture();
		const raced = await card(db, { workItemId: WORK_DONE });
		const batch = db.batch.bind(db);
		let once = false;
		// Answer between the sweep's read and its cancelling revision batch.
		db.batch = (async (queries: Parameters<typeof db.batch>[0]) => {
			const revises = queries.some((query) =>
				(query as { toSQL?: () => { sql: string } })
					.toSQL?.()
					.sql.includes("work_interaction_card_revisions"),
			);
			if (revises && !once) {
				once = true;
				await respond(db, raced);
			}
			return batch(queries);
		}) as typeof db.batch;
		const receipt = await sweepOrganizationDeck(db, ORG, now);
		expect(receipt).toMatchObject({ retired: 0, errors: 1 });
		const row = await status(db, raced);
		expect(row.status).toBe("open");
		expect(row.metadata.curation).toBeUndefined();
	});

	it("keeps a protected question open and answerable after the latest Attempt expires", async () => {
		const { db, engine } = await fixture();
		await expireAttempt(engine);
		const ordinary = await card(db);
		const guarded = await card(db, { metadata: { protected: true } });
		const receipt = await sweepOrganizationDeck(db, ORG, now);
		expect(receipt).toMatchObject({ retired: 1, errors: 0 });
		expect((await status(db, ordinary)).status).toBe("cancelled");
		const kept = await status(db, guarded);
		expect(kept.status).toBe("open");
		// The Decisions list reads the same rule, so the person can still answer.
		const ask = deckAsk(
			{
				kind: "question",
				request: {
					subject: "Choose?",
					metadata: kept.metadata,
					creatorType: "external_agent",
				},
				workItem: { disposition: "expired" },
			},
			now,
		);
		expect(ask.actionable).toBe(true);
	});

	it("notes a swept question on its Work and wakes the agent that asked", async () => {
		const { db, engine } = await fixture();
		await expireAttempt(engine);
		const swept = await card(db);
		await sweepOrganizationDeck(db, ORG, now);
		const notes = await engine.query<{ body: string }>(
			"SELECT body FROM work_item_comments WHERE work_item_id=$1",
			[WORK_OPEN],
		);
		expect(notes.rows).toHaveLength(1);
		expect(notes.rows[0]?.body).toContain("Question withdrawn: Choose option");
		scope.db = db;
		await dispatchInteractionReviews({} as CloudflareEnv, Date.now());
		const directed = await engine.query(
			"SELECT 1 FROM work_interactions WHERE target_type='external_agent' AND target_id=$1 AND metadata->>'reviewRequestId'=$2",
			[AGENT, swept],
		);
		expect(directed.rows).toHaveLength(1);
	});

	it("sweeps every learning organization, not only the first 50 by id", async () => {
		const { db } = await fixture();
		for (let n = 0; n < 59; n += 1)
			await db.insert(organizations).values({
				id: `org-a${String(n).padStart(2, "0")}`,
				name: `Org ${n}`,
				slug: `org-${n}`,
				descopeTenantId: `org-${n}`,
				metadata: { decisionLearning: {} as never },
			});
		scope.db = db;
		const totals = await sweepDeckPipeline({} as CloudflareEnv, now.getTime());
		expect(totals).toMatchObject({ organizations: 60, errors: 0 });
		expect(
			(
				await db.select().from(organizations).where(eq(organizations.id, ORG))
			)[0]!.metadata.deckSweep,
		).toBeDefined();
	});
});
