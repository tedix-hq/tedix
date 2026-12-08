import { getAgentTurnDefaults } from "@tedix/db/queries/agent-turn-defaults";
import testDefaults from "./agent-turn-triage.test-fixture";
import { AgentTurnDefaultsSchema } from "@tedix/api-contract/schemas/agent-turn-defaults";
const TEST_DEFAULTS = AgentTurnDefaultsSchema.parse(testDefaults);
const DEFAULT_AGENT_TURN_TRIAGE_POLICY = TEST_DEFAULTS.policy;
const DEFAULT_AGENT_TURN_STEERING = TEST_DEFAULTS.policy.steering;
vi.mock("@tedix/db/queries/agent-turn-defaults", () => ({
	getAgentTurnDefaults: vi.fn(async () =>
		AgentTurnDefaultsSchema.parse(testDefaults),
	),
}));
vi.mock("@tedix/db/queries/data-residency", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/data-residency")>()),
	getOrganizationResidencyPolicy: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../services/jev-judgment", () => ({
	executeJevJudgment: vi.fn(),
}));
/**
 * Agent-turn triage router: urgency scoring over a mocked Clef binding, the
 * never-throw degradation on model error/timeout, and the policy row's
 * revision compare-and-swap against a real D1 facade.
 */

import type { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import type { AgentTurnTriagePolicyInput } from "@tedix/api-contract/schemas/agent-turn-triage";
import { createDbClient } from "@tedix/db/client";
import { saveRoutingProfile } from "@tedix/db/queries/routing-mode";
import { workAttemptOutcomes, workItems } from "@tedix/db/schema/work-items";
import { organizations } from "@tedix/db/schema/organizations";
import {
	routingDecisions,
	routingModeSettings,
} from "@tedix/db/schema/routing-mode";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { executeJevJudgment } from "../../services/jev-judgment";
import { JevOffMenuError } from "@tedix/workers-ai/jev";
import {
	AGENT_TURN_TRIAGE_NAMESPACE,
	agentTurnTriageContractRouter,
	saysNothingNeeded,
} from "./agent-turn-triage";

const ORG_1 = "00000000-0000-4000-8000-000000000001";

type AiRun = (
	model: string,
	inputs: Record<string, unknown>,
	options?: Record<string, unknown>,
) => Promise<unknown>;

function createEnv(run: AiRun): { env: CloudflareEnv; sqlite: DatabaseSync } {
	const sqlite = createMigratedSqlite();
	return {
		sqlite,
		env: {
			ENVIRONMENT: "test",
			DB: createD1Facade(sqlite),
			AI: { run: vi.fn(run) },
			AI_GATEWAY_LLM_ID: "",
		} as unknown as CloudflareEnv,
	};
}

function userContext(
	env: CloudflareEnv,
	permissions: string[] = ["tedis:read", "tedis:update"],
): BaseContext {
	return {
		authType: "user",
		db: createDbClient(env.DB) as BaseContext["db"],
		env,
		headers: new Headers(),
		organizationId: ORG_1,
		userId: "tedix-user-1",
		url: new URL("https://api.tedix.test/rpc/agentTurnTriage"),
		user: {
			aud: "test",
			dct: "tenant-1",
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions,
			roles: [],
			sub: "descope-user-1",
		},
	} as BaseContext;
}

function apiKeyContext(env: CloudflareEnv, scopes: string[]): BaseContext {
	return {
		apiKey: { id: "key-1", name: "test", organizationId: ORG_1, scopes },
		authType: "apikey",
		db: createDbClient(env.DB) as BaseContext["db"],
		env,
		headers: new Headers(),
		organizationId: ORG_1,
		url: new URL("https://api.tedix.test/rpc/agentTurnTriage"),
	} as BaseContext;
}

function client(context: BaseContext) {
	return createRouterClient(agentTurnTriageContractRouter, { context });
}

/** Clef answers; the turn asks the user for something unless `asks_user` says otherwise. */
function noulAnswers(probabilities: Record<string, number>) {
	return {
		model: "clef-flash",
		usage: { input_tokens: 400, output_tokens: 0 },
		answers: Object.fromEntries(
			Object.entries({ asks_user: 0.9, off_track: 0.1, ...probabilities }).map(
				([id, noul]) => [id, { type: "noul", noul }],
			),
		),
	};
}

describe("saysNothingNeeded", () => {
	it.each([
		"Pushed to main and the Ship run is going. Nothing else to do until the check finishes.",
		"The fix is committed and the deploy is running. There's nothing for you to do.",
		"All tests pass. No action needed from you.",
		"Still waiting on the ship lane to pick this up; I'll report the live result.",
		"Waiting for the subagent to finish the migration review.",
		"Nothing needs you right now; the check reruns on its own.",
		"Alles gepusht. Für dich ist nichts zu tun, ich warte auf den Deploy.",
		"Keine Aktion deinerseits nötig.",
		"Todo está en main. No necesitas hacer nada por ahora.",
		"Esperando al despliegue; no se requiere ninguna acción.",
	])("reads %j as an update", (text) => {
		expect(saysNothingNeeded(text, TEST_DEFAULTS)).toBe(true);
	});

	it.each([
		"Should I drop the old table or keep it for a week?",
		"Please log in with tedix auth login so I can continue.",
		"Waiting on the deploy. Nothing else to do until then, unless you want me to also bump the CLI?",
		"The check failed twice with the same error; which approach do you prefer?",
		"Waiting for your approval before I publish the release.",
		"I am waiting on you to rotate the API key.",
	])("keeps %j as an ask", (text) => {
		expect(saysNothingNeeded(text, TEST_DEFAULTS)).toBe(false);
	});
});

describe("triage", () => {
	it("records an explicit 'nothing for you to do' turn as asking nothing", async () => {
		const { env } = createEnv(async () =>
			noulAnswers({
				blocker_or_failure: 0.6,
				human_only_action: 0.1,
				risky_action: 0.1,
				asks_user: 0.8,
			}),
		);
		const result = await client(userContext(env)).triage({
			text: "Pushed; the deploy is running. There is nothing for you to do until the check finishes.",
		});
		expect(result).toMatchObject({
			status: "ok",
			urgency: "later",
			urgentLabels: [],
			labels: { asks_user: 0 },
			attentionKind: "fyi",
		});
	});

	it("sends the Clef request shape and reports later below every threshold", async () => {
		const { env } = createEnv(async () =>
			noulAnswers({
				blocker_or_failure: 0.1,
				human_only_action: 0.2,
				risky_action: 0.49,
			}),
		);
		const result = await client(userContext(env)).triage({
			text: "All checks pass; committed.",
		});
		expect(result).toMatchObject({
			status: "ok",
			urgency: "later",
			labels: {
				blocker_or_failure: 0.1,
				human_only_action: 0.2,
				risky_action: 0.49,
			},
			urgentLabels: [],
			model: "@cf/cloudflare/clef-flash",
			policyVersion: 1,
		});
		const run = env.AI.run as unknown as ReturnType<typeof vi.fn>;
		expect(run).toHaveBeenCalledTimes(1);
		const [model, body, options] = run.mock.calls[0] ?? [];
		expect(model).toBe("@cf/cloudflare/clef-flash");
		expect(body).toEqual({
			model: "clef-flash",
			state: { agent_message: "All checks pass; committed." },
			questions: {
				...Object.fromEntries(
					DEFAULT_AGENT_TURN_TRIAGE_POLICY.questions.map((q) => [
						q.id,
						{ type: "noul", instructions: q.instructions },
					]),
				),
				asks_user: {
					type: "noul",
					instructions: TEST_DEFAULTS.attention.ask.instructions,
				},
				off_track: {
					type: "noul",
					instructions: DEFAULT_AGENT_TURN_STEERING.instructions,
				},
			},
		});
		expect(options).toHaveProperty("signal");
	});

	it("answers now when any label reaches its urgentWhen.gte", async () => {
		const { env } = createEnv(async () =>
			noulAnswers({
				blocker_or_failure: 0.5,
				human_only_action: 0.9,
				risky_action: 0.1,
			}),
		);
		const result = await client(userContext(env)).triage({
			text: "Please log in to Descope; the deploy check is failing.",
		});
		expect(result.urgency).toBe("now");
		expect(result.urgentLabels).toEqual([
			"blocker_or_failure",
			"human_only_action",
		]);
	});

	it("never marks a turn that asks the user for nothing urgent", async () => {
		const { env } = createEnv(async () =>
			noulAnswers({
				blocker_or_failure: 0.8,
				human_only_action: 0.1,
				risky_action: 0.1,
				asks_user: 0.2,
			}),
		);
		const result = await client(userContext(env)).triage({
			text: "Rishi hasn't replied yet; I left the tracker unchanged.",
		});
		expect(result).toMatchObject({
			status: "ok",
			urgency: "later",
			urgentLabels: [],
			labels: { blocker_or_failure: 0.8, asks_user: 0.2 },
		});
	});

	it("degrades to unavailable when the model errors", async () => {
		const { env } = createEnv(async () => {
			throw new Error("5xx from Workers AI");
		});
		const result = await client(userContext(env)).triage({ text: "hi" });
		expect(result).toMatchObject({
			status: "unavailable",
			urgency: "later",
			labels: {},
			urgentLabels: [],
		});
	});

	it("degrades to unavailable on a malformed answer", async () => {
		const { env } = createEnv(async () => ({ answers: { other: 1 } }));
		const result = await client(userContext(env)).triage({ text: "hi" });
		expect(result.status).toBe("unavailable");
	});

	it("degrades to unavailable after the 2.5s timeout", async () => {
		vi.useFakeTimers();
		try {
			const { env } = createEnv(() => new Promise(() => undefined));
			const pending = client(userContext(env)).triage({ text: "hi" });
			await vi.advanceTimersByTimeAsync(2_600);
			await expect(pending).resolves.toMatchObject({
				status: "unavailable",
				urgency: "later",
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("skips the model call when the stored policy is disabled", async () => {
		const { env } = createEnv(async () => noulAnswers({}));
		const c = client(userContext(env));
		const { version: _version, ...defaults } = DEFAULT_AGENT_TURN_TRIAGE_POLICY;
		await c.updatePolicy({
			policy: { ...defaults, enabled: false },
			expectedRevision: 0,
		});
		const result = await c.triage({ text: "hi" });
		expect(result).toMatchObject({ status: "unavailable", policyVersion: 2 });
		expect(env.AI.run).not.toHaveBeenCalled();
	});

	it("uses stored questions and thresholds", async () => {
		const { env } = createEnv(async () => noulAnswers({ cost_spike: 0.3 }));
		const c = client(userContext(env));
		await c.updatePolicy({
			policy: {
				enabled: true,
				model: "@cf/cloudflare/clef",
				questions: [
					{
						id: "cost_spike",
						instructions: "Does the agent report unexpected spend?",
						urgentWhen: { gte: 0.25 },
					},
				],
			},
			expectedRevision: 0,
		});
		const result = await c.triage({ text: "Spend doubled today." });
		expect(result).toMatchObject({
			status: "ok",
			urgency: "now",
			urgentLabels: ["cost_spike"],
			model: "@cf/cloudflare/clef",
		});
		const run = env.AI.run as unknown as ReturnType<typeof vi.fn>;
		expect(run.mock.calls[0]?.[1]).toMatchObject({ model: "clef" });
	});

	it("rejects text over 20000 characters", async () => {
		const { env } = createEnv(async () => noulAnswers({}));
		await expect(
			client(userContext(env)).triage({ text: "x".repeat(20_001) }),
		).rejects.toThrow();
	});

	it("requires mcp:messaging.read for machine principals", async () => {
		const { env } = createEnv(async () =>
			noulAnswers({
				blocker_or_failure: 0,
				human_only_action: 0,
				risky_action: 0,
			}),
		);
		await expect(
			client(apiKeyContext(env, ["apps:read"])).triage({ text: "hi" }),
		).rejects.toThrow();
		await expect(
			client(apiKeyContext(env, ["mcp:messaging.read"])).triage({
				text: "hi",
			}),
		).resolves.toMatchObject({ status: "ok", policyVersion: 1 });
	});
});

describe("labelReply", () => {
	it("returns the chosen reply class and its probability", async () => {
		const { env } = createEnv(async () => ({
			model: "clef-flash",
			usage: { input_tokens: 100, output_tokens: 0 },
			answers: {
				reply_class: {
					type: "choice",
					choice: "ship",
					probabilities: { ship: 0.8, continue: 0.2 },
					confidence: 0.7,
				},
			},
		}));
		const result = await client(userContext(env)).labelReply({
			turnText: "Tests pass. Commit?",
			replyText: "commit and push",
		});
		expect(result).toEqual({
			status: "ok",
			label: "ship",
			p: 0.8,
			model: "@cf/cloudflare/clef-flash",
		});
		const run = env.AI.run as unknown as ReturnType<typeof vi.fn>;
		const body = run.mock.calls[0]?.[1] as {
			state: unknown;
			questions: { reply_class: { type: string; criteria: object } };
		};
		expect(body.state).toEqual({
			agent_last_message: "Tests pass. Commit?",
			operator_reply: "commit and push",
		});
		expect(body.questions.reply_class.type).toBe("choice");
		expect(Object.keys(body.questions.reply_class.criteria)).toEqual([
			"continue",
			"approve",
			"ship",
			"fan-out",
			"simplify",
			"verify",
			"challenge",
			"correction",
			"plain-english",
			"status",
			"frustration",
			"question",
			"instruction",
		]);
	});

	it("degrades to unavailable when the model errors or picks an unknown class", async () => {
		const failing = createEnv(async () => {
			throw new Error("boom");
		});
		await expect(
			client(userContext(failing.env)).labelReply({
				turnText: "",
				replyText: "ok",
			}),
		).resolves.toEqual({
			status: "unavailable",
			label: null,
			p: null,
			model: "@cf/cloudflare/clef-flash",
		});
		const unknown = createEnv(async () => ({
			answers: {
				reply_class: {
					type: "choice",
					choice: "invented",
					probabilities: { invented: 1 },
					confidence: 1,
				},
			},
		}));
		await expect(
			client(userContext(unknown.env)).labelReply({
				turnText: "",
				replyText: "ok",
			}),
		).resolves.toMatchObject({ status: "unavailable" });
	});
});

describe("policy", () => {
	let env: CloudflareEnv;
	let sqlite: DatabaseSync;
	beforeEach(() => {
		({ env, sqlite } = createEnv(async () => noulAnswers({})));
	});

	const CUSTOM: AgentTurnTriagePolicyInput = {
		enabled: true,
		model: "@cf/cloudflare/clef-flash",
		questions: [
			{
				id: "needs_review",
				instructions: "Does this need review?",
				urgentWhen: { gte: 0.7 },
			},
		],
		turnTypeChoices: ["report", "question"],
	};

	it("returns the versioned asset defaults when nothing is stored", async () => {
		const state = await client(userContext(env)).getPolicy({});
		expect(state).toEqual({
			policy: DEFAULT_AGENT_TURN_TRIAGE_POLICY,
			source: "default",
			revision: 0,
			updatedAt: null,
		});
		expect(state.policy.enabled).toBe(true);
		expect(state.policy.questions.map((q) => q.id)).toEqual([
			"blocker_or_failure",
			"human_only_action",
			"risky_action",
		]);
		expect(state.policy.questions.every((q) => q.urgentWhen.gte === 0.5)).toBe(
			true,
		);
	});

	it("stores under work.turn-triage keyed by org and bumps the version", async () => {
		const c = client(userContext(env));
		const saved = await c.updatePolicy({ policy: CUSTOM, expectedRevision: 0 });
		expect(saved).toMatchObject({
			source: "stored",
			revision: 1,
			policy: { ...CUSTOM, version: 2 },
		});
		const rows = sqlite
			.prepare(
				"SELECT namespace, key, value, revision FROM user_configs WHERE user_id = ?",
			)
			.all("tedix-user-1") as {
			namespace: string;
			key: string;
			value: string;
			revision: number;
		}[];
		expect(rows).toHaveLength(1);
		expect(rows[0]?.namespace).toBe(AGENT_TURN_TRIAGE_NAMESPACE);
		expect(rows[0]?.key).toBe(ORG_1);
		expect(JSON.parse(rows[0]?.value ?? "null")).toEqual({
			...CUSTOM,
			drafting: { enabled: false, examples: { enabled: true, count: 5 } },
			eligibility: { minRate: 0.9, minDrafts: 50 },
			autoSend: { enabled: false, maxConsecutive: 3 },
			fyi: { autoAcknowledge: true },
			version: 2,
		});

		const again = await c.updatePolicy({ policy: CUSTOM, expectedRevision: 1 });
		expect(again).toMatchObject({ revision: 2, policy: { version: 3 } });
		await expect(c.getPolicy({})).resolves.toMatchObject({
			source: "stored",
			revision: 2,
			policy: { version: 3 },
		});
	});

	it("refuses a stale revision with CONFLICT and writes nothing", async () => {
		const c = client(userContext(env));
		await c.updatePolicy({ policy: CUSTOM, expectedRevision: 0 });
		await expect(
			c.updatePolicy({
				policy: { ...CUSTOM, enabled: false },
				expectedRevision: 0,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 0, currentRevision: 1 },
		});
		await expect(
			c.updatePolicy({ policy: CUSTOM, expectedRevision: 7 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(c.getPolicy({})).resolves.toMatchObject({
			revision: 1,
			policy: { enabled: true },
		});
	});

	it("rejects more than 32 questions and duplicate ids", async () => {
		const c = client(userContext(env));
		const question = CUSTOM.questions[0];
		if (!question) throw new Error("fixture");
		await expect(
			c.updatePolicy({
				policy: {
					...CUSTOM,
					questions: Array.from({ length: 33 }, (_, i) => ({
						...question,
						id: `q${i}`,
					})),
				},
				expectedRevision: 0,
			}),
		).rejects.toThrow();
		await expect(
			c.updatePolicy({
				policy: { ...CUSTOM, questions: [question, question] },
				expectedRevision: 0,
			}),
		).rejects.toThrow();
	});

	it("requires mcp:messaging.write for machine updates and a user identity to store", async () => {
		await expect(
			client(apiKeyContext(env, ["mcp:messaging.read"])).updatePolicy({
				policy: CUSTOM,
				expectedRevision: 0,
			}),
		).rejects.toThrow();
		await expect(
			client(apiKeyContext(env, ["mcp:messaging.write"])).updatePolicy({
				policy: CUSTOM,
				expectedRevision: 0,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("requires tedis:update for users", async () => {
		await expect(
			client(userContext(env, ["tedis:read"])).updatePolicy({
				policy: CUSTOM,
				expectedRevision: 0,
			}),
		).rejects.toThrow();
	});
});

it("does not answer or classify when installation configuration is unavailable", async () => {
	const { env } = createEnv(async () => noulAnswers({}));
	vi.mocked(getAgentTurnDefaults).mockRejectedValueOnce(
		new Error("Installation configuration unavailable"),
	);
	await expect(
		client(userContext(env)).triage({ text: "No action needed" }),
	).rejects.toThrow("Installation configuration unavailable");
	expect(env.AI.run).not.toHaveBeenCalled();
});

it("scores offered choices from verified outcomes under the Work Item's routing mode and records the pick", async () => {
	const { env, sqlite } = createEnv(async () => {
		throw new Error("chooseTool scores without a model call");
	});
	env.OS_URL = "https://console.example.test";
	sqlite.exec("PRAGMA foreign_keys=OFF");
	const context = apiKeyContext(env, ["mcp:messaging.read"]);
	await context.db.insert(organizations).values({
		id: ORG_1,
		name: "Fictional routing tenant",
		slug: "example-routing",
	});
	await context.db.insert(routingModeSettings).values([
		{
			organizationId: ORG_1,
			scope: "organization",
			scopeId: ORG_1,
			mode: "economy",
		},
		{
			organizationId: ORG_1,
			scope: "work_item",
			scopeId: "scorecard-work",
			mode: "quality",
		},
	]);
	const finished = new Date(Date.now() - 60_000).toISOString();
	await context.db.insert(workItems).values([
		{
			id: "scorecard-work",
			orgId: ORG_1,
			title: "Example task",
			admissionSpecRevision: "test",
			createdAt: finished,
		},
		{
			// This ID is in the exploration cohort.
			id: "routine-7",
			orgId: ORG_1,
			title: "Write a report",
			admissionSpecRevision: "test",
			createdAt: finished,
		},
		{
			id: "high-priority-work",
			orgId: ORG_1,
			title: "Important task",
			admissionSpecRevision: "test",
			priority: "high",
			createdAt: finished,
		},
		{
			id: "high-risk-work",
			orgId: ORG_1,
			title: "Risky task",
			admissionSpecRevision: "test",
			riskLevel: "high",
			createdAt: finished,
		},
	]);
	const settings = [
		{ model: "codex/example", effort: "low", costMicros: 100_000 },
		{ model: "claudeAgent/frontier", effort: "high", costMicros: 2_000_000 },
	];
	const rows = settings.flatMap((setting, index) =>
		Array.from({ length: 6 }, (_, n) => ({
			id: `outcome-${index}-${n}`,
			orgId: ORG_1,
			workItemId: `done-${index}-${n}`,
			attemptId: `attempt-${index}-${n}`,
			attemptNumber: 1,
			workKind: "coding" as const,
			riskLevel: "low" as const,
			executorType: "external_agent" as const,
			executorId: "thread-host",
			tool: "thread-host",
			model: setting.model,
			effort: setting.effort,
			costMicros: setting.costMicros,
			startedAt: finished,
			finishedAt: finished,
			outcome: "succeeded" as const,
		})),
	);
	for (const row of rows)
		await context.db.insert(workAttemptOutcomes).values(row);
	const tools = [
		{
			executor: "thread-host" as const,
			strengths: "Native threads",
			examples: [],
			menu: [
				{
					model: "codex/example",
					options: { reasoningEffort: "low" as const },
				},
				{
					model: "claudeAgent/frontier",
					options: { effort: "high" as const },
					frontier: true,
				},
			],
		},
	];
	const routine = await client(context).chooseTool({
		title: "Implement an example",
		workItemId: "scorecard-work",
		workVersion: 7,
		afterAttemptId: "previous-attempt",
		workKind: "coding",
		tools,
	});
	expect(routine).toMatchObject({
		status: "ok",
		executor: "thread-host",
		selectedModel: "codex/example",
		effort: "low",
		model: "clef/score-v1",
		routingMode: { mode: "quality", source: "work_item" },
		scoring: {
			importance: "routine",
			bar: 0.8,
			chosen: "thread-host.codex.0",
		},
		evidenceRefs: ["https://console.example.test/work?tab=in-progress"],
	});
	expect(routine.reason).toContain("clears the 80% bar");
	const providerCapacity = [
		{
			provider: "codex",
			allowanceLeftPercent: null,
			resetsAt: null,
			backoffUntil: null,
			recentAttempts: 8,
			fastOrLimitFailureShare: 1,
		},
		{
			provider: "claudeAgent",
			allowanceLeftPercent: 80,
			resetsAt: new Date(Date.now() + 60_000).toISOString(),
			backoffUntil: null,
			recentAttempts: 8,
			fastOrLimitFailureShare: 0,
		},
	];
	const chooseWithCapacity = () =>
		client(context).chooseTool({
			title: "Implement an example",
			workItemId: "scorecard-work",
			workKind: "coding",
			tools: [
				{
					...tools[0]!,
					load: {
						running: 0,
						waiting: 0,
						allowanceLeftPercent: null,
						resetsAt: null,
						recent: null,
						providerCapacity,
					},
				},
			],
		});
	expect(await chooseWithCapacity()).toMatchObject({
		status: "ok",
		selectedModel: "claudeAgent/frontier",
	});
	providerCapacity[0]!.backoffUntil = providerCapacity[1]!.resetsAt;
	const backedOff = await chooseWithCapacity();
	expect(backedOff.scoring?.choices.map((choice) => choice.model)).toEqual([
		"claudeAgent/frontier",
	]);
	const important = await client(context).chooseTool({
		title: "Implement an example",
		workItemId: "scorecard-work",
		workKind: "coding",
		priority: "high",
		tools,
	});
	expect(important).toMatchObject({
		status: "ok",
		selectedModel: "claudeAgent/frontier",
		scoring: { importance: "important", frontierFloor: true },
	});
	// A runner that omits priority cannot take stored high-priority Work
	// below the frontier floor.
	const stored = await client(context).chooseTool({
		title: "Implement an example",
		workItemId: "high-priority-work",
		workKind: "coding",
		tools,
	});
	expect(stored).toMatchObject({
		status: "ok",
		selectedModel: "claudeAgent/frontier",
		scoring: { importance: "important", frontierFloor: true },
	});
	const direct = await client(context).chooseTool({
		title: "Implement an example",
		workItemId: "scorecard-work",
		workKind: "coding",
		shadow: true,
		tools: [
			{
				executor: "codex",
				strengths: "Direct execution",
				examples: [],
				menu: [{ model: "example", effort: "low" }],
			},
		],
	});
	expect(direct).toMatchObject({
		status: "ok",
		reason: expect.stringContaining("same model and effort on any provider"),
		scoring: { choices: [{ evidenceLevel: "model", attempts: 6 }] },
	});
	const thin = await client(context).chooseTool({
		title: "Write a report",
		workItemId: "scorecard-work",
		workKind: "research",
		tools,
	});
	expect(thin).toMatchObject({
		status: "unavailable",
		decider: "Clef",
		executor: null,
		reason: "thin_data",
	});
	const cold = {
		title: "Write a report",
		workItemId: "routine-7",
		workKind: "research",
		tools: [{ ...tools[0]!, menu: [tools[0]!.menu[0]!] }],
	};
	expect(await client(context).chooseTool(cold)).toMatchObject({
		status: "ok",
		decider: "Clef",
		selectedModel: "codex/example",
		scoring: { explored: true },
	});
	expect(
		await client(context).chooseTool({ ...cold, shadow: true }),
	).toMatchObject({
		status: "unavailable",
		reason: "thin_data",
	});
	const repeatThin = () =>
		client(context).chooseTool({
			title: "Write a report",
			workItemId: "scorecard-work",
			workKind: "research",
			tools,
		});
	await Promise.all([repeatThin(), repeatThin()]);
	expect(
		await client(context).chooseTool({
			title: "Write an important report",
			workItemId: "high-priority-work",
			workKind: "research",
			tools,
			stepUp: true,
		}),
	).toMatchObject({
		status: "ok",
		decider: "Clef",
		selectedModel: "claudeAgent/frontier",
		reason: expect.stringContaining("Step-up rung"),
	});
	const criticalThin = await client(context).chooseTool({
		title: "Write a critical report",
		workItemId: "scorecard-work",
		workKind: "research",
		priority: "urgent",
		tools,
	});
	expect(criticalThin).toMatchObject({
		status: "ok",
		selectedModel: "claudeAgent/frontier",
		reason: expect.stringContaining(
			"Step-up rung used stronger frontier settings",
		),
	});
	for (const [index, row] of rows.slice(0, 6).entries()) {
		await context.db.insert(workAttemptOutcomes).values({
			...row,
			id: `weak-outcome-${index}`,
			attemptId: `weak-attempt-${index}`,
			workKind: "research",
			model: "claudeAgent/weak-frontier",
			effort: "high",
			outcome: "failed",
		});
	}
	const jevCalls = vi.mocked(executeJevJudgment).mock.calls.length;
	const exhausted = (model?: string) =>
		client(context).chooseTool({
			title: "Write an urgent report",
			workItemId: "scorecard-work",
			workKind: "research",
			priority: "urgent",
			...(model ? { model } : {}),
			tools: [
				{
					...tools[0]!,
					menu: [{ ...tools[0]!.menu[1]!, model: "claudeAgent/weak-frontier" }],
				},
			],
		});
	expect(await exhausted("typesafe/jev")).toMatchObject({
		status: "unavailable",
		scoring: { rung: "reviewer" },
	});
	expect(vi.mocked(executeJevJudgment).mock.calls).toHaveLength(jevCalls);
	expect(await exhausted()).toMatchObject({
		status: "ok",
		selectedModel: "claudeAgent/weak-frontier",
		reason: expect.stringMatching(/^Reviewer rung: /),
		scoring: { rung: "reviewer" },
	});
	// Rungs already run on this Work, read from its settled Attempts. The
	// reviewed run failed on the only offered setting, so the split rung
	// cannot run without repeating it and the owner decides.
	await context.db.insert(workAttemptOutcomes).values({
		...rows[0]!,
		id: "rung-outcome-reviewer",
		attemptId: "rung-attempt-reviewer",
		workItemId: "scorecard-work",
		attemptNumber: 1,
		workKind: "research",
		model: "claudeAgent/weak-frontier",
		effort: "high",
		outcome: "failed",
		metadata: { routing: { rung: "reviewer" } },
	});
	expect(await exhausted()).toMatchObject({
		status: "unavailable",
		reason: "below_success_floor",
		scoring: {
			rung: "owner",
			chosen: null,
			summary: expect.stringContaining("no split can run"),
		},
	});
	const askJev = () =>
		client(context).chooseTool({
			title: "Implement an important example",
			workItemId: "high-priority-work",
			workKind: "coding",
			model: "typesafe/jev",
			tools,
		});
	vi.mocked(executeJevJudgment).mockRejectedValueOnce(
		new JevOffMenuError("Off-menu answer"),
	);
	expect(await askJev()).toMatchObject({
		status: "unavailable",
		decider: "Jev",
		reason: "off_menu",
	});
	vi.mocked(executeJevJudgment).mockResolvedValueOnce({
		model: "jev-1.13.0",
		usage: { input_tokens: 30, output_tokens: 5 },
		answers: {
			route: {
				type: "choice",
				choice: "thread-host.claudeAgent.1",
				probabilities: { "thread-host.claudeAgent.1": 1 },
				confidence: 1,
			},
		},
	} as Awaited<ReturnType<typeof executeJevJudgment>>);
	expect(await askJev()).toMatchObject({
		status: "ok",
		decider: "Jev",
		selectedModel: "claudeAgent/frontier",
		effort: "high",
	});
	expect(
		Object.keys(
			vi.mocked(executeJevJudgment).mock.lastCall![0].questions.route!
				.criteria!,
		),
	).toEqual(["thread-host.claudeAgent.1"]);
	// With Jev off under the organization's settings, an eligible route is
	// never sent to Jev, so the record must not show it as offered.
	sqlite.exec(
		`UPDATE organizations SET metadata = '{"jev":{"enabled":false}}' WHERE id = '${ORG_1}'`,
	);
	const jevCallsBeforeDisabled =
		vi.mocked(executeJevJudgment).mock.calls.length;
	const disabledJev = await askJev();
	expect(disabledJev).toMatchObject({
		status: "unavailable",
		decider: "Jev",
		reason: "Jev is unavailable under this organization's settings.",
	});
	expect(vi.mocked(executeJevJudgment).mock.calls).toHaveLength(
		jevCallsBeforeDisabled,
	);
	sqlite.exec(`UPDATE organizations SET metadata = NULL WHERE id = '${ORG_1}'`);
	sqlite
		.prepare(
			"UPDATE work_items SET accountable_owner_type = 'user', accountable_owner_id = 'route-owner' WHERE id = 'scorecard-work'",
		)
		.run();
	sqlite
		.prepare(
			"UPDATE work_attempt_outcomes SET outcome = 'waiting_on_user' WHERE id = 'outcome-0-0'",
		)
		.run();
	await saveRoutingProfile(
		context.db,
		ORG_1,
		{ scope: "owner", scopeId: "route-owner" },
		{
			successBars: { quality: { routine: 0.6 } },
			successValuesUsd: { routine: 5 },
			ownerQuestionUsd: 30,
		},
		new Date().toISOString(),
	);
	const priced = await client(context).chooseTool({
		title: "Implement an example",
		workItemId: "scorecard-work",
		workKind: "coding",
		tools,
		shadow: true,
	});
	expect(priced).toMatchObject({
		status: "ok",
		selectedModel: "claudeAgent/frontier",
		scoring: { bar: 0.6, successValueUsd: 15 },
	});
	expect(priced.scoring?.choices[0]?.expectedOwnerQuestionCostUsd).toBe(5);

	sqlite.exec("DROP TABLE routing_mode_settings");
	for (const workItemId of ["high-priority-work", "high-risk-work"]) {
		const fallback = await client(context).chooseTool({
			title: "Implement an example",
			workItemId,
			workKind: "coding",
			tools,
		});
		expect(fallback, workItemId).toMatchObject({
			status: "ok",
			selectedModel: "claudeAgent/frontier",
			routingMode: { mode: "adaptive", source: "default" },
			scoring: { importance: "important", frontierFloor: true },
		});
	}
	// A runner's shadow comparison is scored by Clef only.
	expect(
		await client(context).chooseTool({
			title: "Implement an example",
			workItemId: "scorecard-work",
			workKind: "coding",
			tools,
			model: "typesafe/jev",
			shadow: true,
		}),
	).toMatchObject({ status: "ok", decider: "Clef", model: "clef/score-v1" });
	expect(env.AI.run).not.toHaveBeenCalled();
	const decisions = await context.db.select().from(routingDecisions);
	expect(decisions).toHaveLength(23);
	expect(
		decisions.find(({ id }) => id === disabledJev.decisionId),
	).toMatchObject({
		offered: [],
		detail: { jev: { called: false, shortlist: [] } },
	});
	expect(decisions.find(({ id }) => id === priced.decisionId)).toMatchObject({
		detail: { shadow: true, scoring: priced.scoring },
	});
	expect(decisions.find(({ id }) => id === routine.decisionId)).toMatchObject({
		decider: "Clef",
		workVersion: 7,
		detail: {
			afterAttemptId: "previous-attempt",
			chosenKey: routine.chosenKey,
			selectedModel: "codex/example",
			scoring: routine.scoring,
		},
	});
	expect(decisions).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				workItemId: "routine-7",
				reason: expect.stringContaining(
					"Clef explored thread-host codex/example",
				),
			}),
			expect.objectContaining({
				workItemId: "scorecard-work",
				mode: "quality",
				modeSource: "work_item",
				executor: "thread-host",
				reason: expect.stringContaining(
					"exact harness, provider and model, 6 pooled attempts",
				),
			}),
			expect.objectContaining({
				workItemId: "high-risk-work",
				workTitle: "Risky task",
				mode: "adaptive",
				modeSource: "default",
			}),
			expect.objectContaining({
				status: "unavailable",
				model: "clef/score-v1",
				reason: expect.stringContaining("No recorded outcomes"),
			}),
			// The reviewer rung leaves Jev nothing to weigh, so the record
			// shows an empty shortlist rather than the runner's menu.
			expect.objectContaining({
				status: "unavailable",
				model: "typesafe/jev",
				reason: expect.stringContaining("Reviewer rung"),
				offered: [],
				detail: expect.objectContaining({
					jev: { called: false, shortlist: [] },
				}),
			}),
			expect.objectContaining({
				status: "unavailable",
				model: "clef/score-v1",
				reason: expect.stringContaining("Owner rung"),
			}),
			expect.objectContaining({
				status: "ok",
				model: "clef/score-v1",
				detail: expect.objectContaining({ stepUp: true }),
			}),
			expect.objectContaining({
				status: "ok",
				model: "clef/score-v1",
				detail: expect.objectContaining({ shadow: true }),
			}),
			expect.objectContaining({
				status: "ok",
				model: "typesafe/jev",
				decider: "Jev",
				offered: ["thread-host"],
				detail: expect.objectContaining({
					probabilities: { "thread-host.claudeAgent.1": 1 },
					jev: {
						called: true,
						shortlist: [
							{
								key: "thread-host.claudeAgent.1",
								executor: "thread-host",
								model: "claudeAgent/frontier",
								effort: "high",
							},
						],
					},
				}),
				reason: expect.stringContaining(
					"Success evidence: exact harness, provider and model",
				),
			}),
		]),
	);
});
