import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { auditEvents } from "@tedix/db/schema-pg/tables/access";
import { learningInteractionEvents } from "@tedix/db/schema-pg/tables/evaluations";
import { memoryFacts } from "@tedix/db/schema-pg/tables/memory";
import { tedis } from "@tedix/db/schema-pg/tables/tedis";
import { migratedCoreFixture } from "../../../test/core-postgres";
import { CLEF_FLASH_MODEL } from "@tedix/api-contract/constants/model-ids";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { createRouterClient } from "@orpc/server";
import { eq, inArray } from "drizzle-orm";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	recordLearningInteraction,
	listOwnerLearningInteractionsPage,
} from "@tedix/db/queries/learning-interactions";
import { decisionLessonEvidence } from "@tedix/db/queries/memory-graph/agent-lesson-evidence";
import {
	replaceUnreviewedFacts,
	updateFact,
} from "@tedix/db/queries/memory-graph/facts";
import { getOrCreateDomain } from "@tedix/db/queries/memory-graph/domains";
import { OrganizationMemoryAdapter } from "@tedix/db/queries/memory-graph/memory-adapter";
import { getTopPlatformFacts } from "@tedix/db/queries/memory-graph/platform-facts";
import { lexicalRecall } from "@tedix/db/queries/memory-graph/lexical-recall";
import { createCoreStore } from "@tedix/db/core-store/client";
import { installOrganizationLogFixture } from "../../../test/organization-log-fixture";
import { recordObservedLearningInteraction } from "../../services/learning-interaction-recorder";
import { mineLearningFeed } from "../../services/learning-feed-miner";
import type { LessonRouter } from "../../services/learning-feed-routing";
import type { LessonDistiller } from "../../services/lesson-distiller";
import type { BaseContext } from "../orpc";
import { rulesContractRouter } from "./rules";
import { learningFeedbackContractRouter } from "./learning-feedback";

const ORG = "10000000-0000-4000-8000-000000000001";
async function fixture() {
	const core = await migratedCoreFixture();
	installOrganizationLogFixture();

	const db = core.db;
	await core.engine.query(
		"INSERT INTO organizations(id,name,slug) VALUES($1,$2,$3)",
		[ORG, "Fictional Harbor", "fictional-harbor"],
	);
	const client = (person = "river", org = ORG, role = "owner") =>
		createRouterClient(learningFeedbackContractRouter, {
			context: {
				db,
				organizationId: org,
				authType: "user",
				user: { sub: person },
				userRole: role,
				headers: new Headers(),
				url: new URL("https://api.example.test/rpc"),
				env: {},
			} as BaseContext,
		});
	return { core, db, client };
}
const rulesClient = (db: BaseContext["db"], extra: Partial<BaseContext> = {}) =>
	createRouterClient(rulesContractRouter, {
		context: {
			db,
			organizationId: ORG,
			authType: "user",
			user: { sub: "river" },
			userRole: "owner",
			headers: new Headers(),
			url: new URL("https://api.example.test/rpc"),
			env: {},
			...extra,
		} as BaseContext,
	});
describe("decision learning authority and correction", () => {
	it("audits auto-approval settings and rejects forged evidence for promotion", async () => {
		const f = await fixture();
		const owner = f.client();
		const before = DecisionLearningConfigSchema.parse({});
		const after = DecisionLearningConfigSchema.parse({
			enabled: true,
			autoApproveClasses: ["question"],
		});

		await owner.configure(after);
		expect(await f.db.select().from(auditEvents)).toMatchObject([
			{
				organizationId: ORG,
				actorId: "river",
				actorType: "user",
				action: "organization.decision_learning.configured",
				resourceType: "organization",
				resourceId: ORG,
				metadata: { before, after },
			},
		]);

		for (let i = 0; i < 5; i++)
			await owner.recordInteraction({
				clientEventId: `signal-${i}`,
				eventKind: "accepted",
				scope: { kind: "personal" },
				surface: "decision_capture",
				metadata: {
					serverObserved: true,
					decisionClass: "question",
					decisionChoice: "approve",
					feedbackSignal: "approve-as-is",
				},
			});
		const model = await owner.model({});
		expect(model.eventCount).toBe(5);
		expect(model.readiness[0]?.ready).toBe(false);
		expect((await f.client("someone-else").model({})).eventCount).toBe(0);
	});

	it("keeps a non-admin member's factory reactions separate from another person's preferences", async () => {
		const f = await fixture();
		await f
			.client()
			.configure(DecisionLearningConfigSchema.parse({ enabled: true }));
		const member = f.client("luz", ORG, "member");
		const owner = f.client();
		await owner.recordInteraction({
			clientEventId: "owner-factory",
			eventKind: "accepted",
			scope: { kind: "personal" },
			surface: "decision_deck",
			metadata: {
				decisionClass: "factory:Inbox:reply",
				decisionChoice: "useful",
			},
		});
		await expect(
			member.recordInteraction({
				clientEventId: "forged-owner",
				eventKind: "rejected",
				scope: { kind: "personal", id: "river" },
				surface: "decision_deck",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await member.recordInteraction({
			clientEventId: "member-factory",
			eventKind: "rejected",
			scope: { kind: "personal" },
			surface: "decision_deck",
			metadata: {
				decisionClass: "factory:Inbox:reply",
				decisionChoice: "not_useful",
			},
		});
		const own = await owner.listInteractions({
			scopeKind: "personal",
			limit: 20,
		});
		const hers = await member.listInteractions({
			scopeKind: "personal",
			limit: 20,
		});
		await expect(
			member.recordInteraction({
				clientEventId: "shared",
				eventKind: "accepted",
				scope: { kind: "organization" },
				surface: "decision_deck",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(own.events.map((event) => event.scopeId)).toEqual(["river"]);
		expect(hers.events.map((event) => event.scopeId)).toEqual(["luz"]);
		expect((await member.model({})).eventCount).toBe(1);
		await expect(
			member.correct({
				eventId: own.events[0]!.id,
				clientEventId: "cross-person",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await member.correct({
			eventId: hers.events[0]!.id,
			clientEventId: "own-correction",
		});
		expect((await member.model({})).eventCount).toBe(0);
		expect((await owner.model({})).eventCount).toBe(1);
	});

	it("records Undo, excludes the signal from future mining, and retires only the owner's automatic lessons", async () => {
		const f = await fixture();
		await f
			.client()
			.configure(DecisionLearningConfigSchema.parse({ enabled: true }));
		const { event } = await recordLearningInteraction(f.db, {
			organizationId: ORG,
			actorType: "user",
			actorId: "river",
			clientEventId: "edited",
			eventKind: "edited",
			scopeKind: "personal",
			scopeId: "river",
			surface: "decision_capture",
			metadata: {
				decisionClass: "investor-email",
				originalBody: "A long introduction about our investment opportunity.",
				editedBody: "Our seed round is open.",
			},
			occurredAt: new Date().toISOString(),
		});
		for (const [id, owner, automatic] of [
			["automatic", "river", true],
			["written", "river", false],
			["other-owner", "other", true],
		] as const)
			await f.db.insert(memoryFacts).values({
				id,
				organizationId: ORG,
				topicKey: `learning-feed:${id}`,
				content: "Prefer concise intros.",
				factType: "preference",
				confidence: 0.9,
				status: "active",
				reviewStatus: "confirmed",
				usePolicy: "requires_user_confirmation",
				visibility: "private",
				metadata: {
					learningFeed: {
						ownerUserId: owner,
						autoConfirmed: automatic,
						evidenceEventIds: [event.id],
					},
				},
			});
		await expect(
			f.client("other").correct({ eventId: event.id, clientEventId: "wrong" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			f
				.client("river", "20000000-0000-4000-8000-000000000002")
				.correct({ eventId: event.id, clientEventId: "wrong-org" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await f.client().correct({ eventId: event.id, clientEventId: "undo" });
		expect((await f.client().model({})).eventCount).toBe(0);
		expect(
			await listOwnerLearningInteractionsPage(f.db, {
				organizationId: ORG,
				ownerUserId: "river",
				surfaces: ["decision_capture"],
				before: null,
				limit: 30,
			}),
		).toEqual([]);
		expect(
			(
				await f.core.engine.query(
					"SELECT id FROM memory_facts WHERE archived_at IS NOT NULL",
				)
			).rows,
		).toEqual([{ id: "automatic" }]);
	});

	it.each(["finishes while the first distils", "saves at the same moment"])(
		"saves one lesson when a second run words the decisions differently and %s",
		async (order) => {
			const f = await fixture();
			// The production client, so the two runs meet only in the database.
			const other = await createCoreStore({ CORE_DATABASE_URL: f.core.url });
			onTestFinished(other.close);
			// A run logs its failure instead of throwing; neither may fail here.
			const failures = vi.spyOn(console, "error");
			onTestFinished(() => failures.mockRestore());
			await getOrCreateDomain(f.db, { organizationId: ORG }, "operations");
			await f.db.insert(tedis).values({
				runtimeProfileId: "fixture-runtime",
				id: "shared-tedi",
				organizationId: ORG,
				name: "Shared tedi",
				slug: "shared-tedi",
				scope: "organization",
			});
			for (const n of [1, 2])
				await recordLearningInteraction(f.db, {
					organizationId: ORG,
					actorType: "user",
					actorId: "river",
					clientEventId: `deploy-${n}`,
					eventKind: "answered",
					scopeKind: "organization",
					scopeId: ORG,
					surface: "decision_capture",
					targetType: "work_interaction",
					targetId: `deploy-${n}`,
					occurredAt: new Date(Date.now() - n * 60_000).toISOString(),
					metadata: {
						scope: { repo: "harbor", harness: "codex", topic: "deploy" },
						answer: `Answer ${n}: wait until Monday morning, please.`,
						serverObserved: true,
						answeredInTedixOs: true,
					},
				});
			// Slow enough that both saves are open at once unless one waits.
			await f.core.engine.exec(`
				CREATE FUNCTION slow_insert() RETURNS trigger LANGUAGE plpgsql AS
					$$ BEGIN PERFORM pg_sleep(0.2); RETURN NEW; END $$;
				CREATE TRIGGER slow_insert BEFORE INSERT ON memory_facts
					FOR EACH ROW EXECUTE FUNCTION slow_insert();`);
			const noOwner: Awaited<ReturnType<LessonRouter>> = {
				status: "personal",
				tediId: null,
				probability: null,
				choiceTediId: null,
				model: CLEF_FLASH_MODEL,
			};
			// Both runs read the same two answers; each words and cites them its way.
			const wording = (
				rule: string,
				cited: number,
				{ replies }: Parameters<LessonDistiller>[0],
			) => {
				expect(replies).toHaveLength(2);
				const reply = replies![cited]!;
				return [{ rule, sources: [{ ...reply, quote: reply.text }] }];
			};
			let second: ReturnType<typeof mineLearningFeed> | undefined;
			const runSecond = (routing?: () => void) =>
				(second = mineLearningFeed(other.db, {
					orgId: ORG,
					distill: async (input) =>
						wording("Hold deploys over the weekend.", 1, input),
					route: async () => {
						routing?.();
						return noOwner;
					},
				}));
			const first = await mineLearningFeed(f.db, {
				orgId: ORG,
				distill: async (input) => {
					if (order !== "saves at the same moment") await runSecond();
					return wording("Release on Mondays only.", 0, input);
				},
				route: async () => {
					if (!second)
						await new Promise<void>((routing, reject) => {
							runSecond(routing).catch(reject);
						});
					return noOwner;
				},
			});
			const results = [first, await second!];

			expect(failures).not.toHaveBeenCalled();
			expect(results.map((r) => r.factsWritten).sort()).toEqual([0, 1]);
			expect(
				(await f.db.select().from(memoryFacts)).map((fact) => [
					fact.topicKey,
					fact.reviewStatus,
					fact.archivedAt,
					fact.validTo,
					fact.metadata?.producer,
				]),
			).toEqual([
				[
					"learning-feed:decision:harbor:codex:deploy",
					"confirmed",
					null,
					null,
					"learning-feed",
				],
			]);
		},
	);
});

it("makes a team lesson active only from a person's own answers in Tedix OS", async () => {
	const f = await fixture();
	await f.core.engine.query(
		"INSERT INTO organization_members(id,organization_id,user_id,email,role,status,kind) VALUES('m1',$1,'river-id','river@example.test','owner','active','human')",
		[ORG],
	);
	await f.core.engine.exec(signInIdentities({ "river-id": "river" }));
	const decision = (topic: string, n: number) => ({
		organizationId: ORG,
		clientEventId: `${topic}-${n}`,
		eventKind: "answered" as const,
		surface: "decision_capture",
		targetType: "work_interaction",
		targetId: `${topic}-${n}`,
		occurredAt: new Date(Date.now() - n * 60_000).toISOString(),
		metadata: {
			scope: { repo: "harbor", harness: "codex", topic },
			answer: `Rule ${n} for ${topic}: wait until Monday morning.`,
			// Never trusted from the recorded content.
			answeredInTedixOs: true,
		},
	});
	await f.db.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: "answering-tedi",
		organizationId: ORG,
		name: "Answering tedi",
		slug: "answering-tedi",
	});
	const row = (
		topic: string,
		n: number,
		marks: { serverObserved?: boolean; answeredInTedixOs?: boolean },
	) => {
		const input = decision(topic, n);
		const { answeredInTedixOs: _claimed, ...metadata } = input.metadata;
		return recordLearningInteraction(f.db, {
			...input,
			actorType: "user",
			actorId: "river",
			scopeKind: "organization",
			scopeId: ORG,
			metadata: { ...metadata, ...marks },
		});
	};
	for (const n of [1, 2]) {
		await row("person", n, { serverObserved: true, answeredInTedixOs: true });
		await row("agent-login", n, {
			serverObserved: true,
			answeredInTedixOs: false,
		});
		await row("older", n, { serverObserved: true });
		await row("oldest", n, {});
		await recordObservedLearningInteraction(
			{ db: f.db, authType: "tedi", tediId: "answering-tedi", user: undefined },
			decision("tedi", n),
		);
		await recordObservedLearningInteraction(
			{ db: f.db, authType: "service-binding" },
			decision("automatic", n),
		);
		const sent = decision("sent-in", n);
		await f.client().recordInteraction({
			clientEventId: sent.clientEventId,
			eventKind: sent.eventKind,
			scope: { kind: "organization" },
			surface: sent.surface,
			metadata: { ...sent.metadata, serverObserved: true },
		});
	}
	// An active lesson an earlier version learned from answers without the mark.
	const [older] = await f.db
		.select()
		.from(learningInteractionEvents)
		.where(eq(learningInteractionEvents.clientEventId, "older-1"));
	await f.db.insert(memoryFacts).values({
		id: "in-use",
		organizationId: ORG,
		topicKey: "learning-feed:decision:harbor:codex:older",
		content: "Wait until Monday.",
		factType: "decision",
		status: "active",
		reviewStatus: "confirmed",
		usePolicy: "requires_user_confirmation",
		visibility: "org",
		memoryScope: "org",
		metadata: {
			learningFeed: { autoConfirmed: true, evidenceEventIds: [older!.id] },
		},
	});
	const inUse = async () =>
		(
			await f.db.select().from(memoryFacts).where(eq(memoryFacts.id, "in-use"))
		)[0];
	const before = await inUse();
	const rules = rulesClient(f.db);
	const states = async () =>
		(await rules.list({ scope: "organization", limit: 50 })).rules
			.map((rule) => [
				rule.id === "in-use"
					? rule.id
					: (/for ([a-z-]+):/.exec(rule.text)?.[1] ?? rule.text),
				rule.state,
			])
			.sort();

	expect(await mineLearningFeed(f.db, { orgId: ORG })).toMatchObject({
		factsWritten: 6,
		factsSuperseded: 0,
	});
	const expected = [
		["agent-login", "pending"],
		["automatic", "pending"],
		["in-use", "active"],
		["older", "pending"],
		["oldest", "pending"],
		["person", "active"],
		["tedi", "pending"],
	];
	expect(await states()).toEqual(expected);
	expect(await inUse()).toEqual(before);
	expect(await mineLearningFeed(f.db, { orgId: ORG })).toMatchObject({
		factsWritten: 0,
	});
	expect(await states()).toEqual(expected);

	const waiting = (
		await rules.list({ scope: "organization", state: "pending", limit: 50 })
	).rules.find((rule) => rule.text.includes("for tedi:"))!;
	const recalled = async (query: string) =>
		(
			await lexicalRecall(
				f.db,
				{ organizationId: ORG, includeGraphAnchors: true },
				query,
			)
		).map((hit) => hit.factId);
	expect(await recalled("Monday morning")).not.toContain(waiting.id);
	// An agent may reword a waiting rule; that does not put it to use.
	const agent = rulesClient(f.db, { externalAgentPrincipalId: "agent-1" });
	const stored = async () =>
		(
			await f.db
				.select()
				.from(memoryFacts)
				.where(eq(memoryFacts.id, waiting.id))
		)[0]!;
	const reworded = await agent.update({
		ruleId: waiting.id,
		expectedRevision: waiting.revision,
		text: "Hold releases until Tuesday.",
	});
	expect(reworded.state).toBe("pending");
	expect((await stored()).usePolicy).toBe("do_not_inject_automatically");
	expect(await recalled("Tuesday")).toEqual([]);
	// Many waiting lessons do not push the one in use out of a short list.
	expect(
		(
			await getTopPlatformFacts(f.db, { organizationId: ORG }, { limit: 2 })
		).map(({ fact }) => fact.reviewStatus),
	).toEqual(["confirmed", "confirmed"]);
	const approved = await rules.approve({
		ruleId: waiting.id,
		expectedRevision: reworded.revision,
	});
	expect(approved.state).toBe("active");
	expect(await recalled("Tuesday")).toEqual([waiting.id]);
	// Agents read the summary first: it must not keep the old words.
	expect((await stored()).summary).toBeNull();
	// A background write that read the lesson before the approval skips it.
	await updateFact(
		f.db,
		{ organizationId: ORG },
		waiting.id,
		{ archivedAt: new Date().toISOString() },
		undefined,
		{ reviewStatus: "pending" },
	);
	expect((await stored()).archivedAt).toBeNull();
	// A retired rule an agent brings back waits again and is not used.
	const retired = await rules.retire({
		ruleId: waiting.id,
		expectedRevision: approved.revision,
	});
	expect(
		await agent.restore({
			ruleId: waiting.id,
			expectedRevision: retired.revision,
		}),
	).toMatchObject({ state: "pending" });
	expect((await stored()).usePolicy).toBe("do_not_inject_automatically");
});

it("keeps a person's approval and answers ahead of the background run", async () => {
	const f = await fixture();
	await f.core.engine.query(
		"INSERT INTO organization_members(id,organization_id,user_id,email,role,status,kind) VALUES('m1',$1,'river-id','river@example.test','owner','active','human')",
		[ORG],
	);
	await f.core.engine.exec(signInIdentities({ "river-id": "river" }));
	const answer = (
		id: string,
		topic: string,
		person: boolean,
		change: { eventKind?: "edited"; answer?: string; target?: string } = {},
	) =>
		recordLearningInteraction(f.db, {
			organizationId: ORG,
			clientEventId: id,
			eventKind: change.eventKind ?? "answered",
			actorType: "user",
			actorId: "river",
			scopeKind: "organization",
			scopeId: ORG,
			surface: "decision_capture",
			targetType: "work_interaction",
			targetId: change.target ?? id,
			occurredAt: new Date(
				Date.now() - (change.eventKind ? 0 : 60_000),
			).toISOString(),
			metadata: {
				scope: { repo: "harbor", harness: "codex", topic },
				answer:
					change.answer ?? `Answer ${id}: wait until Monday morning, please.`,
				serverObserved: true,
				answeredInTedixOs: person,
			},
		});
	const rules = rulesClient(f.db);
	const lessons = async (topic: string) =>
		(await f.db.select().from(memoryFacts)).filter((fact) =>
			fact.topicKey?.endsWith(`:${topic}`),
		);
	// A lesson is only routed where a shared tedi could own it.
	await f.db.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: "shared-tedi",
		organizationId: ORG,
		name: "Shared tedi",
		slug: "shared-tedi",
		scope: "organization",
	});
	// `during` runs while the rule is distilled, `later` just before it is saved.
	const mine = (
		rule: string | null,
		during?: () => Promise<unknown>,
		later?: () => Promise<unknown>,
	) =>
		mineLearningFeed(f.db, {
			orgId: ORG,
			route: async () => {
				await later?.();
				throw new Error("No tedi owns this lesson");
			},
			distill: async ({ replies }) => {
				await during?.();
				return rule === null
					? []
					: [
							{
								rule,
								sources: replies!.map((reply) => ({
									...reply,
									quote: reply.text,
								})),
							},
						];
			},
		});
	const approve = async (topic: string) => {
		const [fact] = await lessons(topic);
		const rule = await rules.get({ ruleId: fact!.id });
		return rules.approve({ ruleId: rule.id, expectedRevision: rule.revision });
	};

	// Approved while the next run is distilling: the approval stands.
	for (const [topic, next] of [
		["replaced", "Wait until Tuesday."],
		["emptied", null],
	] as const) {
		await answer(`${topic}-1`, topic, false);
		await answer(`${topic}-2`, topic, false);
		await mine("Wait until Monday.");
		await answer(`${topic}-3`, topic, false);
		await mine(next, () => approve(topic));
		expect(await lessons(topic)).toMatchObject([
			{ reviewStatus: "confirmed", validTo: null },
		]);
	}

	// Words that waited and were replaced do not hold back a person's own.
	await answer("words-1", "words", false);
	await answer("words-2", "words", false);
	await mine("Wait until Monday.");
	await answer("words-3", "words", false);
	await mine("Wait until Tuesday.");
	await answer("words-4", "words", true);
	await answer("words-5", "words", true);
	await mine("Wait until Monday.");
	expect(
		(await lessons("words"))
			.filter((fact) => fact.validTo === null)
			.map((fact) => [fact.reviewStatus, fact.content.split("- ")[1]])
			.sort(),
	).toEqual([
		["confirmed", "Wait until Monday."],
		["pending", "Wait until Tuesday."],
	]);

	// Nor does a waiting lesson an agent reworded, or a rule it wrote itself.
	const agent = rulesClient(f.db, { externalAgentPrincipalId: "agent-1" });
	await answer("edit-1", "edit", false);
	await answer("edit-2", "edit", false);
	await mine("Wait until Monday.");
	const [waiting] = await lessons("edit");
	await agent.update({
		ruleId: waiting!.id,
		expectedRevision: (await rules.get({ ruleId: waiting!.id })).revision,
		text: "Release at once.",
	});
	await agent.create({
		scope: "organization",
		text: "Answer edit: wait until Monday morning, please.",
	});
	await answer("edit-3", "edit", true);
	await answer("edit-4", "edit", true);
	await mine("Wait until Monday.");
	expect(
		(await lessons("edit")).map((fact) => fact.reviewStatus).sort(),
	).toEqual(["confirmed", "pending"]);

	// Only a person's own later answer corrects one they gave.
	const { event } = await answer("own", "own", true);
	const state = async () =>
		(await decisionLessonEvidence(f.db, { organizationId: ORG }, [event.id]))
			.sources.length;
	const correction = {
		eventKind: "edited",
		target: "own",
		answer: "Release at once.",
	} as const;
	await answer("agent-edit", "own", false, correction);
	expect(await state()).toBe(1);
	await answer("own-edit", "own", true, correction);
	expect(await state()).toBe(0);

	// No other answer withdraws one behind a lesson an owner approved.
	const { event: older } = await answer("other", "other", false);
	const live = async () =>
		(await decisionLessonEvidence(f.db, { organizationId: ORG }, [older.id]))
			.sources.length;
	await answer("automatic-edit", "other", false, {
		...correction,
		target: "other",
	});
	const { event: sent } = await f.client().recordInteraction({
		clientEventId: "sent-without-metadata",
		eventKind: "edited",
		scope: { kind: "organization" },
		surface: "decision_capture",
		targetType: "work_interaction",
		targetId: "other",
	});
	expect(sent.metadata).toMatchObject({ serverObserved: false });
	expect(await live()).toBe(1);

	// A rule an owner retired stays unlearned when an agent restores it.
	await answer("gone-1", "gone", true);
	await answer("gone-2", "gone", true);
	await mine("Wait until Monday.");
	const [gone] = await lessons("gone");
	const retired = await rules.retire({
		ruleId: gone!.id,
		expectedRevision: (await rules.get({ ruleId: gone!.id })).revision,
	});
	const restored = await agent.restore({
		ruleId: gone!.id,
		expectedRevision: retired.revision,
	});
	await agent.update({
		ruleId: gone!.id,
		expectedRevision: restored.revision,
		text: "Release at once.",
	});
	await mine("Wait until Monday.");
	expect(await lessons("gone")).toMatchObject([{ reviewStatus: "pending" }]);
	// The words an agent gave it hold back no answer to another question.
	await agent.update({
		ruleId: gone!.id,
		expectedRevision: (await rules.get({ ruleId: gone!.id })).revision,
		text: "Answer reworded: wait until Monday morning, please.",
	});
	await answer("reworded-1", "reworded", true);
	await answer("reworded-2", "reworded", true);
	await mine("Wait until Monday.");
	expect(await lessons("reworded")).toMatchObject([
		{ reviewStatus: "confirmed" },
	]);

	// Kept as it is, over an agent's new text, while the next run is distilling.
	await answer("held-1", "held", true);
	await answer("held-2", "held", true);
	await mine("Wait until Monday.");
	const [held] = await lessons("held");
	await agent.update({
		ruleId: held!.id,
		expectedRevision: (await rules.get({ ruleId: held!.id })).revision,
		text: "Release at once.",
	});
	await answer("held-3", "held", true);
	await mine("Wait until Tuesday.", async () => {
		const { revision, text } = await rules.get({ ruleId: held!.id });
		await rules.update({
			ruleId: held!.id,
			expectedRevision: revision,
			text,
		});
	});
	expect(await lessons("held")).toMatchObject([
		{ id: held!.id, reviewStatus: "confirmed", validTo: null },
	]);
	// Retired while the next run is distilling: nothing takes its place.
	await answer("stopped-1", "stopped", true);
	await answer("stopped-2", "stopped", true);
	await mine("Wait until Monday.");
	const [stopped] = await lessons("stopped");
	await answer("stopped-3", "stopped", true);
	await mine("Wait until Tuesday.", async () => {
		const { revision } = await rules.get({ ruleId: stopped!.id });
		await rules.retire({ ruleId: stopped!.id, expectedRevision: revision });
	});
	expect(await lessons("stopped")).toMatchObject([
		{ id: stopped!.id, validTo: null },
	]);
	// Also when only a copy of the same words that waits is retired meanwhile.
	const sayCopy = (n: number, person: boolean) =>
		answer(`copy-${n}`, "copy", person, {
			answer: `Stack the folding chairs after closing (${n})`,
		});
	await sayCopy(1, false);
	await sayCopy(2, false);
	await mine("Wait until Monday.");
	const [copy] = await lessons("copy");
	await sayCopy(3, true);
	await sayCopy(4, true);
	await mine("Wait until Monday.", async () => {
		const { revision } = await rules.get({ ruleId: copy!.id });
		await rules.retire({ ruleId: copy!.id, expectedRevision: revision });
	});
	const onlyCopy = async () =>
		expect(await lessons("copy")).toMatchObject([
			{ id: copy!.id, reviewStatus: "pending", validTo: null },
		]);
	await onlyCopy();
	// Nor in a later run, although the answers do not spell out the rule.
	await mine("Wait until Monday.");
	await onlyCopy();
	// Nor when the copy waits again with other words and is retired once more,
	// be it while the rule is distilled or just before it is saved.
	const revision = async (ruleId: string) =>
		(await rules.get({ ruleId })).revision;
	const retireCopy = async () =>
		rules.retire({
			ruleId: copy!.id,
			expectedRevision: await revision(copy!.id),
		});
	const restoreCopy = async () =>
		agent.restore({
			ruleId: copy!.id,
			expectedRevision: await revision(copy!.id),
		});
	const sayInCopy = async (text: string) =>
		agent.update({
			ruleId: copy!.id,
			expectedRevision: await revision(copy!.id),
			text,
		});
	const retireAndRestoreCopy = async () => {
		await retireCopy();
		await restoreCopy();
	};
	for (const [text, during, later] of [
		["Close the side gate first.", retireCopy, undefined],
		["Sweep under the long tables.", undefined, retireCopy],
		// A restore straight after does not undo that decision.
		["Dim the hall lights at ten.", undefined, retireAndRestoreCopy],
	] as const) {
		await restoreCopy();
		await sayInCopy(text);
		await mine(text, during, later);
		await onlyCopy();
		if (later !== retireAndRestoreCopy)
			expect((await lessons("copy"))[0]!.metadata).toMatchObject({
				learningFeed: { retired: true },
			});
	}
	// Nor when the copy only gets those words just before it is retired.
	await mine("Rinse the red buckets twice.", undefined, async () => {
		await sayInCopy("Rinse the red buckets twice.");
		await retireCopy();
	});
	await onlyCopy();
	// A rule with dashes in it is one rule, also after a restore.
	const dashed = "Log risks - run checks - tag leads.";
	const sayDashed = (n: number, person: boolean) =>
		answer(`dashed-${n}`, "dashed", person, {
			answer: `Please keep to the longer routine we agreed in spring (${n})`,
		});
	await sayDashed(1, false);
	await sayDashed(2, false);
	await mine(dashed);
	const [dash] = await lessons("dashed");
	await rules.retire({
		ruleId: dash!.id,
		expectedRevision: await revision(dash!.id),
	});
	await sayDashed(3, true);
	await sayDashed(4, true);
	await mine(dashed);
	await agent.restore({
		ruleId: dash!.id,
		expectedRevision: await revision(dash!.id),
	});
	await mine(dashed);
	expect(await lessons("dashed")).toMatchObject([
		{ id: dash!.id, reviewStatus: "pending", validTo: null },
	]);
	// An agent working on some other waiting rule holds nothing back.
	const other = await agent.create({
		scope: "organization",
		text: "Print the visitor badges on blue card.",
	});
	// Nor one proposing a change to rules in use, written or learned.
	const inUse = await rules.create({
		scope: "organization",
		text: "Lock the paint store at six.",
	});
	await answer("learned-1", "learned", true);
	await answer("learned-2", "learned", true);
	await mine("Wait until Monday.");
	const [learned] = await lessons("learned");
	await answer("busy-1", "busy", true);
	await answer("busy-2", "busy", true);
	await mine("Wait until Monday.", undefined, async () => {
		for (const ruleId of [other.id, inUse.id, learned!.id])
			await agent.update({
				ruleId,
				expectedRevision: await revision(ruleId),
				text: "Print the visitor badges on green card.",
			});
	});
	expect((await rules.get({ ruleId: other.id })).text).toContain("green");
	// A proposal does not settle a learned rule: newer answers replace it.
	const say = (n: number, colour: string) =>
		answer(`badges-${n}`, "badges", true, {
			answer: `Print the guest badges on ${colour} paper (${n})`,
		});
	await say(1, "blue");
	await say(2, "blue");
	await mine("Print the guest badges on blue paper.");
	const [blue] = await lessons("badges");
	await agent.update({
		ruleId: blue!.id,
		expectedRevision: await revision(blue!.id),
		text: "Close the entrance at noon.",
	});
	await say(3, "green");
	await say(4, "green");
	await mine("Print the guest badges on green paper.");
	expect(
		(await lessons("badges"))
			.filter((fact) => fact.validTo === null)
			.map((fact) => [fact.reviewStatus, fact.summary]),
	).toEqual([["confirmed", "Print the guest badges on green paper."]]);
	// Also when they go back to the words from before.
	await say(5, "blue");
	await say(6, "blue");
	await mine("Print the guest badges on blue paper.");
	expect(
		(await lessons("badges"))
			.filter((fact) => fact.validTo === null)
			.map((fact) => [fact.reviewStatus, fact.summary]),
	).toEqual([["confirmed", "Print the guest badges on blue paper."]]);
	// Or after a run that found no lasting rule in the answers, also one of an
	// earlier version, which left the lesson marked as confirmed.
	for (const topic of ["paused", "paused-before"])
		for (const [n, rule, inUseAfter] of [
			[1, "Wait until Monday.", 1],
			[3, null, 0],
			[5, "Wait until Monday.", 1],
		] as const) {
			await answer(`${topic}-${n}`, topic, true);
			await answer(`${topic}-${n + 1}`, topic, true);
			await mine(rule);
			const all = await lessons(topic);
			expect(all.filter((fact) => fact.validTo === null)).toHaveLength(
				inUseAfter,
			);
			if (topic === "paused-before" && rule === null)
				await f.db
					.update(memoryFacts)
					.set({ reviewStatus: "confirmed" })
					.where(eq(memoryFacts.id, all[0]!.id));
		}
	// An agent editing a waiting copy of the same words delays nothing.
	const sayKeys = (n: number, person: boolean) =>
		answer(`keys-${n}`, "keys", person, {
			answer: `Hang the van keys by the door (${n})`,
		});
	await sayKeys(1, false);
	await sayKeys(2, false);
	await mine("Hang the van keys by the door.");
	const [keys] = await lessons("keys");
	expect(keys).toMatchObject({ reviewStatus: "pending" });
	await sayKeys(3, true);
	await sayKeys(4, true);
	await mine("Hang the van keys by the door.", undefined, async () =>
		agent.update({
			ruleId: keys!.id,
			expectedRevision: await revision(keys!.id),
			text: "Wash the van on Fridays.",
		}),
	);
	expect(
		(await lessons("keys")).map((fact) => fact.reviewStatus).sort(),
	).toEqual(["confirmed", "pending"]);
	expect(await lessons("busy")).toMatchObject([{ reviewStatus: "confirmed" }]);
	// Also when the replacement read them before that: it changes none.
	await answer("kept-1", "kept", true);
	await answer("kept-2", "kept", true);
	await mine("Wait until Monday.");
	const [kept] = await lessons("kept");
	const replace = (ids: string[], reviewStatus = "confirmed") =>
		replaceUnreviewedFacts(
			f.db,
			{ organizationId: ORG },
			{
				...kept!,
				id: `next-${ids.length}`,
				sourceHash: kept!.sourceHash!,
				topicKey: kept!.topicKey!,
			},
			ids.map((id) => ({ id, reviewStatus })),
			[],
			null,
			`Superseded by next-${ids.length}`,
		);
	expect(await replace([kept!.id, stopped!.id])).toBeNull();
	expect(await lessons("kept")).toEqual([kept]);
	expect(await replace([kept!.id])).toMatchObject({
		id: "next-1",
		metadata: kept!.metadata,
	});
	expect(
		(await lessons("kept")).map((fact) => [fact.id, fact.reviewStatus]).sort(),
	).toEqual(
		[
			[kept!.id, "superseded"],
			["next-1", "confirmed"],
		].sort(),
	);
	// The record tells a rule that was in use from one that only waited.
	await f.db
		.update(memoryFacts)
		.set({
			reviewStatus: "pending",
			topicKey: "learning-feed:only-waited",
			metadata: {},
		})
		.where(eq(memoryFacts.id, "next-1"));
	expect(await replace(["next-1", "next-1"], "pending")).not.toBeNull();
	const closed = await f.db
		.select({ id: memoryFacts.id, metadata: memoryFacts.metadata })
		.from(memoryFacts)
		.where(inArray(memoryFacts.id, [kept!.id, "next-1"]));
	expect(
		Object.fromEntries(closed.map((row) => [row.id, row.metadata?.onlyWaited])),
	).toEqual({ [kept!.id]: false, "next-1": true });

	// Only what an owner decided on settles a person's answers: neither a
	// lesson the clean-up archived, nor words replaced before the retirement,
	// nor a rule an agent wrote.
	for (const [topic, said] of [
		["cleaned", "Pack fragile crates before noon."],
		["replaced-words", "Label every pallet twice."],
		["agent-written", "Weigh each parcel at the gate."],
		["agent-written-earlier", "Count the seals before loading."],
	] as const) {
		const written = topic.startsWith("agent-written");
		const say = (n: number, person: boolean) =>
			answer(`${topic}-${n}`, topic, person, { answer: `${said} (${n})` });
		if (!written) {
			await say(1, false);
			await say(2, false);
			await mine("Wait until Monday.");
		}
		const id = written
			? (await agent.create({ scope: "organization", text: `${said} (3)` })).id
			: (await lessons(topic))[0]!.id;
		const revision = async () => (await rules.get({ ruleId: id })).revision;
		if (topic !== "replaced-words")
			await f.db
				.update(memoryFacts)
				.set({ archivedAt: new Date().toISOString() })
				.where(eq(memoryFacts.id, id));
		else {
			await agent.update({
				ruleId: id,
				expectedRevision: await revision(),
				text: "Release at once.",
			});
			await rules.retire({ ruleId: id, expectedRevision: await revision() });
		}
		await agent.restore({ ruleId: id, expectedRevision: await revision() });
		if (topic.endsWith("-earlier")) {
			// Every restore marked the rule as retired once before.
			const [restored] = await f.db
				.select()
				.from(memoryFacts)
				.where(eq(memoryFacts.id, id));
			await f.db
				.update(memoryFacts)
				.set({
					metadata: {
						...restored!.metadata,
						learningFeed: {
							...(restored!.metadata!.learningFeed as Record<
								string,
								JsonValue
							>),
							retired: false,
						},
					},
				})
				.where(eq(memoryFacts.id, id));
		}
		await say(3, true);
		await say(4, true);
		await mine("Wait until Monday.");
		expect(
			(await lessons(topic)).map((fact) => fact.reviewStatus).sort(),
		).toEqual(written ? ["confirmed"] : ["confirmed", "pending"]);
	}

	// Replaced lessons do not push facts in use out of a short list.
	const top = await getTopPlatformFacts(
		f.db,
		{ organizationId: ORG },
		{ limit: 3 },
	);
	expect(top.map(({ fact }) => [fact.reviewStatus, fact.validTo])).toEqual([
		["confirmed", null],
		["confirmed", null],
		["confirmed", null],
	]);
});

describe("a nightly run that meets another change", () => {
	const RULE = "Wait until Monday.";
	async function setup() {
		const f = await fixture();
		await f.core.engine.query(
			"INSERT INTO organization_members(id,organization_id,user_id,email,role,status,kind) VALUES('m1',$1,'river-id','river@example.test','owner','active','human')",
			[ORG],
		);
		await f.core.engine.exec(signInIdentities({ "river-id": "river" }));
		// A lesson is only routed where a shared tedi could own it.
		await f.db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: "shared-tedi",
			organizationId: ORG,
			name: "Shared tedi",
			slug: "shared-tedi",
			scope: "organization",
		});
		// A run logs its failure instead of throwing.
		const failures = vi.spyOn(console, "error");
		onTestFinished(() => failures.mockRestore());
		return {
			failures,
			rules: rulesClient(f.db),
			agent: rulesClient(f.db, { externalAgentPrincipalId: "agent-1" }),
			answers: async (topic: string, person: boolean, numbers = [1, 2]) => {
				for (const n of numbers)
					await recordLearningInteraction(f.db, {
						organizationId: ORG,
						clientEventId: `${topic}-${person}-${n}`,
						eventKind: "answered",
						actorType: "user",
						actorId: "river",
						scopeKind: "organization",
						scopeId: ORG,
						surface: "decision_capture",
						targetType: "work_interaction",
						targetId: `${topic}-${person}-${n}`,
						occurredAt: new Date(Date.now() - n * 60_000).toISOString(),
						metadata: {
							scope: { repo: "harbor", harness: "codex", topic },
							answer: `Answer ${n} for ${topic}: not before the weekend ends.`,
							serverObserved: true,
							answeredInTedixOs: person,
						},
					});
			},
			mine: (
				rule: string | null,
				at: {
					distilling?: () => Promise<unknown>;
					routing?: () => Promise<unknown>;
				} = {},
			) =>
				mineLearningFeed(f.db, {
					orgId: ORG,
					route: async () => {
						await at.routing?.();
						throw new Error("No tedi owns this lesson");
					},
					distill: async ({ replies }) => {
						await at.distilling?.();
						if (rule === null) return [];
						const sources = replies!.map((r) => ({ ...r, quote: r.text }));
						return [{ rule, sources }];
					},
				}),
			lessons: () => f.db.select().from(memoryFacts),
		};
	}

	it("closes a waiting copy another run saved while the lesson was being routed", async () => {
		const { answers, mine, lessons, failures } = await setup();
		await answers("deploy", false);
		// The other run read the answers before a person gave their own.
		const reading = Promise.withResolvers<void>();
		const saving = Promise.withResolvers<void>();
		const other = mine(RULE, {
			distilling: () => {
				reading.resolve();
				return saving.promise;
			},
		});
		await reading.promise;
		await answers("deploy", true);
		await mine(RULE, {
			routing: async () => {
				saving.resolve();
				expect(await other).toMatchObject({ factsWritten: 1 });
			},
		});

		expect(failures).not.toHaveBeenCalled();
		const saved = await lessons();
		expect(new Set(saved.map((fact) => fact.content)).size).toBe(1);
		expect(
			saved.map((fact) => [fact.reviewStatus, fact.validTo !== null]).sort(),
		).toEqual([
			["confirmed", false],
			["pending", true],
		]);
	});

	it("goes on when an owner reviews a lesson before its first history entry", async () => {
		const { answers, mine, lessons, rules, failures } = await setup();
		await answers("deploy", true);
		await answers("release", true);
		const recordChange = OrganizationMemoryAdapter.prototype.recordChange;
		const spy = vi
			.spyOn(OrganizationMemoryAdapter.prototype, "recordChange")
			.mockImplementationOnce(async function (
				this: OrganizationMemoryAdapter,
				fact,
				provenance,
			) {
				const { revision } = await rules.get({ ruleId: fact.id });
				await rules.retire({ ruleId: fact.id, expectedRevision: revision });
				return recordChange.call(this, fact, provenance);
			});
		onTestFinished(() => spy.mockRestore());
		const result = await mine(RULE);

		expect(failures).not.toHaveBeenCalled();
		expect(result).toMatchObject({ factsWritten: 2 });
		const saved = await lessons();
		expect(saved).toHaveLength(2);
		const reviewed = saved.find((fact) => fact.archivedAt !== null)!;
		expect(reviewed.metadata).toMatchObject({
			learningFeed: { retired: true },
			// The saved words, then the owner's decision.
			memoryAdapterRevisions: [
				{ revision: 1, value: reviewed.content },
				{ revision: 2, provenance: { actor: { id: "river" } } },
			],
		});
	});

	it("closes a lesson without a lasting rule and keeps the change an agent just proposed", async () => {
		const { answers, mine, lessons, agent, failures } = await setup();
		await answers("deploy", true);
		await mine(RULE);
		const ruleId = (await lessons())[0]!.id;
		await answers("deploy", true, [3, 4]);
		await mine(null, {
			distilling: async () =>
				agent.update({
					ruleId,
					expectedRevision: (await agent.get({ ruleId })).revision,
					text: "Release at once.",
				}),
		});

		expect(failures).not.toHaveBeenCalled();
		expect(await lessons()).toMatchObject([
			{
				id: ruleId,
				reviewStatus: "superseded",
				validTo: expect.any(String),
				metadata: {
					invalidationReason: expect.stringContaining("No lasting rule"),
					onlyWaited: false,
					managedRule: { proposal: { text: "Release at once." } },
				},
			},
		]);
	});
});
