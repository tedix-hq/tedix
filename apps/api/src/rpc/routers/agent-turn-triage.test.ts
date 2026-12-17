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
vi.mock(
	"@tedix/db/queries/work-items/routing-outcome-summaries",
	async (original) => {
		const actual =
			await original<
				typeof import("@tedix/db/queries/work-items/routing-outcome-summaries")
			>();
		return {
			...actual,
			summarizeRoutingOutcomes: vi.fn(actual.summarizeRoutingOutcomes),
		};
	},
);
vi.mock("../../services/lane-telemetry", async (original) => {
	const actual =
		await original<typeof import("../../services/lane-telemetry")>();
	return {
		...actual,
		readOrganizationProviders: vi.fn(actual.readOrganizationProviders),
	};
});
/**
 * Agent-turn triage router: urgency scoring, route choice and the policy row's
 * revision compare-and-swap over a mocked Clef binding and a real D1 facade.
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
import {
	routingDecisions,
	routingOutcomeSnapshots,
} from "@tedix/db/schema/routing-mode";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { eq } from "drizzle-orm";
import type { BaseContext } from "../orpc";
import { executeJevJudgment } from "../../services/jev-judgment";
import { extractWorkTaskFeatures } from "../../services/work-task-features";
import { summarizeRoutingOutcomes } from "@tedix/db/queries/work-items/routing-outcome-summaries";
import { readOrganizationProviders } from "../../services/lane-telemetry";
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

/** A routing caller whose Workers AI binding must stay unused. */
function routingSetup() {
	const { env, sqlite } = createEnv(async () => {
		throw new Error("chooseTool uses governed model execution");
	});
	sqlite.exec("PRAGMA foreign_keys=OFF");
	return { env, sqlite, context: apiKeyContext(env, ["mcp:messaging.read"]) };
}

type RoutingTool = Parameters<
	ReturnType<typeof client>["chooseTool"]
>[0]["tools"][number];
type RoutingMenu = NonNullable<RoutingTool["menu"]>;

const threadTool = (menu: RoutingMenu, rest: Partial<RoutingTool> = {}) =>
	({
		executor: "t3",
		strengths: "Native threads",
		menu,
		...rest,
	}) as RoutingTool;

type RoutingLoad = NonNullable<RoutingTool["load"]>;
const load = (
	providerCapacity: RoutingLoad["providerCapacity"],
	rest: Partial<RoutingLoad> = {},
): RoutingLoad => ({
	running: 0,
	waiting: 0,
	allowanceLeftPercent: null,
	resetsAt: null,
	recent: null,
	providerCapacity,
	...rest,
});

/** Clef answers; the turn asks the user for something unless `asks_user` says otherwise. */
function noulAnswers(probabilities: Record<string, number>) {
	const labels = {
		blocker_or_failure: 0,
		human_only_action: 0,
		risky_action: 0,
	};
	return {
		model: "clef-flash",
		usage: { input_tokens: 400, output_tokens: 0 },
		answers: Object.fromEntries(
			Object.entries({
				asks_user: 0.9,
				off_track: 0.1,
				...labels,
				...probabilities,
			}).map(([id, noul]) => [id, { type: "noul", noul }]),
		),
	};
}

function triageWith(probabilities: Record<string, number>, text: string) {
	const { env } = createEnv(async () => noulAnswers(probabilities));
	return client(userContext(env)).triage({ text });
}

describe("saysNothingNeeded", () => {
	it.each([
		"Waiting on the deploy. Nothing else to do until then, unless you want me to also bump the CLI?",
		"I am waiting on you to rotate the API key.",
	])("keeps %j as an ask", (text) => {
		expect(saysNothingNeeded(text, TEST_DEFAULTS)).toBe(false);
	});
});

describe("triage", () => {
	it("records an explicit 'nothing for you to do' turn as asking nothing", async () => {
		expect(
			await triageWith(
				{ blocker_or_failure: 0.6, asks_user: 0.8 },
				"Pushed; the deploy is running. There is nothing for you to do until the check finishes.",
			),
		).toMatchObject({
			status: "ok",
			urgency: "later",
			urgentLabels: [],
			labels: { asks_user: 0 },
			attentionKind: "fyi",
		});
	});

	it("answers now when any label reaches its urgentWhen.gte", async () => {
		expect(
			await triageWith(
				{ blocker_or_failure: 0.5, human_only_action: 0.9 },
				"Please log in to Descope; the deploy check is failing.",
			),
		).toMatchObject({
			urgency: "now",
			urgentLabels: ["blocker_or_failure", "human_only_action"],
		});
	});

	it("never marks a turn that asks the user for nothing urgent", async () => {
		expect(
			await triageWith(
				{ blocker_or_failure: 0.8, asks_user: 0.2 },
				"Rishi hasn't replied yet; I left the tracker unchanged.",
			),
		).toMatchObject({ status: "ok", urgency: "later", urgentLabels: [] });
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
		const instructions = "Does the agent report unexpected spend?";
		await c.updatePolicy({
			policy: {
				enabled: true,
				model: "@cf/cloudflare/clef",
				questions: [
					{ id: "cost_spike", instructions, urgentWhen: { gte: 0.25 } },
				],
			},
			expectedRevision: 0,
		});
		expect(await c.triage({ text: "Spend doubled today." })).toMatchObject({
			status: "ok",
			urgency: "now",
			urgentLabels: ["cost_spike"],
			model: "@cf/cloudflare/clef",
		});
	});

	it("requires mcp:messaging.read for machine principals", async () => {
		const { env } = createEnv(async () => noulAnswers({}));
		await expect(
			client(apiKeyContext(env, ["apps:read"])).triage({ text: "hi" }),
		).rejects.toThrow();
		await expect(
			client(apiKeyContext(env, ["mcp:messaging.read"])).triage({ text: "hi" }),
		).resolves.toMatchObject({ status: "ok", policyVersion: 1 });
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
});

describe("labelReply", () => {
	it("degrades to unavailable when the model errors or picks an unknown class", async () => {
		const label = (run: AiRun) =>
			client(userContext(createEnv(run).env)).labelReply({
				turnText: "",
				replyText: "ok",
			});
		await expect(
			label(async () => {
				throw new Error("boom");
			}),
		).resolves.toEqual({
			status: "unavailable",
			label: null,
			p: null,
			model: "@cf/cloudflare/clef-flash",
		});
		const invented = { type: "choice", choice: "invented", confidence: 1 };
		await expect(
			label(async () => ({
				answers: {
					reply_class: { ...invented, probabilities: { invented: 1 } },
				},
			})),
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
			{ id: "needs_review", instructions: "Review?", urgentWhen: { gte: 0.7 } },
		],
		turnTypeChoices: ["report", "question"],
	};
	const update = (
		context: BaseContext,
		expectedRevision = 0,
		policy: AgentTurnTriagePolicyInput = CUSTOM,
	) => client(context).updatePolicy({ policy, expectedRevision });

	it("stores one row under work.turn-triage keyed by org and bumps the version", async () => {
		const user = userContext(env);
		expect(await update(user)).toMatchObject({
			source: "stored",
			revision: 1,
			policy: { ...CUSTOM, version: 2 },
		});
		expect(await update(user, 1)).toMatchObject({
			revision: 2,
			policy: { version: 3 },
		});
		expect(
			sqlite
				.prepare(
					"SELECT namespace, key, revision FROM user_configs WHERE user_id = ?",
				)
				.all("tedix-user-1"),
		).toEqual([
			{ namespace: AGENT_TURN_TRIAGE_NAMESPACE, key: ORG_1, revision: 2 },
		]);
		await expect(client(user).getPolicy({})).resolves.toMatchObject({
			source: "stored",
			revision: 2,
			policy: { ...CUSTOM, version: 3 },
		});
	});

	it("refuses a stale revision with CONFLICT and writes nothing", async () => {
		const user = userContext(env);
		await update(user);
		await expect(
			update(user, 0, { ...CUSTOM, enabled: false }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: { expectedRevision: 0, currentRevision: 1 },
		});
		await expect(update(user, 7)).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(client(user).getPolicy({})).resolves.toMatchObject({
			revision: 1,
			policy: { enabled: true },
		});
	});

	it("rejects duplicate question ids", async () => {
		const questions = [CUSTOM.questions[0]!, CUSTOM.questions[0]!];
		await expect(
			update(userContext(env), 0, { ...CUSTOM, questions }),
		).rejects.toThrow();
	});

	it("requires mcp:messaging.write for machine updates and a user identity to store", async () => {
		await expect(
			update(apiKeyContext(env, ["mcp:messaging.read"])),
		).rejects.toThrow();
		await expect(
			update(apiKeyContext(env, ["mcp:messaging.write"])),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("requires tedis:update for users", async () => {
		await expect(update(userContext(env, ["tedis:read"]))).rejects.toThrow();
	});
});

const outcome = (
	id: string,
	model: string,
	effort: string | null,
	outcome: "succeeded" | "failed" | "rejected",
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
	const { env, sqlite, context } = routingSetup();
	env.OS_URL = "https://console.example.test";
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
	const high = { effort: "high" as const };
	const cheap = {
		model: "codex/example",
		options: { reasoningEffort: "low" as const },
	};
	const frontier = { model: "claudeAgent/frontier", options: high };
	const alternate = { model: "claudeAgent/alternate", options: high };
	const tools = [threadTool([cheap, frontier], { examples: [] })];
	const routeKey = async (model: string, effort: string) =>
		`t3.${await sha256Hex(JSON.stringify([model, effort]))}`;
	const cheapKey = await routeKey("codex/example", "low");
	const frontierKey = await routeKey("claudeAgent/frontier", "high");
	const judge = vi.mocked(executeJevJudgment);
	judge.mockClear();
	judge.mockResolvedValue(null);
	const clefAnswer = (
		probability: number,
		probabilities: Record<string, number> = {
			"codex-example-low": probability,
			"claudeagent-frontier-high": 0.25,
			"claudeagent-alternate-high": 0.25,
			"claudeagent-baseline-high": 0.5 - probability,
		},
		choice = "codex-example-low",
	) => ({
		model: "clef-flash",
		usage: { input_tokens: 30, output_tokens: 5 },
		answers: {
			route: {
				type: "choice" as const,
				choice,
				probabilities,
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
				threadTool([
					cheap,
					frontier,
					alternate,
					{ model: "claudeAgent/baseline", options: high },
				]),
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
		[await routeKey("claudeAgent/alternate", "high")]: 0.25,
		[await routeKey("claudeAgent/baseline", "high")]: 0.2,
	});
	expect(judge).toHaveBeenCalledTimes(1);
	judge.mockResolvedValueOnce(clefAnswer(0.29));
	expect(await choose()).toMatchObject({
		selectedModel: "claudeAgent/frontier",
		probabilities: { [cheapKey]: 0.29, [frontierKey]: 0.25 },
		reason: expect.stringContaining("Clef unsure (0.29)"),
	});

	// A single result is enough to use the measured picker.
	await context.db
		.insert(workAttemptOutcomes)
		.values(outcome("cheap", "codex/example", "low", "succeeded"));
	const measured = await choose();
	expect(judge).toHaveBeenCalledTimes(2);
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
			threadTool([cheap, frontier], {
				load: load([
					null,
					{
						provider: "claudeAgent",
						allowanceLeftPercent: 0,
						resetsAt: null,
						backoffUntil: new Date(Date.now() + 60_000).toISOString(),
						recentAttempts: 2,
						fastOrLimitFailureShare: 1,
					},
				]),
			}),
		],
	});
	expect(backedOff).toMatchObject({
		model: "tedix/measured-v1",
		selectedModel: "codex/example",
		scoring: { choices: [{ attempts: 1, evidenceLevel: "route" }] },
	});
	// A check is measured on checks only, so the coding results do not count.
	await saveRoutingProfile(
		context.db,
		ORG_1,
		{ scope: "organization", scopeId: ORG_1 },
		{ defaultRoute: { tool: "t3", model: "codex/example", effort: null } },
		new Date().toISOString(),
	);
	const chooseCheck = (checkTools: RoutingTool[] = tools) =>
		client(context).chooseTool({
			title: "Check an example",
			workItemId: "check-work",
			workKind: "coding",
			tools: checkTools,
		});
	expect(await chooseCheck()).toMatchObject({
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
	expect(judge).toHaveBeenCalledTimes(3);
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
	expect(await chooseCheck()).toMatchObject({
		selectedModel: "claudeAgent/frontier",
		model: "tedix/measured-v1",
		reason: "Keeping t3 claudeAgent/frontier high for this retry.",
	});
	judge.mockResolvedValueOnce(
		clefAnswer(0.8, {
			"codex-example-low": 0.8,
			"claudeagent-alternate-high": 0.2,
		}),
	);
	expect(await chooseCheck([threadTool([cheap, alternate])])).toMatchObject({
		status: "ok",
		selectedModel: "codex/example",
		model: "@cf/cloudflare/clef-flash",
		reason: expect.stringMatching(/^Clef:.*fits \(0\.80\)/),
	});
	expect(judge).toHaveBeenCalledTimes(4);
	expect(
		Object.keys(judge.mock.lastCall?.[0].questions.route?.criteria ?? {}),
	).toEqual(["codex-example-low", "claudeagent-alternate-high"]);
	// A person can still ask Jev to judge the runnable routes.
	judge.mockRejectedValueOnce(new JevOffMenuError("Off-menu answer"));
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
	judge.mockResolvedValueOnce({
		...clefAnswer(1, { [frontierKey]: 1 }, frontierKey),
		model: "jev-1.13.0",
	});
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
	const unpricedDecision = (
		await context.db.select().from(routingDecisions)
	).find(({ id }) => id === unpriced.decisionId);
	expect(unpricedDecision?.detail?.laneDropped).toHaveLength(4);
	expect(unpriced.routeReason?.refused).toHaveLength(4);
	expect(unpriced.routeReason?.refused[0]?.why).toMatch(/no price/);
});

it("keeps routes without computer use out of the draw, even on the same tool", async () => {
	const { context } = routingSetup();
	await context.db.insert(workItems).values({
		id: "desktop-task",
		orgId: ORG_1,
		title: "Check a desktop window",
		admissionSpecRevision: "test",
		metadata: { requiredCapabilities: ["computer-use"] },
		createdAt: new Date().toISOString(),
	});
	const browserOnly = { model: "codex/example", capabilities: ["browser"] };
	const desktop = {
		model: "claudeAgent/frontier",
		capabilities: ["computer-use"],
	};
	const choose = (menu: RoutingMenu) =>
		client(context).chooseTool({
			workItemId: "desktop-task",
			title: "Check a desktop window",
			tools: [threadTool(menu)],
		});
	expect(await choose([browserOnly] as RoutingMenu)).toMatchObject({
		status: "unavailable",
		executor: null,
		routeReason: {
			refused: [{ why: expect.stringContaining("computer-use") }],
		},
	});
	expect(await choose([browserOnly, desktop] as RoutingMenu)).toMatchObject({
		status: "ok",
		selectedModel: "claudeAgent/frontier",
		scoring: { choices: [{ model: "claudeAgent/frontier" }] },
	});
});

it.each([
	["Clef", undefined],
	["Jev", "typesafe/jev"],
] as const)(
	"returns at once when the %s judgment is refused or never answers",
	async (decider, model) => {
		const { context } = routingSetup();
		await context.db.insert(organizations).values({
			id: ORG_1,
			name: "Fictional routing tenant",
			slug: "example-routing",
		});
		const judge = vi.mocked(executeJevJudgment).mockClear();
		const choose = () =>
			client(context).chooseTool({
				title: "Implement an example",
				workKind: "coding",
				model,
				tools: [
					threadTool([
						{ model: "codex/example", options: { reasoningEffort: "low" } },
						{ model: "claudeAgent/frontier", options: { effort: "high" } },
					]),
				],
			});
		judge.mockImplementationOnce(async (input) => {
			input.onUnavailable?.("billing_monthly_credit_limit_reached");
			return null;
		});
		let started = Date.now();
		const refused = await choose();
		expect(Date.now() - started).toBeLessThan(1_000);
		// A stalled billing admission never reaches the model's own timeout.
		judge.mockImplementationOnce(() => new Promise(() => {}));
		started = Date.now();
		const stalled = await choose();
		expect(Date.now() - started).toBeLessThan(3_000);
		// Production: the outcome summary stalled for 10.7 s while billing
		// refused the judgment. The choice answers without those outcomes, and
		// a slow provider policy read overlaps them instead of following them.
		// Without a stored summary the choice waits for the read.
		await context.db.delete(routingOutcomeSnapshots);
		vi.mocked(summarizeRoutingOutcomes).mockImplementationOnce(
			() => new Promise(() => {}),
		);
		const providersRead = vi.mocked(readOrganizationProviders);
		const { readOrganizationProviders: readProviders } = await vi.importActual<
			typeof import("../../services/lane-telemetry")
		>("../../services/lane-telemetry");
		providersRead.mockImplementationOnce(async (...args) => {
			await new Promise((resolve) => setTimeout(resolve, 1_400));
			return readProviders(...args);
		});
		judge.mockImplementationOnce(() => new Promise(() => {}));
		started = Date.now();
		const slowOutcomes = await choose();
		expect(Date.now() - started).toBeLessThan(3_000);
		expect(judge).toHaveBeenCalledTimes(3);
		if (decider === "Clef") {
			for (const result of [refused, stalled, slowOutcomes])
				expect(result).toMatchObject({
					status: "ok",
					decider,
					chosenKey: result.scoring?.chosen,
				});
			expect(refused.reason).toContain(
				"Clef unavailable (billing monthly credit limit reached",
			);
			expect(stalled.reason).toContain("Clef unavailable (request timed out");
		} else {
			expect(refused).toMatchObject({ status: "unavailable", decider });
			for (const result of [stalled, slowOutcomes])
				expect(result).toMatchObject({
					status: "unavailable",
					decider,
					reason: "Jev did not answer in time.",
				});
		}
	},
	10_000,
);

it.each([["codex", "openai", "claude-code"]] as const)(
	"paces direct %s when its provider reports failures but no quota",
	async (executor, provider, alternative) => {
		const { context } = routingSetup();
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
					load: load(
						[
							{
								provider,
								allowanceLeftPercent: null,
								resetsAt: null,
								backoffUntil: null,
								recentAttempts: 2,
								fastOrLimitFailureShare: 0.5,
							},
						],
						{
							allowanceLeftPercent: 1,
							resetsAt: new Date(Date.now() + 1.4 * 86_400_000).toISOString(),
						},
					),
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
	const { context } = routingSetup();
	const judge = vi.mocked(executeJevJudgment).mockClear();
	const astra = "codex/gpt-6.3-astra";
	const choose = (allowanceLeftPercent: number, shadow = false) =>
		client(context).chooseTool({
			title: "Implement an example",
			workItemId: "astra-task",
			workKind: "coding",
			shadow,
			tools: [
				threadTool(
					[
						{ model: astra, options: { reasoningEffort: "high" }, unitCost: 1 },
						{ model: "claudeAgent/frontier", options: { effort: "high" } },
					],
					{
						load: load([
							{
								provider: "codex",
								allowanceLeftPercent,
								resetsAt: new Date(now + 6.3 * 86_400_000).toISOString(),
								backoffUntil: null,
								recentAttempts: 0,
								fastOrLimitFailureShare: 0,
							},
							null,
						]),
					},
				),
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
				...outcome(`other-${n}`, "other", "low", "rejected"),
				finishedAt: new Date(now).toISOString(),
			},
		]);
	}
	// Family successes one and two weeks old weigh a half and a quarter.
	const mass = 1 + 0.5 + 0.25;
	const first = await choose(100);
	expect(first).toMatchObject({
		selectedModel: astra,
		scoring: {
			basis: "sampled",
			choices: [
				{
					attempts: 0,
					evidenceLevel: "family",
					expectedSuccess: expect.closeTo((1 + mass) / (2 + mass), 10),
				},
				{
					evidenceLevel: "all",
					expectedSuccess: expect.closeTo((1 + mass) / (2 + mass + 3), 10),
				},
			],
		},
	});
	expect((await choose(100, true)).chosenKey).toBe(first.chosenKey);
	expect(await choose(56)).toMatchObject({
		selectedModel: "claudeAgent/frontier",
		reason: expect.stringContaining(
			"codex paced: 56% left with 90% of the week to go",
		),
	});
	expect(judge).not.toHaveBeenCalled();
});

it("reserves the hard route for hard Work and prices it on Clef's cold menu", async () => {
	const { context } = routingSetup();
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
	const choose = (preferConfiguredOrder?: boolean) =>
		client(context).chooseTool({
			title: "Example Work",
			workItemId,
			riskLevel: "high",
			preferConfiguredOrder,
			tools: [
				threadTool([
					{ model: "codex/example-hard", difficulty: "hard", unitCost: 2 },
					{ model: "codex/example-general", unitCost: 0.13 },
				]),
			],
		});
	expect(await choose()).toMatchObject({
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
	const decisions = await context.db.select().from(routingDecisions);
	expect(
		decisions.find(({ id }) => id === hard.decisionId)?.detail?.workTier,
	).toBe("hard");
	// Configured order takes the first eligible route without asking Clef.
	expect((await choose(true)).selectedModel).toBe("codex/example-hard");
	expect(judge).toHaveBeenCalledTimes(1);
});

it("starts at the cheaper ladder route and only advances after an agent failure on this Work version", async () => {
	const { context, sqlite } = routingSetup();
	const workItemId = "ladder-work";
	const at = new Date().toISOString();
	await context.db.insert(workItems).values({
		id: workItemId,
		orgId: ORG_1,
		title: "Example Work",
		version: 3,
		admissionSpecRevision: "test",
		createdAt: at,
	});
	const ref = (model: string) => ({ tool: "t3", model, effort: null });
	const cheap = ref("codex/sol");
	const alternate = ref("claudeAgent/sonnet");
	const strong = ref("codex/astra");
	const hardStart = ref("claudeAgent/fable");
	await saveRoutingProfile(
		context.db,
		ORG_1,
		{
			scope: "organization",
			scopeId: ORG_1,
		},
		{
			escalationLadder: { steps: [[alternate, cheap], [strong]], hardStart },
		},
		at,
	);
	const choose = (allowance: number | null = null) =>
		client(context).chooseTool({
			title: "Example Work",
			workItemId,
			workKind: "coding",
			preferConfiguredOrder: true,
			tools: [
				threadTool(
					[
						{ model: strong.model, unitCost: 3 },
						{ model: alternate.model, unitCost: 2 },
						{ model: cheap.model, unitCost: 1 },
						{ model: hardStart.model, difficulty: "hard", unitCost: 4 },
					],
					{
						load: load([
							null,
							null,
							null,
							{
								provider: "claudeAgent",
								allowanceLeftPercent: allowance,
								resetsAt: new Date(Date.now() + 6 * 86_400_000).toISOString(),
								backoffUntil: null,
								recentAttempts: 0,
								fastOrLimitFailureShare: 0,
							},
						]),
					},
				),
			],
		});
	expect(await choose()).toMatchObject({
		selectedModel: cheap.model,
		reason: expect.stringContaining("Escalation step 1 of 2"),
	});
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const failed = (
		attemptNumber: number,
		dispatchVersion: number,
		failureSource: string,
	) =>
		context.db.insert(workAttempts).values({
			id: `ladder-attempt-${attemptNumber}`,
			orgId: ORG_1,
			workItemId,
			executorType: "external_agent",
			executorId: "example",
			executorSessionId: "example-session",
			externalSessionKey: `example-${attemptNumber}`,
			attemptNumber,
			runtimeState: "finished",
			outcome: "failed",
			startedAt: at,
			heartbeatAt: at,
			finishedAt: at,
			metadata: {
				dispatchVersion,
				failureSource,
				routing: { executor: "t3", configuredModel: cheap.model, effort: null },
			},
		});
	await failed(1, 2, "agent");
	expect((await choose()).selectedModel).toBe(cheap.model);
	await failed(2, 3, "runner");
	expect(await choose()).toMatchObject({
		selectedModel: cheap.model,
		reason: expect.stringContaining("Escalation step 1 of 2"),
	});
	await failed(3, 3, "agent");
	const escalated = await choose();
	expect(escalated).toMatchObject({
		selectedModel: strong.model,
		reason: expect.stringContaining("Escalation step 2 of 2"),
	});
	const [receipt] = await context.db
		.select()
		.from(routingDecisions)
		.where(eq(routingDecisions.id, escalated.decisionId!));
	expect(receipt?.reason).toBe(escalated.reason);

	await context.db
		.update(workItems)
		.set({ metadata: { complexity: "hard" }, version: 4 })
		.where(eq(workItems.id, workItemId));
	expect((await choose(0)).selectedModel).toBe(cheap.model);
	expect(await choose(100)).toMatchObject({
		selectedModel: hardStart.model,
		reason: expect.stringContaining(
			"Hard Work start within its paced allowance",
		),
	});
});

it("paces subscription allowance ahead of credits and treats a missing reading as no headroom", async () => {
	const { context } = routingSetup();
	const judge = vi.mocked(executeJevJudgment);
	judge.mockClear();
	const bedrock = "opencode/amazon-bedrock/us.anthropic.claude-opus-5-5";
	const plan = "claudeAgent/claude-opus-5-5";
	const capacity = (provider: string) => ({
		provider,
		allowanceLeftPercent: null,
		resetsAt: null,
		backoffUntil: null,
		recentAttempts: 0,
		fastOrLimitFailureShare: 0,
	});
	const forecast = (state: "within_pace" | "ahead_of_pace") => ({
		state,
		observedAt: new Date().toISOString(),
		windows: [
			{
				window: "Weekly",
				state,
				usedPercent: 54,
				resetsAt: new Date(Date.now() + 4 * 86_400_000).toISOString(),
				reservePercent: 3,
				todaySharePercent: 10.4,
				forecastTodayPercent: state === "within_pace" ? 9.4 : 19,
				burnPercentPerHour: state === "within_pace" ? 0.39 : 0.8,
				burnBasis: "blended" as const,
				projectedLeftAtResetPercent: state === "within_pace" ? 6.9 : 0,
				daysShort: state === "within_pace" ? 0 : 1.9,
				modelSpecific: false,
			},
		],
		summary: `Weekly ${state.replace("_", " ")}`,
	});
	const credits = {
		state: "credits_available" as const,
		observedAt: null,
		windows: [],
		credits: {
			balanceUsd: 500,
			targetDailyUsd: 20,
			dailySpendUsd: 0,
			expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
		},
		summary: "Credits $500 left, within their daily pace of $20.00",
	};
	const choose = (
		allowance?: ReturnType<typeof forecast>,
		bedrockAllowance: typeof credits | null = credits,
	) =>
		client(context).chooseTool({
			title: "Example Work",
			allowancePacing: true,
			tools: [
				threadTool([{ model: bedrock, unitCost: 1.06 }, { model: plan }], {
					load: load([
						{
							...capacity("opencode/amazon-bedrock"),
							...(bedrockAllowance && { allowance: bedrockAllowance }),
						},
						{ ...capacity("claudeAgent"), ...(allowance && { allowance }) },
					]),
				}),
			],
		});
	expect(await choose(forecast("within_pace"))).toMatchObject({
		selectedModel: plan,
		reason: expect.stringContaining(
			"subscription allowance is within today's forecast pace",
		),
	});
	const ahead = await choose(forecast("ahead_of_pace"));
	expect(ahead.selectedModel).toBe(bedrock);
	// Without a reported credit balance, Bedrock is not credit-backed overflow.
	const unbacked = await choose(forecast("ahead_of_pace"), null);
	expect(unbacked.selectedModel).toBe(plan);
	const missing = await choose();
	expect(missing).toMatchObject({
		selectedModel: bedrock,
		scoring: {
			choices: expect.arrayContaining([
				expect.objectContaining({
					model: plan,
					allowance: expect.objectContaining({ state: "missing" }),
				}),
			]),
		},
	});
	expect(judge).not.toHaveBeenCalled();
});

it("prices a Bedrock route with no results of its own at Bedrock rates", async () => {
	const { env, context } = routingSetup();
	Object.assign(env, {
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		AWS_BEDROCK_ACCOUNT_ID: "111111111111",
	});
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
			threadTool([
				{ model: bedrock },
				{ model: "claudeAgent/claude-haiku-5-5" },
			]),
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
	const { context } = routingSetup();
	const features = { difficulty: "hard", area: "api", size: "large" } as const;
	vi.mocked(extractWorkTaskFeatures).mockResolvedValueOnce(features);
	const result = await client(context).chooseTool({
		title: "Add an example route",
		workKind: "coding",
		tools: [
			threadTool([
				{ model: "codex/example", options: { reasoningEffort: "low" } },
			]),
		],
	});
	expect(result).toMatchObject({ status: "ok", features });
	const decision = (await context.db.select().from(routingDecisions)).find(
		({ id }) => id === result.decisionId,
	);
	expect(decision?.detail).toMatchObject({
		features,
		featureEvidence: "all-outcomes",
	});
});

it("chooses without outcomes when Postgres cancels the summary at its budget", async () => {
	// Production: Postgres cancelled the summary (57014) before the deadline
	// cut, and the rejection failed chooseTool with a 500.
	const { context } = routingSetup();
	const cancelled = Object.assign(
		new Error("canceling statement due to statement timeout"),
		{ name: "PostgresError", code: "57014" },
	);
	vi.mocked(summarizeRoutingOutcomes)
		.mockClear()
		.mockRejectedValueOnce(cancelled)
		.mockRejectedValueOnce(cancelled);
	vi.mocked(extractWorkTaskFeatures).mockResolvedValueOnce({
		difficulty: "hard",
		area: "api",
		size: "large",
	});
	const result = await client(context).chooseTool({
		title: "Add an example route",
		workKind: "coding",
		tools: [
			threadTool([
				{ model: "codex/example", options: { reasoningEffort: "low" } },
			]),
		],
	});
	expect(vi.mocked(summarizeRoutingOutcomes)).toHaveBeenCalledTimes(2);
	expect(result).toMatchObject({
		status: "ok",
		selectedModel: "codex/example",
	});
});

it("keeps the stored outcome summary while a slow refresh runs", async () => {
	// Production: the summary read stopped at its budget on every choice, so
	// routing ran without outcome history.
	const { context } = routingSetup();
	await context.db
		.insert(workAttemptOutcomes)
		.values(outcome("stored", "codex/example", "low", "succeeded"));
	const choose = () =>
		client(context).chooseTool({
			title: "Add an example route",
			workKind: "coding",
			tools: [
				threadTool([
					{ model: "codex/example", options: { reasoningEffort: "low" } },
				]),
			],
		});
	vi.mocked(summarizeRoutingOutcomes).mockClear();
	await choose();
	await context.db
		.insert(workAttemptOutcomes)
		.values(outcome("later", "codex/example", "low", "succeeded"));
	vi.mocked(summarizeRoutingOutcomes).mockImplementationOnce(
		() => new Promise(() => {}),
	);
	const result = await choose();
	expect(vi.mocked(summarizeRoutingOutcomes)).toHaveBeenCalledTimes(2);
	expect(result.scoring?.choices[0]).toMatchObject({ attempts: 1 });
});
