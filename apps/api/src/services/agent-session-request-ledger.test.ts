import {
	agentSessionEventBodies,
	retainAgentSessionEventBodies,
} from "./agent-session-event-bodies";
import {
	archiveAgentSessionEventBody,
	getAgentSessionActivitySnapshot,
	getAgentSessionRequestPrompts,
	getAgentSessionLessonReflection,
	getAgentSessionInferenceReflection,
	getPreviousAgentSessionTurn,
	hasAgentSessionLessonCoverage,
	listAgentSessionActivity,
	listAgentSessionActivityCoverage,
	listRecentAgentSessionTurns,
	recordAgentSessionLessonReflection,
	recordAgentSessionInferenceReflection,
	recordAgentSessionLessonCoverage,
	recordAgentSessionEvents,
} from "@tedix/db/queries/agent-session-requests";
import { settleRequestsWithCompletedWork } from "./agent-session-request-completion";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	countUnprocessedAgentSessionEvents,
	listAgentSessionRequests,
} from "@tedix/db/queries/agent-session-requests";
import { createDbQueryClient } from "@tedix/db/query-client";
import { workItems } from "@tedix/db/schema/work-items";
import { projects } from "@tedix/db/schema/projects";
import {
	agentSessionEvents,
	agentSessionRequests,
} from "@tedix/db/schema/agent-session-requests";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";
import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import {
	acceptAgentSessionEvents,
	type LedgerModel,
	type LedgerProcessingModel,
	LEDGER_SILENCE_TURNS,
	workersAiLedgerModel,
	observeAgentSessionRequests,
	processAgentSessionEvents,
	reflectAgentSessionRequests,
} from "./agent-session-request-ledger";
import {
	requestIntakeInput,
	REQUEST_REPLY_REFLECTOR_SYSTEM_PROMPT,
	REQUEST_STATUS_REFLECTOR_SYSTEM_PROMPT,
	SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT,
} from "@tedix/context-core/request-ledger";

const billing = vi.hoisted(() => {
	let next = 0;
	return {
		reserve: vi.fn(
			async (
				_env: { AI_GATEWAY_ACCOUNT_ID?: string },
				input: {
					context: Record<string, unknown>;
					source: string;
					execution: {
						provider: string;
						requestModel: string;
						deployment: string | null;
					};
				},
			) => ({ ...input.context, executionId: `execution-${++next}` }),
		),
	};
});
vi.mock("../rpc/routers/kernel/billing-reservation", () => ({
	reserveKernelBilling: billing.reserve,
	kernelRegionalExecution: () => undefined,
	kernelProviderRate: () => undefined,
}));

const SCOPE = {
	organizationId: "org-example",
	userId: "user-ada",
	harness: "claude-code" as const,
	sessionKey: "11111111-2222-4333-8444-555555555555",
};
const T0 = "2026-10-06T10:00:00.000Z";

it("passes cited failure/fix pairs across stored turns to the learning pipeline", async () => {
	const db = fixture();
	const failure = "Failed native upload: payload exceeds inline limit";
	const fix =
		"Native uploader saved successfully after bypassing the inline limit";
	await acceptAgentSessionEvents(db, {
		...SCOPE,
		events: [
			{
				kind: "turn",
				harness: SCOPE.harness,
				sessionKey: SCOPE.sessionKey,
				sourceAt: T0,
				text: "Inline limit reached",
				activity: failure,
			},
		],
		now: T0,
	});
	const { model, prompts } = scripted(JSON.stringify({ updates: [] }));
	model.reflectLessons = vi.fn(async () =>
		JSON.stringify({
			lessons: [
				{
					rule: "Inline uploads fail → use the native uploader. Why: the inline limit.",
					failure,
					fix,
				},
			],
		}),
	);
	model.learn = vi.fn(async () => {});
	await reflectAgentSessionRequests(db, model, {
		...SCOPE,
		sourceEventId: "fix-event",
		turn: fix,
		activity: null,
		repository: "example/app",
		sourceAt: "2026-10-06T10:01:00.000Z",
		now: T0,
	});
	// Recovery history belongs to lesson extraction, not request status inference.
	expect(prompts[0]).not.toContain(failure);
	expect(model.reflectLessons).toHaveBeenCalledWith(
		expect.arrayContaining([
			expect.objectContaining({ activity: failure }),
			expect.objectContaining({ id: "fix-event", body: fix }),
		]),
	);
	expect(model.learn).toHaveBeenCalledWith(
		[
			expect.objectContaining({
				failure,
				fix,
				failureEventId: expect.any(String),
				fixEventId: "fix-event",
			}),
		],
		expect.objectContaining({ sessionKey: SCOPE.sessionKey }),
	);
});

it("does not lose lesson extraction failures or malformed output as successful reflection", async () => {
	for (const reply of [null, "{}", "not JSON"]) {
		const db = fixture();
		const { model } = scripted('{"updates":[]}');
		model.reflectLessons = async () => reply;
		model.learn = vi.fn(async () => {});
		await expect(
			reflectAgentSessionRequests(db, model, {
				...SCOPE,
				sourceEventId: "source",
				turn: "Upload saved successfully",
				activity: "Failed upload: payload limit",
				repository: "example/app",
				sourceAt: T0,
				now: T0,
			}),
		).rejects.toThrow();
		expect(model.learn).not.toHaveBeenCalled();
	}
});

describe("durable lesson inference reuse", () => {
	async function setup() {
		const db = fixture();
		const turn =
			"Native uploader saved successfully after fixing the payload limit";
		const activity = "Failed native upload: payload exceeds inline limit";
		await acceptAgentSessionEvents(db, {
			...SCOPE,
			events: [{ ...SCOPE, kind: "turn", sourceAt: T0, text: turn, activity }],
			now: T0,
		});
		const [event] = await db.select().from(agentSessionEvents);
		const input = {
			...SCOPE,
			sourceEventId: event!.id,
			turn,
			activity,
			repository: "example/app",
			sourceAt: T0,
			now: T0,
		};
		const { model, prompts } = scripted('{"updates":[]}');
		model.bookkeepingReflectionIdentity = {
			status: "qualified-status",
			intake: "qualified-intake",
		};
		model.lessonReflectionIdentity = {
			model: "qualified-model",
			systemPrompt: SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT,
		};
		model.reflectLessons = vi.fn(async () => '{"lessons":[]}');
		model.extractObligations = vi.fn(async () => '{"new":[]}');
		return { db, input, model, prompts };
	}

	it("reuses a successful phase across model instances after intake failed", async () => {
		const { db, input, model } = await setup();
		model.extractObligations = async () => null;
		expect(await reflectAgentSessionRequests(db, model, input)).toEqual({
			status: "unavailable",
		});
		const retry = Object.assign(scripted('{"updates":[]}').model, {
			lessonReflectionIdentity: model.lessonReflectionIdentity,
			reflectLessons: vi.fn(async () => '{"lessons":[]}'),
			extractObligations: async () => '{"new":[]}',
		});
		expect((await reflectAgentSessionRequests(db, retry, input)).status).toBe(
			"reflected",
		);
		expect(model.reflectLessons).toHaveBeenCalledTimes(1);
		expect(retry.reflectLessons).not.toHaveBeenCalled();
	});

	it("retries learning after inference reuse rather than treating it as already delivered", async () => {
		const { db, input, model } = await setup();
		const lesson = {
			rule: "Inline uploads fail → use the native uploader. Why: the payload limit.",
			failure: input.activity,
			fix: input.turn,
		};
		model.reflectLessons = vi.fn(async () =>
			JSON.stringify({ lessons: [lesson] }),
		);
		model.learn = vi
			.fn()
			.mockRejectedValueOnce(new Error("novelty unavailable"))
			.mockResolvedValue(undefined);
		await expect(reflectAgentSessionRequests(db, model, input)).rejects.toThrow(
			"novelty unavailable",
		);
		await reflectAgentSessionRequests(db, model, input);
		expect(model.reflectLessons).toHaveBeenCalledTimes(1);
		expect(model.extractObligations).toHaveBeenCalledTimes(1);
		expect(model.learn).toHaveBeenCalledTimes(2);
		expect(model.learn).toHaveBeenLastCalledWith(
			[
				expect.objectContaining({
					...lesson,
					failureEventId: input.sourceEventId,
					fixEventId: input.sourceEventId,
				}),
			],
			expect.objectContaining(SCOPE),
		);
	});

	it("reuses successful status and intake inference when lesson delivery retries", async () => {
		const { db, input, model, prompts } = await setup();
		await observe(
			db,
			scripted(
				'{"requests":[{"kind":"request","text":"Verify the deployment"}]}',
			).model,
			"Verify the deployment",
		);
		model.reflectLessons = vi.fn(async () =>
			JSON.stringify({
				lessons: [
					{
						rule: "Inline uploads fail → use the native uploader. Why: the payload limit.",
						failure: input.activity,
						fix: input.turn,
					},
				],
			}),
		);
		model.learn = vi
			.fn()
			.mockRejectedValueOnce(new Error("novelty unavailable"))
			.mockResolvedValue(undefined);
		await expect(reflectAgentSessionRequests(db, model, input)).rejects.toThrow(
			"novelty unavailable",
		);
		await reflectAgentSessionRequests(db, model, input);
		expect(prompts).toHaveLength(1);
		expect(model.extractObligations).toHaveBeenCalledTimes(1);
		expect(model.reflectLessons).toHaveBeenCalledTimes(1);
	});

	it.each([null, "{}", "not JSON"])(
		"never reuses an invalid result: %s",
		async (raw) => {
			const { db, input, model } = await setup();
			model.reflectLessons = vi
				.fn()
				.mockResolvedValueOnce(raw)
				.mockResolvedValue('{"lessons":[]}');
			await expect(
				reflectAgentSessionRequests(db, model, input),
			).rejects.toThrow();
			await reflectAgentSessionRequests(db, model, input);
			expect(model.reflectLessons).toHaveBeenCalledTimes(2);
		},
	);

	it("does not checkpoint lesson entries rejected by the evidence parser", async () => {
		const { db, input, model } = await setup();
		model.reflectLessons = vi
			.fn()
			.mockResolvedValueOnce('{"lessons":[{}]}')
			.mockResolvedValue('{"lessons":[]}');
		model.extractObligations = async () => null;
		await reflectAgentSessionRequests(db, model, input);
		expect(
			(await db.select().from(agentSessionEvents))[0]!.lessonReflection,
		).toBeNull();
		model.extractObligations = async () => '{"new":[]}';
		await reflectAgentSessionRequests(db, model, input);
		expect(model.reflectLessons).toHaveBeenCalledTimes(2);
	});

	it.each([
		"model",
		"prompt",
		"repository",
		"body",
		"activity",
		"late arrival",
	])("requires fresh inference after a change to %s", async (change) => {
		const { db, input, model } = await setup();
		await reflectAgentSessionRequests(db, model, input);
		if (change === "model") model.lessonReflectionIdentity!.model = "new-model";
		if (change === "prompt")
			model.lessonReflectionIdentity!.systemPrompt += " New rule.";
		if (change === "repository") input.repository = "example/other";
		if (change === "body") input.turn += " Clarification: only large payloads.";
		if (change === "activity")
			input.activity += "\nSaved a second upload successfully";
		if (change === "late arrival")
			await acceptAgentSessionEvents(db, {
				...SCOPE,
				now: T0,
				events: [
					{
						...SCOPE,
						kind: "turn",
						sourceAt: "2026-10-06T09:59:00.000Z",
						text: "The uploader had a separate permission issue",
						activity: "Denied native upload: permission",
					},
				],
			});
		await reflectAgentSessionRequests(db, model, input);
		expect(model.reflectLessons).toHaveBeenCalledTimes(2);
	});
});

describe("sequential covered recovery qualification", () => {
	async function setup(throughQueue = false) {
		const db = fixture();
		const { model } = scripted();
		const context = { repository: "example/app" };
		model.lessonReflectionIdentity = {
			model: "qualified-model",
			systemPrompt: SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT,
		};
		model.extractObligations = vi.fn(async () => '{"new":[]}');
		model.reflectLessons = vi.fn(async () =>
			JSON.stringify({
				lessons: [
					{
						rule: "Inline uploads fail → use the native uploader. Why: the payload limit.",
						failure: "Failed upload: payload limit",
						fix: "Native upload saved successfully",
					},
				],
			}),
		);
		model.learn = vi.fn(async () => undefined);
		async function turn(index: number, text: string, activity?: string) {
			const sourceAt = `2026-10-06T10:0${index}:00.000Z`;
			await acceptAgentSessionEvents(db, {
				...SCOPE,
				now: sourceAt,
				events: [{ ...SCOPE, kind: "turn", sourceAt, text, activity }],
			});
			if (throughQueue)
				return processAgentSessionEvents(db, model, SCOPE, {
					limit: 1,
					now: () => sourceAt,
				});
			const [event] = await db
				.select()
				.from(agentSessionEvents)
				.where(eq(agentSessionEvents.sourceAt, sourceAt));
			return reflectAgentSessionRequests(db, model, {
				...SCOPE,
				sourceAt,
				now: sourceAt,
				sourceEventId: event!.id,
				turn: text,
				activity: activity ?? null,
				repository: context.repository,
			});
		}
		await turn(0, "Investigating uploader", "Failed upload: payload limit");
		await turn(1, "Native upload saved successfully");
		return { db, model, turn, context };
	}

	it("retains coverage across separately processed event batches", async () => {
		const { db, model, turn } = await setup(true);
		expect(await turn(2, "Continuing the review")).toBe(1);
		expect(await turn(3, "Continuing the review")).toBe(1);
		expect(model.reflectLessons).toHaveBeenCalledTimes(2);
		expect(
			(await db.select().from(agentSessionEvents)).map((e) => e.status),
		).toEqual(["processed", "processed", "processed", "processed"]);
	});

	it("retries novelty using saved inference before covering later repeats", async () => {
		const { model, turn } = await setup();
		vi.mocked(model.learn!).mockRejectedValueOnce(
			new Error("novelty unavailable"),
		);
		await expect(turn(2, "Continuing the review")).rejects.toThrow(
			"novelty unavailable",
		);
		await turn(2, "Continuing the review");
		await turn(3, "Continuing the review");
		expect(model.reflectLessons).toHaveBeenCalledTimes(2);
		expect(
			vi.mocked(model.learn!).mock.calls.filter(([lessons]) => lessons.length),
		).toHaveLength(3);
	});

	it("keeps the first routine turn and skips only its exact repeat across passes", async () => {
		const { db, model, turn } = await setup();
		await turn(2, "Continuing the review");
		const captured = vi
			.mocked(model.learn!)
			.mock.calls.flatMap(([lessons]) => lessons);
		await turn(3, "Continuing the review");
		expect(model.reflectLessons).toHaveBeenCalledTimes(2);
		expect(
			vi.mocked(model.learn!).mock.calls.flatMap(([lessons]) => lessons),
		).toEqual(captured);
		expect(captured).toHaveLength(2);
		expect(captured[0]!.failureEventId).toBe(captured[1]!.failureEventId);
		expect(captured[0]!.fixEventId).toBe(captured[1]!.fixEventId);
		model.lessonReflectionIdentity = undefined;
		await turn(3, "Continuing the review");
		expect(model.reflectLessons).toHaveBeenCalledTimes(3);
		expect(vi.mocked(model.learn!).mock.calls.at(-1)![0]).toEqual([
			captured[0],
		]);
		expect(
			(await db.select().from(agentSessionEvents)).filter(
				(e) => e.lessonReflection?.coverageInputKey,
			),
		).toHaveLength(2);
	});

	it.each([
		"wording",
		"activity",
		"success",
		"model",
		"prompt",
		"repository",
		"user clarification",
		"late arrival",
		"failed learning",
		"failed inference",
	])("reflects again after %s", async (change) => {
		const { db, model, turn, context } = await setup();
		if (change === "failed inference")
			vi.mocked(model.reflectLessons).mockResolvedValueOnce(null);
		if (change === "failed learning")
			vi.mocked(model.learn!).mockRejectedValueOnce(
				new Error("novelty unavailable"),
			);
		if (change === "failed learning")
			await expect(turn(2, "Continuing the review")).rejects.toThrow(
				"novelty unavailable",
			);
		else if (change === "failed inference")
			await expect(turn(2, "Continuing the review")).rejects.toThrow(
				"Session lesson reflection unavailable",
			);
		else await turn(2, "Continuing the review");
		if (change === "repository") context.repository = "example/other";
		if (change === "model") model.lessonReflectionIdentity!.model = "new-model";
		if (change === "prompt")
			model.lessonReflectionIdentity!.systemPrompt += " New rule.";
		if (change === "user clarification" || change === "late arrival") {
			await acceptAgentSessionEvents(db, {
				...SCOPE,
				now: T0,
				events: [
					{
						...SCOPE,
						kind: change === "late arrival" ? "turn" : "prompt",
						sourceAt: "2026-10-06T10:00:30.000Z",
						text: "Clarification: use the native uploader only for large files",
						activity:
							change === "late arrival"
								? "Failed upload: payload limit"
								: undefined,
					},
				],
			});
		}
		await turn(
			3,
			change === "wording"
				? "Continuing the review, only for large files"
				: change === "success"
					? "Native upload saved successfully"
					: "Continuing the review",
			change === "activity" ? "Denied upload: separate permission" : undefined,
		);
		expect(model.reflectLessons).toHaveBeenCalledTimes(3);
	});
});

it.each([
	{ skip: true, processed: true },
	{ skip: false, processed: true },
	{ skip: true, processed: false },
])(
	"gates unchanged status and delivered lessons while preserving intake: %j",
	async ({ skip, processed }) => {
		const db = fixture();
		await observe(
			db,
			scripted('{"requests":[{"kind":"request","text":"Repair the upload"}]}')
				.model,
			"Repair the upload",
		);
		const turn = "Upload saved successfully after fixing the payload limit";
		const activity = "Failed upload: payload limit";
		await acceptAgentSessionEvents(db, {
			...SCOPE,
			now: T0,
			events: [{ ...SCOPE, kind: "turn", sourceAt: T0, text: turn, activity }],
		});
		const [prior] = await db
			.select()
			.from(agentSessionEvents)
			.where(eq(agentSessionEvents.kind, "turn"));
		await recordAgentSessionLessonReflection(db, {
			...SCOPE,
			id: prior!.id,
			inputKey: "prior-success",
			response: '{"lessons":[]}',
		});
		await db
			.update(agentSessionEvents)
			.set({ status: processed ? "processed" : "pending" })
			.where(eq(agentSessionEvents.id, prior!.id));
		const status = vi.fn(async () => '{"updates":[]}');
		const intake = vi.fn(async () => '{"new":[]}');
		const lessons = vi.fn(async () => '{"lessons":[]}');
		const gate = vi.fn(async () => skip);
		const model: LedgerProcessingModel = Object.assign(status, {
			extractObligations: intake,
			reflectLessons: lessons,
			skipInference: gate,
		});
		const before = (await rows(db))[0]!;
		expect(
			(
				await reflectAgentSessionRequests(db, model, {
					...SCOPE,
					turn: "The upload remains fixed; no further changes.",
					activity: null,
					repository: "example/app",
					sourceAt: "2026-10-06T10:02:00.000Z",
					now: T0,
				})
			).status,
		).toBe("reflected");
		expect(gate.mock.calls).toHaveLength(processed ? 2 : 1);
		if (processed)
			expect(gate).toHaveBeenCalledWith(
				expect.objectContaining({
					surface: "lesson",
					state: expect.objectContaining({
						previous: expect.objectContaining({ response: '{"lessons":[]}' }),
					}),
				}),
			);
		expect(status).toHaveBeenCalledTimes(skip ? 0 : 1);
		expect(lessons).toHaveBeenCalledTimes(skip && processed ? 0 : 1);
		expect(intake).toHaveBeenCalledTimes(1);
		const after = (await rows(db))[0]!;
		expect({
			text: after.text,
			status: after.status,
			evidence: after.evidence,
		}).toEqual({
			text: before.text,
			status: before.status,
			evidence: before.evidence,
		});
	},
);

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	return createDbQueryClient(createD1Facade(sqlite));
}

/** A model that answers with fixed JSON and records what it was asked. */
function scripted(...replies: Array<string | null>) {
	const prompts: string[] = [];
	let reflected: string | null | undefined;
	const base: LedgerModel = async (_system, prompt, surface) => {
		prompts.push(prompt);
		const reply = replies.shift() ?? null;
		if (surface === "agent-session-request-reflector") reflected = reply;
		return reply;
	};
	// Each fixture supplies one event's decisions; expose intake through its own pass.
	const model: LedgerProcessingModel = Object.assign(base, {
		reflectLessons: async () => '{"lessons":[]}',
		extractObligations: async (
			known: Parameters<LedgerProcessingModel["extractObligations"]>[0],
			turn: string,
			message: string,
		) => {
			prompts.push(requestIntakeInput(turn, known, message));
			const reply =
				reflected === undefined ? (replies.shift() ?? null) : reflected;
			reflected = undefined;
			if (reply === null) return null;
			try {
				return JSON.stringify({ new: JSON.parse(reply).new ?? [] });
			} catch {
				return reply;
			}
		},
	});
	model.verify = async (checks) => new Set(checks.map(({ ref }) => ref));
	return { model, prompts };
}

function observe(
	db: ReturnType<typeof fixture>,
	model: LedgerModel,
	message: string,
	sourceAt = T0,
) {
	return observeAgentSessionRequests(db, model, {
		...SCOPE,
		message,
		sourceAt,
		repository: "example/app",
		now: sourceAt,
	});
}

const rows = (db: ReturnType<typeof fixture>) =>
	listAgentSessionRequests(db, {
		organizationId: SCOPE.organizationId,
		userId: SCOPE.userId,
	});

describe("request ledger observer", () => {
	it("files semantic matches only against the current organization's project briefs", async () => {
		const db = fixture();
		await db.insert(projects).values({
			id: "project-example",
			orgId: SCOPE.organizationId,
			key: "DOCS",
			name: "Documentation",
			description: "Installation and onboarding guides",
			createdAt: T0,
		});
		const model: LedgerModel = async () =>
			JSON.stringify({
				requests: [{ kind: "request", text: "Improve the installation guide" }],
			});
		model.routeProjects = true;
		model.chooseProject = async ({ context, projectIds }) => {
			expect(projectIds).toEqual(["project-example"]);
			expect(JSON.parse(context).columns.projects).toEqual([
				"id",
				"name",
				"brief",
			]);
			return {
				projectId: "project-example",
				confidence: 0.9,
				actionable: true,
			};
		};
		const result = await observe(db, model, "Improve the installation guide");
		expect(result).toMatchObject({
			recorded: [{ projectId: "project-example" }],
		});
		expect((await rows(db))[0]?.projectId).toBe("project-example");
	});
	it("ignores scheduled and runner prompts before calling either model or touching rows", async () => {
		const db = fixture();
		const { model, prompts } = scripted(null);
		model.reflectReplies = vi.fn();
		for (const message of [
			"Lead NIGHT SHIFT v3 tick. Follow guardrails; prepare morning brief.",
			"[SYSTEM NOTIFICATION: wakeup] Start lanes",
			"<task-notification>Done</task-notification> Check health",
			"CronCreate: Run health check",
			"Resume Work after Attempt 9b81cd43-2684-4d48-9735-68d90c942abc failed. Inspect the current Work and existing changes before editing.",
			"Use the exclusive worktree for source edits.\n\nWork 9b81cd43-2684-4d48-9735-68d90c942abc\nAccepted outcome: Repair the checkout\nProject 8c5a9214-1a7b-45d3-af63-13fced53f2cf\nTedix CLI selectors: []",
			"The Tedix app restarted while you were working on Work 9b81cd43-2684-4d48-9735-68d90c942abc, so your last turn was cut off. Continue where you stopped.",
			"Your previous turn was stopped before it ended so that you read this now.\n\nFollow-up on Work 9b81cd43-2684-4d48-9735-68d90c942abc, sent while this run was in progress. Continue in the same worktree and session.",
		]) {
			expect(await observe(db, model, message)).toEqual({
				status: "recorded",
				recorded: [],
				cancelled: 0,
			});
		}
		expect(prompts).toEqual([]);
		expect(model.reflectReplies).not.toHaveBeenCalled();
		expect(await rows(db)).toEqual([]);
	});

	it("skips reply reflection without open rows or a preceding turn", async () => {
		const db = fixture();
		const { model } = scripted('{"requests":[]}');
		model.reflectReplies = vi.fn();
		expect(await observe(db, model, "Hello")).toMatchObject({
			status: "recorded",
			recorded: [],
		});
		expect(model.reflectReplies).not.toHaveBeenCalled();
	});

	it("records each extracted request as an open row, once", async () => {
		const db = fixture();
		const reply = JSON.stringify({
			requests: [
				{ kind: "request", text: "Add a dark mode toggle" },
				{ kind: "question", text: "Why is the build slow?" },
			],
			cancelled: [],
		});
		const { model } = scripted(reply, reply);
		const first = await observe(db, model, "add dark mode; why is build slow?");
		expect(first).toMatchObject({ status: "recorded", cancelled: 0 });
		await observe(db, model, "add dark mode; why is build slow?");
		expect((await rows(db)).map((row) => [row.text, row.status])).toEqual([
			["Add a dark mode toggle", "open"],
			["Why is the build slow?", "open"],
		]);
	});

	it("skips restated rows and cancels withdrawn ones", async () => {
		const db = fixture();
		const { model, prompts } = scripted(
			JSON.stringify({
				requests: [{ kind: "request", text: "Add a dark mode toggle" }],
			}),
			JSON.stringify({
				requests: [{ kind: "request", text: "add a dark-mode toggle" }],
				cancelled: ["r1"],
			}),
		);
		await observe(db, model, "add dark mode");
		await observe(db, model, "forget dark mode", "2026-10-06T10:01:00.000Z");
		expect(prompts[1]).toContain(
			"ref=r1 [open] (request) Add a dark mode toggle",
		);
		const [row, ...rest] = await rows(db);
		expect(rest).toEqual([]);
		expect(row).toMatchObject({ status: "cancelled" });
	});

	it("stores nothing when the model fails", async () => {
		const db = fixture();
		expect(await observe(db, scripted(null).model, "ship it")).toEqual({
			status: "unavailable",
		});
		expect(await rows(db)).toEqual([]);
	});
});

describe("request ledger reflector", () => {
	async function seeded() {
		const db = fixture();
		await observe(
			db,
			scripted(
				JSON.stringify({
					requests: [
						{ kind: "request", text: "Fix the login page" },
						{ kind: "request", text: "Add a changeset" },
					],
				}),
			).model,
			"fix login and add a changeset",
		);
		return db;
	}

	function reflect(
		db: ReturnType<typeof fixture>,
		model: LedgerProcessingModel,
		turn: string,
		activity: string | null = null,
	) {
		return reflectAgentSessionRequests(db, model, {
			...SCOPE,
			turn,
			activity,
			repository: "example/app",
			sourceAt: T0,
			now: T0,
		});
	}

	it("closes a row only with evidence from the turn or its activity", async () => {
		const db = await seeded();
		const { model } = scripted(
			JSON.stringify({
				updates: [
					{ ref: "r1", status: "done", evidence: "4f2a9c1e" },
					{ ref: "r2", status: "done", evidence: "changeset added" },
				],
			}),
		);
		const result = await reflect(
			db,
			model,
			"Fixed the login page.",
			"git push: main 4f2a9c1e",
		);
		expect(result.status).toBe("reflected");
		expect(
			(await rows(db)).map((row) => [row.text, row.status, row.evidence]),
		).toEqual([
			["Fix the login page", "done", "4f2a9c1e"],
			["Add a changeset", "open", null],
		]);
	});

	it("records the agent's promises and open loops as new rows", async () => {
		const db = await seeded();
		const { model, prompts } = scripted(
			JSON.stringify({
				updates: [],
				new: [
					{
						kind: "promise",
						text: "Report the deploy result",
						evidence: "I’ll report the deploy result.",
					},
					{
						kind: "open_loop",
						text: "Codex lane on the docs page",
						evidence: "I’ll report the docs lane result.",
					},
					{ kind: "request", text: "Not owed by the agent" },
				],
			}),
		);
		await reflect(
			db,
			model,
			"I’ll report the deploy result. I’ll report the docs lane result.",
			"Started agent: docs page",
		);
		expect(prompts[0]).toContain("ACTIVITY:\n<<<\nStarted agent: docs page");
		expect(
			(await rows(db))
				.map((row) => [row.kind, row.text, row.status].join(" | "))
				.sort(),
		).toEqual([
			"open_loop | Codex lane on the docs page | open",
			"promise | Report the deploy result | open",
			"request | Add a changeset | open",
			"request | Fix the login page | open",
		]);
	});

	it("does not infer abandonment from elapsed turns", async () => {
		const db = await seeded();
		let atRisk = 0;
		for (let turn = 0; turn < 6; turn++) {
			const result = await reflect(
				db,
				scripted(
					JSON.stringify({
						updates: [
							{
								ref: "r1",
								status: "in_progress",
								evidence: "Still on the login page",
							},
						],
					}),
				).model,
				`Still on the login page (${turn}).`,
			);
			atRisk = result.status === "reflected" ? result.atRisk : -1;
		}
		expect(atRisk).toBe(0);
		expect((await rows(db)).map((row) => row.status)).toEqual([
			"in_progress",
			"open",
		]);
	});
});

describe("session event pipeline", () => {
	const owner = { organizationId: SCOPE.organizationId, userId: SCOPE.userId };
	const event = (kind: "prompt" | "turn", text: string, sourceAt: string) => ({
		kind,
		harness: SCOPE.harness,
		sessionKey: SCOPE.sessionKey,
		sourceAt,
		text,
	});

	it("does not infer new requests from an agent turn answering a runner prompt", async () => {
		const db = fixture();
		const { model } = scripted();
		model.extractObligations = vi.fn(async () => '{"new":[]}');
		await acceptAgentSessionEvents(db, {
			...owner,
			now: T0,
			events: [
				event(
					"prompt",
					"Resume Work after Attempt 9b81cd43-2684-4d48-9735-68d90c942abc failed. Inspect the current Work and existing changes before editing.",
					T0,
				),
				event(
					"turn",
					"I will resume the earlier Work.",
					"2026-10-06T10:01:00Z",
				),
			],
		});
		expect(
			await processAgentSessionEvents(db, model, owner, { now: () => T0 }),
		).toBe(2);
		expect(model.extractObligations).not.toHaveBeenCalled();
		expect(await rows(db)).toEqual([]);
	});

	it("uses the full queue batch even when an event takes more than a second", async () => {
		const db = fixture();
		await acceptAgentSessionEvents(db, {
			...owner,
			now: T0,
			events: [
				event("prompt", "Fix the login page", T0),
				event("prompt", "Fix the logout page", "2026-10-06T10:01:00Z"),
			],
		});
		let clock = Date.now();
		const time = vi.spyOn(Date, "now").mockImplementation(() => clock);
		try {
			expect(
				await processAgentSessionEvents(
					db,
					scripted('{"requests":[]}', '{"requests":[]}').model,
					owner,
					{
						now: () => T0,
						onRecorded: async () => {
							clock += 2000;
						},
					},
				),
			).toBe(2);
		} finally {
			time.mockRestore();
		}
	});

	it("skips identical prompts at later ticks without skipping changed messages or other sessions", async () => {
		const db = fixture();
		await acceptAgentSessionEvents(db, {
			...owner,
			events: [event("prompt", "Check the lanes", T0)],
			now: T0,
		});
		const { model, prompts } = scripted('{"requests":[]}', '{"requests":[]}');
		expect(
			await observe(db, model, "Check the lanes", "2026-10-06T10:15:00Z"),
		).toEqual({ status: "recorded", recorded: [], cancelled: 0 });
		expect(prompts).toEqual([]);
		await observe(
			db,
			model,
			"Check the lanes and fix failures",
			"2026-10-06T10:16:00Z",
		);
		await observeAgentSessionRequests(db, model, {
			...SCOPE,
			sessionKey: "another-session",
			message: "Check the lanes",
			sourceAt: "2026-10-06T10:15:00Z",
			now: T0,
			repository: null,
		});
		expect(prompts).toHaveLength(2);
	});

	it("stores events once and processes them in session order", async () => {
		const db = fixture();
		const events = [
			event("turn", "Fixed it in 4f2a9c1e.", "2026-10-06T10:01:00Z"),
			event("prompt", "fix the login page", "2026-10-06T10:00:00Z"),
		];
		expect(
			await acceptAgentSessionEvents(db, { ...owner, events, now: T0 }),
		).toEqual({ accepted: 2, duplicates: 0 });
		expect(
			await acceptAgentSessionEvents(db, { ...owner, events, now: T0 }),
		).toEqual({ accepted: 0, duplicates: 2 });
		const { model, prompts } = scripted(
			JSON.stringify({
				requests: [{ kind: "request", text: "Fix the login page" }],
			}),
			JSON.stringify({
				updates: [{ ref: "r1", status: "done", evidence: "4f2a9c1e" }],
			}),
		);
		expect(await processAgentSessionEvents(db, model, owner)).toBe(2);
		expect(prompts[0]).toContain("NEW MESSAGE");
		expect(prompts[1]).toContain("TURN");
		expect((await rows(db)).map((row) => row.status)).toEqual(["done"]);
		expect(await processAgentSessionEvents(db, model, owner)).toBe(0);
	});

	it("leaves an event pending when the model fails", async () => {
		const db = fixture();
		await acceptAgentSessionEvents(db, {
			...owner,
			events: [event("prompt", "ship it", T0)],
			now: T0,
		});
		expect(
			await processAgentSessionEvents(db, scripted(null).model, owner),
		).toBe(0);
		const ok = scripted(
			JSON.stringify({ requests: [{ kind: "request", text: "Ship it" }] }),
		);
		expect(await processAgentSessionEvents(db, ok.model, owner)).toBe(1);
	});
});

describe("agent asks and semantic support", () => {
	const input = { ...SCOPE, sourceAt: T0, now: T0, repository: "example/app" };
	const reflect = (
		db: ReturnType<typeof fixture>,
		model: LedgerProcessingModel,
		turn: string,
	) =>
		reflectAgentSessionRequests(db, model, { ...input, turn, activity: null });
	it("keeps an ask waiting through agent claims and closes it from a short user reply", async () => {
		const db = fixture();
		await reflect(
			db,
			scripted(
				JSON.stringify({
					updates: [],
					new: [
						{
							kind: "ask",
							text: "Approve the README publication",
							evidence: "README needs your OK",
						},
					],
				}),
			).model,
			"Summary: README needs your OK. Say go.",
		);
		expect((await rows(db))[0]).toMatchObject({
			kind: "ask",
			status: "waiting_on_user",
		});
		await reflect(
			db,
			scripted(
				JSON.stringify({
					updates: [
						{
							ref: "r1",
							status: "done",
							evidence: "I approved the README publication",
						},
					],
				}),
			).model,
			"I approved the README publication.",
		);
		expect((await rows(db))[0]?.status).toBe("waiting_on_user");
		await observe(
			db,
			scripted(
				JSON.stringify({
					requests: [],
					answered: [{ ref: "r1", evidence: "go" }],
				}),
			).model,
			"go",
			"2026-10-06T10:01:00.000Z",
		);
		expect((await rows(db))[0]).toMatchObject({
			status: "done",
			evidence: "go",
		});
	});
	it("preserves previous state when evidence is absent from the source", async () => {
		const db = fixture();
		await observe(
			db,
			scripted(
				JSON.stringify({
					requests: [{ kind: "request", text: "Deploy the login fix" }],
				}),
			).model,
			"Deploy the login fix",
		);
		for (const status of ["done", "dropped_risk"] as const) {
			const { model } = scripted(
				JSON.stringify({
					updates: [
						{
							ref: "r1",
							status,
							evidence: "The login deployment has been verified",
						},
					],
				}),
			);
			model.verify = async () => new Set();
			await reflect(db, model, "The documentation is updated.");
			expect((await rows(db))[0]?.status).toBe("open");
			delete model.verify;
			await reflect(db, model, "The documentation is updated.");
			expect((await rows(db))[0]?.status).toBe("open");
		}
	});
	it("does not close an ask from an unrelated reply or invented quote", async () => {
		const db = fixture();
		await reflect(
			db,
			scripted(
				JSON.stringify({
					updates: [],
					new: [
						{
							kind: "ask",
							text: "Approve publishing the legal page",
							evidence: "legal page needs your OK",
						},
					],
				}),
			).model,
			"The legal page needs your OK.",
		);
		const reply = JSON.stringify({
			requests: [],
			answered: [{ ref: "r1", evidence: "yes" }],
		});
		await observe(db, scripted(reply).model, "Continue fixing tests");
		expect((await rows(db))[0]?.status).toBe("waiting_on_user");
		const { model } = scripted(reply);
		model.verify = async () => new Set();
		await observe(db, model, "yes to tests, leave publishing undecided");
		expect((await rows(db))[0]?.status).toBe("waiting_on_user");
	});
});

it("does not let an overlapping pass overtake a message still being analysed", async () => {
	const db = fixture();
	const owner = { organizationId: SCOPE.organizationId, userId: SCOPE.userId };
	await acceptAgentSessionEvents(db, {
		...owner,
		now: T0,
		events: [
			{
				kind: "prompt",
				harness: SCOPE.harness,
				sessionKey: SCOPE.sessionKey,
				sourceAt: T0,
				text: "Fix the login page",
			},
			{
				kind: "turn",
				harness: SCOPE.harness,
				sessionKey: SCOPE.sessionKey,
				sourceAt: "2026-10-06T10:01:00Z",
				text: "Fixed the login page in 4f2a9c1e.",
			},
		],
	});
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let started!: () => void;
	const ready = new Promise<void>((resolve) => {
		started = resolve;
	});
	const model: LedgerModel = async () => {
		started();
		await gate;
		return JSON.stringify({
			requests: [{ kind: "request", text: "Fix the login page" }],
		});
	};
	const first = processAgentSessionEvents(
		db,
		Object.assign(model, {
			extractObligations: async () => '{"new":[]}',
			reflectLessons: async () => '{"lessons":[]}',
		}),
		owner,
		{ limit: 1 },
	);
	await ready;
	expect(await processAgentSessionEvents(db, scripted(null).model, owner)).toBe(
		0,
	);
	release();
	expect(await first).toBe(1);
	const answer = scripted(
		JSON.stringify({
			updates: [
				{
					ref: "r1",
					status: "done",
					evidence: "Fixed the login page in 4f2a9c1e",
				},
			],
		}),
	).model;
	expect(await processAgentSessionEvents(db, answer, owner)).toBe(1);
	expect((await rows(db))[0]?.status).toBe("done");
});

it("does not close a future ask from a late-uploaded older user message", async () => {
	const db = fixture();
	await reflectAgentSessionRequests(
		db,
		scripted(
			JSON.stringify({
				updates: [],
				new: [
					{
						kind: "ask",
						text: "Approve README publication",
						evidence: "README needs your OK",
					},
				],
			}),
		).model,
		{
			...SCOPE,
			sourceAt: "2026-10-06T10:02:00Z",
			now: T0,
			repository: "example/app",
			turn: "README needs your OK.",
			activity: null,
		},
	);
	await observe(
		db,
		scripted(
			JSON.stringify({
				requests: [],
				answered: [{ ref: "r1", evidence: "go" }],
			}),
		).model,
		"go",
		T0,
	);
	expect((await rows(db))[0]?.status).toBe("waiting_on_user");
});

it("treats delegation back to the agent as an answered ask while keeping execution open", async () => {
	const db = fixture();
	await reflectAgentSessionRequests(
		db,
		scripted(
			JSON.stringify({
				updates: [],
				new: [
					{
						kind: "ask",
						text: "Click the six checkboxes and Submit",
						evidence: "click the six checkboxes and Submit",
					},
				],
			}),
		).model,
		{
			...SCOPE,
			sourceAt: T0,
			now: T0,
			repository: "example/app",
			turn: "Please click the six checkboxes and Submit.",
			activity: null,
		},
	);
	const { model } = scripted(
		JSON.stringify({
			requests: [
				{ kind: "request", text: "Automate the checkbox and Submit clicks" },
			],
			answered: [{ ref: "r1", evidence: "hand that to Codex and the browser" }],
		}),
	);
	let checks: unknown;
	model.verify = async (input) => {
		checks = input;
		return new Set(input.map((c) => c.ref));
	};
	await observe(
		db,
		model,
		"I won't be awake; hand that to Codex and the browser",
		"2026-10-06T10:01:00Z",
	);
	expect(checks).toEqual([
		{
			ref: "r1",
			request: "Click the six checkboxes and Submit",
			status: "done",
			evidence: "hand that to Codex and the browser",
			userReply: true,
		},
	]);
	expect((await rows(db)).map((r) => [r.kind, r.status])).toEqual([
		["ask", "done"],
		["request", "open"],
	]);
});

it("keeps an answer open when the reflector did not propose a supported closure", async () => {
	const db = fixture();
	await observe(
		db,
		scripted(
			JSON.stringify({
				requests: [
					{ kind: "question", text: "What happens to factory feedback?" },
				],
			}),
		).model,
		"What happens to factory feedback?",
	);
	const { model } = scripted(
		JSON.stringify({
			updates: [],
			new: [
				{
					kind: "ask",
					text: "Approve publishing the legal page",
					evidence: "legal page needs your OK",
				},
			],
		}),
	);
	await reflectAgentSessionRequests(db, model, {
		...SCOPE,
		sourceAt: "2026-10-06T10:01:00Z",
		now: T0,
		repository: "example/app",
		turn: "The factory reads feedback and proposes rules. The legal page needs your OK.",
		activity: null,
	});
	expect((await rows(db)).map((r) => [r.kind, r.status])).toEqual([
		["question", "open"],
		["ask", "waiting_on_user"],
	]);
});

it("never closes an ask from an unproposed agent approval claim", async () => {
	const db = fixture();
	const input = {
		...SCOPE,
		sourceAt: T0,
		now: T0,
		repository: "example/app",
		activity: null,
	};
	await reflectAgentSessionRequests(
		db,
		scripted(
			JSON.stringify({
				updates: [],
				new: [
					{
						kind: "ask",
						text: "Approve publishing the legal page",
						evidence: "legal page needs your OK",
					},
				],
			}),
		).model,
		{ ...input, turn: "Publishing the legal page needs your OK." },
	);
	const { model } = scripted(JSON.stringify({ updates: [] }));
	await reflectAgentSessionRequests(db, model, {
		...input,
		turn: "I approved publishing the legal page",
	});
	expect((await rows(db))[0]?.status).toBe("waiting_on_user");
});

it("uses the Gateway for reflection, intake and filing while keeping the observer small", async () => {
	billing.reserve.mockClear();
	const run = vi.fn().mockResolvedValue({ response: '{"requests":[]}' });
	const fetch = vi.fn().mockResolvedValue(
		Response.json({
			status: "completed",
			output: [
				{
					type: "message",
					content: [{ type: "output_text", text: '{"updates":[]}' }],
				},
			],
		}),
	);
	const model = workersAiLedgerModel(
		{
			AI: { run, fetch } as unknown as Ai,
			AI_GATEWAY_ACCOUNT_ID: "example-account",
			AI_GATEWAY_LLM_ID: "example-gateway",
			AI_GATEWAY_BINDING_PROVIDERS: "azure-openai",
			AZURE_OPENAI_RESOURCE: "example-resource",
		},
		SCOPE.organizationId,
	);
	expect(
		await model("system", "prompt", "agent-session-request-observer"),
	).toBe('{"requests":[]}');
	expect(run.mock.calls[0]?.[0]).toBe(
		"@cf/meta/llama-3.3-70b-instruct-fp8-fast",
	);
	expect(
		await model("system", "full turn", "agent-session-request-reflector"),
	).toBe('{"updates":[]}');
	expect(run).toHaveBeenCalledTimes(1);
	const [url, init] = fetch.mock.calls[0]!;
	expect(String(url)).toContain(
		"/azure-openai/example-resource/openai/v1/responses",
	);
	expect(JSON.parse(init.body)).toMatchObject({
		model: "gpt-6.1-sol",
		input: "full turn",
	});
	fetch.mockResolvedValueOnce(
		Response.json({
			status: "completed",
			output: [
				{
					type: "message",
					content: [{ type: "output_text", text: '{"new":[]}' }],
				},
			],
		}),
	);
	expect(
		await model.extractObligations!([], "Lead words", "User request"),
	).toBe('{"new":[]}');
	expect(run).toHaveBeenCalledTimes(1);
	const longSources = [
		{
			id: "long-turn",
			body: "Completed work. ".repeat(14_000),
			activity: "Failed upload",
		},
	];
	fetch.mockResolvedValueOnce(
		Response.json({
			status: "completed",
			output: [
				{
					type: "message",
					content: [{ type: "output_text", text: '{"lessons":[]}' }],
				},
			],
		}),
	);
	expect(await model.reflectLessons!(longSources)).toBe('{"lessons":[]}');
	expect(run).toHaveBeenCalledTimes(1);
	expect(JSON.parse(fetch.mock.calls.at(-1)![1].body).input).toBe(
		JSON.stringify(longSources),
	);
	fetch.mockResolvedValueOnce(
		Response.json({
			status: "completed",
			output: [
				{
					type: "message",
					content: [
						{ type: "output_text", text: '{"projectId":"project-docs"}' },
					],
				},
			],
		}),
	);
	expect(
		await model("system", "portfolio", "agent-session-project-routing"),
	).toBe('{"projectId":"project-docs"}');
	expect(run).toHaveBeenCalledTimes(1);
	expect(JSON.parse(fetch.mock.calls.at(-1)![1].body).input).toBe("portfolio");
	fetch.mockResolvedValueOnce(new Response("", { status: 503 }));
	expect(
		await model("system", "prompt", "agent-session-request-reflector"),
	).toBeNull();
	fetch.mockResolvedValueOnce(
		new Response("private upstream detail", { status: 429 }),
	);
	await expect(
		model("system", "portfolio", "agent-session-project-routing"),
	).rejects.toThrow("Request filing model HTTP 429");
	fetch.mockRejectedValueOnce(
		new DOMException("private upstream detail", "TimeoutError"),
	);
	await expect(
		model("system", "portfolio", "agent-session-project-routing"),
	).rejects.toThrow("Request filing model exceeded its 24-second deadline");
	expect(run).toHaveBeenCalledTimes(1);
	expect(billing.reserve).toHaveBeenCalledTimes(fetch.mock.calls.length);
	for (const [env, admission] of billing.reserve.mock.calls) {
		expect(env.AI_GATEWAY_ACCOUNT_ID).toBe("example-account");
		expect(admission).toMatchObject({
			source: "system",
			context: { organizationId: SCOPE.organizationId },
			execution: {
				provider: "azure-openai",
				gatewayAccountId: "example-account",
				gatewayId: "example-gateway",
				transportKind: "gateway-binding",
				apiKind: "azure-responses",
				providerResource: "example-resource",
			},
		});
		expect(admission.execution.deployment).toBe(
			admission.execution.requestModel,
		);
	}
	for (const [, request] of fetch.mock.calls) {
		const metadata = JSON.parse(request.headers["cf-aig-metadata"]);
		expect(metadata.orgId).toBe(SCOPE.organizationId);
		expect([
			"agent-session-request-reflector",
			"agent-session-request-intake",
			"agent-session-project-routing",
			"agent-session-lesson-reflector",
		]).toContain(metadata.source);
		expect(
			decodeAiGatewayAttribution(metadata.attribution)?.executionId,
		).toMatch(/^execution-\d+$/);
	}
});

it("ages only after five distinct silent turns, resets on mention, and protects running lanes", async () => {
	const db = fixture();
	await observe(
		db,
		scripted(
			JSON.stringify({
				requests: [{ kind: "request", text: "Verify the deployed login fix" }],
			}),
		).model,
		"Verify the deployed login fix",
	);
	let tick = 0;
	const reflect = async (
		body: unknown,
		turn = "An unrelated status update.",
	) => {
		const sourceAt = new Date(Date.parse(T0) + ++tick * 60000).toISOString();
		return reflectAgentSessionRequests(
			db,
			scripted(JSON.stringify(body)).model,
			{
				...SCOPE,
				turn,
				activity: null,
				repository: "example/app",
				sourceAt,
				now: sourceAt,
			},
		);
	};
	for (let i = 0; i < LEDGER_SILENCE_TURNS - 1; i++)
		await reflect({ updates: [] });
	expect((await rows(db))[0]?.status).toBe("open");
	await reflect(
		{
			updates: [],
			mentioned: [
				{
					ref: "r1",
					evidence: "The deployed login fix still needs verification",
				},
			],
		},
		"The deployed login fix still needs verification.",
	);
	expect((await rows(db))[0]?.turnsUnaddressed).toBe(0);
	for (let i = 0; i < LEDGER_SILENCE_TURNS - 1; i++)
		await reflect({ updates: [] });
	expect((await rows(db))[0]?.status).toBe("open");
	await reflect({ updates: [] });
	expect((await rows(db))[0]?.status).toBe("dropped_risk");
	await reflect(
		{
			updates: [
				{
					ref: "r1",
					status: "in_progress",
					evidence: "The login deployment is running",
				},
			],
			lanes: [
				{
					ref: "r1",
					running: true,
					evidence: "The login deployment is running",
				},
			],
		},
		"The login deployment is running.",
	);
	for (let i = 0; i < LEDGER_SILENCE_TURNS + 2; i++)
		await reflect({ updates: [] });
	expect((await rows(db)).find((r) => r.kind === "request")?.status).toBe(
		"in_progress",
	);
	const lastAt = new Date(Date.parse(T0) + tick * 60000).toISOString();
	const before = (await rows(db)).find(
		(r) => r.kind === "request",
	)!.turnsUnaddressed;
	await reflectAgentSessionRequests(db, scripted('{"updates":[]}').model, {
		...SCOPE,
		turn: "An unrelated status update.",
		activity: null,
		repository: "example/app",
		sourceAt: lastAt,
		now: lastAt,
	});
	expect(
		(await rows(db)).find((r) => r.kind === "request")?.turnsUnaddressed,
	).toBe(before);
});

it("retains the canonical row and merge provenance when a completed request is restated", async () => {
	const db = fixture();
	await observe(
		db,
		scripted(
			'{"requests":[{"kind":"request","text":"Publish the README update"}]}',
		).model,
		"Publish the README update",
	);
	const reflect = (body: unknown, turn: string, at: string) =>
		reflectAgentSessionRequests(db, scripted(JSON.stringify(body)).model, {
			...SCOPE,
			turn,
			activity: null,
			repository: "example/app",
			sourceAt: at,
			now: at,
		});
	await reflect(
		{
			updates: [
				{
					ref: "r1",
					status: "done",
					evidence: "Published README and read it back",
				},
			],
		},
		"Published README and read it back.",
		"2026-10-06T10:01:00Z",
	);
	await observe(
		db,
		scripted(
			'{"requests":[{"kind":"request","text":"Ship the updated README"}]}',
		).model,
		"Ship the updated README",
		"2026-10-06T10:02:00Z",
	);
	await reflect(
		{
			updates: [],
			merges: [{ ref: "r1", into: "r2", evidence: "Ship the updated README" }],
		},
		"The README was already published.",
		"2026-10-06T10:03:00Z",
	);
	const all = await rows(db);
	expect(all.map((r) => r.status)).toEqual(["done", "cancelled"]);
	expect(all[1]?.evidence).toContain(all[0]!.id);
});

it("uses the reply reflector to recover an answered ask missed by the small observer", async () => {
	const db = fixture();
	await reflectAgentSessionRequests(
		db,
		scripted(
			'{"updates":[],"new":[{"kind":"ask","text":"Click the checkbox and Submit","evidence":"click the checkbox and Submit"}]}',
		).model,
		{
			...SCOPE,
			turn: "Please click the checkbox and Submit.",
			activity: null,
			repository: "example/app",
			sourceAt: T0,
			now: T0,
		},
	);
	const { model } = scripted('{"requests":[],"answered":[]}');
	model.reflectReplies = async () =>
		'{"requests":[],"answered":[{"ref":"r1","evidence":"you do it"}],"cancelled":[]}';
	model.verify = async () => {
		throw Error("Small verifier must not override the reply reflector");
	};
	await observe(db, model, "you do it", "2026-10-06T10:01:00Z");
	expect((await rows(db))[0]).toMatchObject({
		status: "done",
		evidence: "you do it",
	});
});

it("retires operational asks from saved outcome evidence while preserving reserved approvals", async () => {
	const db = fixture();
	const reflect = (body: unknown, turn: string, at: string) =>
		reflectAgentSessionRequests(db, scripted(JSON.stringify(body)).model, {
			...SCOPE,
			turn,
			activity: null,
			repository: "example/app",
			sourceAt: at,
			now: at,
		});
	await observe(
		db,
		scripted(
			'{"requests":[{"kind":"request","text":"Fix editor synchronization"}]}',
		).model,
		"Fix editor synchronization",
	);
	await reflect(
		{
			updates: [
				{
					ref: "r1",
					status: "done",
					evidence: "Editor synchronization verified on the live page",
				},
			],
			new: [
				{
					kind: "ask",
					text: "Reload the deck editor tab",
					evidence: "Reload the deck editor tab",
				},
				{
					kind: "ask",
					text: "Approve the public README publication",
					evidence: "Approve the public README publication",
				},
			],
		},
		"Editor synchronization verified on the live page. Reload the deck editor tab. Approve the public README publication.",
		"2026-10-06T10:01:00Z",
	);
	await reflect(
		{
			updates: [
				{
					ref: "r1",
					status: "done",
					operational: true,
					evidence: "Editor synchronization verified on the live page",
				},
				{
					ref: "r2",
					status: "done",
					operational: true,
					evidence: "Editor synchronization verified on the live page",
				},
			],
		},
		"Continuing with another task.",
		"2026-10-06T10:02:00Z",
	);
	expect((await rows(db)).map((r) => [r.text, r.status])).toEqual([
		["Fix editor synchronization", "done"],
		["Reload the deck editor tab", "done"],
		["Approve the public README publication", "waiting_on_user"],
	]);
});

it("a running lane protects its own request while an unrelated silent request becomes at risk", async () => {
	const db = fixture();
	await observe(
		db,
		scripted(
			'{"requests":[{"kind":"request","text":"Verify the login deployment"},{"kind":"request","text":"Write the unrelated release summary"}]}',
		).model,
		"Verify the login deployment; write the unrelated release summary",
	);
	for (let tick = 1; tick <= LEDGER_SILENCE_TURNS; tick++) {
		const at = new Date(Date.parse(T0) + tick * 60000).toISOString();
		await reflectAgentSessionRequests(
			db,
			scripted(
				JSON.stringify({
					updates: [],
					lanes:
						tick === 1
							? [
									{
										ref: "r1",
										running: true,
										evidence: "The login deployment is running",
									},
								]
							: [],
				}),
			).model,
			{
				...SCOPE,
				sourceAt: at,
				now: at,
				repository: "example/app",
				turn:
					tick === 1
						? "The login deployment is running."
						: "An unrelated update.",
				activity: null,
			},
		);
	}
	const all = await rows(db);
	expect(all[0]).toMatchObject({ status: "open", laneRunning: true });
	expect(all[1]).toMatchObject({
		status: "dropped_risk",
		laneRunning: false,
		turnsUnaddressed: LEDGER_SILENCE_TURNS,
	});
});

it("an approval closes the ask while retaining the exact unfinished execution criteria once", async () => {
	const db = fixture();
	const text = "Make doc creation <=5 seconds and questions <=3 seconds";
	const proposal = `Say go to ${text}.`;
	await acceptAgentSessionEvents(db, {
		organizationId: SCOPE.organizationId,
		userId: SCOPE.userId,
		events: [{ ...SCOPE, kind: "turn", text: proposal, sourceAt: T0 }],
		now: T0,
	});
	await reflectAgentSessionRequests(
		db,
		scripted(
			JSON.stringify({
				updates: [],
				new: [{ kind: "ask", text, evidence: proposal }],
			}),
		).model,
		{
			...SCOPE,
			sourceAt: T0,
			now: T0,
			turn: proposal,
			activity: null,
			repository: "example/app",
		},
	);
	const { model } = scripted(
		JSON.stringify({ requests: [{ kind: "request", text }] }),
	);
	model.reflectReplies = async (_rows, _message, previous) => {
		expect(previous).toBe(proposal);
		return JSON.stringify({
			requests: [{ kind: "request", text }],
			answered: [{ ref: "r1", evidence: "go" }],
			cancelled: [],
		});
	};
	await observe(db, model, "go", "2026-10-06T10:01:00Z");
	expect((await rows(db)).map((r) => [r.kind, r.text, r.status])).toEqual([
		["ask", text, "done"],
		["request", text, "open"],
	]);
});

it("can adopt a preceding proposal even when there are no open rows", async () => {
	const db = fixture();
	await acceptAgentSessionEvents(db, {
		organizationId: SCOPE.organizationId,
		userId: SCOPE.userId,
		events: [
			{
				...SCOPE,
				kind: "turn",
				text: "Shall I write the release summary?",
				sourceAt: T0,
			},
		],
		now: T0,
	});
	const { model } = scripted('{"requests":[]}');
	model.reflectReplies = async (_rows, _message, previous) => {
		expect(previous).toBe("Shall I write the release summary?");
		return '{"requests":[{"kind":"request","text":"Write the release summary"}],"answered":[],"cancelled":[]}';
	};
	await observe(db, model, "yes, do that", "2026-10-06T10:01:00Z");
	expect((await rows(db))[0]).toMatchObject({
		kind: "request",
		text: "Write the release summary",
		status: "open",
	});
});

it("does not count a repeated saved progress citation as a new mention", async () => {
	const db = fixture();
	await observe(
		db,
		scripted(
			'{"requests":[{"kind":"request","text":"Verify the deployed login fix"}]}',
		).model,
		"Verify the deployed login fix",
	);
	const evidence = "The code is fixed but the live check is still pending";
	const reply = JSON.stringify({
		updates: [{ ref: "r1", status: "in_progress", evidence }],
	});
	for (let i = 0; i <= LEDGER_SILENCE_TURNS; i++) {
		const at = new Date(Date.parse(T0) + (i + 1) * 60000).toISOString();
		await reflectAgentSessionRequests(db, scripted(reply).model, {
			...SCOPE,
			turn: i === 0 ? evidence : "Unrelated work was checked.",
			activity: null,
			repository: "example/app",
			sourceAt: at,
			now: at,
		});
	}
	expect((await rows(db))[0]).toMatchObject({
		status: "dropped_risk",
		turnsUnaddressed: LEDGER_SILENCE_TURNS,
	});
});

it("requires an explicit retry to restart a failed duplicate event", async () => {
	const db = fixture();
	const input = {
		organizationId: SCOPE.organizationId,
		userId: SCOPE.userId,
		now: T0,
		events: [
			{
				...SCOPE,
				kind: "prompt" as const,
				text: "Check the example import",
				sourceAt: T0,
			},
		],
	};
	await acceptAgentSessionEvents(db, input);
	for (let i = 0; i < 3; i++)
		await processAgentSessionEvents(db, scripted(null).model, SCOPE, {
			limit: 1,
			now: () => T0,
		});
	expect((await db.select().from(agentSessionEvents))[0]).toMatchObject({
		status: "failed",
		attempts: 3,
	});
	expect(await acceptAgentSessionEvents(db, input)).toEqual({
		accepted: 0,
		duplicates: 1,
	});
	expect((await db.select().from(agentSessionEvents))[0]?.status).toBe(
		"failed",
	);
	expect(
		await acceptAgentSessionEvents(db, { ...input, retryFailed: true }),
	).toEqual({ accepted: 0, duplicates: 1, retried: 1 });
	await processAgentSessionEvents(
		db,
		scripted(
			'{"requests":[{"kind":"request","text":"Check the example import"}]}',
		).model,
		SCOPE,
		{ limit: 1, now: () => T0 },
	);
	expect((await db.select().from(agentSessionEvents))[0]).toMatchObject({
		status: "processed",
		attempts: 1,
		body: input.events[0]!.text,
	});
	expect(await rows(db)).toHaveLength(1);
});

describe("failed events without a client flag", () => {
	const reply = (text: string) =>
		JSON.stringify({ requests: [{ kind: "request", text }] });
	const prompt = (text: string, sourceAt: string) => ({
		organizationId: SCOPE.organizationId,
		userId: SCOPE.userId,
		now: sourceAt,
		events: [{ ...SCOPE, kind: "prompt" as const, text, sourceAt }],
	});
	const failed = async () => {
		const db = fixture();
		await acceptAgentSessionEvents(db, prompt("Check the example import", T0));
		for (let i = 0; i < 3; i++)
			await processAgentSessionEvents(db, scripted(null).model, SCOPE, {
				now: () => T0,
			});
		expect(await countUnprocessedAgentSessionEvents(db, SCOPE)).toBe(1);
		return db;
	};

	it("logs a payload-free reason for each failed attempt", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const db = fixture();
			await acceptAgentSessionEvents(
				db,
				prompt("Check the example import", T0),
			);
			const id = (await db.select().from(agentSessionEvents))[0]!.id;
			const pass = (model: LedgerProcessingModel) =>
				processAgentSessionEvents(db, model, SCOPE, { now: () => T0 });
			await pass(scripted(null).model);
			const throwing = scripted(null).model;
			await pass(
				Object.assign(async () => {
					throw new Error("D1_ERROR: near Check the example import");
				}, throwing),
			);
			expect(warn.mock.calls.map(([line]) => line)).toEqual([
				{
					event: "agent_session_events.attempt_failed",
					eventId: id,
					kind: "prompt",
					harness: SCOPE.harness,
					bodyBytes: 24,
					reason: "model_unavailable",
				},
				expect.objectContaining({ eventId: id, reason: "Error:D1_ERROR" }),
			]);
		} finally {
			warn.mockRestore();
		}
	});

	it("processes a failed event an hour later once the model recovers", async () => {
		const db = await failed();
		const pass = (now: string) =>
			processAgentSessionEvents(
				db,
				scripted(reply("Check the example import")).model,
				SCOPE,
				{ now: () => now },
			);
		expect(await pass("2026-10-06T10:59:00.000Z")).toBe(0);
		expect(await pass("2026-10-06T11:00:00.000Z")).toBe(1);
		expect(await rows(db)).toHaveLength(1);
		expect(await countUnprocessedAgentSessionEvents(db, SCOPE)).toBe(0);
	});

	it("processes a failed event before the session's next upload", async () => {
		const db = await failed();
		const later = "2026-10-06T10:01:00.000Z";
		expect(
			await acceptAgentSessionEvents(db, prompt("Then deploy it", later)),
		).toEqual({ accepted: 1, duplicates: 0 });
		const { model, prompts } = scripted(
			reply("Check the example import"),
			reply("Deploy the example import"),
		);
		expect(
			await processAgentSessionEvents(db, model, SCOPE, { now: () => later }),
		).toBe(2);
		expect(prompts[0]).toContain("Check the example import");
		expect((await rows(db)).map((row) => row.text)).toEqual([
			"Check the example import",
			"Deploy the example import",
		]);
	});
});

it.each(["request", "idea", "issue"])(
	"keeps original %s scope separate from a later implementation request",
	async (kind) => {
		const db = fixture();
		const original = "Review authentication and report findings.";
		await acceptAgentSessionEvents(db, {
			organizationId: SCOPE.organizationId,
			userId: SCOPE.userId,
			now: T0,
			events: [
				{ ...SCOPE, kind: "prompt", sourceAt: T0, text: original },
				{
					...SCOPE,
					kind: "prompt",
					sourceAt: "2026-10-06T10:01:00.000Z",
					text: "Implement and deploy the findings.",
				},
			],
		});
		await observe(
			db,
			scripted(
				JSON.stringify({
					requests: [
						{ kind, text: "Review authentication" },
						{ kind, text: "Report findings" },
					],
				}),
			).model,
			original,
		);
		const { model, prompts } = scripted(
			'{"updates":[{"ref":"r1","status":"done","evidence":"Review findings delivered in the report."}]}',
		);
		await reflectAgentSessionRequests(db, model, {
			...SCOPE,
			sourceAt: "2026-10-06T10:02:00.000Z",
			now: T0,
			repository: "example/app",
			turn: "Review findings delivered in the report. Implementation is still running.",
			activity: null,
		});
		expect(prompts[0]).toContain(
			`ORIGINAL REQUEST SCOPES:\n<<<\nr1, r2:\n${original}`,
		);
		expect(prompts[0]).toContain(
			"USER MESSAGE:\n<<<\nImplement and deploy the findings.",
		);
		expect((await rows(db))[0]?.status).toBe("done");
	},
);

it("keeps quoted mention evidence through silence so a later turn can recover closure", async () => {
	const db = fixture();
	await observe(
		db,
		scripted(
			'{"requests":[{"kind":"request","text":"Rename the widget to App"}]}',
		).model,
		"Rename the widget to App",
	);
	const evidence = "The widget is now called App (4f2a9c1).";
	let tick = 0;
	const reflect = (model: LedgerProcessingModel, turn: string) => {
		const at = new Date(Date.parse(T0) + ++tick * 60000).toISOString();
		return reflectAgentSessionRequests(db, model, {
			...SCOPE,
			turn,
			activity: null,
			sourceAt: at,
			now: at,
			repository: "example/app",
		});
	};
	await reflect(
		scripted(JSON.stringify({ updates: [], mentioned: { r1: evidence } }))
			.model,
		evidence,
	);
	expect((await rows(db))[0]).toMatchObject({ status: "open", evidence });
	for (let i = 0; i < LEDGER_SILENCE_TURNS; i++)
		await reflect(
			scripted('{"updates":[]}').model,
			"An unrelated check passed.",
		);
	expect((await rows(db))[0]).toMatchObject({
		status: "dropped_risk",
		evidence,
	});
	const { model, prompts } = scripted(
		JSON.stringify({ updates: [{ ref: "r1", status: "done", evidence }] }),
	);
	await reflect(model, "Another unrelated check passed.");
	expect(prompts[0]).toContain(evidence);
	expect((await rows(db))[0]).toMatchObject({ status: "done", evidence });
});

it("does not label an agent promise with an unrelated human request's scope", async () => {
	const db = fixture();
	await acceptAgentSessionEvents(db, {
		organizationId: SCOPE.organizationId,
		userId: SCOPE.userId,
		now: T0,
		events: [
			{ ...SCOPE, kind: "prompt", sourceAt: T0, text: "Review the docs." },
		],
	});
	await observe(
		db,
		scripted('{"requests":[{"kind":"request","text":"Review the docs"}]}')
			.model,
		"Review the docs.",
	);
	await reflectAgentSessionRequests(
		db,
		scripted(
			'{"updates":[],"new":[{"kind":"promise","text":"Deliver a release report","evidence":"I will deliver a release report."}]}',
		).model,
		{
			...SCOPE,
			sourceAt: "2026-10-06T10:01:00Z",
			now: T0,
			repository: "example/app",
			turn: "I will deliver a release report.",
			activity: null,
		},
	);
	const { model, prompts } = scripted('{"updates":[]}');
	await reflectAgentSessionRequests(db, model, {
		...SCOPE,
		sourceAt: "2026-10-06T10:02:00Z",
		now: T0,
		repository: "example/app",
		turn: "Another check passed.",
		activity: null,
	});
	const scopes = prompts[0]!
		.split("ORIGINAL REQUEST SCOPES:\n<<<\n")[1]!
		.split("\n>>>\n\nUSER MESSAGE:")[0];
	expect(scopes).toBe("r1:\nReview the docs.");
	expect(prompts[0]).toContain("Deliver a release report");
});

it("closes a question from the assistant response following that same prompt", async () => {
	const db = fixture();
	const prompt = "Is the Example CLI connected?";
	await acceptAgentSessionEvents(db, {
		...SCOPE,
		events: [{ ...SCOPE, kind: "prompt", text: prompt, sourceAt: T0 }],
		now: T0,
	});
	await observe(
		db,
		scripted(JSON.stringify({ requests: [{ kind: "question", text: prompt }] }))
			.model,
		prompt,
	);
	const answer = "The Example CLI is connected; the plugin is unavailable.";
	const { model, prompts } = scripted(
		JSON.stringify({
			updates: [{ ref: "r1", status: "done", evidence: answer }],
		}),
	);
	await reflectAgentSessionRequests(db, model, {
		...SCOPE,
		turn: answer,
		activity: null,
		repository: null,
		sourceAt: "2026-10-06T10:01:00Z",
		now: T0,
	});
	expect(prompts[0]).toContain(prompt);
	expect(prompts[0]).toContain(answer);
	expect((await rows(db))[0]?.status).toBe("done");
});

it("reads a later delegated lane result without admitting its old promises", async () => {
	const db = fixture();
	await observe(
		db,
		scripted(
			JSON.stringify({
				requests: [{ kind: "request", text: "Create Bea's private workspace" }],
			}),
		).model,
		"Create Bea's private workspace",
	);
	const evidence =
		"Bea's private workspace is created and read back; her separate consent is pending.";
	await acceptAgentSessionEvents(db, {
		...SCOPE,
		events: [
			{
				...SCOPE,
				kind: "turn",
				text: "I will create the workspace.",
				activity: evidence,
				sourceAt: "2026-10-06T10:01:00Z",
			},
		],
		now: T0,
	});
	const { model, prompts } = scripted(
		JSON.stringify({ updates: [{ ref: "r1", status: "done", evidence }] }),
	);
	await reflectAgentSessionRequests(db, model, {
		...SCOPE,
		turn: `<agent-message>${evidence}</agent-message>`,
		activity: null,
		repository: null,
		sourceAt: "2026-10-06T10:02:00Z",
		now: T0,
	});
	expect(prompts[0]).toContain(evidence);
	expect((await rows(db))[0]?.status).toBe("done");
	expect(await rows(db)).toHaveLength(1);
});

it("uses independent intake instead of a status reflector's mistaken new obligation", async () => {
	const db = fixture();
	await observe(
		db,
		scripted('{"requests":[{"kind":"request","text":"Repair the CLI"}]}').model,
		"Repair the CLI",
	);
	const { model } = scripted(
		JSON.stringify({
			updates: [],
			new: [
				{
					kind: "promise",
					text: "Fix the linked-project error",
					evidence: "Codex is fixing the linked-project error.",
				},
			],
		}),
	);
	model.extractObligations = vi.fn(async (known, turn) => {
		expect(known[0]?.text).toBe("Repair the CLI");
		expect(turn).toContain("Codex is fixing");
		return '{"new":[]}';
	});
	await reflectAgentSessionRequests(db, model, {
		...SCOPE,
		turn: "Codex is fixing the linked-project error.",
		activity: null,
		repository: null,
		sourceAt: "2026-10-06T10:01:00Z",
		now: T0,
	});
	expect(await rows(db)).toHaveLength(1);
});

it.each([null, "not JSON", '{"updates":[]}'])(
	"keeps the event retryable when intake is unavailable: %s",
	async (intake) => {
		const db = fixture();
		await observe(
			db,
			scripted(
				'{"requests":[{"kind":"question","text":"Check the CLI connection"}]}',
			).model,
			"Check the CLI connection",
		);
		const evidence = "The CLI connection is verified.";
		const { model } = scripted(
			JSON.stringify({ updates: [{ ref: "r1", status: "done", evidence }] }),
		);
		model.extractObligations = async () => intake;
		const result = await reflectAgentSessionRequests(db, model, {
			...SCOPE,
			turn: evidence,
			activity: null,
			repository: null,
			sourceAt: "2026-10-06T10:01:00Z",
			now: T0,
		});
		expect(result.status).toBe("unavailable");
		expect((await rows(db))[0]?.status).toBe("open");
	},
);

it.each([
	["Decide whether to trim the seven Work tabs", "cancelled"],
	["Decide whether to remove the duplicate attention panel", "cancelled"],
	["Approve publishing the new navigation layout", "waiting_on_user"],
	["Choose whether agents may accept rules in the panel", "waiting_on_user"],
	["Authorize deleting files through the sidebar", "waiting_on_user"],
])(
	"withdraws only obsolete routine UI dependencies: %s",
	async (text, expected) => {
		const db = fixture();
		const quote = `Please decide: ${text}.`;
		await reflectAgentSessionRequests(
			db,
			scripted(
				JSON.stringify({
					updates: [],
					new: [{ kind: "ask", text, evidence: quote }],
				}),
			).model,
			{
				...SCOPE,
				turn: quote,
				activity: null,
				repository: null,
				sourceAt: T0,
				now: T0,
			},
		);
		const evidence =
			"The Work page now has three tabs; the duplicate panel is removed and verified live.";
		await reflectAgentSessionRequests(
			db,
			scripted(
				JSON.stringify({
					updates: [
						{ ref: "r1", status: "cancelled", operational: true, evidence },
					],
				}),
			).model,
			{
				...SCOPE,
				turn: evidence,
				activity: null,
				repository: null,
				sourceAt: "2026-10-06T10:01:00Z",
				now: T0,
			},
		);
		expect((await rows(db))[0]?.status).toBe(expected);
	},
);

it("rebuilds derived rows after a failed event and later processed work", async () => {
	const db = fixture();
	const input = {
		...SCOPE,
		now: T0,
		events: [
			{
				...SCOPE,
				kind: "prompt" as const,
				sourceAt: T0,
				text: "Check the example import",
			},
			{
				...SCOPE,
				kind: "turn" as const,
				sourceAt: "2026-10-06T10:01:00.000Z",
				text: "Import checked",
			},
		],
	};
	await acceptAgentSessionEvents(db, input);
	await observe(
		db,
		scripted(
			'{"requests":[{"kind":"request","text":"Check the example import"}]}',
		).model,
		input.events[0]!.text,
	);
	const events = await db.select().from(agentSessionEvents);
	await db.update(agentSessionEvents).set({ status: "failed", attempts: 3 });
	await db
		.update(agentSessionEvents)
		.set({ status: "processed", attempts: 1 })
		.where(eq(agentSessionEvents.sourceAt, input.events[1]!.sourceAt));
	const failed = {
		...input,
		rebuildFailedSession: {
			harness: SCOPE.harness,
			sessionKey: SCOPE.sessionKey,
			expectedEvents: 2,
			expectedRequests: 2,
		},
	};
	expect(await acceptAgentSessionEvents(db, failed)).toEqual({
		accepted: 0,
		duplicates: 2,
		rebuilt: 0,
	});
	expect(await rows(db)).toHaveLength(1);
	expect(
		await acceptAgentSessionEvents(db, {
			...failed,
			rebuildFailedSession: {
				...failed.rebuildFailedSession,
				expectedRequests: 1,
			},
		}),
	).toEqual({ accepted: 0, duplicates: 2, rebuilt: 2 });
	expect(await rows(db)).toEqual([]);
	expect(
		(await db.select().from(agentSessionEvents)).map((e) => e.id).sort(),
	).toEqual(events.map((e) => e.id).sort());
	expect(
		(await db.select().from(agentSessionEvents)).every(
			(e) => e.status === "pending" && e.attempts === 0,
		),
	).toBe(true);
	await processAgentSessionEvents(
		db,
		scripted(
			'{"requests":[{"kind":"request","text":"Check the example import"}]}',
			'{"updates":[{"ref":"r1","status":"done","evidence":"Import checked"}]}',
		).model,
		SCOPE,
		{ limit: 2, now: () => T0 },
	);
	expect((await rows(db))[0]?.status).toBe("done");
});

it("settles only this session's requests with completed Work explicitly linked in saved evidence", async () => {
	const db = fixture();
	const completed = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
	const pending = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
	const foreign = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
	await db.insert(workItems).values([
		{
			id: completed,
			orgId: SCOPE.organizationId,
			title: "Fictional delivered result",
			disposition: "completed",
			projectId: "project-orchid",
			admissionSpecRevision: "test",
			createdAt: T0,
		},
		{
			id: pending,
			orgId: SCOPE.organizationId,
			title: "Fictional unfinished result",
			disposition: "accepted",
			projectId: "project-orchid",
			admissionSpecRevision: "test",
			createdAt: T0,
		},
		{
			id: foreign,
			orgId: "org-cedar",
			title: "Another organization",
			disposition: "completed",
			projectId: "project-orchid",
			admissionSpecRevision: "test",
			createdAt: T0,
		},
	]);
	const cases = [
		{ id: "verified", evidence: `Work=${completed}` },
		{ id: "pending", evidence: `Work=${pending}` },
		{ id: "foreign", evidence: `Work=${foreign}` },
		{ id: "missing-evidence", evidence: null },
		{ id: "ask", evidence: `Work=${completed}`, kind: "ask" as const },
		{
			id: "other-session",
			evidence: `Work=${completed}`,
			sessionKey: "other-session",
		},
		{
			id: "other-project",
			evidence: `Work=${completed}`,
			projectId: "project-cedar",
		},
		{ id: "partial", evidence: `Work=${completed} Work=${pending}` },
	];
	for (const c of cases)
		await db.insert(agentSessionRequests).values({
			...SCOPE,
			projectId: "project-orchid",
			kind: "request" as const,
			text: c.id,
			status: "open" as const,
			sourceAt: T0,
			sourceKey: c.id,
			statusChangedAt: T0,
			createdAt: T0,
			updatedAt: T0,
			...c,
		});
	const before = await rows(db);
	const result = await settleRequestsWithCompletedWork(
		db,
		{ ...SCOPE, now: T0 },
		before,
	);
	expect([...result]).toEqual(["verified"]);
	const after = await rows(db);
	expect(after.find((row) => row.id === "verified")).toMatchObject({
		status: "done",
		evidence: expect.stringContaining(completed),
	});
	expect(after.filter((row) => row.status === "open")).toHaveLength(7);
});

it("deduplicates OpenCode ledger events without merging another harness", async () => {
	const db = fixture();
	const event = {
		kind: "prompt" as const,
		harness: "opencode" as const,
		sessionKey: "ses_ea08bec38ffeGv2rruD2pzxAuC",
		sourceAt: T0,
		text: "Check the example",
	};
	const input = {
		organizationId: SCOPE.organizationId,
		userId: SCOPE.userId,
		now: T0,
		events: [event],
	};
	expect(await acceptAgentSessionEvents(db, input)).toEqual({
		accepted: 1,
		duplicates: 0,
	});
	expect(await acceptAgentSessionEvents(db, input)).toEqual({
		accepted: 0,
		duplicates: 1,
	});
	expect(
		await acceptAgentSessionEvents(db, {
			...input,
			events: [{ ...event, harness: "codex" }],
		}),
	).toEqual({ accepted: 1, duplicates: 0 });
	expect(
		(await db.select().from(agentSessionEvents))
			.map((row) => row.harness)
			.sort(),
	).toEqual(["codex", "opencode"]);
});

describe("deterministic ledger inference skips", () => {
	const input = {
		...SCOPE,
		turn: "I will deliver the final cost report.",
		activity: null,
		repository: "example/app",
		sourceAt: "2026-10-06T10:02:00.000Z",
		now: T0,
	};

	it.each([false, true])(
		"skips status work with no active rows while retaining intake (done rows %s)",
		async (doneRows) => {
			const db = fixture();
			if (doneRows) {
				await observe(
					db,
					scripted('{"requests":[{"kind":"request","text":"Repair the CLI"}]}')
						.model,
					"Repair the CLI",
				);
				await db
					.update(agentSessionRequests)
					.set({ status: "done" })
					.where(eq(agentSessionRequests.organizationId, SCOPE.organizationId));
			}
			const status = vi.fn(async () => {
				throw new Error("status inference has no work");
			});
			const model: LedgerProcessingModel = Object.assign(status, {
				extractObligations: async () => '{"new":[]}',
				reflectLessons: async () => '{"lessons":[]}',
			});
			model.extractObligations = vi.fn(async () =>
				JSON.stringify({
					new: [
						{
							kind: "promise",
							text: "Deliver the final cost report",
							evidence: input.turn,
						},
					],
				}),
			);
			model.reflectLessons = vi.fn(async () => {
				throw new Error("no recovery evidence");
			});
			const result = await reflectAgentSessionRequests(db, model, input);
			expect(result.status).toBe("reflected");
			expect(status).not.toHaveBeenCalled();
			expect(model.reflectLessons).not.toHaveBeenCalled();
			expect(model.extractObligations).toHaveBeenCalledTimes(1);
			expect(await rows(db)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						kind: "promise",
						text: "Deliver the final cost report",
					}),
				]),
			);
		},
	);

	it("still reflects active rows", async () => {
		const db = fixture();
		await observe(
			db,
			scripted('{"requests":[{"kind":"request","text":"Repair the CLI"}]}')
				.model,
			"Repair the CLI",
		);
		const status = vi.fn(async () => '{"updates":[]}');
		const model: LedgerProcessingModel = Object.assign(status, {
			extractObligations: async () => '{"new":[]}',
			reflectLessons: async () => '{"lessons":[]}',
		});
		model.extractObligations = vi.fn(async () => '{"new":[]}');
		await reflectAgentSessionRequests(db, model, input);
		expect(status).toHaveBeenCalledTimes(1);
	});

	it("skips after all active rows are settled by their linked completed Work", async () => {
		const db = fixture();
		const workId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		await db.insert(workItems).values({
			id: workId,
			orgId: SCOPE.organizationId,
			title: "Fictional delivered result",
			disposition: "completed",
			projectId: "project-orchid",
			admissionSpecRevision: "test",
			createdAt: T0,
		});
		await db.insert(agentSessionRequests).values({
			...SCOPE,
			id: "linked",
			projectId: "project-orchid",
			kind: "request",
			text: "Deliver the requested result",
			status: "open",
			evidence: `Work=${workId}`,
			sourceAt: T0,
			sourceKey: "linked",
			statusChangedAt: T0,
			createdAt: T0,
			updatedAt: T0,
		});
		const status = vi.fn(async () => {
			throw new Error("already completed");
		});
		const model: LedgerProcessingModel = Object.assign(status, {
			extractObligations: async () => '{"new":[]}',
			reflectLessons: async () => '{"lessons":[]}',
		});
		model.extractObligations = async () => '{"new":[]}';
		await reflectAgentSessionRequests(db, model, input);
		expect(status).not.toHaveBeenCalled();
		expect((await rows(db))[0]?.status).toBe("done");
	});

	it("keeps intake failure retryable even when status reflection is skipped", async () => {
		const db = fixture();
		const status = vi.fn(async () => '{"updates":[]}');
		const model: LedgerProcessingModel = Object.assign(status, {
			extractObligations: async () => '{"new":[]}',
			reflectLessons: async () => '{"lessons":[]}',
		});
		model.extractObligations = async () => null;
		expect((await reflectAgentSessionRequests(db, model, input)).status).toBe(
			"unavailable",
		);
		expect(status).not.toHaveBeenCalled();
	});

	it("records value-free skips even when optional telemetry fails", async () => {
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		try {
			const db = fixture();
			const model: LedgerProcessingModel = Object.assign(
				async () => '{"updates":[]}',
				{
					extractObligations: async () => '{"new":[]}',
					reflectLessons: async () => '{"lessons":[]}',
				},
			);
			model.extractObligations = async () => '{"new":[]}';
			model.reflectLessons = async () => '{"lessons":[]}';
			await reflectAgentSessionRequests(db, model, {
				...input,
				activity: "Failed upload: payload exceeds inline limit",
			});
			expect(info.mock.calls.map(([entry]) => entry)).toEqual([
				{
					event: "agent_session.inference_skipped",
					surface: "agent-session-lesson-reflector",
					reason: "no_recovery_evidence",
				},
				{
					event: "agent_session.inference_skipped",
					surface: "agent-session-request-reflector",
					reason: "no_active_rows",
				},
			]);
			info.mockImplementation(() => {
				throw new Error("optional sink unavailable");
			});
			expect((await reflectAgentSessionRequests(db, model, input)).status).toBe(
				"reflected",
			);
		} finally {
			info.mockRestore();
		}
	});
});

it.each([false, true])(
	"ignores status-pass new rows and lessons; recovery eligible %s",
	async (eligible) => {
		const db = fixture();
		await observe(
			db,
			scripted('{"requests":[{"kind":"request","text":"Repair the upload"}]}')
				.model,
			"Repair the upload",
		);
		const failure = "Failed upload: payload exceeds inline limit";
		const fix = "Native uploader saved successfully";
		const turn = eligible
			? `${fix}. I will deliver a final report.`
			: "The upload remains pending.";
		const lesson = {
			rule: "Inline uploads fail → use the native uploader. Why: the inline limit.",
			failure,
			fix,
		};
		const status = vi.fn(async () =>
			JSON.stringify({
				updates: [],
				new: [
					{
						kind: "promise",
						text: "Deliver a final report",
						evidence: "I will deliver a final report.",
					},
				],
				lessons: [lesson],
			}),
		);
		const intake = vi.fn(async () => '{"new":[]}');
		const lessons = vi.fn(async () => '{"lessons":[]}');
		const learn = vi.fn(async () => {});
		const model: LedgerProcessingModel = Object.assign(status, {
			extractObligations: intake,
			reflectLessons: lessons,
			learn,
		});
		const result = await reflectAgentSessionRequests(db, model, {
			...SCOPE,
			sourceEventId: "current",
			turn,
			activity: failure,
			repository: "example/app",
			sourceAt: "2026-10-06T10:02:00.000Z",
			now: T0,
		});
		expect(result.status).toBe("reflected");
		expect(status).toHaveBeenCalledTimes(1);
		expect(intake).toHaveBeenCalledTimes(1);
		expect(lessons).toHaveBeenCalledTimes(eligible ? 1 : 0);
		expect(learn).toHaveBeenCalledWith(
			[],
			expect.objectContaining({ organizationId: SCOPE.organizationId }),
		);
		expect(await rows(db)).toHaveLength(1);
	},
);

it("retains the qualified intake model and exact certified system prompt", async () => {
	const certificate = JSON.parse(
		readFileSync(
			new URL(
				"../../../../packages/context-core/src/request-ledger-intake-qualified-results.json",
				import.meta.url,
			),
			"utf8",
		),
	).features.intake;
	const run = vi.fn();
	const fetch = vi.fn().mockImplementation(async () =>
		Response.json({
			status: "completed",
			output: [
				{
					type: "message",
					content: [{ type: "output_text", text: '{"new":[]}' }],
				},
			],
		}),
	);
	const model = workersAiLedgerModel(
		{
			AI: { run, fetch } as unknown as Ai,
			AI_GATEWAY_ACCOUNT_ID: "example-account",
			AI_GATEWAY_LLM_ID: "example-gateway",
			AI_GATEWAY_BINDING_PROVIDERS: "azure-openai",
			AZURE_OPENAI_RESOURCE: "example-resource",
		},
		SCOPE.organizationId,
	);
	const deadline = vi.spyOn(AbortSignal, "timeout");
	try {
		await model.extractObligations([], "Lead words", "User request");
		const intake = JSON.parse(fetch.mock.calls[0]![1].body);
		expect(`azure-openai/${intake.model}`).toBe(certificate.modelRef);
		expect(createHash("sha256").update(intake.instructions).digest("hex")).toBe(
			certificate.systemHash,
		);
		expect(intake).toMatchObject({
			max_output_tokens: 6000,
			reasoning: { effort: "low" },
			input: requestIntakeInput("Lead words", [], "User request"),
		});
		expect(deadline).toHaveBeenCalledWith(24_000);
		await model(
			"status system",
			"status prompt",
			"agent-session-request-reflector",
		);
		await model.reflectReplies!([], "Continue", "Earlier status");
		await model.reflectLessons!([
			{
				id: "fictional-event",
				body: "No recovery demonstrated.",
				activity: "",
			},
		]);
		await model(
			"filing system",
			"filing prompt",
			"agent-session-project-routing",
		);
		expect(
			fetch.mock.calls
				.slice(1)
				.map(([, request]) => JSON.parse(request.body).model),
		).toEqual(["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6.1-sol"]);
		expect(run).not.toHaveBeenCalled();
		expect(
			JSON.parse(fetch.mock.calls[0]![1].headers["cf-aig-metadata"]),
		).toMatchObject({
			source: "agent-session-request-intake",
			orgId: SCOPE.organizationId,
		});
	} finally {
		deadline.mockRestore();
	}
});

it("does not fall back or retry when qualified intake inference fails", async () => {
	const run = vi.fn();
	const fetch = vi
		.fn()
		.mockImplementation(
			async () => new Response("provider failure", { status: 503 }),
		);
	const model = workersAiLedgerModel(
		{
			AI: { run, fetch } as unknown as Ai,
			AI_GATEWAY_ACCOUNT_ID: "example-account",
			AI_GATEWAY_LLM_ID: "example-gateway",
			AI_GATEWAY_BINDING_PROVIDERS: "azure-openai",
			AZURE_OPENAI_RESOURCE: "example-resource",
		},
		SCOPE.organizationId,
	);
	expect(
		await model.extractObligations([], "Lead words", "User request"),
	).toBeNull();
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(JSON.parse(fetch.mock.calls[0]![1].body).model).toBe("gpt-6.1-terra");
	expect(run).not.toHaveBeenCalled();
});

it("uses the qualified status prompt in real ledger orchestration and keeps lessons and filing on the lesson model", async () => {
	const certificate = JSON.parse(
		readFileSync(
			new URL(
				"../../../../packages/context-core/src/request-ledger-bookkeeping-qualified-results.json",
				import.meta.url,
			),
			"utf8",
		),
	).features;
	const db = fixture();
	await acceptAgentSessionEvents(db, {
		...SCOPE,
		now: T0,
		events: [
			{
				...SCOPE,
				kind: "prompt",
				text: "Verify live deployment",
				sourceAt: T0,
			},
		],
	});
	await processAgentSessionEvents(
		db,
		scripted(
			'{"requests":[{"kind":"request","text":"Verify live deployment"}]}',
		).model,
		SCOPE,
		{ limit: 1, now: () => T0 },
	);
	const run = vi.fn();
	const fetch = vi.fn().mockImplementation(async (_url, request) => {
		const surface = JSON.parse(request.headers["cf-aig-metadata"]).source;
		const text =
			surface === "agent-session-request-intake"
				? '{"new":[]}'
				: surface === "agent-session-lesson-reflector"
					? '{"lessons":[]}'
					: '{"updates":[]}';
		return Response.json({
			status: "completed",
			output: [{ type: "message", content: [{ type: "output_text", text }] }],
		});
	});
	const model = workersAiLedgerModel(
		{
			AI: { run, fetch } as unknown as Ai,
			AI_GATEWAY_ACCOUNT_ID: "example-account",
			AI_GATEWAY_LLM_ID: "example-gateway",
			AI_GATEWAY_BINDING_PROVIDERS: "azure-openai",
			AZURE_OPENAI_RESOURCE: "example-resource",
		},
		SCOPE.organizationId,
	);
	const enqueueFilings = vi.fn(async () => {});
	model.enqueueFilings = enqueueFilings;
	expect(
		await reflectAgentSessionRequests(db, model, {
			...SCOPE,
			turn: "The deployment inspection has started.",
			activity: "Inspection started; no deployment outcome is verified.",
			repository: "example/app",
			sourceAt: "2026-10-06T10:01:00Z",
			now: T0,
		}),
	).toMatchObject({ status: "reflected" });
	await model.reflectLessons!([
		{
			id: "fictional-failure",
			body: "",
			activity: "Failed upload_report: body too large",
		},
		{
			id: "fictional-fix",
			body: "Fixed upload_report by native file upload; upload_report saved successfully.",
			activity: "",
		},
	]);
	await model.reflectReplies!([], "Continue", "Earlier status");
	await model(
		"filing system",
		"filing prompt",
		"agent-session-project-routing",
	);
	const calls = fetch.mock.calls.map(([, request]) => ({
		body: JSON.parse(request.body),
		metadata: JSON.parse(request.headers["cf-aig-metadata"]),
		signal: request.signal,
	}));
	const status = calls.find(
		(call) => call.metadata.source === "agent-session-request-reflector",
	)!;
	expect(status).toBeDefined();
	expect(`azure-openai/${status.body.model}`).toBe(certificate.status.modelRef);
	expect(status.body.instructions).toBe(REQUEST_STATUS_REFLECTOR_SYSTEM_PROMPT);
	expect(
		createHash("sha256").update(status.body.instructions).digest("hex"),
	).toBe(certificate.status.systemHash);
	expect(status.body).toMatchObject({
		max_output_tokens: 6000,
		reasoning: { effort: "low" },
	});
	expect(status.signal).toBeInstanceOf(AbortSignal);
	expect(enqueueFilings).toHaveBeenCalledWith({
		organizationId: SCOPE.organizationId,
		userId: SCOPE.userId,
	});
	expect(status.body.input).toContain(
		"ORIGINAL REQUEST SCOPES:\n<<<\nr1:\nVerify live deployment",
	);
	expect(status.body.input).toContain(
		"Inspection started; no deployment outcome is verified.",
	);
	for (const [surface, model] of [
		["agent-session-request-reply-reflector", "gpt-6.1-terra"],
		["agent-session-lesson-reflector", "gpt-6.1-sol"],
		["agent-session-project-routing", "gpt-6.1-sol"],
	]) {
		const call = calls.find((call) => call.metadata.source === surface)!;
		expect(call).toBeDefined();
		expect(call.body.model).toBe(model);
	}
	expect(
		calls.find(
			(call) =>
				call.metadata.source === "agent-session-request-reply-reflector",
		)!.body.instructions,
	).toBe(REQUEST_REPLY_REFLECTOR_SYSTEM_PROMPT);
	expect(
		calls.find(
			(call) => call.metadata.source === "agent-session-lesson-reflector",
		)!.body.instructions,
	).toBe(SESSION_LESSON_REFLECTOR_SYSTEM_PROMPT);
	for (const call of calls)
		expect(call.metadata.orgId).toBe(SCOPE.organizationId);
	expect(run).toHaveBeenCalledWith(
		"@cf/cloudflare/clef-flash",
		expect.objectContaining({
			questions: expect.objectContaining({
				request_0_change: expect.any(Object),
			}),
		}),
		expect.any(Object),
	);
});

it.each([
	["agent-session-request-reflector", "gpt-6.1-sol"],
	["agent-session-lesson-reflector", "gpt-6.1-sol"],
])(
	"does not retry or fall back when bookkeeping %s fails",
	async (surface, expectedModel) => {
		const run = vi.fn();
		const fetch = vi
			.fn()
			.mockImplementation(
				async () => new Response("provider failure", { status: 503 }),
			);
		const model = workersAiLedgerModel(
			{
				AI: { run, fetch } as unknown as Ai,
				AI_GATEWAY_ACCOUNT_ID: "example-account",
				AI_GATEWAY_LLM_ID: "example-gateway",
				AI_GATEWAY_BINDING_PROVIDERS: "azure-openai",
				AZURE_OPENAI_RESOURCE: "example-resource",
			},
			SCOPE.organizationId,
		);
		expect(await model("system", "prompt", surface)).toBeNull();
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(JSON.parse(fetch.mock.calls[0]![1].body).model).toBe(expectedModel);
		expect(run).not.toHaveBeenCalled();
	},
);

function bodyBucket() {
	const objects = new Map<string, ArrayBuffer>();
	return {
		objects,
		put: vi.fn(async (key: string, value: ArrayBuffer) => {
			objects.set(key, value);
		}),
		get: vi.fn(async (key: string) => {
			const bytes = objects.get(key);
			return bytes ? { arrayBuffer: async () => bytes } : null;
		}),
	};
}

it("stores new events in R2 and feeds the observer and reflector their full text", async () => {
	const db = fixture();
	const bucket = bodyBucket();
	const eventBodies = agentSessionEventBodies(bucket);
	const owner = { ...SCOPE, eventBodies };
	bucket.put.mockRejectedValueOnce(new Error("R2 unavailable"));
	await expect(
		acceptAgentSessionEvents(db, {
			...owner,
			now: T0,
			events: [
				{
					...SCOPE,
					kind: "prompt",
					sourceAt: T0,
					text: "Add a dark mode toggle",
				},
			],
		}),
	).rejects.toThrow("R2 unavailable");
	expect(await db.select().from(agentSessionEvents)).toEqual([]);
	await acceptAgentSessionEvents(db, {
		...owner,
		now: T0,
		events: [
			{
				...SCOPE,
				kind: "prompt",
				sourceAt: T0,
				text: "Add a dark mode toggle",
			},
			{
				...SCOPE,
				kind: "turn",
				sourceAt: "2026-10-06T10:01:00.000Z",
				text: "The toggle is ready",
				activity: "Edited settings",
			},
		],
	});
	const stored = await db.select().from(agentSessionEvents);
	expect(stored).toHaveLength(2);
	expect(
		stored.every(
			(row) =>
				row.body === "" &&
				row.activity === null &&
				bucket.objects.has(row.bodyR2Key!),
		),
	).toBe(true);
	const { model, prompts } = scripted(
		'{"requests":[{"kind":"request","text":"Add a dark mode toggle"}]}',
		'{"updates":[]}',
	);
	expect(
		await processAgentSessionEvents(db, model, owner, { now: () => T0 }),
	).toBe(2);
	expect(prompts.join("\n")).toContain("Add a dark mode toggle");
	expect(prompts.join("\n")).toContain("The toggle is ready");
	expect(prompts.join("\n")).toContain("Edited settings");
	const snapshotId = await getAgentSessionActivitySnapshot(db, owner);
	const report = await listAgentSessionActivity(db, {
		...owner,
		since: "2026-10-01",
		until: "2026-10-07",
		snapshotId,
	});
	expect(report.data.map((row) => row.body)).toEqual([
		"The toggle is ready",
		"Add a dark mode toggle",
	]);
	expect(
		(
			await listAgentSessionActivityCoverage(db, {
				...owner,
				since: "2026-10-01",
				until: "2026-10-07",
				snapshotId,
			})
		)[0]?.activityDigestCount,
	).toBe(1);
	const requests = await listAgentSessionRequests(db, owner);
	expect(
		await getAgentSessionRequestPrompts(db, {
			...owner,
			ids: requests.map((row) => row.id),
		}),
	).toEqual([{ id: requests[0]!.id, message: "Add a dark mode toggle" }]);
	const turn = stored.find((row) => row.kind === "turn")!;
	await expect(
		eventBodies.read({ ...owner, userId: "other-user" }, turn.bodyR2Key!),
	).rejects.toThrow("Invalid session event body key");
	bucket.objects.delete(turn.bodyR2Key!);
	await expect(
		listRecentAgentSessionTurns(db, { ...owner, before: "2026-10-07" }),
	).rejects.toThrow("Session event body missing");
});

it("backfills recent processed bodies and archives reflections after 14 days without losing reads", async () => {
	const db = fixture();
	const bucket = bodyBucket();
	const eventBodies = agentSessionEventBodies(bucket);
	const owner = { ...SCOPE, eventBodies };
	await recordAgentSessionEvents(db, {
		...SCOPE,
		now: T0,
		events: [
			{
				...SCOPE,
				repository: null,
				kind: "prompt",
				body: "Original request",
				activity: null,
				sourceAt: T0,
				sourceKey: "prompt",
			},
			{
				...SCOPE,
				repository: null,
				kind: "turn",
				body: "Resolved failure",
				activity: "Fixed upload",
				sourceAt: "2026-10-06T10:01:00.000Z",
				sourceKey: "turn",
			},
			{
				...SCOPE,
				repository: null,
				kind: "turn",
				body: "Pending event",
				activity: null,
				sourceAt: "2026-10-07T00:00:00.000Z",
				sourceKey: "pending",
			},
		],
	});
	await db
		.update(agentSessionEvents)
		.set({
			status: "processed",
			processedAt: "2026-11-10T11:59:59.999Z",
			lessonReflection: {
				inputKey: "lesson",
				response: "cached lesson",
				coverageInputKey: "coverage",
				status: { inputKey: "status", response: "cached status" },
			},
		})
		.where(eq(agentSessionEvents.sourceKey, "turn"));
	await db
		.update(agentSessionEvents)
		.set({
			status: "processed",
			processedAt: "2026-11-10T12:00:00.000Z",
			lessonReflection: { inputKey: "recent", response: "recent reflection" },
		})
		.where(eq(agentSessionEvents.sourceKey, "prompt"));
	const now = new Date("2026-11-24T12:00:00.000Z");
	const [turn] = await db
		.select()
		.from(agentSessionEvents)
		.where(eq(agentSessionEvents.sourceKey, "turn"));
	bucket.put.mockRejectedValueOnce(new Error("R2 unavailable"));
	await expect(
		retainAgentSessionEventBodies(db, eventBodies, now),
	).rejects.toThrow("R2 unavailable");
	expect(
		(
			await db
				.select()
				.from(agentSessionEvents)
				.where(eq(agentSessionEvents.id, turn!.id))
		)[0],
	).toEqual(turn);
	await recordAgentSessionLessonReflection(db, {
		...SCOPE,
		id: turn!.id,
		inputKey: "lesson",
		response: "cached lesson updated",
	});
	expect(
		await archiveAgentSessionEventBody(
			db,
			turn!,
			"stale-key",
			now.toISOString(),
		),
	).toBe(false);
	const moved = await retainAgentSessionEventBodies(db, eventBodies, now);
	expect(moved.moved).toBe(2);
	expect(moved.inlineBytesMoved).toBeGreaterThan(100);
	const rows = await db.select().from(agentSessionEvents);
	expect(rows.find((row) => row.id === turn!.id)).toMatchObject({
		body: "",
		activity: null,
		lessonReflection: null,
		bodyR2Key: expect.any(String),
	});
	expect(rows.find((row) => row.sourceKey === "pending")?.body).toBe(
		"Pending event",
	);
	expect(rows.find((row) => row.sourceKey === "prompt")).toMatchObject({
		body: "",
		bodyR2Key: expect.any(String),
		bodyArchivedAt: null,
		lessonReflection: { inputKey: "recent", response: "recent reflection" },
	});
	expect(
		await eventBodies.read(
			owner,
			rows.find((row) => row.sourceKey === "prompt")!.bodyR2Key!,
		),
	).toMatchObject({ body: "Original request" });
	const lookup = { ...owner, id: turn!.id, inputKey: "lesson" };
	expect(await getAgentSessionLessonReflection(db, lookup)).toBe(
		"cached lesson updated",
	);
	expect(
		await getAgentSessionInferenceReflection(db, {
			...lookup,
			inputKey: "status",
			phase: "status",
		}),
	).toBe("cached status");
	expect(
		await hasAgentSessionLessonCoverage(db, {
			...owner,
			ids: [turn!.id],
			inputKey: "coverage",
		}),
	).toBe(true);
	expect(
		await getPreviousAgentSessionTurn(db, {
			...owner,
			before: "2026-10-06T11:00:00.000Z",
		}),
	).toBe("Resolved failure");
	expect(
		(
			await listRecentAgentSessionTurns(db, {
				...owner,
				before: "2026-10-06T11:00:00.000Z",
			})
		)[0],
	).toMatchObject({ body: "Resolved failure", activity: "Fixed upload" });
	expect(
		(await retainAgentSessionEventBodies(db, eventBodies, now)).moved,
	).toBe(0);
	await recordAgentSessionLessonReflection(db, {
		...lookup,
		response: "new inference",
	});
	await recordAgentSessionInferenceReflection(db, {
		...lookup,
		phase: "intake",
		inputKey: "intake",
		response: "new intake",
	});
	await recordAgentSessionLessonCoverage(db, {
		...lookup,
		inputKey: "new coverage",
	});
	expect(
		await getAgentSessionInferenceReflection(db, {
			...lookup,
			phase: "intake",
			inputKey: "intake",
		}),
	).toBe("new intake");
	expect(
		await hasAgentSessionLessonCoverage(db, {
			...owner,
			ids: [turn!.id],
			inputKey: "new coverage",
		}),
	).toBe(true);
	expect(await getAgentSessionLessonReflection(db, lookup)).toBe(
		"new inference",
	);
	expect(
		(
			await db
				.select()
				.from(agentSessionEvents)
				.where(eq(agentSessionEvents.id, turn!.id))
		)[0]?.lessonReflection,
	).toBeNull();
	expect(
		(
			await retainAgentSessionEventBodies(
				db,
				eventBodies,
				new Date(now.getTime() + 1),
			)
		).moved,
	).toBe(2);
	expect(await getAgentSessionLessonReflection(db, lookup)).toBe(
		"new inference",
	);
	const [archivedPrompt] = await db
		.select()
		.from(agentSessionEvents)
		.where(eq(agentSessionEvents.sourceKey, "prompt"));
	expect(archivedPrompt).toMatchObject({
		lessonReflection: null,
		bodyArchivedAt: expect.any(String),
	});
	expect(
		await eventBodies.read(owner, archivedPrompt!.bodyR2Key!),
	).toMatchObject({
		body: "Original request",
		lessonReflection: { inputKey: "recent", response: "recent reflection" },
	});
});

async function bodyRetentionFixture() {
	const db = fixture();
	const eventBodies = agentSessionEventBodies(bodyBucket());
	await recordAgentSessionEvents(db, {
		...SCOPE,
		now: T0,
		events: Array.from({ length: 205 }, (_, i) => ({
			...SCOPE,
			repository: null,
			kind: "turn" as const,
			body: `Transcript ${i}`,
			activity: `Activity ${i}`,
			sourceAt: T0,
			sourceKey: `backfill-${i}`,
		})),
	});
	await db.update(agentSessionEvents).set({
		status: "processed",
		processedAt: T0,
		lessonReflection: { inputKey: "lesson", response: "cached lesson" },
	});
	const now = new Date("2026-11-24T12:00:00.000Z");
	return { db, eventBodies, now };
}

it("stops body retention at the default wall budget within and between pages", async () => {
	for (const rowTimeMs of [100, 125]) {
		const { db, eventBodies, now } = await bodyRetentionFixture();
		const selects = vi.spyOn(db, "select");
		const clock = vi.spyOn(Date, "now").mockReturnValue(0);
		let elapsed = 0;
		try {
			const result = await retainAgentSessionEventBodies(
				db,
				{
					...eventBodies,
					async write(owner, body) {
						const key = await eventBodies.write(owner, body);
						clock.mockReturnValue((elapsed += rowTimeMs));
						return key;
					},
				},
				now,
			);
			expect(result.moved).toBe(10_000 / rowTimeMs);
			expect(selects).toHaveBeenCalledTimes(1);
		} finally {
			clock.mockRestore();
			selects.mockRestore();
		}
		expect(
			(await retainAgentSessionEventBodies(db, eventBodies, now)).moved,
		).toBe(205 - 10_000 / rowTimeMs);
	}
});

it("caps body retention statements even when a caller requests more rows", async () => {
	const { db, eventBodies, now } = await bodyRetentionFixture();
	// Recent bodies require both page reads, so this exercises the full statement allowance.
	await db.update(agentSessionEvents).set({ processedAt: now.toISOString() });
	const selects = vi.spyOn(db, "select");
	const updates = vi.spyOn(db, "update");
	try {
		expect(
			(await retainAgentSessionEventBodies(db, eventBodies, now, 500)).moved,
		).toBe(150);
		expect(selects.mock.calls.length + updates.mock.calls.length).toBe(154);
	} finally {
		selects.mockRestore();
		updates.mockRestore();
	}
	expect(
		(await retainAgentSessionEventBodies(db, eventBodies, now)).moved,
	).toBe(55);
});

it("drains more than one body page and resumes after the default row limit", async () => {
	const { db, eventBodies, now } = await bodyRetentionFixture();
	expect(
		(await retainAgentSessionEventBodies(db, eventBodies, now)).moved,
	).toBe(150);
	expect(
		(await retainAgentSessionEventBodies(db, eventBodies, now)).moved,
	).toBe(55);
	for (const row of await db.select().from(agentSessionEvents)) {
		expect(row).toMatchObject({
			body: "",
			activity: null,
			lessonReflection: null,
			bodyArchivedAt: now.toISOString(),
		});
		const i = row.sourceKey.slice("backfill-".length);
		expect(await eventBodies.read(row, row.bodyR2Key!)).toEqual({
			body: `Transcript ${i}`,
			activity: `Activity ${i}`,
			lessonReflection: { inputKey: "lesson", response: "cached lesson" },
		});
	}
	expect(
		(await retainAgentSessionEventBodies(db, eventBodies, now)).moved,
	).toBe(0);
});
