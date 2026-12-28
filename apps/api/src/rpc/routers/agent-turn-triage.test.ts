import {
	routingOutcomeSnapshots,
	routingDecisions,
} from "@tedix/db/schema-pg/tables/routing";
import {
	workAttemptOutcomes,
	workAttempts,
	workItems,
} from "@tedix/db/schema-pg/tables/work";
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
vi.mock("../../services/organization-runner-pricing", async (original) => {
	const actual =
		await original<
			typeof import("../../services/organization-runner-pricing")
		>();
	return {
		...actual,
		readOrganizationProviders: vi.fn(actual.readOrganizationProviders),
	};
});
/**
 * Agent-turn triage router: urgency scoring, route choice and the policy row's
 * revision compare-and-swap over a mocked Clef binding and migrated Postgres.
 */

import { createRouterClient } from "@orpc/server";
import type { AgentTurnTriagePolicyInput } from "@tedix/api-contract/schemas/agent-turn-triage-policy";
import type { DbClient } from "@tedix/db/client";
import * as scope from "@tedix/db/core-store/scope";
import { saveRoutingProfile } from "@tedix/db/queries/routing-mode/profiles";
import { publishProviderModelRate } from "@tedix/db/queries/billing/provider-model-rates";
import type { PostgresTestEngine } from "@tedix/db/test/test-postgres";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { eq } from "drizzle-orm";
import type { BaseContext } from "../orpc";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import { executeJevJudgment } from "../../services/jev-judgment";
import { extractWorkTaskFeatures } from "../../services/work-task-features";
import { summarizeRoutingOutcomes } from "@tedix/db/queries/work-items/routing-outcome-summaries";
import { refreshRoutingOutcomeSnapshots } from "./tool-choice-outcomes";
import {
	EVIDENCE_DEADLINE_MS,
	EVIDENCE_STATEMENT_GRACE_MS,
} from "./tool-choice-deadlines";
import { readOrganizationProviders } from "../../services/organization-runner-pricing";
import { JevOffMenuError } from "@tedix/workers-ai/jev";
import { agentTurnTriageContractRouter } from "./agent-turn-triage";

const ORG_1 = "00000000-0000-4000-8000-000000000001";
const ORG_2 = "00000000-0000-4000-8000-000000000002";

type AiRun = (
	model: string,
	inputs: Record<string, unknown>,
	options?: Record<string, unknown>,
) => Promise<unknown>;

const coreDatabases = new WeakMap<CloudflareEnv, DbClient>();

beforeEach(() => {
	const db = vi
		.spyOn(scope, "coreDb")
		.mockImplementation((env) => coreDatabases.get(env as CloudflareEnv)!);
	return () => db.mockRestore();
});

async function createEnv(run: AiRun = async () => noulAnswers({})): Promise<{
	env: CloudflareEnv;
	engine: PostgresTestEngine;
}> {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, ORG_1, ORG_2);
	const env = {
		CORE_DATABASE_URL: core.url,
		ENVIRONMENT: "test",
		AI: { run: vi.fn(run) },
		AI_GATEWAY_LLM_ID: "",
	} as unknown as CloudflareEnv;
	coreDatabases.set(env, core.db);
	return { env, engine: core.engine };
}

function userContext(
	env: CloudflareEnv,
	permissions: string[] = ["tedis:read", "tedis:update"],
	organizationId = ORG_1,
): BaseContext {
	return {
		authType: "user",
		db: coreDatabases.get(env)!,
		env,
		headers: new Headers(),
		organizationId,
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
		db: coreDatabases.get(env)!,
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
async function routingSetup() {
	const { env, engine } = await createEnv(async () => {
		throw new Error("chooseTool uses governed model execution");
	});
	// Detached history still gets the costs and facts that routing reads.
	await engine.exec(`ALTER TABLE work_attempt_outcomes ENABLE ALWAYS TRIGGER work_attempt_outcomes_costs;
		ALTER TABLE work_attempt_outcomes ENABLE ALWAYS TRIGGER work_attempt_outcomes_routing_facts;`);
	/** Seed settled history without its parent Work or Attempt rows. */
	const unchecked = async <T>(write: () => PromiseLike<T>) => {
		await engine.exec("SET session_replication_role = replica");
		try {
			return await write();
		} finally {
			await engine.exec("SET session_replication_role = origin");
		}
	};
	// A runner signed in with billing access sees what a route costs.
	const context = apiKeyContext(env, ["mcp:messaging.read", "billing:read"]);
	const router = client(context);
	const choose = (
		input: Partial<Parameters<typeof router.chooseTool>[0]> = {},
	) =>
		router.chooseTool({
			title: "Implement an example",
			workKind: "coding",
			tools: [threadTool([cheap, frontier])],
			...input,
		});
	return { env, unchecked, context, choose };
}

type RoutingTool = Parameters<
	ReturnType<typeof client>["chooseTool"]
>[0]["tools"][number];
type RoutingMenu = NonNullable<RoutingTool["menu"]>;

const threadTool = (
	menu: RoutingMenu,
	rest: Partial<RoutingTool> = {},
): RoutingTool => ({
	executor: "t3",
	strengths: "Native threads",
	menu,
	...rest,
});

const cheap = {
	model: "codex/example",
	options: { reasoningEffort: "low" },
} satisfies RoutingMenu[number];
const frontier = {
	model: "claudeAgent/frontier",
	options: { effort: "high" },
} satisfies RoutingMenu[number];

function routingWork(
	fields: Pick<typeof workItems.$inferInsert, "id" | "title"> &
		Partial<typeof workItems.$inferInsert>,
): typeof workItems.$inferInsert {
	return {
		orgId: ORG_1,
		admissionSpecRevision: "test",
		createdAt: new Date().toISOString(),
		...fields,
	};
}

type RoutingLoad = NonNullable<RoutingTool["load"]>;
type ProviderCapacity = NonNullable<
	NonNullable<RoutingLoad["providerCapacity"]>[number]
>;
const capacity = (
	provider: string,
	overrides: Partial<ProviderCapacity> = {},
): ProviderCapacity => ({
	provider,
	allowanceLeftPercent: null,
	resetsAt: null,
	backoffUntil: null,
	recentAttempts: 0,
	fastOrLimitFailureShare: 0,
	...overrides,
});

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

async function triageWith(probabilities: Record<string, number>, text: string) {
	const { env } = await createEnv(async () => noulAnswers(probabilities));
	return client(userContext(env)).triage({ text });
}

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

	it("keeps a human-only blocker urgent", async () => {
		expect(
			await triageWith(
				{ blocker_or_failure: 0.5, human_only_action: 0.9 },
				"Waiting on the deploy. Can you log in to check why it is failing?",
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
		const { env } = await createEnv(async () => ({ answers: { other: 1 } }));
		const result = await client(userContext(env)).triage({ text: "hi" });
		expect(result.status).toBe("unavailable");
	});

	it("degrades to unavailable after the 2.5s timeout", async () => {
		const { env } = await createEnv(() => new Promise(() => undefined));
		vi.useFakeTimers();
		try {
			const pending = client(userContext(env)).triage({ text: "hi" });
			// The policy read is real I/O; start the clock once the model call is out.
			await vi.waitFor(() => expect(env.AI.run).toHaveBeenCalled());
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
		const { env } = await createEnv();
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
		const { env } = await createEnv(async () =>
			noulAnswers({ cost_spike: 0.3 }),
		);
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
		const { env } = await createEnv();
		await expect(
			client(apiKeyContext(env, ["apps:read"])).triage({ text: "hi" }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			data: { reason: "scope_missing" },
		});
		await expect(
			client(apiKeyContext(env, ["mcp:messaging.read"])).triage({ text: "hi" }),
		).resolves.toMatchObject({ status: "ok" });
	});

	it("does not answer or classify when installation configuration is unavailable", async () => {
		const { env } = await createEnv();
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
	it("does not return an invented reply class", async () => {
		const { env } = await createEnv(async () => ({
			answers: {
				reply_class: {
					type: "choice",
					choice: "invented",
					confidence: 1,
					probabilities: { invented: 1 },
				},
			},
		}));
		await expect(
			client(userContext(env)).labelReply({
				turnText: "",
				replyText: "ok",
			}),
		).resolves.toMatchObject({ status: "unavailable", label: null });
	});
});

describe("policy", () => {
	let env: CloudflareEnv;
	beforeEach(async () => {
		({ env } = await createEnv());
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

	it("keeps separate policy revisions for the same user in different organizations", async () => {
		const first = userContext(env);
		const second = userContext(env, undefined, ORG_2);
		await update(first);
		await update(first, 1, { ...CUSTOM, enabled: false });
		await expect(client(second).getPolicy({})).resolves.toMatchObject({
			source: "default",
			revision: 0,
		});
		await update(second);
		await expect(client(first).getPolicy({})).resolves.toMatchObject({
			source: "stored",
			revision: 2,
			policy: { enabled: false, version: 3 },
		});
		await expect(client(second).getPolicy({})).resolves.toMatchObject({
			source: "stored",
			revision: 1,
			policy: { enabled: true, version: 2 },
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
		await expect(client(user).getPolicy({})).resolves.toMatchObject({
			revision: 1,
			policy: { enabled: true },
		});
	});

	it("requires mcp:messaging.write for machine updates and a user identity to store", async () => {
		await expect(
			update(apiKeyContext(env, ["mcp:messaging.read"])),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			data: { reason: "scope_missing" },
		});
		await expect(
			update(apiKeyContext(env, ["mcp:messaging.write"])),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("requires tedis:update for users", async () => {
		await expect(
			update(userContext(env, ["tedis:read"])),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			data: { reason: "permission_missing" },
		});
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
	const { env, unchecked, context, choose } = await routingSetup();
	env.OS_URL = "https://console.example.test";
	const finished = new Date(Date.now() - 60_000).toISOString();
	await context.db.insert(workItems).values([
		routingWork({
			id: "scorecard-work",
			title: "Example task",
			priority: "urgent",
			accountableOwnerType: "user",
			accountableOwnerId: "route-owner",
		}),
		routingWork({
			id: "check-work",
			title: "Check: Example task",
			metadata: { reviewStep: "check" },
		}),
	]);
	const alternate = { ...frontier, model: "claudeAgent/alternate" };
	const tools = [threadTool([cheap, frontier])];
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
		},
		new Date().toISOString(),
	);
	const chooseCoding = () =>
		choose({
			workItemId: "scorecard-work",
			workVersion: 7,
			afterAttemptId: "previous-attempt",
			tools: [
				threadTool([
					cheap,
					frontier,
					alternate,
					{ ...frontier, model: "claudeAgent/baseline" },
				]),
			],
		});
	judge.mockResolvedValueOnce(clefAnswer(0.3));
	const selected = await chooseCoding();
	expect(selected).toMatchObject({
		status: "ok",
		decider: "Clef",
		evidenceRefs: ["https://console.example.test/work?tab=in-progress"],
		selectedModel: "codex/example",
		effort: "low",
	});
	expect(selected.probabilities).toMatchObject({
		[selected.chosenKey!]: 0.3,
	});
	judge.mockResolvedValueOnce(clefAnswer(0.29));
	expect(await chooseCoding()).toMatchObject({
		selectedModel: "claudeAgent/frontier",
		reason: expect.stringContaining("Clef unsure (0.29)"),
	});

	// A single result is enough to use the measured picker.
	await unchecked(() =>
		context.db
			.insert(workAttemptOutcomes)
			.values(outcome("cheap", "codex/example", "low", "succeeded")),
	);
	await refreshRoutingOutcomeSnapshots(context.db);
	const measured = await chooseCoding();
	expect(judge).toHaveBeenCalledTimes(2);
	expect(measured).toMatchObject({
		model: "tedix/measured-v1",
		probabilities: null,
		scoring: { basis: "sampled" },
	});
	// A provider in back-off cannot run now, so it is not offered.
	const backedOff = await choose({
		workItemId: "scorecard-work",
		tools: [
			threadTool([cheap, frontier], {
				load: load([
					null,
					capacity("claudeAgent", {
						allowanceLeftPercent: 0,
						backoffUntil: new Date(Date.now() + 60_000).toISOString(),
					}),
				]),
			}),
		],
	});
	expect(backedOff).toMatchObject({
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
		choose({
			workItemId: "check-work",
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
	const switchedOff = await choose({
		title: "Write a report",
		workItemId: "scorecard-work",
		workKind: "research",
		tools,
	});
	expect(switchedOff).toMatchObject({
		selectedModel: "codex/example",
		scoring: { choices: [{ model: "codex/example", attempts: 0 }] },
	});
	// Seed settled history directly; routing does not admit Attempts.
	await unchecked(() =>
		context.db.insert(workAttempts).values({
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
		}),
	);
	expect((await chooseCheck()).selectedModel).toBe(frontier.model);
	judge.mockResolvedValueOnce(
		clefAnswer(0.8, {
			"codex-example-low": 0.8,
			"claudeagent-alternate-high": 0.2,
		}),
	);
	expect(await chooseCheck([threadTool([cheap, alternate])])).toMatchObject({
		selectedModel: cheap.model,
		model: "@cf/cloudflare/clef-flash",
	});
	// A person can still ask Jev to judge the runnable routes.
	judge.mockRejectedValueOnce(new JevOffMenuError("Off-menu answer"));
	const askJev = () =>
		choose({
			workItemId: "check-work",
			model: "typesafe/jev",
		});
	expect(await askJev()).toMatchObject({
		status: "unavailable",
		decider: "Jev",
		reason: "off_menu",
	});
	judge.mockImplementationOnce(async ({ questions }) => {
		const route = questions.route;
		if (route?.type !== "choice") throw new Error("Expected a route menu");
		const frontierKey = Object.entries(route.criteria).find(([, description]) =>
			description.includes(frontier.model),
		)?.[0];
		if (!frontierKey)
			throw new Error("Expected the frontier route on the menu");
		return {
			...clefAnswer(1, { [frontierKey]: 1 }, frontierKey),
			model: "jev-1.13.0",
		};
	});
	expect(await askJev()).toMatchObject({
		status: "ok",
		decider: "Jev",
		selectedModel: "claudeAgent/frontier",
	});
	expect(env.AI.run).not.toHaveBeenCalled();
	const decisions = await context.db.select().from(routingDecisions);
	expect(decisions.find(({ id }) => id === measured.decisionId)).toMatchObject({
		organizationId: ORG_1,
		workVersion: 7,
		detail: {
			afterAttemptId: "previous-attempt",
			scoring: { basis: "sampled" },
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
	expect(await chooseCoding()).toMatchObject({
		status: "unavailable",
		routeReason: {
			refused: expect.arrayContaining([
				expect.objectContaining({ why: expect.stringContaining("no price") }),
			]),
		},
	});
});

it("keeps routes without computer use out of the draw, even on the same tool", async () => {
	const { context, choose } = await routingSetup();
	await context.db.insert(workItems).values(
		routingWork({
			id: "desktop-task",
			title: "Check a desktop window",
			metadata: { requiredCapabilities: ["computer-use"] },
		}),
	);
	const browserOnly = { model: "codex/example", capabilities: ["browser"] };
	const desktop = {
		model: "claudeAgent/frontier",
		capabilities: ["computer-use"],
	};
	const chooseDesktop = (menu: RoutingMenu) =>
		choose({
			workItemId: "desktop-task",
			title: "Check a desktop window",
			tools: [threadTool(menu)],
		});
	expect(await chooseDesktop([browserOnly])).toMatchObject({
		status: "unavailable",
		routeReason: {
			refused: [{ why: expect.stringContaining("computer-use") }],
		},
	});
	expect(await chooseDesktop([browserOnly, desktop])).toMatchObject({
		selectedModel: "claudeAgent/frontier",
		scoring: { choices: [{ model: "claudeAgent/frontier" }] },
	});
});

it.each([
	[
		"Clef",
		undefined,
		"ok",
		"Clef unavailable (billing monthly credit limit reached",
		"Clef unavailable (request timed out",
	],
	["Jev", "typesafe/jev", "unavailable", null, "Jev did not answer in time."],
] as const)(
	"returns a bounded result when the %s judgment is refused or never answers",
	async (decider, model, status, refusalReason, timeoutReason) => {
		const { context, choose } = await routingSetup();
		const judge = vi.mocked(executeJevJudgment).mockClear();
		judge.mockImplementationOnce(async (input) => {
			input.onUnavailable?.("billing_monthly_credit_limit_reached");
			return null;
		});
		let started = Date.now();
		const refused = await choose({ model });
		expect(Date.now() - started).toBeLessThan(1_000);
		expect(refused).toMatchObject({ status, decider });
		if (refusalReason) expect(refused.reason).toContain(refusalReason);
		// A stalled admission must time out even while provider policy is loading.
		const providersRead = vi.mocked(readOrganizationProviders);
		const { readOrganizationProviders: readProviders } = await vi.importActual<
			typeof import("../../services/organization-runner-pricing")
		>("../../services/organization-runner-pricing");
		providersRead.mockImplementationOnce(async (...args) => {
			await new Promise((resolve) => setTimeout(resolve, 1_400));
			return readProviders(...args);
		});
		judge.mockImplementationOnce(() => new Promise(() => {}));
		started = Date.now();
		const stalled = await choose({ model });
		expect(Date.now() - started).toBeLessThan(3_000);
		expect(stalled).toMatchObject({
			status,
			decider,
			reason: expect.stringContaining(timeoutReason),
		});
		expect(judge).toHaveBeenCalledTimes(2);
	},
	10_000,
);

it("uses the executor quota when direct Codex reports provider failures but no provider quota", async () => {
	const { choose } = await routingSetup();
	const result = await choose({
		workItemId: "weekly-task",
		tools: [
			{
				executor: "codex",
				strengths: "Coding",
				load: load(
					[
						capacity("openai", {
							recentAttempts: 2,
							fastOrLimitFailureShare: 0.5,
						}),
					],
					{
						allowanceLeftPercent: 1,
						resetsAt: new Date(Date.now() + 1.4 * 86_400_000).toISOString(),
					},
				),
			},
			{ executor: "claude-code", strengths: "Coding" },
		],
	});
	expect(result).toMatchObject({
		executor: "claude-code",
		reason: expect.stringContaining("paced"),
	});
});

it("seeds a new route from its family and paces its shared subscription", async ({
	onTestFinished,
}) => {
	const now = Date.parse("2026-10-15T12:00:00Z");
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	onTestFinished(() => clock.mockRestore());
	const { context, unchecked, choose } = await routingSetup();
	const judge = vi.mocked(executeJevJudgment).mockClear();
	const astra = "codex/gpt-6.3-astra";
	const chooseAstra = (allowanceLeftPercent: number) =>
		choose({
			workItemId: "astra-task",
			tools: [
				threadTool(
					[
						{ model: astra, options: { reasoningEffort: "high" }, unitCost: 1 },
						frontier,
					],
					{
						load: load([
							capacity("codex", {
								allowanceLeftPercent,
								resetsAt: new Date(now + 6.3 * 86_400_000).toISOString(),
							}),
							null,
						]),
					},
				),
			],
		});
	// Cold-start judgment cannot put a paced route back in the running.
	expect((await chooseAstra(0)).selectedModel).toBe(frontier.model);
	for (let n = 0; n < 3; n++) {
		const finishedAt = new Date(now - n * 7 * 86_400_000).toISOString();
		await unchecked(() =>
			context.db.insert(workAttemptOutcomes).values([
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
			]),
		);
	}
	await refreshRoutingOutcomeSnapshots(context.db);
	expect(await chooseAstra(100)).toMatchObject({
		selectedModel: astra,
		scoring: {
			basis: "sampled",
			choices: expect.arrayContaining([
				expect.objectContaining({
					model: astra,
					attempts: 0,
					evidenceLevel: "family",
					// Results from one and two weeks ago receive half and quarter weight.
					expectedSuccess: expect.closeTo(0.733333, 5),
				}),
			]),
		},
	});
	expect((await chooseAstra(56)).selectedModel).toBe(frontier.model);
	expect(judge).not.toHaveBeenCalled();
});

it("opens the hard Claude route to general Work only while its allowance would go unused", async () => {
	const { choose } = await routingSetup();
	const general = { model: "opencode/azure/gpt-6.2-sol", unitCost: 0.13 };
	const hard = {
		model: "claudeAgent/claude-opus-5-6",
		options: { effort: "high" },
		difficulty: "hard" as const,
	};
	const pick = async (projectedLeftAtResetPercent: number, size?: string) => {
		const resetsAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
		return choose({
			size,
			allowancePacing: true,
			tools: [
				threadTool([general, hard], {
					load: {
						running: 0,
						waiting: 0,
						allowanceLeftPercent: null,
						resetsAt: null,
						recent: null,
						providerCapacity: [
							capacity("opencode/azure"),
							capacity("claudeAgent", {
								allowance: {
									state: "within_pace",
									observedAt: new Date().toISOString(),
									summary: "Weekly within pace",
									windows: [
										{
											window: "Weekly",
											state: "within_pace",
											usedPercent: 8,
											resetsAt,
											reservePercent: 15,
											todaySharePercent: 23,
											forecastTodayPercent: 1,
											burnPercentPerHour: 0.05,
											burnBasis: "blended",
											projectedLeftAtResetPercent,
											daysShort: 0,
											modelSpecific: false,
										},
									],
								},
							}),
						],
					},
				}),
			],
		});
	};
	expect((await pick(88)).selectedModel).toBe(hard.model);
	const reserved = {
		selectedModel: general.model,
		routeReason: {
			refused: [{ why: expect.stringContaining("reserved for hard Work") }],
		},
	};
	expect(await pick(20)).toMatchObject(reserved);
	expect(await pick(88, "small")).toMatchObject(reserved);
});

it("reserves the hard route for hard Work and prices it on Clef's cold menu", async () => {
	const { context, choose } = await routingSetup();
	const workItemId = "tiered-work";
	await context.db.insert(workItems).values(
		routingWork({
			id: workItemId,
			title: "Example Work",
		}),
	);
	const judge = vi.mocked(executeJevJudgment);
	judge.mockClear();
	judge.mockResolvedValue(null);
	const chooseTiered = (preferConfiguredOrder?: boolean) =>
		choose({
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
	expect(await chooseTiered()).toMatchObject({
		selectedModel: "codex/example-general",
		routeReason: {
			refused: [{ why: expect.stringContaining("reserved for hard Work") }],
		},
	});
	expect(judge).not.toHaveBeenCalled();

	await context.db
		.update(workItems)
		.set({ metadata: { complexity: "hard" } })
		.where(eq(workItems.id, workItemId));
	const hard = await chooseTiered();
	expect(hard).toMatchObject({
		selectedModel: "codex/example-general",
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
	expect((await chooseTiered(true)).selectedModel).toBe("codex/example-hard");
	expect(judge).toHaveBeenCalledTimes(1);
});

it("starts at the cheaper ladder route and only advances after an agent failure on this Work version", async () => {
	const { context, unchecked, choose } = await routingSetup();
	const workItemId = "ladder-work";
	const at = new Date().toISOString();
	await context.db.insert(workItems).values(
		routingWork({
			id: workItemId,
			title: "Example Work",
			version: 3,
			createdAt: at,
		}),
	);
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
	const chooseLadder = (allowance: number | null = null) =>
		choose({
			workItemId,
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
							capacity("claudeAgent", {
								allowanceLeftPercent: allowance,
								resetsAt: new Date(Date.now() + 6 * 86_400_000).toISOString(),
							}),
						]),
					},
				),
			],
		});
	expect((await chooseLadder()).selectedModel).toBe(cheap.model);
	const failed = (
		attemptNumber: number,
		dispatchVersion: number,
		failureSource: string,
	) =>
		unchecked(() =>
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
					routing: {
						executor: "t3",
						configuredModel: cheap.model,
						effort: null,
					},
				},
			}),
		);
	await failed(1, 2, "agent");
	expect((await chooseLadder()).selectedModel).toBe(cheap.model);
	await failed(2, 3, "runner");
	expect((await chooseLadder()).selectedModel).toBe(cheap.model);
	await failed(3, 3, "agent");
	expect(await chooseLadder()).toMatchObject({
		selectedModel: strong.model,
		reason: expect.stringContaining("Escalation step 2 of 2"),
	});

	await context.db
		.update(workItems)
		.set({ metadata: { complexity: "hard" }, version: 4 })
		.where(eq(workItems.id, workItemId));
	expect((await chooseLadder(0)).selectedModel).toBe(cheap.model);
	expect(await chooseLadder(100)).toMatchObject({
		selectedModel: hardStart.model,
		reason: expect.stringContaining(
			"Hard Work start within its paced allowance",
		),
	});
});

it("prices a Bedrock route with no results of its own at Bedrock rates", async () => {
	const { env, unchecked, context, choose } = await routingSetup();
	Object.assign(env, {
		TEDIX_FLEET_AUTHORITY_MODE: "co-located",
		AWS_BEDROCK_ACCOUNT_ID: "111111111111",
	});
	// Two Claude plan Haiku runs used 3,000 input and 400 output tokens in all.
	await unchecked(() =>
		context.db.insert(workAttemptOutcomes).values(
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
		),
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
	const tools = [
		threadTool([{ model: bedrock }, { model: "claudeAgent/claude-haiku-5-5" }]),
	];
	await choose({ tools });
	await refreshRoutingOutcomeSnapshots(context.db);
	const result = await choose({ tools });
	// 1,500 input * $1/M + 200 output * $5/M = $0.0025 per run.
	expect(
		result.scoring?.choices.find((choice) => choice.model === bedrock),
	).toMatchObject({
		attempts: 0,
		evidenceLevel: "family",
		expectedCostUsd: 0.0025,
	});
});

it("records the task features on the routing decision", async () => {
	const { context, choose } = await routingSetup();
	const features = { difficulty: "hard", area: "api", size: "large" } as const;
	vi.mocked(extractWorkTaskFeatures).mockResolvedValueOnce(features);
	const result = await choose({
		tools: [threadTool([cheap])],
	});
	const decision = (await context.db.select().from(routingDecisions)).find(
		({ id }) => id === result.decisionId,
	);
	expect(decision?.detail?.features).toEqual(features);
	// Production: a 5 s Clef timeout outlived the 1.8 s evidence cut by 6 s.
	const [, , , options] = vi.mocked(extractWorkTaskFeatures).mock.calls.at(-1)!;
	expect(options?.timeoutMs).toBeLessThanOrEqual(
		EVIDENCE_DEADLINE_MS + EVIDENCE_STATEMENT_GRACE_MS,
	);
});

it("refreshes outcome summaries off the choice and keeps the stored one when a refresh fails", async () => {
	// Production: the 20 s refresh during chooseTool stopped at its Postgres
	// budget (57014), so routing ran without fresh outcomes.
	const { context, unchecked, choose } = await routingSetup();
	await unchecked(() =>
		context.db
			.insert(workAttemptOutcomes)
			.values(outcome("stored", "codex/example", "low", "succeeded")),
	);
	const chooseStored = () => choose({ tools: [threadTool([cheap])] });
	const summarize = vi.mocked(summarizeRoutingOutcomes).mockClear();
	expect((await chooseStored()).scoring?.choices[0]?.attempts).toBe(0);
	expect(summarize).not.toHaveBeenCalled();
	expect(await refreshRoutingOutcomeSnapshots(context.db)).toEqual({
		refreshed: 1,
		failed: 0,
	});
	const finishedAt = new Date(Date.now() - 30_000).toISOString();
	await unchecked(() =>
		context.db.insert(workAttemptOutcomes).values({
			...outcome("later", "codex/example", "low", "succeeded"),
			finishedAt,
		}),
	);
	// A young snapshot is served as it is, so busy hours do not refresh each tick.
	expect((await chooseStored()).scoring?.choices[0]?.attempts).toBe(1);
	expect(await refreshRoutingOutcomeSnapshots(context.db)).toEqual({
		refreshed: 0,
		failed: 0,
	});
	await context.db
		.update(routingOutcomeSnapshots)
		.set({ computedAt: new Date(Date.now() - 16 * 60_000).toISOString() });
	// Reading the stale snapshot queues the refresh and still returns the old count.
	expect((await chooseStored()).scoring?.choices[0]?.attempts).toBe(1);
	summarize.mockRejectedValueOnce(
		Object.assign(new Error("canceling statement due to statement timeout"), {
			name: "PostgresError",
			code: "57014",
		}),
	);
	expect(await refreshRoutingOutcomeSnapshots(context.db)).toEqual({
		refreshed: 0,
		failed: 1,
	});
	expect((await chooseStored()).scoring?.choices[0]?.attempts).toBe(1);
	// The failed refresh keeps its lease, so the next tick does not retry it at once.
	expect(await refreshRoutingOutcomeSnapshots(context.db)).toEqual({
		refreshed: 0,
		failed: 0,
	});
});
