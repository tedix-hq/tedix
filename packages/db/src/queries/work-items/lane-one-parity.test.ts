import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { jsonWrite } from "../../core-store/dialect";
import { createMigratedStore } from "../../test/migrated-stores";
import { workDue } from "../../schema/work-due";
import { organizations } from "../../schema/organizations";
import { organizationMembers } from "../../schema/organization-members";
import { tedis } from "../../schema/tedis";
import { projects } from "../../schema/projects";
import { tediObjectives } from "../../schema/tedi-objectives";
import {
	commitmentWakeOutbox,
	workItems,
	workAttempts,
	workItemComments,
	workItemRelations,
} from "../../schema/work-items";
import { workAdmissions } from "../../schema/work-factory";
import {
	workInteractions,
	workInteractionResponses,
} from "../../schema/work-interactions";
import {
	listWorkInteractionInbox,
	listWorkInteractionInboxEnrichment,
} from "@tedix/db/queries/work-items/interaction-inbox";
import {
	setWorkInteractionAttention,
	getWorkInteractionAttention,
} from "./interaction-attention";
import { createWorkInteraction, getWorkInteraction } from "./interactions";
import {
	listDeckSourceObjectivesAndWorkFacts,
	listCardStatuses,
	listDeckSourceStates,
	listDeckSweepOrganizations,
	listDeckSweepRecipients,
	listRecipientCards,
	findNotUsefulAnswer,
	getDeckSweepReceipt,
	readDeckRules,
	recordDeckSweepReceipt,
	setDeckHidingClasses,
	setDeckRules,
} from "./deck-sweep";
import {
	listUndeliveredWorkInteractionResponses,
	recordWorkInteractionDeliveries,
	listWorkInteractionDeliveries,
} from "./interaction-deliveries";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { DeckSweepReceiptSchema } from "@tedix/api-contract/schemas/deck-pipeline";
import { tediEmailThreads, tediEmailMessages } from "../../schema/tedi-email";
import { workspaceOutputIndex } from "../../schema/workspace-feed";
import { flushWorkInteractionDigests } from "./interaction-digests";
import { reviewWorkInteraction } from "./interaction-reviews";
import { retireDecisionReviews } from "./decision-review-retirement";
import { respondToWorkInteraction } from "./interaction-responses";
import {
	listWorkInteractionDeliveriesPage,
	listWorkInteractionResponsesByVersion,
	readWorkInteractionResponseReceipt,
	readWorkInteractionSyncHead,
} from "@tedix/db/queries/work-items/interaction-sync";
import {
	addWorkItemComment,
	recordWorkConfirmation,
	decisionRelevantWorkComment,
	recordWorkDecisionContinuation,
} from "./comments";
import { nudgeLaneHandoffs, withdrawStaleLaneNudges } from "./lane-handoffs";
import { prefetchDecisionSources } from "./decision-source-prefetch";
import { decisionSourcesReview } from "./decision-sources";
import { decisionActionChangeDetail } from "./decision-action-recheck";
import { getDeckDecisionContexts } from "../deck-decision-contexts";
import {
	buildCardSourceWorkStatement,
	terminalWorkItemIds,
} from "../decision-duplicates";
import { upsertDecisionEdges } from "../decision-edges";
import { getDecisionContext } from "../decision-graph";

const at = "2026-11-25T12:00:00.000Z";
const later = "2026-11-26T08:00:00.000Z";
const never = "2099-01-01T00:00:00.000Z";
// More ids than D1's 100 bound parameters, so reads must chunk.
const missing = Array.from({ length: 150 }, (_, i) => `missing-${i}`);
const work = (id: string, fields: Partial<typeof workItems.$inferInsert>) => ({
	id,
	orgId: "orchard",
	title: id,
	disposition: "accepted" as const,
	admissionSpecRevision: `spec-${id}`,
	createdAt: at,
	...fields,
});
const interaction = (
	id: string,
	fields: Partial<typeof workInteractions.$inferInsert> = {},
) => ({
	id,
	orgId: "orchard",
	workItemId: "source",
	kind: "question" as const,
	subject: id,
	prompt: "Ready?",
	creatorType: "user" as const,
	creatorId: "reader",
	targetType: "user" as const,
	targetId: "reader",
	createdAt: at,
	...fields,
});
const answer = (
	id: string,
	interactionId: string,
	responderId: string,
	body: string,
) => ({
	id,
	orgId: "orchard",
	interactionId,
	resolvedRequestVersion: 2,
	resolutionFence: id,
	responderType: "user" as const,
	responderId,
	responseKind: "answer" as const,
	body,
	resolvesRequest: true,
	respondedAt: at,
});
const tedi = (id: string) => ({
	id,
	organizationId: "orchard",
	name: id,
	slug: id,
});
const option = (id: string, intent: "approve" | "reject") => ({
	id,
	label: id,
	intent,
	consequence: id,
	cost: "None",
});

describe.each(["d1", "postgres"] as const)("%s", (store) => {
	let db: DbClient;
	let close: (() => void | Promise<void>) | undefined;
	beforeAll(async () => {
		({ db, close } = await createMigratedStore(store));
		await db.insert(coreTable(db, organizations)).values([
			{
				id: "orchard",
				name: "Orchard",
				slug: "orchard",
				metadata: {
					secretEgressMode: "warn",
					decisionLearning: DecisionLearningConfigSchema.parse({}),
				},
			},
			{ id: "river", name: "River", slug: "river", metadata: {} },
		]);
		await db.insert(coreTable(db, organizationMembers)).values(
			["reader", "someone"].map((id) => ({
				id,
				organizationId: "orchard",
				userId: id,
				descopeUserId: id,
				email: `${id}@example.test`,
			})),
		);
		await db.insert(coreTable(db, tedis)).values(tedi("gardener"));
		await db.insert(coreTable(db, tediObjectives)).values({
			id: "grow",
			orgId: "orchard",
			tediId: "gardener",
			accountableOwnerType: "tedi",
			accountableOwnerId: "gardener",
			title: "Grow",
			priority: 1,
			createdAt: at,
		});
		await db.insert(coreTable(db, projects)).values({
			id: "trees",
			orgId: "orchard",
			key: "TREES",
			name: "Trees",
			objectiveId: "grow",
			createdAt: at,
		});
		await db
			.insert(coreTable(db, workItems))
			.values([
				work("source", { projectId: "trees", riskLevel: "medium" }),
				work("waiting", { projectId: "trees" }),
				work("foreign", { orgId: "river", disposition: "completed" }),
			]);
		const executor = {
			orgId: "orchard",
			workItemId: "waiting",
			executorType: "tedi" as const,
			executorId: "gardener",
			expiresAt: never,
		};
		await db.insert(coreTable(db, workAdmissions)).values({
			...executor,
			id: "admission",
			workItemVersion: 1,
			admissionSpecRevision: "spec-waiting",
			decision: "admitted",
			decidedAt: at,
			createdAt: at,
		});
		await db.insert(coreTable(db, workAttempts)).values({
			...executor,
			id: "attempt",
			admissionId: "admission",
			runtimeState: "running",
			attemptNumber: 1,
			startedAt: at,
			heartbeatAt: at,
		});
		// A dependency can arrive after the attempt was admitted.
		await db.insert(coreTable(db, workItemRelations)).values({
			id: "blocks",
			orgId: "orchard",
			fromWorkItemId: "source",
			toWorkItemId: "waiting",
			relationType: "blocks",
			createdAt: at,
		});
		await db.insert(coreTable(db, workInteractions)).values([
			interaction("card", {
				subject: "Harvest?",
				metadata: { sessionId: "session", host: "codex" },
			}),
			interaction("private", {
				prompt: "Private",
				creatorId: "someone",
				targetId: "someone",
				metadata: { sessionId: "private" },
			}),
			interaction("refused", {
				subject: "  Harvest? ",
				metadata: { curation: { notUseful: { reason: "Later" } } },
			}),
		]);
		await db
			.insert(coreTable(db, workInteractionResponses))
			.values([
				answer("answer", "card", "reader", "Yes"),
				answer("private-answer", "private", "someone", "Private"),
			]);
		await cancel("refused", at);
	}, 120_000);
	afterAll(async () => {
		await close?.();
	});
	const cancel = (id: string, now: string) => {
		const table = coreTable(db, workInteractions);
		return db
			.update(table)
			.set({
				status: "cancelled",
				cancelledAt: now,
				resolutionFence: `cancel-${id}`,
				version: sql`${table.version}+1`,
			})
			.where(eq(table.id, id));
	};
	const ask = (id: string, kind: "question" | "coordination", now: string) =>
		createWorkInteraction(db, {
			id,
			orgId: "orchard",
			workItemId: "source",
			kind,
			subject: id,
			prompt: "Ready?",
			creator: { type: "tedi", id: "gardener" },
			targetType: "user",
			targetId: "someone",
			now,
		});
	it("prefetches output and email citations as sets and rereads them at the answer boundary", async () => {
		const uuid = (n: number) =>
			`20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
		const [tediId, threadId, outputId, revisionId] = [999, 400, 600, 800].map(
			uuid,
		) as [string, string, string, string];
		await db.insert(coreTable(db, tedis)).values(tedi(tediId));
		const mailbox = { organizationId: "orchard", tediId };
		await db.insert(coreTable(db, tediEmailThreads)).values({
			...mailbox,
			id: threadId,
			subjectNorm: "Review",
			lastMessageAt: at,
			updatedAt: at,
		});
		const message = {
			...mailbox,
			threadId,
			direction: "inbound" as const,
			fromAddr: "sender@example.test",
			to: [{ email: "mailer@example.test" }],
			subject: "Review",
			status: "received" as const,
			receivedAt: at,
		};
		await db
			.insert(coreTable(db, tediEmailMessages))
			.values({ id: "first-message", ...message });
		await db.insert(coreTable(db, workspaceOutputIndex)).values({
			id: `${outputId}:1`,
			organizationId: "orchard",
			workspaceId: "review-space",
			outputId,
			revision: 1,
			revisionId,
			isCurrent: 1,
			outputKind: "document",
			title: "Review",
			status: "active",
			...{ outputCreatedByKind: "user", outputCreatedById: "reader" },
			...{ revisionCreatedByKind: "user", revisionCreatedById: "reader" },
			...{ outputCreatedAt: at, revisionCreatedAt: at },
			updatedAt: at,
		});
		const requests = Array.from({ length: 150 }, (_, n) => ({
			status: "open",
			kind: "question",
			targetType: "user",
			subject: "Review",
			prompt: "Ready?",
			metadata: {
				decisionSources: [
					{ kind: "output", id: n ? uuid(n) : outputId, revisionId },
					{
						kind: "email_thread",
						id: n ? uuid(n) : threadId,
						tediId,
						updatedAt: at,
						lastMessageAt: at,
						messageCount: 1,
					},
				],
			},
		}));
		const select = vi.spyOn(db, "select");
		const prefetch = await prefetchDecisionSources(db, "orchard", requests);
		const reviews = await Promise.all(
			requests.map((request) =>
				decisionSourcesReview(db, "orchard", request, { prefetch }),
			),
		);
		expect(select).toHaveBeenCalledTimes(2);
		select.mockRestore();
		expect(reviews[0]).toEqual({ current: true });
		expect(reviews.slice(1).every((review) => !review.current)).toBe(true);
		const foreign = await prefetchDecisionSources(db, "river", requests);
		expect(
			await decisionSourcesReview(db, "river", requests[0]!, {
				prefetch: foreign,
			}),
		).toEqual({ current: false });
		await db
			.insert(coreTable(db, tediEmailMessages))
			.values({ id: "delayed-message", ...message });
		expect(await decisionSourcesReview(db, "orchard", requests[0]!)).toEqual({
			current: false,
		});
	});
	it("keeps comment relevance and continuation fences identical for decision callers", async () => {
		const workId = "10000000-0000-4000-8000-000000000001";
		await db.insert(coreTable(db, workItems)).values(work(workId, {}));
		for (const [id, authorId, metadata] of [
			["progress", "reader", { decisionImpact: "progress" }],
			["answer-record", "reader", { schema: "tedix.decision-answer.v1" }],
			["fact", "someone", {}],
		] as const)
			await addWorkItemComment(db, {
				id,
				orgId: "orchard",
				workItemId: workId,
				authorType: "external_agent",
				authorId,
				body: id,
				metadata,
				createdAt: later,
				recordActivity: true,
			});
		const comments = coreTable(db, workItemComments);
		const request = {
			...interaction("protected", { workItemId: workId, prompt: "Publish?" }),
			subject: "Publish the release",
			creatorType: "external_agent",
			status: "open",
			metadata: {},
		};
		expect(
			(
				await db
					.select({ id: comments.id })
					.from(comments)
					.where(
						and(
							eq(comments.orgId, "orchard"),
							decisionRelevantWorkComment(db, request),
						),
					)
			).map((row) => row.id),
		).toEqual(["fact"]);
		const change = await decisionActionChangeDetail(db, "orchard", request);
		expect(change).toMatchObject({ reviewableThrough: later, note: "fact" });
		const pinned = {
			...request,
			subject: "Review",
			prompt: "Review?",
			metadata: {
				decisionSources: [
					{ kind: "work", id: workId, version: 1, commentCount: 0 },
				],
			},
		};
		const prefetch = await prefetchDecisionSources(db, "orchard", [pinned]);
		expect(prefetch.workReviews.get(pinned)?.get(`${workId}:0`)).toEqual({
			through: later,
			note: "fact",
		});
		expect(
			await decisionSourcesReview(db, "orchard", pinned, { prefetch }),
		).toEqual(await decisionSourcesReview(db, "orchard", pinned));

		const signal = {
			orgId: "orchard",
			workItemId: workId,
			kind: "answer" as const,
			requestId: "card",
			responseId: "answer",
			at: later,
		};
		expect(await recordWorkDecisionContinuation(db, signal)).toHaveLength(1);
		expect(await recordWorkDecisionContinuation(db, signal)).toHaveLength(0);
		expect(
			await recordWorkDecisionContinuation(db, { ...signal, orgId: "river" }),
		).toHaveLength(0);
		const items = coreTable(db, workItems);
		const [item] = await db.select().from(items).where(eq(items.id, workId));
		expect(item).toMatchObject({
			version: 1,
			metadata: { decisionContinuation: { responseId: "answer" } },
		});
		const confirmation = {
			id: "corroboration",
			orgId: "orchard",
			workItemId: workId,
			principalType: "user" as const,
			principalId: "reader",
			evidenceRef: "test:proof",
			body: "Observed",
			occurredAt: later,
			createdAt: later,
		};
		const first = await recordWorkConfirmation(db, confirmation);
		const again = { ...confirmation, sessionId: "session" };
		expect(first.inserted).toBe(true);
		expect(await recordWorkConfirmation(db, again)).toMatchObject({
			confirmation: { sessionId: "session" },
		});
	});
	it("reads large graph sets and the shared deck snapshot without mixing organizations", async () => {
		const cardEdge = {
			kind: "card_from_work" as const,
			from: { kind: "deck_card" as const, id: "graph-card" },
			to: { kind: "work_item" as const, id: "source" },
			source: "backfill",
			occurredAt: at,
		};
		await upsertDecisionEdges(db, "orchard", [
			cardEdge,
			{
				kind: "blocks",
				from: { kind: "work_item", id: "source" },
				to: { kind: "work_item", id: "waiting" },
				source: "test",
				occurredAt: at,
			},
		]);
		await upsertDecisionEdges(db, "orchard", [
			{ ...cardEdge, occurredAt: later },
		]);
		await upsertDecisionEdges(db, "river", [
			{ ...cardEdge, to: { kind: "work_item", id: "foreign" } },
		]);
		const ids = [...missing, "graph-card"];
		const sources = await buildCardSourceWorkStatement(db, "orchard", ids);
		expect(new Map(sources.map((row) => [row.cardId, row.workId]))).toEqual(
			new Map([["graph-card", "source"]]),
		);
		for (const [orgId, terminal] of [
			["orchard", []],
			["river", ["foreign"]],
		] as const)
			expect(await terminalWorkItemIds(db, orgId, [...ids, "foreign"])).toEqual(
				new Set(terminal),
			);
		const single = await getDecisionContext(db, "orchard", "graph-card");
		const deck = await getDeckDecisionContexts(
			db,
			"orchard",
			ids.map((id) => ({ id })),
		);
		expect(deck.get("graph-card")).toEqual(single);
		expect(single.chain[0]).toMatchObject({
			node: { id: "source" },
			edge: { note: "source", occurredAt: at },
		});
		expect(single.blocksCount).toBe(1);
	});
	it("creates a page of reminders in one batch and withdraws them when their asks close", async () => {
		const now = "2026-11-26T09:00:00.000Z";
		const table = coreTable(db, workInteractions);
		await db.insert(table).values(
			["remind-a", "remind-b", "snoozed"].map((id) =>
				interaction(id, {
					creatorType: "system",
					creatorId: "tedix",
					createdAt: "2026-11-24T08:00:00.000Z",
					metadata: {
						laneHandoff: {},
						followThrough: {
							reviewAt: "2026-12-01T00:00:00.000Z",
							...(id === "snoozed"
								? { snoozedUntil: "2026-11-27T00:00:00.000Z" }
								: {}),
						},
					},
				}),
			),
		);
		expect(await nudgeLaneHandoffs(db, now)).toBe(2);
		expect(await nudgeLaneHandoffs(db, now)).toBe(0);
		await cancel("remind-a", now);
		expect(await withdrawStaleLaneNudges(db, now)).toBe(1);
	});
	it("creates, bundles, reviews and answers native interactions with the deployed guards", async () => {
		const now = "2026-11-26T12:00:00.000Z";
		await ask("digest-update", "coordination", "2026-11-25T22:00:00.000Z");
		await ask("review-ask", "question", "2026-11-25T22:00:00.000Z");
		for (const digests of [1, 0])
			expect(await flushWorkInteractionDigests(db, now)).toMatchObject({
				digests,
			});
		expect(
			await reviewWorkInteraction(db, {
				orgId: "orchard",
				interactionId: "review-ask",
				expectedVersion: 1,
				actor: { type: "tedi", id: "gardener" },
				action: "reask",
				note: "Please review",
				now: "2026-11-29T08:00:00.000Z",
			}),
		).toMatchObject({ status: "open", version: 2 });
		const answered = respondToWorkInteraction(db, {
			id: "lifecycle-answer",
			orgId: "orchard",
			interactionId: "review-ask",
			expectedVersion: 2,
			responder: { type: "user", id: "someone" },
			responseKind: "answer",
			body: "Ready",
			resolvesRequest: true,
			now: "2026-11-29T08:01:00.000Z",
		});
		await expect(answered).resolves.toMatchObject({ id: "lifecycle-answer" });
		const envelope = DecisionEnvelopeSchema.parse({
			version: 1,
			kind: "question",
			classId: "decision-facts-changed",
			proposal: "Review new facts",
			whyNow: "Changed",
			recommendation: "Review",
			reversibility: "two_way",
			blastRadius: "Review only",
			confidence: null,
			costOfWaiting: "Delayed",
			reasoning: "Changed facts",
			options: [option("review", "approve"), option("dismiss", "reject")],
		});
		await db.insert(coreTable(db, workInteractions)).values(
			interaction("facts-review", {
				workItemId: undefined,
				projectId: "trees",
				creatorType: "system",
				creatorId: "tedix",
				targetId: "someone",
				metadata: { decisionDeck: envelope, replacesDecisionId: "review-ask" },
				createdAt: now,
			}),
		);
		expect(
			await retireDecisionReviews(db, {
				orgId: "orchard",
				originalIds: ["review-ask"],
				now: "2026-11-29T08:02:00.000Z",
			}),
		).toBe(1);
	});
	it("reads deck sets beyond D1's parameter limit with tenant-scoped state, objectives and dependency facts", async () => {
		const ids = [...missing, "source", "waiting", "foreign"];
		expect(
			await listDeckSourceStates(db, "orchard", ids, new Date(at)),
		).toEqual(
			new Map([
				["source", "accepted"],
				["waiting", "blocked"],
			]),
		);
		expect(await listCardStatuses(db, "orchard", [...ids, "card"])).toEqual(
			new Map([["card", "resolved"]]),
		);
		const { objectives, facts } = await listDeckSourceObjectivesAndWorkFacts(
			db,
			"orchard",
			ids,
		);
		expect(objectives.get("source")).toMatchObject({ id: "grow", top: true });
		expect(facts.get("source")).toMatchObject({
			blocksCount: 1,
			blocksRunning: true,
		});
		expect(facts.has("foreign")).toBe(false);
		expect(await listDeckSweepOrganizations(db)).toEqual(["orchard"]);
		const recipients = await listDeckSweepRecipients(db, "orchard", 10);
		expect(recipients.flatMap((row) => row.recipientIds).sort()).toEqual([
			"reader",
			"someone",
		]);
		const reader = { orgId: "orchard", recipientId: "reader" };
		const [resolved] = await listRecipientCards(db, {
			...reader,
			status: "resolved",
			limit: 20,
		});
		expect(resolved?.id).toBe("card");
		const refused = { ...reader, subject: "Harvest?", workItemId: "source" };
		expect(await findNotUsefulAnswer(db, refused)).toMatchObject({
			id: "refused",
			reason: "Later",
		});
	});
	it("rejects stale rule writes and preserves them across sweep writes", async () => {
		const initial = await readDeckRules(db, "orchard");
		expect(initial.rules).toEqual([]);
		const rules = [
			{
				id: "rule-1",
				recipientId: "reader",
				sourceKey: "tedi:gardener",
				reason: "expired" as const,
				sentence: "Expired cards stay off your Deck.",
				evidenceIds: ["swipe-1"],
				createdAt: at,
			},
		];
		expect(await setDeckRules(db, "orchard", rules, initial.version)).toBe(
			true,
		);
		expect(await setDeckRules(db, "orchard", [], initial.version)).toBe(false);
		const current = await readDeckRules(db, "orchard");
		expect(current.rules).toEqual(rules);
		const hidingClasses = [
			{
				recipientId: "reader",
				classKey: "question|tedi:gardener",
				state: "shadow" as const,
				changedAt: at,
				reason: "test",
				recentHides: [],
			},
		];
		await setDeckHidingClasses(db, "orchard", hidingClasses);
		expect(await readDeckRules(db, "orchard")).toEqual(current);
		expect(await setDeckRules(db, "orchard", [], current.version)).toBe(true);
		expect(await setDeckRules(db, "orchard", rules, current.version)).toBe(
			false,
		);
		expect(await readDeckRules(db, "river")).toMatchObject({
			version: null,
			rules: [],
		});
		const zero = { retired: 0, merged: 0, ranked: 0, hidden: 0, errors: 0 };
		const sweep = { at, mode: "shadow", recipients: 1, wouldRetire: 0 };
		const receipt = DeckSweepReceiptSchema.parse({ ...sweep, ...zero });
		await recordDeckSweepReceipt(db, "orchard", receipt);
		expect(await getDeckSweepReceipt(db, "orchard")).toEqual(receipt);
		const table = coreTable(db, organizations);
		const [row] = await db
			.select({ metadata: table.metadata })
			.from(table)
			.where(eq(table.id, "orchard"));
		expect(row?.metadata).toMatchObject({
			secretEgressMode: "warn",
			decisionLearning: { deckPipeline: { rules: [], hidingClasses } },
		});
		expect(await getDeckSweepReceipt(db, "river")).toBeNull();
	});
	it("treats a malformed deck sweep receipt as missing", async () => {
		const table = coreTable(db, organizations);
		await db
			.update(table)
			.set({ metadata: jsonWrite(db, table.metadata, ["deckSweep"], "{") })
			.where(eq(table.id, "river"));
		expect(await getDeckSweepReceipt(db, "river")).toBeNull();
	});
	it("writes only owned delivery rows and preserves the first channel and timestamp on acknowledgement", async () => {
		const actor = { type: "user" as const, id: "reader" };
		const scope = { orgId: "orchard", actor, respondedAfter: at };
		const p = {
			orgId: "orchard",
			actor,
			responseIds: ["answer", "private-answer"],
			via: "hook" as const,
			acknowledged: false,
			now: at,
		};
		const pending = await listUndeliveredWorkInteractionResponses(db, {
			...scope,
			sessionId: "session",
			host: "codex",
		});
		expect(pending.map((row) => row.responseId)).toEqual(["answer"]);
		expect(await recordWorkInteractionDeliveries(db, p)).toMatchObject([
			{
				responseId: "answer",
				deliveredAt: at,
				deliveredVia: "hook",
				acknowledgedAt: null,
			},
		]);
		const acknowledgedAt = "2026-11-25T13:00:00.000Z";
		expect(
			await recordWorkInteractionDeliveries(db, {
				...p,
				via: "handoff",
				acknowledged: true,
				now: acknowledgedAt,
			}),
		).toMatchObject([
			{ deliveredAt: at, deliveredVia: "hook", acknowledgedAt },
		]);
		const foreignAsk = { orgId: "orchard", interactionId: "private" };
		expect(await listWorkInteractionDeliveries(db, foreignAsk)).toEqual([]);
		expect(await listUndeliveredWorkInteractionResponses(db, scope)).toEqual(
			[],
		);
	});
	it("pages native inbox rows without leaking generated fields and keeps attention scoped", async () => {
		const card = { orgId: "orchard", interactionId: "card" };
		const fyi = { kind: "fyi" as const, need: null, asks: 0 };
		await setWorkInteractionAttention(db, { ...card, ...fyi, decidedAt: at });
		expect(
			await getWorkInteractionAttention(db, { ...card, orgId: "river" }),
		).toBeNull();
		const page = await listWorkInteractionInbox(db, {
			orgId: "orchard",
			targetType: "user",
			targetId: "reader",
			states: ["resolved"],
			subjectSearch: "HARVEST",
			urgency: "later",
			observedAt: at,
		});
		expect(page.data).toMatchObject([
			{
				request: { id: "card", metadata: { host: "codex" } },
				effectiveState: "resolved",
				responseCount: 1,
				attentionKind: "fyi",
			},
		]);
		expect(page.data[0]!.request).not.toHaveProperty("source");
		expect(page.data[0]!.request).not.toHaveProperty("delegatedOwnerId");
	});

	it("accepts a decision effect receipt after more than 100 earlier responses", async () => {
		const interactionId = "long-decision";
		const citedWorkId = crypto.randomUUID();
		const works = coreTable(db, workItems);
		await db.insert(works).values(work(citedWorkId, {}));
		await db.insert(coreTable(db, workInteractions)).values(
			interaction(interactionId, {
				metadata: {
					decisionSources: [
						{ kind: "work", id: citedWorkId, version: 1, commentCount: 0 },
					],
				},
			}),
		);
		const responses = coreTable(db, workInteractionResponses);
		for (let index = 0; index < 101; index++) {
			await db.insert(responses).values({
				...answer(`earlier-${index}`, interactionId, "reader", "More context"),
				resolvedRequestVersion: index + 2,
				resolvesRequest: false,
			});
		}
		const response = {
			orgId: "orchard",
			interactionId,
			responder: { type: "user" as const, id: "reader" },
			responseKind: "answer" as const,
			now: later,
		};
		const kind = "delegate_work";
		const started = await respondToWorkInteraction(db, {
			...response,
			id: "long-decision-started",
			expectedVersion: 102,
			body: "Action started",
			resolvesRequest: false,
			metadata: { decisionEffect: { kind, status: "started" } },
		});
		await db.update(works).set({ version: 2 }).where(eq(works.id, citedWorkId));
		const receipt = {
			...response,
			id: "long-decision-succeeded",
			expectedVersion: started.resolvedRequestVersion,
			body: "Action succeeded",
			resolvesRequest: true,
		};
		await expect(
			respondToWorkInteraction(db, {
				...receipt,
				metadata: {
					decisionEffect: { kind: "cancel_work", status: "succeeded" },
				},
			}),
		).rejects.toThrow("This card's sources changed");
		expect(
			await respondToWorkInteraction(db, {
				...receipt,
				metadata: { decisionEffect: { kind, status: "succeeded" } },
			}),
		).toMatchObject({ id: receipt.id, resolvesRequest: true });
		expect(await getWorkInteraction(db, response)).toMatchObject({
			status: "resolved",
		});
	});

	it("guards responses, rolls back a later write failure and maintains related history and wake projections", async () => {
		const requests = coreTable(db, workInteractions);
		const responses = coreTable(db, workInteractionResponses);
		const source = { kind: "output", id: "plan", revisionId: "draft" };
		const guarded = { orgId: "orchard", interactionId: "guarded" };
		await db.insert(requests).values(
			interaction("guarded", {
				subject: "Approve harvest",
				metadata: { decisionSources: [source] },
			}),
		);
		const reply = {
			...answer("guarded-answer", "guarded", "reader", "Yes"),
			respondedAt: "2026-11-25T14:00:00.000Z",
		};
		await expect(
			db
				.insert(responses)
				.values({ ...reply, id: "wrong-reader", responderId: "someone" }),
		).rejects.toThrow();
		await expect(
			db.batch([
				db.insert(responses).values(reply),
				db.insert(responses).values({ ...reply, id: "stale-answer" }),
			]),
		).rejects.toThrow();
		const state = () => getWorkInteraction(db, guarded);
		expect(await state()).toMatchObject({ status: "open", version: 1 });
		expect(
			await db
				.select({ id: responses.id })
				.from(responses)
				.where(eq(responses.interactionId, "guarded")),
		).toEqual([]);
		await db.insert(responses).values(reply);
		expect(await state()).toMatchObject({
			status: "resolved",
			version: 2,
			resolutionFence: reply.resolutionFence,
		});
		await expect(
			db
				.update(requests)
				.set({ prompt: "Changed" })
				.where(eq(requests.id, "guarded")),
		).rejects.toThrow();
		await expect(
			db.delete(responses).where(eq(responses.id, reply.id)),
		).rejects.toThrow();
		await db.insert(requests).values(
			interaction("related", {
				workItemId: undefined,
				projectId: "trees",
				subject: "Next harvest",
				metadata: { decisionSources: [source] },
			}),
		);
		const { decisions } = await listWorkInteractionInboxEnrichment(db, {
			orgId: "orchard",
			personId: null,
			shortIds: [],
			requests: [...missing, "related"].map((id) => ({
				...interaction(id),
				version: 1,
				creatorSessionId: null,
			})),
		});
		expect(decisions).toMatchObject([
			{
				interactionId: "related",
				decision: { requestId: "guarded", body: "Yes" },
			},
		]);
		const due = coreTable(db, workDue);
		expect(
			await db
				.select({ kind: due.kind })
				.from(due)
				.where(eq(due.objectId, "guarded")),
		).toContainEqual({ kind: "interaction-review-dispatch" });
		const outbox = coreTable(db, commitmentWakeOutbox);
		expect(
			await db
				.select({ sourceId: outbox.sourceId })
				.from(outbox)
				.where(eq(outbox.sourceId, reply.id)),
		).toEqual([{ sourceId: reply.id }]);
	});

	it("commits a no-delivery receipt with its response and pages organization-store sync reads", async () => {
		const synced = { orgId: "orchard", interactionId: "synced" };
		await ask("synced", "coordination", at);
		for (const version of [1, 2, 3])
			await respondToWorkInteraction(db, {
				...synced,
				id: `synced-${version}`,
				expectedVersion: version,
				responder: { type: "user", id: "someone" },
				responseKind: "coordination_update",
				body: `Update ${version}`,
				resolvesRequest: false,
				metadata: { delivery: "none" },
				now: `2026-11-25T13:0${version}:00.000Z`,
			});
		expect(
			await readWorkInteractionSyncHead(db, "orchard", "synced"),
		).toMatchObject({
			interaction: { id: "synced", version: 4 },
			responseCount: 3,
			latestResponseId: "synced-3",
			deliveryCount: 3,
			deliveryUpdatedAt: "2026-11-25T13:03:00.000Z",
		});
		expect(
			await readWorkInteractionSyncHead(db, "elsewhere", "synced"),
		).toBeNull();
		const byVersion = await listWorkInteractionResponsesByVersion(db, {
			...synced,
			afterVersion: 2,
			throughVersion: 3,
			limit: 5,
		});
		expect(byVersion.map((row) => row.id)).toEqual(["synced-2"]);
		const deliveries = await listWorkInteractionDeliveriesPage(db, {
			...synced,
			afterResponseId: "synced-1",
			limit: 1,
		});
		expect(deliveries.map((row) => row.responseId)).toEqual(["synced-2"]);
		expect(
			await readWorkInteractionResponseReceipt(db, "orchard", "synced-3"),
		).toMatchObject({
			response: { id: "synced-3", body: "Update 3" },
			delivery: { responseId: "synced-3", deliveredVia: null },
		});
	});
});
