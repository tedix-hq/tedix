import { createDbClient, type DbClient } from "@tedix/db/client";
import { organizations } from "@tedix/db/schema/organizations";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import {
	workInteractionCardRevisions,
	workInteractionResponses,
	workInteractions,
} from "@tedix/db/schema/work-factory";
import { workItems, workAttempts } from "@tedix/db/schema/work-items";
import { upsertDecisionEdges } from "@tedix/db/queries/decision-graph";
import { learningInteractionEvents } from "@tedix/db/schema/learning-feedback";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { getDeckSweepReceipt } from "@tedix/db/queries/work-items/deck-sweep";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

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

import { sweepCard, sweepOrganizationDeck } from "./deck-pipeline-sweep";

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
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const db = createDbClient(createD1Facade(sqlite));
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
		descopeUserId: USER,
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
	sqlite.exec(`INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES('${AGENT}','${ORG}','devin','Devin','oauth_client','client-1','user','${USER}');
		INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES('session-1','${ORG}','${AGENT}','devin:session-1','devin','fixture','fixture','fixture','fixture','explicit','2026-10-01T00:00:00.000Z','2026-10-01T00:00:00.000Z');`);
	return { db, sqlite };
}

/** Stage a person's restore directly; the next sweep runs with every guard. */
async function withoutInteractionUpdateGuards(
	sqlite: ReturnType<typeof createMigratedSqlite>,
	change: () => Promise<unknown>,
) {
	const guards = sqlite
		.prepare(
			"SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name='work_interactions' AND sql LIKE '%BEFORE UPDATE%'",
		)
		.all() as { name: string; sql: string }[];
	for (const { name } of guards) sqlite.exec(`DROP TRIGGER "${name}"`);
	await change();
	for (const { sql } of guards) sqlite.exec(sql);
}

const expiredDecision = {
	decisionDeck: {
		version: 1,
		kind: "decision",
		classId: "ops.booth",
		proposal: "Staff the booth?",
		whyNow: "The event is on 20 October.",
		recommendation: "Staff it.",
		reversibility: "two_way",
		blastRadius: "One event",
		confidence: null,
		costOfWaiting: "The event passes.",
		expiresAt: "2026-10-20T18:00:00.000Z",
		reasoning: "Event day.",
		options: [
			{
				id: "yes",
				label: "Yes",
				intent: "approve",
				consequence: "Staffs it.",
				cost: "None",
			},
			{
				id: "no",
				label: "No",
				intent: "reject",
				consequence: "Skips it.",
				cost: "None",
			},
		],
	},
};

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
	it("retires expired, finished-Work and duplicate cards and keeps actionable ones", async () => {
		const { db } = await fixture();
		const expired = await card(db, { metadata: expiredDecision });
		const finished = await card(db, { workItemId: WORK_DONE });
		const overdue = await card(db, { dueAt: "2026-10-01T00:00:00.000Z" });
		const older = await card(db, {
			subject: "Publish the reply to Omar?",
			createdAt: "2026-10-19T00:00:00.000Z",
		});
		const newer = await card(db, {
			subject: "Publish the reply to Omar",
			createdAt: "2026-10-20T09:00:00.000Z",
		});
		await upsertDecisionEdges(db, ORG, [
			{
				kind: "same_as",
				from: { kind: "deck_card", id: older },
				to: { kind: "deck_card", id: newer },
				source: "fictional-test",
			},
		]);
		const expiredHumanDecision = await card(db, {
			creatorType: "user",
			creatorId: USER,
			metadata: expiredDecision,
		});
		const expiredRequest = await card(db, {
			expiresAt: "2026-10-20T00:00:00.000Z",
		});
		const receipt = await sweepOrganizationDeck(db, ORG, now);
		expect(receipt).toMatchObject({
			mode: "enforce",
			recipients: 1,
			retired: 2,
			merged: 1,
			errors: 0,
		});
		expect((await status(db, expired)).status).toBe("cancelled");
		expect((await status(db, finished)).status).toBe("cancelled");
		expect((await status(db, older)).status).toBe("cancelled");
		expect((await status(db, older)).metadata.curation).toMatchObject({
			status: "cancelled",
			successorId: newer,
			reason: `Merged into ${newer}.`,
			retirement: { reason: "duplicate" },
		});
		expect((await status(db, finished)).metadata.curation).toMatchObject({
			status: "cancelled",
			reason: "Already decided.",
			retirement: { reason: "already_decided", workItemId: WORK_DONE },
		});
		for (const id of [overdue, newer, expiredHumanDecision, expiredRequest])
			expect((await status(db, id)).status).toBe("open");
		expect(await getDeckSweepReceipt(db, ORG)).toMatchObject({
			at: now.toISOString(),
			// The overdue question and surviving duplicate are live. Both expired
			// requests stay open in storage but are excluded from the Deck.
			metrics: [{ recipientId: USER, liveCards: 2, removals: 3 }],
		});
	});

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

	it("cancels an ask the person taught is not worth their time instead of hiding it", async () => {
		const { db } = await fixture();
		models.learning.mockResolvedValue({
			config: { enabled: true },
			weights: {
				usefulness: [{ key: "class:relationship", value: -3, examples: 5 }],
			},
		});
		const taught = await card(db);
		const receipt = await sweepOrganizationDeck(db, ORG, now);
		expect(receipt).toMatchObject({ retired: 1, errors: 0 });
		const row = await status(db, taught);
		expect(row.status).toBe("cancelled");
		expect(row.metadata.curation).toMatchObject({
			status: "cancelled",
			reason:
				"Withdrawn: you marked asks like this as not worth your time. Undo puts it back.",
			retirement: { reason: "no_longer_relevant" },
		});
	});

	it("keeps a taught-away ask the recipient restored", async () => {
		const { db, sqlite } = await fixture();
		models.learning.mockResolvedValue({
			config: { enabled: true },
			weights: {
				usefulness: [{ key: "class:relationship", value: -3, examples: 5 }],
			},
		});
		const taught = await card(db);
		await sweepOrganizationDeck(db, ORG, now);
		// Undo: the recipient restores the original revision and reopens the card.
		await db.insert(workInteractionCardRevisions).values({
			id: "restore-1",
			orgId: ORG,
			requestId: taught,
			revision: 3,
			body: "I recommend the first option.",
			cause: "restore",
			actorType: "user",
			actorId: USER,
			parentRevision: 1,
			createdAt: "2026-10-21T07:05:00.000Z",
		});
		await withoutInteractionUpdateGuards(sqlite, () =>
			db
				.update(workInteractions)
				.set({
					status: "open",
					metadata: { decisionClass: "relationship", cardRevision: 3 },
				})
				.where(eq(workInteractions.id, taught)),
		);
		const next = await sweepOrganizationDeck(
			db,
			ORG,
			new Date("2026-10-21T07:15:00.000Z"),
		);
		expect(next).toMatchObject({ retired: 0, errors: 0 });
		expect((await status(db, taught)).status).toBe("open");
	});

	it("counts an undone removal as a wrong removal on the next tick", async () => {
		const { db, sqlite } = await fixture();
		const expired = await card(db, { metadata: expiredDecision });
		await card(db);
		await sweepOrganizationDeck(db, ORG, now);
		await withoutInteractionUpdateGuards(sqlite, () =>
			db
				.update(workInteractions)
				.set({ status: "open", metadata: { decisionClass: "relationship" } })
				.where(eq(workInteractions.id, expired)),
		);
		const next = await sweepOrganizationDeck(
			db,
			ORG,
			new Date("2026-10-21T07:15:00.000Z"),
		);
		expect(next.metrics[0]).toMatchObject({
			wrongRemovals: 1,
			wrongProtectedRemovals: 0,
			liveCards: 2,
			morning: null,
		});
	});

	it("takes the 08:30 morning count in the organization's timezone", async () => {
		const { db } = await fixture({ timezone: "Europe/Berlin" });
		await card(db);
		const receipt = await sweepOrganizationDeck(
			db,
			ORG,
			new Date("2026-10-21T06:45:00.000Z"),
		);
		expect(receipt.metrics[0]?.morning).toEqual({
			date: "2026-10-21",
			liveCards: 1,
		});
	});

	it("only counts what it would retire in shadow mode", async () => {
		const { db } = await fixture({
			deckPipeline: { sweep: { mode: "shadow" } },
		});
		const expired = await card(db, { metadata: expiredDecision });
		const receipt = await sweepOrganizationDeck(db, ORG, now);
		expect(receipt).toMatchObject({ wouldRetire: 1, retired: 0 });
		expect((await status(db, expired)).status).toBe("open");
	});

	it("bounds failed ranking attempts across recipients and reserves their budget together", async () => {
		const examples = Array.from({ length: 8 }, (_, index) => ({
			id: `example-${index}`,
			cardId: `old-${index}`,
			title: `Routine status ${index}`,
			summary: "A status digest with no owner decision.",
			label: "NOISE",
			evidenceRef: `learning:${index}`,
			decidedAt: "2026-10-01T00:00:00.000Z",
		}));
		const { db } = await fixture({
			deckCuratorRanker: { enabled: true, perRunReservationMicros: 10000 },
			deckPipeline: { secondKey: { maxPerRun: 2 } },
			deckCurators: [
				{
					tediId: "33333333-3333-4333-8333-333333333333",
					recipientId: USER,
					gadgetId: "44444444-4444-4444-8444-444444444444",
					enabled: true,
					examples,
				},
				{
					tediId: "33333333-3333-4333-8333-333333333333",
					recipientId: "user-2",
					gadgetId: "44444444-4444-4444-8444-444444444444",
					enabled: true,
					examples,
				},
			],
		});
		for (let index = 0; index < 5; index++)
			await card(db, { subject: `Review status ${index}?` });
		await db.insert(organizationMembers).values({
			id: "member-2",
			organizationId: ORG,
			userId: "user-2",
			descopeUserId: "user-2",
			email: "second@example.com",
			status: "active",
		});
		await card(db, {
			targetId: "user-2",
			subject: "Review second recipient status?",
		});
		models.qwen.mockResolvedValue(null);
		const receipt = await sweepOrganizationDeck(
			db,
			ORG,
			now,
			{} as CloudflareEnv,
		);
		expect(models.qwen).toHaveBeenCalledTimes(2);
		expect(receipt).toMatchObject({
			ranked: 0,
			rankNotes: { attempted: 2, modelFailed: 2 },
		});
		const [org] = await db
			.select({ metadata: organizations.metadata })
			.from(organizations)
			.where(eq(organizations.id, ORG));
		expect(org?.metadata).toMatchObject({
			deckRankerBudget: { reservedMicros: 10000 },
		});
	});

	it("logs Qwen's label and the second key in shadow without hiding anything", async () => {
		const examples = Array.from({ length: 8 }, (_, index) => ({
			id: `example-${index}`,
			cardId: `old-${index}`,
			title: `Routine status ${index}`,
			summary: "A status digest with no owner decision.",
			label: index % 2 ? "VALUABLE" : "NOISE",
			evidenceRef: `audit:${index}`,
			decidedAt: "2026-10-01T00:00:00.000Z",
		}));
		const { db } = await fixture({
			deckCuratorRanker: { enabled: true },
			deckCurators: [
				{
					tediId: "33333333-3333-4333-8333-333333333333",
					recipientId: USER,
					gadgetId: "44444444-4444-4444-8444-444444444444",
					enabled: true,
					examples,
				},
			],
		});
		const id = await card(db, { subject: "Acknowledge the weekly status?" });
		const receipt = await sweepOrganizationDeck(
			db,
			ORG,
			now,
			{} as CloudflareEnv,
		);
		expect(receipt).toMatchObject({ ranked: 1, hidden: 0 });
		const row = await status(db, id);
		expect(row.status).toBe("open");
		expect(row.metadata.curation).toMatchObject({
			status: "open",
			penalty: -10,
			shadow: { label: "NOISE", secondKeyNoise: 0.97, wouldHide: true },
		});
		expect(models.qwen).toHaveBeenCalledTimes(1);
		await sweepOrganizationDeck(db, ORG, now, {} as CloudflareEnv);
		expect(models.qwen).toHaveBeenCalledTimes(1);
	});

	it("reports the rule-baseline comparison without reordering the Deck", async () => {
		const examples = Array.from({ length: 8 }, (_, index) => ({
			id: `example-${index}`,
			cardId: `old-${index}`,
			title: `Routine status ${index}`,
			summary: "A status digest with no owner decision.",
			label: index % 2 ? "VALUABLE" : "NOISE",
			evidenceRef: `audit:${index}`,
			decidedAt: "2026-10-01T00:00:00.000Z",
		}));
		const { db } = await fixture({
			deckCuratorRanker: { enabled: true },
			deckCurators: [
				{
					tediId: "33333333-3333-4333-8333-333333333333",
					recipientId: USER,
					gadgetId: "44444444-4444-4444-8444-444444444444",
					enabled: true,
					examples,
				},
			],
		});
		await card(db, { subject: "Acknowledge the weekly status?" });
		await card(db, { subject: "Confirm the venue for Friday?" });
		const receipt = await sweepOrganizationDeck(
			db,
			ORG,
			now,
			{} as CloudflareEnv,
		);
		expect(receipt.rankNotes).toMatchObject({
			ruleCompared: 1,
			rulePairs: 1,
			ruleTopSize: 2,
			ruleTopOverlap: 2,
		});
		expect(receipt).toMatchObject({ hidden: 0, retired: 0 });
	});

	it("hides a would-hide card only in a class that earned hiding, and counts its undo", async () => {
		const classKey = "answer|external_agent:agent-1";
		const { db } = await fixture({
			deckPipeline: {
				hidingClasses: [
					{
						recipientId: USER,
						classKey,
						state: "hiding",
						changedAt: "2026-11-04T00:00:00.000Z",
						reason: "earned",
					},
				],
			},
		});
		const shadow = (wouldHide: boolean) => ({
			curation: {
				schema: "tedix.deck-curation.v1",
				revision: null,
				status: "open",
				successorId: null,
				penalty: -10,
				reason: "ranked_lower",
				evidenceRefs: [],
				model: "qwen",
				exampleIds: [],
				shadow: {
					label: "NOISE",
					secondKeyNoise: wouldHide ? 0.99 : 0.5,
					wouldHide,
					classKey,
					at: "2026-10-21T06:00:00.000Z",
				},
			},
		});
		const hidden = await card(db, { metadata: shadow(true) });
		const kept = await card(db, { metadata: shadow(false) });
		const receipt = await sweepOrganizationDeck(db, ORG, now);
		expect(receipt.hidden).toBe(1);
		expect((await status(db, hidden)).status).toBe("cancelled");
		expect((await status(db, kept)).status).toBe("open");
	});
});

it("does not protect a status note for the words in its report", () => {
	const row = (kind: string, metadata: Record<string, unknown> = {}) =>
		({
			id: "card-1",
			kind,
			status: "open",
			subject: "Support digest",
			prompt:
				"Two tickets are waiting. Nothing was published or deleted; renew the connection token next week.",
			creatorType: "tedi",
			creatorId: "tedi-1",
			workItemId: null,
			dueAt: null,
			expiresAt: null,
			createdAt: "2026-10-20T08:00:00.000Z",
			resolvedAt: null,
			cancelledAt: null,
			version: 1,
			metadata,
		}) as Parameters<typeof sweepCard>[0];
	const none = new Map<string, string>();
	expect(sweepCard(row("question"), none).protected).toBe(true);
	expect(sweepCard(row("coordination"), none).protected).toBe(false);
	expect(
		sweepCard(row("coordination", { riskLevel: "high" }), none).protected,
	).toBe(true);
	expect(
		sweepCard(row("coordination", { secureAction: true }), none).protected,
	).toBe(true);
});

it("retires graph-linked prior decisions with their evidence; keeps a remaining owner task", async () => {
	const { db } = await fixture();
	const decided = await card(db, {
		subject: "Should Maple renew?",
		metadata: { riskLevel: "high" },
	});
	const task = await card(db, {
		subject: "Maple login (about 3 min)",
		prompt: "1. Sign in with MFA.\n2. Remove the old key.",
		metadata: {
			ownerTask: {
				presence: "mfa",
				steps: ["Sign in with MFA.", "Remove the old key."],
				estimatedMinutes: 3,
			},
		},
	});
	await upsertDecisionEdges(
		db,
		ORG,
		[decided, task].map((id) => ({
			kind: "decided_by" as const,
			from: { kind: "deck_card" as const, id },
			to: { kind: "owner_instruction" as const, id: "fictional-maple-lesson" },
			source: "fictional-owner",
			evidenceRef: "/lessons/fictional-maple-lesson",
		})),
	);
	const result = await sweepOrganizationDeck(db, ORG, now);
	expect(result.retired).toBe(1);
	expect((await status(db, decided)).metadata.curation).toMatchObject({
		retirement: { reason: "already_decided" },
		reason: "Already decided.",
		evidenceRefs: ["/lessons/fictional-maple-lesson"],
	});
	expect((await status(db, task)).status).toBe("open");
});

it("uses the recorded answer of a linked resolved duplicate", async () => {
	const { db } = await fixture();
	const answered = await card(db, { subject: "Maple renewal" });
	await db.insert(workInteractionResponses).values({
		id: "maple-answer",
		orgId: ORG,
		interactionId: answered,
		resolvedRequestVersion: 2,
		resolutionFence: "maple-answer",
		responderType: "user",
		responderId: USER,
		body: "Renew it.",
		responseKind: "answer",
		resolvesRequest: true,
		respondedAt: "2026-10-20T12:00:00.000Z",
	});
	const repeated = await card(db, { subject: "Continue the orchard plan?" });
	await upsertDecisionEdges(db, ORG, [
		{
			kind: "same_as",
			from: { kind: "deck_card", id: repeated },
			to: { kind: "deck_card", id: answered },
			source: "fictional-curator",
		},
		{
			kind: "card_answers",
			from: { kind: "deck_card", id: answered },
			to: { kind: "decision", id: "maple-answer" },
			source: "fictional-owner",
			evidenceRef: "/work/interactions/maple-answer",
		},
	]);
	const result = await sweepOrganizationDeck(db, ORG, now);
	expect(result.retired).toBe(1);
	expect((await status(db, repeated)).metadata.curation).toMatchObject({
		retirement: { reason: "already_decided" },
		evidenceRefs: ["/work/interactions/maple-answer"],
	});
});

it("keeps a daily agent-decision review until its decisions have outcomes", async () => {
	const { db, sqlite } = await fixture();
	// The anchor Work's latest attempt expired; the review is not that
	// Work's ask and must not share its fate. Seed it without admission.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	await db.insert(workAttempts).values({
		id: "attempt-expired",
		orgId: ORG,
		workItemId: WORK_OPEN,
		executorType: "external_agent",
		executorId: AGENT,
		executorSessionId: "session-1",
		externalSessionKey: "devin:session-1",
		attemptNumber: 1,
		runtimeState: "expired",
		outcome: "expired",
		startedAt: "2026-10-20T00:00:00.000Z",
		heartbeatAt: "2026-10-20T00:30:00.000Z",
		expiresAt: "2026-10-20T00:30:00.000Z",
		finishedAt: "2026-10-20T00:30:00.000Z",
	});
	const review = await card(db, {
		subject: "Review 2 agent decisions from overnight?",
		prompt: "Your agents made 2 decisions on their own.",
		creatorType: "system",
		creatorId: "tedix",
		metadata: {
			source: "agent-decision-review",
			reviewDate: "2026-10-21",
			decisionIds: ["decision-1", "decision-2"],
		},
	});
	const plain = await card(db);
	// Cards created before reviews stopped anchoring in the graph can still
	// carry the edge; the review must not merge or be merged by it.
	await upsertDecisionEdges(
		db,
		ORG,
		[review, plain].map((id) => ({
			kind: "card_from_work" as const,
			from: { kind: "deck_card" as const, id },
			to: { kind: "work_item" as const, id: WORK_OPEN },
			source: "fictional-test",
		})),
	);
	const first = await sweepOrganizationDeck(db, ORG, now);
	expect((await status(db, review)).status).toBe("open");
	// An ordinary card on the same Work still follows its source's state.
	expect((await status(db, plain)).status).toBe("cancelled");
	expect(first.retired).toBe(1);

	await db.insert(learningInteractionEvents).values(
		["decision-1", "decision-2"].map((id, index) => ({
			id: `outcome-${index}`,
			organizationId: ORG,
			actorType: "user" as const,
			actorId: USER,
			clientEventId: `outcome-${index}`,
			signalClass: "governance" as const,
			eventKind: "accepted" as const,
			scopeKind: "organization" as const,
			scopeId: ORG,
			surface: "agent_decision",
			targetType: "agent_decision",
			targetId: id,
			occurredAt: "2026-10-21T06:30:00.000Z",
			metadata: {
				schema: "tedix.agent-decision-outcome.v1",
				outcome: "worked",
				by: "person",
			},
		})),
	);
	const second = await sweepOrganizationDeck(
		db,
		ORG,
		new Date("2026-10-21T07:15:00.000Z"),
	);
	expect(second.retired).toBe(1);
	expect((await status(db, review)).metadata.curation).toMatchObject({
		status: "cancelled",
		reason: "Every listed decision already has an outcome.",
		retirement: { reason: "already_decided" },
	});
});

it("judges a runner's hold card by the answers the person sees", () => {
	const row = {
		id: "card-hold",
		kind: "question",
		status: "open",
		subject: 'What should happen with "Port the landing page"?',
		prompt:
			'Claude Code stopped working on "Port the landing page". Three tries failed.',
		creatorType: "user",
		creatorId: "owner-1",
		workItemId: "10000000-0000-4000-8000-000000000004",
		dueAt: null,
		expiresAt: null,
		createdAt: "2026-10-20T08:00:00.000Z",
		resolvedAt: null,
		cancelledAt: null,
		version: 1,
		metadata: {
			source: "lane-dispatch-blocker",
			laneBlocker: {
				kind: "execution_hold",
				executor: "claude-code",
				workVersion: 7,
			},
		},
	} as unknown as Parameters<typeof sweepCard>[0];
	// As filed it is a free-text question; with its answers it is a choice.
	expect(sweepCard(row, new Map()).askKind).toBe("decide");
	expect(
		sweepCard({ ...row, metadata: {} } as typeof row, new Map()).askKind,
	).toBe("answer");
});
