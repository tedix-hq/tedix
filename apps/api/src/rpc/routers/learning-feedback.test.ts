import { learningInteractionEvents } from "@tedix/db/schema-pg/tables/evaluations";
import { tedis } from "@tedix/db/schema-pg/tables/tedis";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import { LOCAL_DEMO_PROJECT_ID } from "@tedix/auth/local-demo";
import { createRouterClient } from "@orpc/server";
import { userContext, apiKeyContext } from "../test-context";
import { describe, expect, it } from "vite-plus/test";
import { learningFeedbackContractRouter } from "./learning-feedback";
import {
	canAccessLearningEvent,
	isHumanLearningReviewer,
	learningScopeCanNominateSubject,
	resolveLearningActor,
	resolveLearningScope,
} from "./learning-feedback-scope";

describe("learning feedback identity and scope", () => {
	it("acknowledges local exposure without storing it and still requires a person", async () => {
		const env = {
			ENVIRONMENT: "development",
			DESCOPE_PROJECT_ID: LOCAL_DEMO_PROJECT_ID,
		} as CloudflareEnv;
		const input = {
			clientEventId: crypto.randomUUID(),
			sessionId: crypto.randomUUID(),
			cardId: "sample-card",
			sourceVersion: 1,
			position: 0,
			aboveFold: ["title" as const],
			railOpened: false,
			timezone: "UTC",
			ranking: {
				version: "decision-learning-v1" as const,
				score: 0,
				features: [],
			},
			candidates: [
				{
					cardId: "sample-card",
					score: 0,
					reason: "shown" as const,
					position: 0,
				},
			],
			candidateCount: 1,
			candidateSetComplete: true,
		};
		const person = createRouterClient(learningFeedbackContractRouter, {
			context: userContext({ env }),
		});
		const machine = createRouterClient(learningFeedbackContractRouter, {
			context: apiKeyContext({ env, scopes: ["tedis:write"] }),
		});
		await expect(person.recordExposure(input)).resolves.toEqual({ id: null });
		await expect(machine.recordExposure(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("derives personal and organization scopes instead of trusting caller ids", () => {
		const input = {
			organizationId: "org-1",
			actorId: "user-1",
			requestedId: "unrelated-id",
		};
		expect(resolveLearningScope({ ...input, kind: "personal" })).toBe("user-1");
		expect(resolveLearningScope({ ...input, kind: "organization" })).toBe(
			"org-1",
		);
	});

	it("binds tedi scope to the selected tedi and rejects a mismatch", () => {
		const input = {
			kind: "tedi" as const,
			organizationId: "org-1",
			actorId: "user-1",
			tediId: "tedi-1",
		};
		expect(resolveLearningScope(input)).toBe("tedi-1");
		expect(() =>
			resolveLearningScope({ ...input, requestedId: "tedi-2" }),
		).toThrow(expect.objectContaining({ code: "BAD_REQUEST" }));
	});

	it("distinguishes tedi actions from service calls on a user's behalf", () => {
		expect(
			resolveLearningActor({ authType: "tedi", tediId: "tedi-1" }),
		).toEqual({
			actorType: "tedi",
			actorId: "tedi-1",
		});
		expect(
			resolveLearningActor({
				authType: "service-binding",
				descopeUserId: "acting-user-1",
				serviceAccount: { clientId: "mcp-service" },
			}),
		).toEqual({ actorType: "user", actorId: "acting-user-1" });
	});

	it("keeps final improvement approval behind a direct human session", () => {
		expect(isHumanLearningReviewer(userContext())).toBe(true);
		expect(
			isHumanLearningReviewer({
				authType: "service-binding",
				user: undefined,
			}),
		).toBe(false);
		expect(isHumanLearningReviewer({ authType: "tedi", user: undefined })).toBe(
			false,
		);
	});

	it("keeps personal learning events private to their authenticated actor", () => {
		expect(
			canAccessLearningEvent("user-1", {
				scopeKind: "personal",
				scopeId: "user-1",
			}),
		).toBe(true);
		expect(
			canAccessLearningEvent("user-2", {
				scopeKind: "personal",
				scopeId: "user-1",
			}),
		).toBe(false);
		expect(
			canAccessLearningEvent(null, {
				scopeKind: "organization",
				scopeId: "org-1",
			}),
		).toBe(true);
	});

	it("prevents scoped evidence from nominating a wider unrelated subject", () => {
		expect(
			learningScopeCanNominateSubject({
				scopeKind: "personal",
				scopeId: "user-1",
				tediId: "tedi-1",
				subjectKind: "memory_fact",
				subjectId: "fact-1",
				actorType: "user",
				actorId: "user-1",
			}),
		).toBe(true);
		expect(
			learningScopeCanNominateSubject({
				scopeKind: "personal",
				scopeId: "user-1",
				tediId: "tedi-1",
				subjectKind: "workflow",
				subjectId: "workflow-1",
				actorType: "user",
				actorId: "user-1",
			}),
		).toBe(false);
		expect(
			learningScopeCanNominateSubject({
				scopeKind: "workflow",
				scopeId: "workflow-1",
				tediId: "tedi-1",
				subjectKind: "workflow",
				subjectId: "workflow-2",
				actorType: "tedi",
				actorId: "tedi-1",
			}),
		).toBe(false);
	});
});

it("rejects server-reserved learning event IDs for client writes", async () => {
	const { db } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-1");
	const client = createRouterClient(learningFeedbackContractRouter, {
		context: userContext({ db }),
	});
	const input = {
		eventKind: "accepted" as const,
		scope: { kind: "personal" as const },
		surface: "test",
	};
	const { event } = await client.recordInteraction({
		...input,
		clientEventId: "client-event",
	});
	for (const clientEventId of ["lesson-retirement:test", "work-fix:test"]) {
		await expect(
			client.recordInteraction({ ...input, clientEventId }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			client.correct({ eventId: event.id, clientEventId }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	}
	const rows = await db.select().from(learningInteractionEvents);
	expect(rows.map((row) => row.clientEventId)).toEqual(["client-event"]);
});

it("returns the same error for out-of-organization and nonexistent tedis", async () => {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, "org-1", "org-2");
	const db = core.db;
	await db.insert(tedis).values([
		{
			runtimeProfileId: "fixture-runtime",
			id: "local-tedi",
			organizationId: "org-1",
			name: "Local",
			slug: "local",
		},
		{
			runtimeProfileId: "fixture-runtime",
			id: "other-tedi",
			organizationId: "org-2",
			name: "Other",
			slug: "other",
		},
	]);
	const client = createRouterClient(learningFeedbackContractRouter, {
		context: userContext({
			db,
			organizationId: "org-1",
			permissions: ["tedis:read"],
		}),
	});

	await client.listInteractions({ tediId: "local-tedi" });
	const missing = await client
		.listInteractions({ tediId: crypto.randomUUID() })
		.catch((error: unknown) => error);
	if (!(missing instanceof Error)) expect.fail("Expected a missing tedi error");
	expect(missing).toMatchObject({ code: "NOT_FOUND" });
	await expect(
		client.listInteractions({ tediId: "other-tedi" }),
	).rejects.toMatchObject({
		code: "NOT_FOUND",
		message: missing.message,
	});
});

it("records the first routing once per organization/person/card and rejects machines", async () => {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, "org-1", "org-2");
	const db = core.db;
	const person = (sub: string, organizationId = "org-1") =>
		createRouterClient(learningFeedbackContractRouter, {
			context: userContext({ db, sub, organizationId }),
		});
	const route = {
		id: "candidate-one",
		destination: "deck",
		reason: "valuable_opportunity",
		policyVersion: 1,
		classId: "opportunity",
	};
	await expect(
		person("user-1").recordDeckRoutings({ routes: [route, route] }),
	).resolves.toEqual({ recorded: 1 });
	await expect(
		person("user-1").recordDeckRoutings({
			routes: [{ ...route, reason: "critical", policyVersion: 2 }],
		}),
	).resolves.toEqual({ recorded: 0 });
	await expect(
		person("user-2").recordDeckRoutings({ routes: [route] }),
	).resolves.toEqual({ recorded: 1 });
	await expect(
		person("user-1", "org-2").recordDeckRoutings({ routes: [route] }),
	).resolves.toEqual({ recorded: 1 });
	const rows = await db.select().from(learningInteractionEvents);
	expect(rows).toHaveLength(3);
	expect(
		rows.find(
			(row) => row.organizationId === "org-1" && row.actorId === "user-1",
		),
	).toMatchObject({
		scopeId: "user-1",
		scopeKind: "personal",
		surface: "decision_deck_routing",
		metadata: {
			routingReason: route.reason,
			policyVersion: route.policyVersion,
		},
	});
	const machine = createRouterClient(learningFeedbackContractRouter, {
		context: apiKeyContext({ db, scopes: ["tedis:write"] }),
	});
	await expect(
		machine.recordDeckRoutings({ routes: [route] }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});
