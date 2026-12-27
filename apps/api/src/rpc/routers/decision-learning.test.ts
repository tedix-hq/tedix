import { auditEvents, memoryFacts, tedis } from "@tedix/db/schema-pg/core";
import { migratedCoreFixture } from "../../../test/core-postgres";
import { CLEF_FLASH_MODEL } from "@tedix/api-contract/constants/model-ids";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	recordLearningInteraction,
	listOwnerLearningInteractionsPage,
} from "@tedix/db/queries/learning-interactions";
import { getOrCreateDomain } from "@tedix/db/queries/memory-graph/domains";
import { createCoreStore } from "@tedix/db/core-store/client";
import { installOrganizationLogFixture } from "../../../test/organization-log-fixture";
import { mineLearningFeed } from "../../services/learning-feed-miner";
import type { LessonRouter } from "../../services/learning-feed-routing";
import type { BaseContext } from "../orpc";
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

	it.each(["finishes first", "saves at the same moment"])(
		"saves one lesson when a second run starts during routing and %s",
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
			let second: ReturnType<typeof mineLearningFeed> | undefined;
			const first = await mineLearningFeed(f.db, {
				orgId: ORG,
				route: async () => {
					await new Promise<void>((routing, reject) => {
						second = mineLearningFeed(other.db, {
							orgId: ORG,
							route: async () => {
								routing();
								return noOwner;
							},
						});
						second.catch(reject);
					});
					if (order === "finishes first") await second;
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
