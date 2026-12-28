import { deckAsk } from "@tedix/api-contract/utils/deck-ask";
import {
	organizations,
	organizationMembers,
} from "@tedix/db/schema-pg/tables/access";
import { learningInteractionEvents } from "@tedix/db/schema-pg/tables/evaluations";
import { principalIdentities } from "@tedix/db/schema-pg/tables/organizations";
import { workItems } from "@tedix/db/schema-pg/tables/work";
import {
	workInteractionCardRevisions,
	workInteractionResponses,
	workInteractions,
} from "@tedix/db/schema-pg/tables/work-interactions";
import type { DbClient } from "@tedix/db/client";
import {
	listCardRevisions,
	listRestoredCardIds,
} from "@tedix/db/queries/work-items/card-revisions";
import { listRecipientCards } from "@tedix/db/queries/work-items/deck-sweep";
import { DeckPipelineConfigSchema } from "@tedix/api-contract/schemas/deck-pipeline";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";

const models = vi.hoisted(() => ({
	qwen: vi.fn(),
	clef: vi.fn(),
	learning: vi.fn(),
	exampleReads: vi.fn(),
}));
vi.mock("@tedix/db/queries/learning-interactions", async (importOriginal) => {
	const original =
		await importOriginal<
			typeof import("@tedix/db/queries/learning-interactions")
		>();
	return {
		...original,
		listLearningInteractions: (
			...args: Parameters<typeof original.listLearningInteractions>
		) => {
			models.exampleReads(args[1]);
			return original.listLearningInteractions(...args);
		},
	};
});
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
import { buildSweepCards } from "./deck-sweep-cards";

beforeEach(() => {
	models.qwen.mockReset().mockResolvedValue('{"label":"NOISE"}');
	models.learning.mockReset().mockResolvedValue(undefined);
	models.exampleReads.mockReset();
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

async function fixture(
	decisionLearning: Record<string, unknown> = {},
	observe?: (query: string) => void,
) {
	const { db, engine } = await migratedCoreFixture(observe);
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

const SUBJECT = "subject-1";
const OTHER_USER = "user-2";

/** One member with two recipient IDs and seven labels, beside a second member. */
async function rankingFixture(ranker: Record<string, unknown> = {}) {
	const { db, engine } = await fixture({
		deckCuratorRanker: { enabled: true, ...ranker },
		deckCurators: [USER, SUBJECT].map((recipientId) => ({
			tediId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
			gadgetId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
			recipientId,
			enabled: true,
			examples: [
				{
					id: `supplied-${recipientId}`,
					cardId: `supplied-card-${recipientId}`,
					title: `Supplied for ${recipientId}`,
					summary: "Curator example",
					label: "NOISE",
					evidenceRef: "curator:example",
					decidedAt: "2026-10-10T00:00:00.000Z",
				},
			],
		})),
	});
	// Older cards name the person by sign-in subject; new ones may not.
	await engine.exec(
		"ALTER TABLE work_interactions DISABLE TRIGGER work_interaction_insert_guard",
	);
	await db.insert(principalIdentities).values({
		id: "identity-1",
		principalType: "user",
		principalId: USER,
		provider: "descope",
		issuer: "https://issuer.example.com",
		subject: SUBJECT,
	});
	await db.insert(organizationMembers).values({
		id: "member-2",
		organizationId: ORG,
		userId: OTHER_USER,
		email: "second@example.com",
		status: "active",
	});
	await db.insert(learningInteractionEvents).values(
		[USER, USER, USER, USER, SUBJECT, SUBJECT, SUBJECT].map((scopeId, n) => ({
			organizationId: ORG,
			actorType: "user" as const,
			actorId: scopeId,
			clientEventId: `label-${n}`,
			eventKind: "feedback" as const,
			scopeKind: "personal" as const,
			scopeId,
			surface: "decision_deck",
			metadata: {
				decisionChoice: "useful",
				cardId: `past-${n}`,
				cardTitle: `Past card ${n}`,
				cardSummary: `Past summary ${n}`,
			},
			occurredAt: `2026-10-1${n}T00:00:00.000Z`,
		})),
	);
	return db;
}

const readScopes = () =>
	models.exampleReads.mock.calls.map(([input]) => input.scopeId).sort();

describe("deck ranking examples", () => {
	it("reads each learning scope once per member and keeps supplied examples apart", async () => {
		const db = await rankingFixture();
		await card(db);
		await card(db, { targetId: SUBJECT });
		await card(db, { targetId: OTHER_USER });
		const receipt = await sweepOrganizationDeck(
			db,
			ORG,
			now,
			{} as CloudflareEnv,
		);
		expect(readScopes()).toEqual([SUBJECT, USER, OTHER_USER].sort());
		for (const [input] of models.exampleReads.mock.calls)
			expect(input.limit).toBe(300);
		// The second member has no labels of their own, so nothing is ranked there.
		expect(receipt).toMatchObject({
			ranked: 2,
			rankNotes: { insufficient: 1 },
		});
		const prompts = models.qwen.mock.calls.map(([, prompt]) =>
			(JSON.parse(prompt) as { examples: { title: string }[] }).examples.map(
				({ title }) => title,
			),
		);
		expect(prompts).toHaveLength(2);
		for (const titles of prompts)
			expect(titles.filter((title) => title.startsWith("Past"))).toHaveLength(
				7,
			);
		expect(prompts.map((titles) => titles[7]).sort()).toEqual([
			`Supplied for ${SUBJECT}`,
			`Supplied for ${USER}`,
		]);
	});

	it.each([
		["the ranker is off", { enabled: false }, {}],
		["every card is protected", {}, { metadata: { protected: true } }],
		["the run has no budget", { perRunReservationMicros: 0 }, {}],
	])("reads no learning events when %s", async (_name, ranker, overrides) => {
		const db = await rankingFixture(ranker);
		await card(db, overrides);
		await card(db, { targetId: SUBJECT, ...overrides });
		const receipt = await sweepOrganizationDeck(
			db,
			ORG,
			now,
			{} as CloudflareEnv,
		);
		expect(receipt).toMatchObject({ recipients: 2, ranked: 0 });
		expect(models.exampleReads).not.toHaveBeenCalled();
	});
});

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

	it("withdraws learned asks except those restored within the latest 100 revisions", async () => {
		let historyReads = 0;
		const { db } = await fixture({}, (query) => {
			if (query.includes('"work_interaction_card_revisions"'))
				historyReads += 1;
		});
		models.learning.mockResolvedValue({
			config: { enabled: true },
			weights: {
				usefulness: [{ key: "class:relationship", value: -100, examples: 100 }],
			},
		});
		const revisedCard = async (
			total: number,
			restore?: number,
			metadata: Record<string, unknown> = {},
		) => {
			const requestId = await card(db, {
				metadata: {
					decisionClass: "relationship",
					cardRevision: total,
					...metadata,
				},
			});
			await db.insert(workInteractionCardRevisions).values(
				Array.from({ length: total }, (_, index) => ({
					id: `${requestId}-${index + 1}`,
					orgId: ORG,
					requestId,
					revision: index + 1,
					body: "Draft",
					cause:
						index + 1 === restore
							? ("restore" as const)
							: ("agent_rewrite" as const),
					actorType: "user",
					actorId: USER,
					createdAt: "2026-10-20T00:00:00.000Z",
				})),
			);
			return requestId;
		};
		const restored = await revisedCard(3, 2);
		const oldestInWindow = await revisedCard(101, 2);
		const pastWindow = await revisedCard(101, 1);
		const ordinary = await revisedCard(2);
		const unrevised = await card(db);
		const notLearned = await revisedCard(2, 2, { riskLevel: "critical" });

		const rows = await listRecipientCards(db, {
			orgId: ORG,
			recipientId: USER,
			status: "open",
			limit: 100,
		});
		const build = async (input: typeof rows) => {
			historyReads = 0;
			const cards = await buildSweepCards(db, {
				orgId: ORG,
				recipientId: USER,
				rows: input,
				graph: new Map(),
				dispositions: new Map(),
				now,
				qualification: DeckPipelineConfigSchema.parse({}).qualification,
				timeZone: "UTC",
			});
			return {
				reads: historyReads,
				learned: cards
					.filter((entry) => entry.learnedFeed)
					.map((entry) => entry.id)
					.sort(),
			};
		};
		// The rule before the group read: one full history per learned card.
		const expected: string[] = [];
		for (const row of rows)
			if (
				row.id !== notLearned &&
				!(await listCardRevisions(db, ORG, row.id)).some(
					(revision) => revision.cause === "restore",
				)
			)
				expected.push(row.id);
		expect(expected.sort()).toEqual([pastWindow, ordinary, unrevised].sort());
		expect(await build(rows)).toEqual({ reads: 1, learned: expected });
		expect(await build(rows.filter((row) => row.id === notLearned))).toEqual({
			reads: 0,
			learned: [],
		});
		const many = Array.from({ length: 91 }, (_, index) => ({
			...rows.find((row) => row.id === unrevised)!,
			id: `copy-${index}`,
		}));
		expect((await build(many.slice(0, 90))).reads).toBe(1);
		expect((await build(many)).reads).toBe(2);
		expect(await listRestoredCardIds(db, "org-other", [restored])).toEqual([]);

		await sweepOrganizationDeck(db, ORG, now);
		const statuses = await Promise.all(
			[restored, oldestInWindow, notLearned, ...expected].map(
				async (id) => (await status(db, id)).status,
			),
		);
		expect(statuses).toEqual([
			"open",
			"open",
			"open",
			"cancelled",
			"cancelled",
			"cancelled",
		]);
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
