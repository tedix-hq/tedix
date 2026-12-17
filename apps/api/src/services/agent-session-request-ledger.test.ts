import {
	agentSessionEventBodies,
	retainAgentSessionEventBodies,
} from "./agent-session-event-bodies";
import { recordAgentSessionEvents } from "@tedix/db/queries/agent-session-requests";
import {
	archiveAgentSessionEventBody,
	getAgentSessionActivitySnapshot,
	getAgentSessionRequestPrompts,
	getPreviousAgentSessionTurn,
	listAgentSessionActivity,
	listAgentSessionActivityCoverage,
	listRecentAgentSessionTurns,
} from "@tedix/db/queries/agent-session-turn-reads";
import {
	getAgentSessionLessonReflection,
	getAgentSessionInferenceReflection,
	hasAgentSessionLessonCoverage,
	recordAgentSessionLessonReflection,
	recordAgentSessionInferenceReflection,
	recordAgentSessionLessonCoverage,
} from "@tedix/db/queries/agent-session-reflections";
import { listAgentSessionRequests } from "@tedix/db/queries/agent-session-requests";
import { createDbQueryClient } from "@tedix/db/query-client";
import { projects } from "@tedix/db/schema/projects";
import { agentSessionEvents } from "@tedix/db/schema/agent-session-requests";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";
import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import {
	acceptAgentSessionEvents,
	type LedgerModel,
	type LedgerProcessingModel,
	workersAiLedgerModel,
	processAgentSessionEvents,
} from "./agent-session-request-ledger";
import { observeAgentSessionRequests } from "./agent-session-ledger-recording";
import { requestIntakeInput } from "@tedix/context-core/request-ledger";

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
	applyKernelProviderCredential: () => false,
}));

const SCOPE = {
	organizationId: "org-example",
	userId: "user-ada",
	harness: "claude-code" as const,
	sessionKey: "11111111-2222-4333-8444-555555555555",
};
const T0 = "2026-10-06T10:00:00.000Z";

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
	const cancel = vi.fn();
	fetch.mockResolvedValueOnce(
		new Response(new ReadableStream({ cancel }), { status: 500 }),
	);
	expect(
		await model("system", "prompt", "agent-session-request-reflector"),
	).toBeNull();
	expect(cancel).toHaveBeenCalledOnce();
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
		const headers = new Headers(request.headers);
		expect(headers.get("api-key")).toBeNull();
		const metadata = JSON.parse(headers.get("cf-aig-metadata")!);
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
