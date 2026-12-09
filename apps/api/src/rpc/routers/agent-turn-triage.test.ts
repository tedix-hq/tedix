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
import { publishProviderModelRate } from "@tedix/db/queries/billing/provider-model-rates";
import {
	workAttemptOutcomes,
	workAttempts,
	workItems,
} from "@tedix/db/schema/work-items";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { organizations } from "@tedix/db/schema/organizations";
import { routingDecisions } from "@tedix/db/schema/routing-mode";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { eq } from "drizzle-orm";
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

it("routes with Clef, records the full distribution and falls back to measured results", async () => {
	const { env, sqlite } = createEnv(async () => {
		throw new Error("chooseTool uses governed model execution");
	});
	env.OS_URL = "https://console.example.test";
	sqlite.exec("PRAGMA foreign_keys=OFF");
	const context = apiKeyContext(env, ["mcp:messaging.read"]);
	await context.db.insert(organizations).values({
		id: ORG_1,
		name: "Fictional routing tenant",
		slug: "example-routing",
	});
	const finished = new Date(Date.now() - 60_000).toISOString();
	await context.db.insert(workItems).values([
		{
			id: "scorecard-work",
			orgId: ORG_1,
			title: "Example task",
			admissionSpecRevision: "test",
			priority: "urgent",
			accountableOwnerType: "user",
			accountableOwnerId: "route-owner",
			createdAt: finished,
		},
		{
			id: "check-work",
			orgId: ORG_1,
			title: "Check: Example task",
			admissionSpecRevision: "test",
			metadata: { reviewStep: "check" },
			createdAt: finished,
		},
	]);
	const outcome = (
		id: string,
		model: string,
		effort: string,
		outcome: "succeeded" | "failed",
		workItemId = `done-${id}`,
	) => ({
		id: `outcome-${id}`,
		orgId: ORG_1,
		workItemId,
		attemptId: `attempt-${id}`,
		attemptNumber: 1,
		workKind: "coding" as const,
		riskLevel: "low" as const,
		executorType: "external_agent" as const,
		executorId: "thread-host",
		tool: "thread-host",
		model,
		effort,
		costMicros: model.includes("frontier") ? 2_000_000 : 100_000,
		startedAt: finished,
		finishedAt: finished,
		outcome,
	});
	// The cheap route lands 4 of 6 coding results, the frontier route 6 of 6.
	for (let n = 0; n < 6; n++) {
		await context.db
			.insert(workAttemptOutcomes)
			.values([
				outcome(
					`cheap-${n}`,
					"codex/example",
					"low",
					n < 4 ? "succeeded" : "failed",
				),
				outcome(`frontier-${n}`, "claudeAgent/frontier", "high", "succeeded"),
			]);
	}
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
				},
			],
		},
	];
	const cheapKey = `thread-host.${await sha256Hex(JSON.stringify(["codex/example", "low"]))}`;
	const frontierKey = `thread-host.${await sha256Hex(JSON.stringify(["claudeAgent/frontier", "high"]))}`;
	const judge = vi.mocked(executeJevJudgment);
	judge.mockClear();
	judge.mockResolvedValue(null);
	const clefAnswer = (probability: number) => ({
		model: "clef-flash",
		usage: { input_tokens: 30, output_tokens: 5 },
		answers: {
			route: {
				type: "choice" as const,
				choice: "codex-example-low",
				probabilities: {
					"codex-example-low": probability,
					"claudeagent-frontier-high": 0.25,
					"claudeagent-alternate-high": 0.25,
					"claudeagent-baseline-high": 0.5 - probability,
				},
				confidence: probability,
			},
		},
	});
	await saveRoutingProfile(
		context.db,
		ORG_1,
		{ scope: "owner", scopeId: "route-owner" },
		{
			routeDescriptions: { [cheapKey]: "Codex for focused TypeScript changes" },
		},
		new Date().toISOString(),
	);
	const choose = () =>
		client(context).chooseTool({
			title: "Implement an example",
			workItemId: "scorecard-work",
			workVersion: 7,
			afterAttemptId: "previous-attempt",
			workKind: "coding",
			tools: [
				{
					...tools[0]!,
					menu: [
						...tools[0]!.menu,
						{ model: "claudeAgent/alternate", options: { effort: "high" } },
						{ model: "claudeAgent/baseline", options: { effort: "high" } },
					],
				},
			],
		});
	judge.mockResolvedValueOnce(clefAnswer(0.3));
	const selected = await choose();
	expect(selected).toMatchObject({
		status: "ok",
		decider: "Clef",
		model: "@cf/cloudflare/clef-flash",
		evidenceRefs: ["https://console.example.test/work?tab=in-progress"],
		selectedModel: "codex/example",
		effort: "low",
		reason:
			"Clef: Codex for focused TypeScript changes fits (0.30); best measured: thread-host claudeAgent/frontier high, 100% of 6 similar results.",
		scoring: { basis: "best_measured", chosen: frontierKey },
	});
	expect(selected.probabilities).toEqual({
		[cheapKey]: 0.3,
		[frontierKey]: 0.25,
		[`thread-host.${await sha256Hex(JSON.stringify(["claudeAgent/alternate", "high"]))}`]: 0.25,
		[`thread-host.${await sha256Hex(JSON.stringify(["claudeAgent/baseline", "high"]))}`]: 0.2,
	});
	expect(judge).toHaveBeenCalledTimes(1);
	const request = judge.mock.calls[0]![0];
	expect(request).toMatchObject({
		model: "@cf/cloudflare/clef-flash",
		transport: "cloudflare",
		timeoutMs: 1500,
	});
	expect(JSON.parse(request.state as string)).toEqual({
		title: "Implement an example",
		description: "",
		kind: "coding",
		tags: [],
		isCheck: false,
	});
	expect(request.questions).toEqual({
		route: {
			type: "choice",
			instructions: "Which offered route fits this Work best?",
			criteria: {
				"codex-example-low": "Codex for focused TypeScript changes",
				"claudeagent-frontier-high":
					"thread-host frontier high, general coding",
				"claudeagent-alternate-high":
					"thread-host alternate high, general coding",
				"claudeagent-baseline-high":
					"thread-host baseline high, general coding",
			},
		},
	});
	judge.mockResolvedValueOnce(clefAnswer(0.29));
	const measured = await choose();
	expect(measured).toMatchObject({
		selectedModel: "claudeAgent/frontier",
		probabilities: { [cheapKey]: 0.29, [frontierKey]: 0.25 },
		reason:
			"Clef unsure (0.29); best measured: thread-host claudeAgent/frontier high, 100% of 6 similar results.",
	});
	judge.mockImplementationOnce(async (input) => {
		input.onUnavailable?.("rate_missing_rate");
		return null;
	});
	expect(await choose()).toMatchObject({
		selectedModel: "claudeAgent/frontier",
		model: "@cf/cloudflare/clef-flash",
		probabilities: null,
		reason:
			"Clef unavailable (no price for clef-flash); best measured: thread-host claudeAgent/frontier high, 100% of 6 similar results.",
	});
	// A provider in back-off cannot run now, so it is not offered.
	const backedOff = await client(context).chooseTool({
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
					providerCapacity: [
						null,
						{
							provider: "claudeAgent",
							allowanceLeftPercent: 0,
							resetsAt: null,
							backoffUntil: new Date(Date.now() + 60_000).toISOString(),
							recentAttempts: 2,
							fastOrLimitFailureShare: 1,
						},
					],
				},
			},
		],
	});
	expect(backedOff).toMatchObject({
		model: "tedix/measured-v1",
		selectedModel: "codex/example",
		reason:
			"best measured: thread-host codex/example low, 67% of 6 similar results",
	});
	// A check is measured on checks only, so the coding results do not count.
	await saveRoutingProfile(
		context.db,
		ORG_1,
		{ scope: "organization", scopeId: ORG_1 },
		{
			defaultRoute: {
				tool: "thread-host",
				model: "codex/example",
				effort: null,
			},
		},
		new Date().toISOString(),
	);
	expect(
		await client(context).chooseTool({
			title: "Check an example",
			workItemId: "check-work",
			workKind: "coding",
			tools,
		}),
	).toMatchObject({
		status: "ok",
		selectedModel: "codex/example",
		reason:
			"Clef unavailable (no route answer returned); default route: thread-host codex/example low, fewer than 5 results on every route.",
		scoring: { basis: "default_route" },
	});
	// The owner switches the frontier route off; an unmeasured kind of Work
	// still takes the default route.
	await saveRoutingProfile(
		context.db,
		ORG_1,
		{ scope: "owner", scopeId: "route-owner" },
		{
			routes: [
				{
					tool: "thread-host",
					model: "claudeAgent/frontier",
					effort: null,
					enabled: false,
				},
			],
		},
		new Date().toISOString(),
	);
	const switchedOff = await client(context).chooseTool({
		title: "Write a report",
		workItemId: "scorecard-work",
		workKind: "research",
		tools,
	});
	expect(switchedOff).toMatchObject({
		selectedModel: "codex/example",
		scoring: { choices: [{ model: "codex/example", attempts: 0 }] },
	});
	expect(judge).toHaveBeenCalledTimes(4);
	// Seed settled history directly; routing does not admit Attempts.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	await context.db.insert(workAttempts).values({
		id: "cancelled-attempt",
		orgId: ORG_1,
		workItemId: "check-work",
		executorType: "tedi",
		executorId: "example",
		attemptNumber: 1,
		runtimeState: "cancelled",
		outcome: "cancelled",
		startedAt: finished,
		heartbeatAt: finished,
		finishedAt: finished,
		metadata: {
			routing: {
				executor: "thread-host",
				configuredModel: "claudeAgent/frontier",
				effort: "high",
			},
		},
	});
	expect(
		await client(context).chooseTool({
			title: "Check an example",
			workItemId: "check-work",
			workKind: "coding",
			tools,
		}),
	).toMatchObject({
		selectedModel: "claudeAgent/frontier",
		model: "tedix/measured-v1",
		reason: "Keeping thread-host claudeAgent/frontier high for this retry.",
	});
	expect(judge).toHaveBeenCalledTimes(4);
	const retryWithoutPreviousRoute = (menu: (typeof tools)[number]["menu"]) =>
		client(context).chooseTool({
			title: "Check an example",
			workItemId: "check-work",
			workKind: "coding",
			tools: [{ ...tools[0]!, menu }],
		});
	const cheap = tools[0]!.menu[0]!;
	expect(await retryWithoutPreviousRoute([cheap])).toMatchObject({
		status: "ok",
		selectedModel: "codex/example",
		model: "tedix/measured-v1",
	});
	expect(judge).toHaveBeenCalledTimes(4);
	judge.mockResolvedValueOnce({
		...clefAnswer(0.8),
		answers: {
			route: {
				...clefAnswer(0.8).answers.route,
				probabilities: {
					"codex-example-low": 0.8,
					"claudeagent-alternate-high": 0.2,
				},
			},
		},
	});
	expect(
		await retryWithoutPreviousRoute([
			cheap,
			{ model: "claudeAgent/alternate", options: { effort: "high" } },
		]),
	).toMatchObject({
		status: "ok",
		selectedModel: "codex/example",
		model: "@cf/cloudflare/clef-flash",
		reason: expect.stringMatching(/^Clef:.*fits \(0\.80\)/),
	});
	expect(judge).toHaveBeenCalledTimes(5);
	expect(judge).toHaveBeenLastCalledWith(
		expect.objectContaining({
			model: "@cf/cloudflare/clef-flash",
			questions: {
				route: expect.objectContaining({
					criteria: {
						"codex-example-low": expect.any(String),
						"claudeagent-alternate-high": expect.any(String),
					},
				}),
			},
		}),
	);
	// A person can still ask Jev to judge the runnable routes.
	vi.mocked(executeJevJudgment).mockRejectedValueOnce(
		new JevOffMenuError("Off-menu answer"),
	);
	const askJev = () =>
		client(context).chooseTool({
			title: "Implement an example",
			workItemId: "check-work",
			workKind: "coding",
			model: "typesafe/jev",
			tools,
		});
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
				choice: frontierKey,
				probabilities: { [frontierKey]: 1 },
				confidence: 1,
			},
		},
	} as Awaited<ReturnType<typeof executeJevJudgment>>);
	expect(await askJev()).toMatchObject({
		status: "ok",
		decider: "Jev",
		selectedModel: "claudeAgent/frontier",
		reason:
			"Jev picked thread-host claudeAgent/frontier high on request; no similar results yet",
	});
	expect(env.AI.run).not.toHaveBeenCalled();
	const decisions = await context.db.select().from(routingDecisions);
	expect(decisions.find(({ id }) => id === measured.decisionId)).toMatchObject({
		decider: "Clef",
		model: "@cf/cloudflare/clef-flash",
		workVersion: 7,
		reason: measured.reason,
		detail: {
			afterAttemptId: "previous-attempt",
			chosenKey: measured.chosenKey,
			scoring: measured.scoring,
			probabilities: measured.probabilities,
		},
	});
	for (const { reason } of decisions)
		expect(reason).not.toMatch(/\bbar\b|rung|explor/i);
	// An unpriced lane executor is never offered: admission would refuse its route.
	await context.db
		.update(workItems)
		.set({
			metadata: {
				laneExecution: {
					version: 1,
					role: "maker",
					sharedResourceKeys: ["org:lanes", "project:lanes"],
					makerResourceKey: "org:makers",
					reservedSlots: 2,
					budgetEnvelopeIds: ["execution-budget"],
					executors: [
						{
							id: "thread-host",
							kind: "thread-host",
							principalType: "external_agent",
							principalId: "thread-host",
							resourceKey: "executor:thread-host",
							costMicros: null,
							capabilities: [],
						},
					],
					maxAttempts: 3,
					maxDelegationDepth: 2,
					delegationDepth: 0,
				},
			},
		})
		.where(eq(workItems.id, "scorecard-work"));
	const unpriced = await choose();
	expect(unpriced.status).toBe("unavailable");
	expect(unpriced.decisionId).toEqual(expect.any(String));
	const [unpricedDecision] = await context.db
		.select()
		.from(routingDecisions)
		.where(eq(routingDecisions.id, unpriced.decisionId!));
	expect(
		unpricedDecision?.detail?.laneDropped?.map(({ model }) => model),
	).toEqual([
		"codex/example",
		"claudeAgent/frontier",
		"claudeAgent/alternate",
		"claudeAgent/baseline",
	]);
	expect(unpriced.routeReason?.refused).toHaveLength(4);
	expect(unpriced.routeReason?.refused[0]?.why).toMatch(/no price/);
});

it("prices a Bedrock route with no results of its own at Bedrock rates", async () => {
	const { env, sqlite } = createEnv(async () => {
		throw new Error("chooseTool uses governed model execution");
	});
	Object.assign(env, {
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		AWS_BEDROCK_ACCOUNT_ID: "111111111111",
	});
	sqlite.exec("PRAGMA foreign_keys=OFF");
	const context = apiKeyContext(env, ["mcp:messaging.read"]);
	const finished = new Date(Date.now() - 60_000).toISOString();
	// Two Claude plan Haiku runs used 3,000 input and 400 output tokens in all.
	await context.db.insert(workAttemptOutcomes).values(
		[1, 2].map((n) => ({
			id: `outcome-haiku-${n}`,
			orgId: ORG_1,
			workItemId: `done-haiku-${n}`,
			attemptId: `attempt-haiku-${n}`,
			attemptNumber: 1,
			workKind: "coding" as const,
			riskLevel: "low" as const,
			executorType: "external_agent" as const,
			executorId: "thread-host",
			tool: "thread-host",
			model: "claudeAgent/claude-haiku-5-5",
			tokensIn: 1_500,
			tokensOut: 200,
			startedAt: finished,
			finishedAt: finished,
			outcome: "succeeded" as const,
		})),
	);
	await publishProviderModelRate(context.db, {
		id: "bedrock-haiku",
		provider: "aws-bedrock",
		modelId: "us.anthropic.claude-haiku-5-5",
		deploymentScope: JSON.stringify([
			"aws-bedrock",
			"111111111111",
			"us-east-1",
			"us.anthropic.claude-haiku-5-5",
		]),
		effectiveFrom: "2026-10-01T00:00:00.000Z",
		inputMicrousdPerMillion: 1_000_000,
		cacheReadMicrousdPerMillion: 100_000,
		cacheWriteMicrousdPerMillion: 1_250_000,
		outputMicrousdPerMillion: 5_000_000,
		currency: "USD",
		evidenceUri: "https://example.invalid/rates",
		evidenceDigest: "sha256:0123456789abcdef",
		verifiedAt: "2026-09-01T00:00:00.000Z",
		publishedAt: "2026-09-01T00:00:00.000Z",
		publishedBy: "test",
		changeReason: "fixture",
	});
	vi.mocked(executeJevJudgment).mockResolvedValueOnce(null);
	const bedrock = "opencode/amazon-bedrock/us.anthropic.claude-haiku-5-5";
	const result = await client(context).chooseTool({
		title: "Fix a typo",
		workKind: "coding",
		tools: [
			{
				executor: "thread-host",
				strengths: "Native threads",
				examples: [],
				menu: [{ model: bedrock }, { model: "claudeAgent/claude-haiku-5-5" }],
			},
		],
	});
	// 1,500 input * $1/M + 200 output * $5/M = $0.0025 per run.
	expect(
		result.scoring?.choices.find((choice) => choice.model === bedrock),
	).toMatchObject({ attempts: 0, expectedCostUsd: 0.0025 });
});
