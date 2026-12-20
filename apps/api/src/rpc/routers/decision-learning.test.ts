import { migratedCoreFixture } from "../../../test/core-postgres";
import { DecisionLearningConfigSchema } from "@tedix/api-contract/schemas/decision-learning";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { memoryFacts } from "@tedix/db/schema/memory-facts";
import {
	recordLearningInteraction,
	listOwnerLearningInteractionsPage,
} from "@tedix/db/queries/learning-interactions";
import { installOrganizationLogFixture } from "../../../test/organization-log-fixture";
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
	it("audits the authenticated actor and the previous and saved settings", async () => {
		const f = await fixture();
		const before = DecisionLearningConfigSchema.parse({});
		const after = DecisionLearningConfigSchema.parse({
			enabled: true,
			autoApproveClasses: ["question"],
		});

		expect(await f.client().configure(after)).toEqual(after);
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
		).rejects.toThrow(/validation/);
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
		).rejects.toThrow(/Shared learning/);
		expect(own.events.map((event) => event.scopeId)).toEqual(["river"]);
		expect(hers.events.map((event) => event.scopeId)).toEqual(["luz"]);
		expect((await owner.model({})).eventCount).toBe(1);
		expect((await member.model({})).eventCount).toBe(1);
		await expect(
			member.correct({
				eventId: own.events[0]!.id,
				clientEventId: "cross-person",
			}),
		).rejects.toThrow(/not found/);
		await member.correct({
			eventId: hers.events[0]!.id,
			clientEventId: "own-correction",
		});
		expect((await member.model({})).eventCount).toBe(0);
	});
	it("keeps personal evidence private and prevents a client from forging an automatic promotion", async () => {
		const f = await fixture();
		await f.client().configure(
			DecisionLearningConfigSchema.parse({
				enabled: true,
				autoApproveClasses: ["question"],
			}),
		);
		for (let i = 0; i < 5; i++)
			await f.client().recordInteraction({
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
		expect((await f.client().model({})).eventCount).toBe(5);
		expect((await f.client().model({})).readiness[0]?.ready).toBe(false);
		expect((await f.client("someone-else").model({})).eventCount).toBe(0);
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
		).rejects.toThrow(/not found/);
		await expect(
			f
				.client("river", "20000000-0000-4000-8000-000000000002")
				.correct({ eventId: event.id, clientEventId: "wrong-org" }),
		).rejects.toThrow(/not found/);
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
});
