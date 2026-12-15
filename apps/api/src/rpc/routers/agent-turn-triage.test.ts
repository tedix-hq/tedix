import { getAgentTurnDefaults } from "@tedix/db/queries/agent-turn-defaults";
import testDefaults from "./agent-turn-triage.test-fixture";
import { AgentTurnDefaultsSchema } from "@tedix/api-contract/schemas/agent-turn-defaults";
const TEST_DEFAULTS = AgentTurnDefaultsSchema.parse(testDefaults);
const DEFAULT_AGENT_TURN_TRIAGE_POLICY = TEST_DEFAULTS.policy;
vi.mock("@tedix/db/queries/agent-turn-defaults", () => ({
	getAgentTurnDefaults: vi.fn(async () =>
		AgentTurnDefaultsSchema.parse(testDefaults),
	),
}));
vi.mock("@tedix/db/queries/data-residency", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/data-residency")>()),
	getOrganizationResidencyPolicy: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../services/jev-judgment", async () => ({
	executeJevJudgment: vi.fn(
		(await import("../../lib/clef-binding.test-fixture")).clefOnTestBinding,
	),
}));
vi.mock("../../services/work-task-features", () => ({
	extractWorkTaskFeatures: vi.fn(async () => null),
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
import { extractWorkTaskFeatures } from "../../services/work-task-features";
import { JevOffMenuError } from "@tedix/workers-ai/jev";
import {
	AGENT_TURN_TRIAGE_NAMESPACE,
	saysNothingNeeded,
} from "./agent-turn-attention";
import { agentTurnTriageContractRouter } from "./agent-turn-triage";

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

const outcome = (
	id: string,
	model: string,
	effort: string | null,
	outcome: "succeeded" | "failed",
) => ({
	id: `outcome-${id}`,
	orgId: ORG_1,
	workItemId: `done-${id}`,
	attemptId: `attempt-${id}`,
	attemptNumber: 1,
	workKind: "coding" as const,
	riskLevel: "low" as const,
	executorType: "external_agent" as const,
	executorId: "t3",
	tool: "t3",
	model,
	effort,
	startedAt: new Date(Date.now() - 60_000).toISOString(),
	finishedAt: new Date(Date.now() - 60_000).toISOString(),
	outcome,
});

it("asks Clef only on a cold start and records the decision and its evidence", async () => {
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
	const tools = [
		{
			executor: "t3" as const,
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
	const cheapKey = `t3.${await sha256Hex(JSON.stringify(["codex/example", "low"]))}`;
	const frontierKey = `t3.${await sha256Hex(JSON.stringify(["claudeAgent/frontier", "high"]))}`;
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
			defaultRoute: {
				tool: "t3",
				model: "claudeAgent/frontier",
				effort: "high",
			},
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
		reason: expect.stringContaining(
			"Codex for focused TypeScript changes fits (0.30)",
		),
		scoring: { basis: "default_route", chosen: frontierKey },
	});
	expect(selected.probabilities).toEqual({
		[cheapKey]: 0.3,
		[frontierKey]: 0.25,
		[`t3.${await sha256Hex(JSON.stringify(["claudeAgent/alternate", "high"]))}`]: 0.25,
		[`t3.${await sha256Hex(JSON.stringify(["claudeAgent/baseline", "high"]))}`]: 0.2,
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
			instructions: expect.stringContaining(
				"prefer the lower estimated cost per run",
			),
			criteria: {
				"codex-example-low": "Codex for focused TypeScript changes",
				"claudeagent-frontier-high": "t3 frontier high, general coding",
				"claudeagent-alternate-high": "t3 alternate high, general coding",
				"claudeagent-baseline-high": "t3 baseline high, general coding",
			},
		},
	});
	judge.mockResolvedValueOnce(clefAnswer(0.29));
	expect(await choose()).toMatchObject({
		selectedModel: "claudeAgent/frontier",
		probabilities: { [cheapKey]: 0.29, [frontierKey]: 0.25 },
		reason: expect.stringContaining("Clef unsure (0.29)"),
	});
	judge.mockImplementationOnce(async (input) => {
		input.onUnavailable?.("rate_missing_rate");
		return null;
	});
	expect(await choose()).toMatchObject({
		selectedModel: "claudeAgent/frontier",
		model: "@cf/cloudflare/clef-flash",
		probabilities: null,
		reason: expect.stringContaining("no price for clef-flash"),
	});

	// A single result is enough to use the measured picker.
	await context.db
		.insert(workAttemptOutcomes)
		.values(outcome("cheap", "codex/example", "low", "succeeded"));
	const measured = await choose();
	expect(judge).toHaveBeenCalledTimes(3);
	expect(measured).toMatchObject({
		model: "tedix/measured-v1",
		probabilities: null,
		routeReason: { cutoff: null },
		scoring: { basis: "sampled", chosen: measured.chosenKey },
	});
	expect(measured.reason).toBe(measured.scoring?.summary);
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
		scoring: {
			choices: [
				{
					attempts: 1,
					evidenceLevel: "route",
					expectedSuccess: expect.closeTo(13 / 18),
				},
			],
		},
	});
	// A check is measured on checks only, so the coding results do not count.
	await saveRoutingProfile(
		context.db,
		ORG_1,
		{ scope: "organization", scopeId: ORG_1 },
		{
			defaultRoute: {
				tool: "t3",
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
		reason: expect.stringContaining("Clef unavailable"),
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
					tool: "t3",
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
				executor: "t3",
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
		reason: "Keeping t3 claudeAgent/frontier high for this retry.",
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
	const aiCalls = vi.mocked(env.AI.run).mock.calls.length;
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
			"Jev picked t3 claudeAgent/frontier high on request; no similar results yet",
	});
	expect(vi.mocked(env.AI.run).mock.calls.length).toBe(aiCalls);
	const decisions = await context.db.select().from(routingDecisions);
	expect(decisions.find(({ id }) => id === measured.decisionId)).toMatchObject({
		decider: "Clef",
		model: "tedix/measured-v1",
		workVersion: 7,
		reason: measured.reason,
		detail: {
			afterAttemptId: "previous-attempt",
			chosenKey: measured.chosenKey,
			scoring: measured.scoring,
			probabilities: measured.probabilities,
		},
	});
	expect(
		decisions.find(({ id }) => id === selected.decisionId)?.detail
			?.probabilities,
	).toEqual(selected.probabilities);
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
							id: "t3",
							kind: "t3",
							principalType: "external_agent",
							principalId: "t3",
							resourceKey: "executor:t3",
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

it("follows configured route order and explains a disabled first route", async () => {
	const { env } = createEnv(async () => {
		throw new Error("configured routing order must not call Clef");
	});
	const context = apiKeyContext(env, ["mcp:messaging.read"]);
	await context.db.insert(organizations).values({
		id: ORG_1,
		name: "Fictional routing tenant",
		slug: "example-routing-order",
	});
	const judge = vi.mocked(executeJevJudgment);
	judge.mockClear();
	const tools = [
		{
			executor: "t3" as const,
			strengths: "Native threads",
			examples: [],
			menu: [
				{
					model: "codex/example",
					options: { reasoningEffort: "low" as const },
				},
				{ model: "claudeAgent/frontier", options: { effort: "high" as const } },
			],
		},
	];
	const choose = () =>
		client(context).chooseTool({
			title: "Implement an example",
			preferConfiguredOrder: true,
			tools,
		});
	await saveRoutingProfile(
		context.db,
		ORG_1,
		{ scope: "organization", scopeId: ORG_1 },
		{
			defaultRoute: {
				tool: "t3",
				model: "claudeAgent/frontier",
				effort: "high",
			},
			maxRouteShare: 1,
		},
		new Date().toISOString(),
	);
	expect(await choose()).toMatchObject({
		status: "ok",
		model: "tedix/measured-v1",
		selectedModel: "codex/example",
		reason: expect.stringContaining(
			"Configured route order selected t3 codex/example low",
		),
	});
	expect(judge).not.toHaveBeenCalled();

	await saveRoutingProfile(
		context.db,
		ORG_1,
		{ scope: "organization", scopeId: ORG_1 },
		{
			defaultRoute: {
				tool: "t3",
				model: "claudeAgent/frontier",
				effort: "high",
			},
			maxRouteShare: 1,
			routes: [
				{
					tool: "t3",
					model: "codex/example",
					effort: "low",
					enabled: false,
				},
			],
		},
		new Date().toISOString(),
	);
	expect(await choose()).toMatchObject({
		status: "ok",
		selectedModel: "claudeAgent/frontier",
		reason: expect.stringContaining(
			"Disabled by routing profile: t3 codex/example low",
		),
	});
	expect(judge).not.toHaveBeenCalled();
});

it("keeps routes without computer use out of the draw, even on the same tool", async () => {
	const { env, sqlite } = createEnv(async () => null);
	sqlite.exec("PRAGMA foreign_keys=OFF");
	const context = apiKeyContext(env, ["mcp:messaging.read"]);
	await context.db.insert(workItems).values({
		id: "desktop-task",
		orgId: ORG_1,
		title: "Check a desktop window",
		admissionSpecRevision: "test",
		metadata: { requiredCapabilities: ["computer-use"] },
		createdAt: new Date().toISOString(),
	});
	const choose = (includeDesktop: boolean) =>
		client(context).chooseTool({
			workItemId: "desktop-task",
			title: "Check a desktop window",
			tools: [
				{
					executor: "t3",
					strengths: "Native threads",
					menu: [
						{ model: "codex/example", capabilities: ["browser"] },
						...(includeDesktop
							? [
									{
										model: "claudeAgent/frontier",
										capabilities: ["computer-use" as const],
									},
								]
							: []),
					],
				},
			],
		});
	expect(await choose(false)).toMatchObject({
		status: "unavailable",
		executor: null,
		routeReason: {
			refused: [{ why: expect.stringContaining("computer-use") }],
		},
	});
	expect(await choose(true)).toMatchObject({
		status: "ok",
		selectedModel: "claudeAgent/frontier",
		scoring: { choices: [{ model: "claudeAgent/frontier" }] },
	});
});

it.each([
	["claude-code", "anthropic", "codex"],
	["codex", "openai", "claude-code"],
] as const)(
	"paces direct %s when its provider reports failures but no quota",
	async (executor, provider, alternative) => {
		const { env, sqlite } = createEnv(async () => null);
		sqlite.exec("PRAGMA foreign_keys=OFF");
		const context = apiKeyContext(env, ["mcp:messaging.read"]);
		await context.db.insert(workAttemptOutcomes).values({
			...outcome("direct", "example", null, "succeeded"),
			tool: executor,
		});
		const result = await client(context).chooseTool({
			title: "Implement an example",
			workItemId: "weekly-task",
			workKind: "coding",
			tools: [
				{
					executor,
					strengths: "Coding",
					load: {
						running: 0,
						waiting: 0,
						recent: null,
						allowanceLeftPercent: 1,
						resetsAt: new Date(Date.now() + 1.4 * 86_400_000).toISOString(),
						providerCapacity: [
							{
								provider,
								allowanceLeftPercent: null,
								resetsAt: null,
								backoffUntil: null,
								recentAttempts: 2,
								fastOrLimitFailureShare: 0.5,
							},
						],
					},
				},
				{ executor: alternative, strengths: "Coding" },
			],
		});
		expect(result).toMatchObject({
			executor: alternative,
			reason: expect.stringContaining(
				"paced: 1% left with 20% of the week to go",
			),
		});
	},
);

it("seeds a new route from its family and paces its shared subscription", async ({
	onTestFinished,
}) => {
	const now = Date.parse("2026-10-15T12:00:00Z");
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	onTestFinished(() => clock.mockRestore());
	const { env, sqlite } = createEnv(async () => null);
	sqlite.exec("PRAGMA foreign_keys=OFF");
	const context = apiKeyContext(env, ["mcp:messaging.read"]);
	const judge = vi.mocked(executeJevJudgment).mockClear();
	const astra = "codex/gpt-6.3-astra";
	const choose = (allowanceLeftPercent: number, shadow = false) =>
		client(context).chooseTool({
			title: "Implement an example",
			workItemId: "astra-task",
			workKind: "coding",
			shadow,
			tools: [
				{
					executor: "t3",
					strengths: "Native threads",
					menu: [
						{ model: astra, options: { reasoningEffort: "high" }, unitCost: 1 },
						{ model: "claudeAgent/frontier", options: { effort: "high" } },
					],
					load: {
						running: 0,
						waiting: 0,
						allowanceLeftPercent: null,
						resetsAt: null,
						recent: null,
						providerCapacity: [
							{
								provider: "codex",
								allowanceLeftPercent,
								resetsAt: new Date(Date.now() + 6.3 * 86_400_000).toISOString(),
								backoffUntil: null,
								recentAttempts: 0,
								fastOrLimitFailureShare: 0,
							},
							null,
						],
					},
				},
			],
		});
	// Cold-start judgment cannot put a paced route back in the running.
	expect((await choose(0)).selectedModel).toBe("claudeAgent/frontier");
	for (let n = 0; n < 3; n++) {
		const finishedAt = new Date(now - n * 7 * 86_400_000).toISOString();
		await context.db.insert(workAttemptOutcomes).values([
			{
				...outcome(`astra-${n}`, "azure/gpt-6.2-astra", "low", "succeeded"),
				tool: "opencode",
				startedAt: finishedAt,
				finishedAt,
			},
			{
				...outcome(`other-${n}`, "other", "low", "failed"),
				finishedAt: new Date(now).toISOString(),
			},
		]);
		const mass = [1, 1 + 0.5, 1 + 0.5 + 0.25][n]!;
		expect((await choose(100)).scoring?.choices).toMatchObject([
			{
				attempts: 0,
				evidenceLevel: "family",
				expectedSuccess: expect.closeTo((1 + mass) / (2 + mass), 10),
			},
			{
				evidenceLevel: "all",
				expectedSuccess: expect.closeTo((1 + mass) / (2 + mass + n + 1), 10),
			},
		]);
	}
	const first = await choose(100);
	expect(first).toMatchObject({
		selectedModel: astra,
		scoring: { basis: "sampled" },
	});
	expect((await choose(100, true)).chosenKey).toBe(first.chosenKey);
	expect(await choose(56)).toMatchObject({
		selectedModel: "claudeAgent/frontier",
		reason: expect.stringContaining(
			"codex paced: 56% left with 90% of the week to go",
		),
	});
	expect(judge).not.toHaveBeenCalled();
	// Move a single route success from two weeks ago to today. Its receipt
	// still counts one result, while its influence on the posterior increases.
	const old = "2026-10-01T12:00:00.000Z";
	const own = outcome("own", astra, "high", "succeeded");
	await context.db
		.insert(workAttemptOutcomes)
		.values({ ...own, startedAt: old, finishedAt: old });
	for (const weight of [0.25, 1]) {
		if (weight === 1)
			await context.db
				.update(workAttemptOutcomes)
				.set({ finishedAt: new Date(now).toISOString() })
				.where(eq(workAttemptOutcomes.id, own.id));
		const familyMean = (1 + 1.75 + weight) / (2 + 1.75 + weight);
		expect((await choose(100)).scoring?.choices[0]).toMatchObject({
			attempts: 1,
			successes: 1,
			successRate: 1,
			evidenceLevel: "route",
			expectedSuccess: expect.closeTo(
				(5 * familyMean + weight) / (5 + weight),
				10,
			),
		});
	}
});

it("reserves the hard route for hard Work and prices it on Clef's cold menu", async () => {
	const { env, sqlite } = createEnv(async () => {
		throw new Error("chooseTool uses governed model execution");
	});
	sqlite.exec("PRAGMA foreign_keys=OFF");
	const context = apiKeyContext(env, ["mcp:messaging.read"]);
	const workItemId = "tiered-work";
	await context.db.insert(workItems).values({
		id: workItemId,
		orgId: ORG_1,
		title: "Example Work",
		admissionSpecRevision: "test",
		createdAt: new Date().toISOString(),
	});
	const judge = vi.mocked(executeJevJudgment);
	judge.mockClear();
	judge.mockResolvedValue(null);
	const choose = () =>
		client(context).chooseTool({
			title: "Example Work",
			workItemId,
			riskLevel: "high",
			tools: [
				{
					executor: "t3",
					strengths: "Native threads",
					menu: [
						{ model: "codex/example-hard", difficulty: "hard", unitCost: 2 },
						{
							model: "codex/example-general",
							difficulty: "general",
							unitCost: 0.13,
						},
					],
				},
			],
		});
	const general = await choose();
	expect(general).toMatchObject({
		selectedModel: "codex/example-general",
		routeReason: {
			refused: [{ why: expect.stringContaining("reserved for hard Work") }],
		},
		scoring: { choices: [{ model: "codex/example-general" }] },
	});
	expect(judge).not.toHaveBeenCalled();

	await context.db
		.update(workItems)
		.set({ metadata: { complexity: "hard" } })
		.where(eq(workItems.id, workItemId));
	const hard = await choose();
	expect(hard).toMatchObject({
		selectedModel: "codex/example-general",
		reason: expect.stringContaining("$0.130 per run"),
	});
	expect(judge.mock.calls[0]?.[0].questions).toMatchObject({
		route: {
			criteria: {
				"codex-example-hard": expect.stringContaining("$2.00 per run"),
				"codex-example-general": expect.stringContaining("$0.130 per run"),
			},
		},
	});
	const [decision] = await context.db
		.select()
		.from(routingDecisions)
		.where(eq(routingDecisions.id, hard.decisionId!));
	expect(decision?.detail?.workTier).toBe("hard");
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
	// Two Claude plan Haiku runs used 3,000 input and 400 output tokens in all.
	await context.db.insert(workAttemptOutcomes).values(
		[1, 2].map((n) => ({
			...outcome(
				`haiku-${n}`,
				"claudeAgent/claude-haiku-5-5",
				null,
				"succeeded",
			),
			tokensIn: 1_500,
			tokensOut: 200,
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
	const bedrock = "opencode/amazon-bedrock/us.anthropic.claude-haiku-5-5";
	const result = await client(context).chooseTool({
		title: "Fix a typo",
		workKind: "coding",
		tools: [
			{
				executor: "t3",
				strengths: "Native threads",
				examples: [],
				menu: [{ model: bedrock }, { model: "claudeAgent/claude-haiku-5-5" }],
			},
		],
	});
	// 1,500 input * $1/M + 200 output * $5/M = $0.0025 per run.
	expect(
		result.scoring?.choices.find((choice) => choice.model === bedrock),
	).toMatchObject({
		attempts: 0,
		evidenceLevel: "family",
		expectedCostUsd: 0.0025,
	});
});

it("records the task features on the routing decision and falls back when no results match", async () => {
	const { env, sqlite } = createEnv(async () => {
		throw new Error("chooseTool uses governed model execution");
	});
	sqlite.exec("PRAGMA foreign_keys=OFF");
	const context = apiKeyContext(env, ["mcp:messaging.read"]);
	vi.mocked(extractWorkTaskFeatures).mockResolvedValueOnce({
		difficulty: "hard",
		area: "api",
		size: "large",
	});
	const result = await client(context).chooseTool({
		title: "Add an example route",
		workKind: "coding",
		tools: [
			{
				executor: "t3",
				strengths: "Native threads",
				examples: [],
				menu: [
					{
						model: "codex/example",
						options: { reasoningEffort: "low" as const },
					},
				],
			},
		],
	});
	expect(result).toMatchObject({
		status: "ok",
		features: { difficulty: "hard", area: "api", size: "large" },
	});
	const decision = (await context.db.select().from(routingDecisions)).find(
		({ id }) => id === result.decisionId,
	);
	expect(decision?.detail).toMatchObject({
		features: { difficulty: "hard", area: "api", size: "large" },
		featureEvidence: "all-outcomes",
	});
});
