import type { RunnerPolicyRevision } from "@tedix/api-contract/schemas/runner-policy";
import type { ReportedProviderStatus } from "@tedix/api-contract/schemas/dispatcher-health";
import {
	ChooseWorkToolInputSchema,
	ChooseWorkToolResultSchema,
} from "@tedix/api-contract/schemas/work-tool-choice";
import {
	updateSource,
	writeDispatcherHealthSource,
	type DispatcherHealthSource,
} from "./dispatcher-health-source";
import { createFileWorkAttemptStore } from "./work-attempt-store";
import { creditPoolReading } from "@tedix/api-contract/utils/credit-pool-pacing";
import { pickRoute } from "@tedix/api-contract/utils/routing-score";
import { recordRouteResult } from "./lane-route-health";
import { machineAdmission } from "./scheduler-admission";
import { afterEach, expect, it, setSystemTime, spyOn } from "bun:test";
import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runnerChoice } from "./lane-dispatch-routing";
import { WorkRunner } from "./work-runner";
import type { ServeOptions } from "./lane-serve-options";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { ExecutorBudgets } from "./scheduler-budget";
import { unavailableBackoff } from "./scheduler-backoff";
import { LocalExecutorPaceError, type LocalExecutor } from "./lane-routing";
import { failOver } from "./runner-failover";
import type { RunnerDuty } from "./supervise-runner-schema";
import { testRoutingPolicy } from "./lane-routing.fixture";
import type { AgentFailure } from "./agent-adapter";
import { tickGatewayHost } from "./runner-tick";
import { readGatewayState } from "./tick-gateway-reads";
import { CliReadError } from "./hooks/cli-json-read";
const dirs: string[] = [];
afterEach(() => {
	for (const path of dirs.splice(0))
		rmSync(path, { recursive: true, force: true });
});
/** Clef's choice takes one pass and the launch the next. */
async function pass(dispatcher: {
	tick(): Promise<unknown>;
	drain(): Promise<unknown>;
}) {
	for (let n = 0; n < 2; n++) {
		await dispatcher.tick();
		await dispatcher.drain();
	}
}

function fixture(configured = true) {
	const dir = mkdtempSync(join(tmpdir(), "lane-route-integration-"));
	dirs.push(dir);
	const routingConfig = join(dir, "routing.json");
	if (configured)
		writeFileSync(routingConfig, JSON.stringify(testRoutingPolicy));
	const item: DispatchItem = {
		id: "11111111-1111-4111-8111-111111111111",
		title: "Inspect a widget",
		description: "Record findings",
		workKind: "research",
		disposition: "accepted",
		version: 1,
		projectId: "22222222-2222-4222-8222-222222222222",
		startAt: null,
		acceptanceContract: { version: 1, doneLooksLike: "Record findings" },
		metadata: { executor: "any-local" },
		accountableOwnerType: null,
		accountableOwnerId: null,
		attemptGrantCount: 0,
	};
	const options: ServeOptions = {
		executor: "any-local",
		...(configured ? { routingConfig } : {}),
		coordinated: false,
		acceptProposed: false,
		rules: "rules",
		repo: dir,
		scope: ["--workspace", "acme", "--organization", "org_acme"],
		once: true,
		install: false,
	};
	const control = {
		budgets: {} as ExecutorBudgets,
		localModelServers: [] as ReportedProviderStatus[],
		policy: undefined as
			| ((organization: string) => RunnerPolicyRevision | null)
			| undefined,
		preflightFailures: {} as Partial<Record<LocalExecutor, string>>,
		toolChoices: [] as ReturnType<typeof ChooseWorkToolInputSchema.parse>[],
		purposeBlocked: false,
		readiness: { ready: true } as {
			ready: boolean;
			state?: string;
			reassignmentWait?: string;
		},
		refuseNextMove: undefined as ((target: DispatchItem) => never) | undefined,
		turnFailure: undefined as AgentFailure | undefined,
		settlements: [] as Record<string, unknown>[],
		history: [] as Record<string, unknown>[],
		clefPick: undefined as LocalExecutor | undefined,
		clefModel: undefined as
			| ((
					input: ReturnType<typeof ChooseWorkToolInputSchema.parse>,
			  ) => string | null)
			| undefined,
		onChooseTool: undefined as (() => void) | undefined,
		completeOnSettle: false,
		attemptId: "44444444-4444-4444-8444-444444444444",
		admittedSession: undefined as string | undefined,
		conflictingSession: undefined as string | undefined,
		threads: [] as Array<{ executor: LocalExecutor; resume?: string }>,
		launches: [] as LocalExecutor[],
		events: [] as string[],
		comments: [] as string[],
		items: undefined as DispatchItem[] | undefined,
		fleet: [] as Record<string, unknown>[],
		onLaunch: undefined as ((executor: LocalExecutor) => void) | undefined,
	};
	const allItems = () => control.items ?? [item];
	const itemById = (id?: string) =>
		allItems().find((row) => row.id === id) ?? item;
	const duties: RunnerDuty[] = [];
	let sequence = 0;
	const create = (
		overrides: Partial<ServeOptions> = {},
		directoryOverride?: string,
	) => {
		const config = { ...options, ...overrides };
		const directory =
			directoryOverride ??
			(overrides.executor ? join(dir, overrides.executor) : dir);
		mkdirSync(directory, { recursive: true });
		return new WorkRunner(config, directory, {
			machineAdmission: machineAdmission({
				directory: join(dir, "machine-admission"),
				configRoot: dir,
				freeDiskBytes: () => Number.MAX_SAFE_INTEGER,
				memory: () => ({ availableBytes: 64 * 1024 ** 3, pressure: "normal" }),
			}),
			runners: () => duties,
			createHeartbeat: () => async () => ({
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			}),
			createStepSender: () => async () => ({ accepted: 0, pending: [] }),
			waitForIdentity: async () => undefined,
			observe: async () => {},
			health: () => [],
			darkWake: () => false,
			freeDiskBytes: () => Number.MAX_SAFE_INTEGER,
			available: () => ({ available: true }),
			preflight: async (executor) => control.preflightFailures[executor],
			discoverLocalModelServers: async () => control.localModelServers,
			modelCatalog: async () => undefined,
			devinAvailability: () => ({ available: true }),
			budgets: () => control.budgets,
			baseCommit: () => "a".repeat(40),
			landedCommits: async () => [],
			workCommits: async () => [],
			unpushedCommits: async () => [],
			t3Threads: {
				list: async () => [],
				archive: async () => false,
				delete: async () => {},
			},
			cleanup: () => false,
			hasRepository: () => true,
			// The routing fixture creates directories without Git metadata.
			refreshRetainedCheckout: async () => undefined,
			provision: (_source, destination) => {
				mkdirSync(destination, { recursive: true });
				return destination;
			},
			t3Probe: async () => ({
				environmentId: "build-mac",
				capabilities: [],
				providers: [
					{ id: "opencode", available: true, headroom: () => undefined },
				],
			}),
			prepareHostedSession: async (_executor, { model, resume }) => {
				return {
					thread: {
						id: resume?.sessionId ?? "33333333-3333-4333-8333-000000000001",
						cliVersion: "1.2.3",
					},
					model: model!.slice(model!.indexOf("/") + 1),
					modelProvider: model!.split("/")[0]!,
					openSession: async () => {
						throw new Error("Launch is stubbed by this routing test");
					},
				};
			},
			thread: async (_repo, executor, model, resume) => {
				control.threads.push({ executor, resume });
				return {
					thread: {
						id:
							resume ??
							(executor === "opencode"
								? "ses_0123456789abABCDEFGHIJKLMN"
								: `33333333-3333-4333-8333-${String(++sequence).padStart(12, "0")}`),
						cliVersion: "1.2.3",
					},
					model: model?.slice(model.indexOf("/") + 1) ?? "test-model",
					modelProvider:
						executor === "opencode"
							? (model?.split("/")[0] ?? "example")
							: "test-provider",
					...(executor === "codex"
						? {
								agent: {
									structuredResult: true,
									close: async () => {},
									steer: async () => {},
									interrupt: async () => {},
								} as never,
							}
						: {}),
				};
			},
			cli: async <T>(args: string[], env: NodeJS.ProcessEnv): Promise<T> => {
				const verb = args[5]!;
				if (verb === "runner-policy-get")
					return {
						current:
							control.policy?.(args[args.indexOf("--organization") + 1]!) ??
							null,
					} as T;
				control.events.push(verb);
				let response: unknown = {};
				if (verb === "list") {
					const query = JSON.parse(args[args.indexOf("--input") + 1]!);
					const executors = Array.isArray(query.executor)
						? query.executor
						: [query.executor];
					const matches = allItems().filter(
						(row) =>
							executors.includes(
								String(row.executorId ?? row.metadata?.executor),
							) &&
							(!query.idPrefix || row.id.startsWith(query.idPrefix)),
					);
					const offset = query.offset ?? 0;
					const end = offset + (query.limit ?? 100);
					response = {
						data: matches.slice(offset, end),
						pagination: { hasMore: end < matches.length },
					};
				}
				if (verb === "choose-tool") {
					const input = ChooseWorkToolInputSchema.parse(
						JSON.parse(args[args.indexOf("--input") + 1]!),
					);
					control.toolChoices.push(input);
					// Without a configured pick Clef takes the first offered tool.
					const executor = control.clefPick ?? input.tools[0]?.executor;
					if (!input.shadow) control.onChooseTool?.();
					const tool = input.tools.find((row) => row.executor === executor);
					if (!tool) throw new Error("Configured tool was not offered to Clef");
					const chosenModel = control.clefModel?.(input);
					const settings =
						chosenModel !== undefined
							? tool.menu?.find(({ model }) => model === chosenModel)
							: tool.menu?.[0];
					response = ChooseWorkToolResultSchema.parse({
						status: "ok",
						executor,
						...(settings && {
							selectedModel: settings.model,
							effort:
								settings.options?.reasoningEffort ??
								settings.options?.effort ??
								settings.effort ??
								null,
							selectionConfidence: 1,
						}),
						confidence: 0.9,
						probabilities: null,
						model: "clef",
						latencyMs: 10,
						reason: null,
					});
				}
				if (verb === "edit") {
					const input = JSON.parse(args[args.indexOf("--input") + 1]!);
					const target = itemById(args[6]);
					const refusal = control.refuseNextMove;
					if (refusal) {
						control.refuseNextMove = undefined;
						refusal(target);
					}
					if (
						(target.executorId ?? target.metadata?.executor) !==
						input.idleReassignment.fromExecutor
					)
						throw new Error("Stale assignment");
					target.executorType = input.executorReference.type;
					target.executorId = input.executorReference.id;
					target.metadata = {
						...target.metadata,
						idleReassignment: {
							reason: "chosen",
							version: target.version,
							detail: input.idleReassignment.detail,
							routingPick: input.idleReassignment.routingPick,
						},
					};
					response = structuredClone(target);
				}
				if (verb === "runner-health-list") response = { data: control.fleet };
				if (verb === "comment")
					control.comments.push(args[args.indexOf("--body") + 1]!);
				if (verb === "get")
					response = { workItem: itemById(args[6]), comments: [] };
				if (verb === "attempts")
					response = { data: control.history, nextCursor: null };
				if (verb === "attempts-projection" || verb === "readiness-projection") {
					const { workItemIds } = JSON.parse(
						args[args.indexOf("--input") + 1]!,
					) as { workItemIds: string[] };
					response =
						verb === "attempts-projection"
							? {
									pages: workItemIds.map((id) => ({
										workItemId: id,
										data: control.history,
										nextCursor: null,
									})),
								}
							: {
									data: workItemIds.map((id) => ({
										workItem: itemById(id),
										readiness: control.purposeBlocked
											? {
													ready: false,
													gates: [
														{
															gate: "purpose",
															evaluation: "failed",
															detail: "Missing purpose",
														},
													],
												}
											: control.readiness,
									})),
								};
				}
				if (verb === "runner-rules-skill")
					response = {
						entry: {
							id: "rules",
							revision: 1,
							content: "Keep scope",
							lifecycleState: "active",
						},
					};
				if (verb === "readiness") response = { ready: true };
				if (verb === "runner-rules")
					response = { rules: { content: "Own the Attempt", version: 1 } };
				if (verb === "settle")
					control.settlements.push(
						JSON.parse(args[args.indexOf("--input") + 1]!),
					);
				if (
					verb === "settle" &&
					(control.clefPick || control.completeOnSettle)
				) {
					response = {
						workItem: {
							...itemById(args[6]),
							disposition: "completed",
							completedAt: new Date().toISOString(),
						},
					};
				}
				if (verb === "start") {
					if (
						args[4] === "agent" &&
						env.TEDIX_AGENT_SESSION === control.conflictingSession
					)
						throw new CliReadError(
							"A session key is immutable: model changed",
							"immutable_session_conflict",
						);
					if (args[4] === "work")
						control.admittedSession = env.TEDIX_AGENT_SESSION;
					const target = itemById(args[6]);
					response =
						args[4] === "agent"
							? { principalKey: "local-acme" }
							: {
									workItem: {
										...target,
										orgId: "55555555-5555-4555-8555-555555555555",
									},
									attempt: {
										id: control.attemptId,
										executorId: "local-acme",
										expiresAt: new Date(Date.now() + 300000).toISOString(),
									},
								};
				}
				return response as T;
			},
			writeLaneCredential: async ({ sessionKey, principalKey }) => {
				if (
					sessionKey !== control.admittedSession ||
					principalKey !== "local-acme"
				)
					throw new Error("Credential issued before admission");
				return {
					principalKey: "local-acme",
					expiresAt: Date.now() + 120_000,
					usableUntil: Date.now() + 400_000,
				};
			},
			launch: async (args, deps) => {
				const executor = args[args.indexOf("--executor") + 1] as LocalExecutor;
				control.launches.push(executor);
				control.onLaunch?.(executor);
				const workItemId = args[args.indexOf("--work-item") + 1]!;
				const target = itemById(workItemId);
				const at = new Date().toISOString();
				const result = JSON.stringify({
					outcome: "completed",
					workItemId: target.id,
					workVersion: target.version,
					contractVersion: target.acceptanceContract!.version,
					outcomeText: target.acceptanceContract!.doneLooksLike,
				});
				const resultPath = deps?.nativeAgent?.outputPath;
				if (executor === "codex" && resultPath)
					writeFileSync(resultPath, result);
				deps?.onTelemetry?.(
					{
						executor,
						model: "test-model",
						provider: "test-provider",
						reasoningEffort: null,
						brief: "",
						startedAt: at,
						heartbeatAt: at,
						finishedAt: at,
						outcome: control.turnFailure ? "failed" : "succeeded",
						finalMessage:
							control.turnFailure?.message ?? `TEDIX_LANE_RESULT ${result}`,
						tools: {},
						usage: null,
						shas: [],
						workItems: [],
						corrections: [],
						source: "wrapper",
					},
					control.turnFailure,
				);
				return control.turnFailure ? 1 : 0;
			},
		});
	};
	const receiptPath = join(dir, `${item.id}-1.json`);
	const retry = () => {
		const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
		receipt.recheckAt = 0;
		writeFileSync(receiptPath, JSON.stringify(receipt));
	};
	return { dir, item, control, create, receiptPath, retry, duties };
}

const organizationRouting = {
	version: testRoutingPolicy.version,
	nearLimitPercent: testRoutingPolicy.nearLimitPercent,
	signalMaxAgeMs: testRoutingPolicy.signalMaxAgeMs,
	rules: testRoutingPolicy.rules,
};

function policyRevision(
	policy: Omit<RunnerPolicyRevision["policy"], "runners">,
	revision = 1,
): RunnerPolicyRevision {
	return {
		revision,
		updatedAt: "2026-11-30T12:20:00.000Z",
		updatedBy: "owner",
		policy: { runners: ["any-local"], ...policy },
	};
}

it("saves peer availability and budgets when an agent check throws", async () => {
	const f = fixture();
	const runner = f.create();
	spyOn(runner.deps, "devinAvailability").mockImplementation(async () => {
		throw new Error("Sandbox status check timed out");
	});
	runner.availability.codex = { available: false, reason: "Previous failure" };
	f.control.budgets.codex = {
		observedAt: Date.now(),
		source: "native",
		remainingPercent: 80,
	};

	expect(await readGatewayState(tickGatewayHost(runner))).toBe(true);
	expect(runner.availability.devin).toEqual({
		available: false,
		reason: "Agent check failed: Sandbox status check timed out",
	});
	expect(runner.availability.codex.available).toBe(true);
	expect(
		JSON.parse(readFileSync(join(f.dir, "budgets.state"), "utf8")),
	).toMatchObject({
		codex: f.control.budgets.codex,
	});
	expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
		"devin: Agent check failed: Sandbox status check timed out",
	);
});

it("settles an exhausted OpenCode session-store failure as infrastructure", async () => {
	const f = fixture();
	f.control.clefPick = "opencode";
	f.control.turnFailure = {
		kind: "session_store_unavailable",
		phase: "turn",
		retryable: false,
		message: "Failed to execute statement",
	};

	await pass(f.create());

	expect(f.control.settlements).toMatchObject([
		{
			metadata: {
				failureCategory: "session_store_unavailable",
				failureClass: "environment",
				failureSource: "runner",
				failureStep: "agent_result",
			},
		},
	]);
});

it("logs a route backoff at two infrastructure failures and retries the Work on another route", async () => {
	const f = fixture();
	f.control.clefPick = "opencode";
	f.control.onLaunch = (executor) => {
		if (executor !== "opencode") return;
		if (f.control.launches.length === 2) f.control.clefPick = undefined;
		throw new Error(
			"Failed to execute statement: SQLITE_BUSY_RECOVERY, SQL: SELECT private_value",
		);
	};
	for (const suffix of ["4", "5"]) {
		f.control.attemptId = `44444444-4444-4444-8444-44444444444${suffix}`;
		await pass(f.create());
		f.retry();
	}

	f.control.attemptId = "44444444-4444-4444-8444-444444444446";
	f.control.completeOnSettle = true;
	await pass(f.create());
	expect(f.control.launches).toEqual(["opencode", "opencode", "codex"]);
	expect(
		f.control.toolChoices.filter(({ shadow }) => !shadow).at(-1)?.tools,
	).not.toContainEqual(expect.objectContaining({ executor: "opencode" }));
	const log = readFileSync(join(f.dir, "dispatcher.log"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const skip = log.find(({ event }) => event === "route-backoff");
	expect(skip?.reason).toContain(
		"Skipped opencode / example/general: infrastructure backoff",
	);
	expect(skip?.reason).toContain("The SQLite database was busy");
	expect(JSON.stringify(log)).not.toContain("private_value");
});

it("discards Clef's pick when a peer records a backoff while Clef is answering", async () => {
	const f = fixture();
	f.control.clefPick = "opencode";
	f.control.onChooseTool = () => {
		const now = Date.now();
		for (const attemptId of ["prior-one", "prior-two"]) {
			recordRouteResult(
				f.dir,
				{
					itemId: f.item.id,
					version: f.item.version,
					phase: "settled",
					attemptId,
					outcome: "failed",
					routing: { executor: "opencode", configuredModel: "example/general" },
					failure: {
						source: "runner",
						category: "runner_error",
						step: "execution",
					},
				},
				now,
			);
		}
		f.control.clefPick = undefined;
		f.control.onChooseTool = undefined;
	};
	const runner = f.create();
	await runner.tick();
	await runner.drain();
	expect(f.control.events).not.toContain("edit");
	f.control.completeOnSettle = true;
	await pass(runner);
	expect(f.control.launches).toEqual(["codex"]);
});

it("admits a pinned OpenCode local model outside the menu only where it is offered", async () => {
	const { item, control, dir, create, receiptPath } = fixture(false);
	const slug = "qwen/example-4b";
	const model = `lmstudio/${slug}`;
	item.metadata = {
		...item.metadata,
		laneDispatch: { executor: "opencode", model },
	};
	control.policy = () =>
		policyRevision({
			routing: {
				...organizationRouting,
				tools: {
					opencode: {
						strengths: "Coding",
						menu: [{ model: "example/general" }],
					},
				},
			},
			providers: {
				"opencode/lmstudio": {
					name: "LM Studio",
					kind: "local",
					enabled: true,
					billing: "Local",
					efforts: [],
					models: {},
				},
			},
		});

	await pass(create({}, join(dir, "without-model")));
	expect(control.admittedSession).toBeUndefined();

	control.localModelServers = [
		{
			id: "opencode/lmstudio",
			name: "LM Studio",
			connected: true,
			models: [{ id: slug, contextLength: 32_768 }],
		},
	];
	control.completeOnSettle = true;
	await pass(create());
	expect(control.admittedSession).toStartWith("opencode:");
	expect(JSON.parse(readFileSync(receiptPath, "utf8")).routing).toMatchObject({
		configuredModel: model,
		modelProvider: "lmstudio",
		model: slug,
	});
});

it("applies an organization policy edit on the next poll without crossing organizations", async () => {
	const f = fixture(false);
	const makeRevision = (revision: number, executor: "codex" | "claude-code") =>
		policyRevision(
			{
				routing: {
					...organizationRouting,
					rules: [
						{
							name: "default",
							tags: [],
							sizes: [],
							risks: [],
							routes: [{ executor }],
						},
					],
				},
			},
			revision,
		);
	let acme = makeRevision(1, "codex");
	const other = makeRevision(1, "claude-code");
	f.control.policy = (organization) =>
		organization === "org_acme" ? acme : other;
	const primary = f.create();
	const secondary = f.create(
		{ scope: ["--workspace", "acme", "--organization", "org_other"] },
		join(f.dir, "other"),
	);
	await pass(primary);
	// Each organization sees the Work as Auto, as it would on its own server.
	f.item.executorId = "any-local";
	await pass(secondary);

	acme = makeRevision(2, "claude-code");
	f.control.items = [
		{
			...f.item,
			id: "11111111-1111-4111-8111-111111111112",
			executorId: "any-local",
			metadata: {},
		},
	];
	await pass(primary);
	expect(f.control.threads.map(({ executor }) => executor)).toEqual([
		"codex",
		"claude-code",
		"claude-code",
	]);
});
it("reaps only canonically expired dead runs before resuming their retained worktree", async () => {
	const { dir, item, control, create, receiptPath, retry } = fixture();
	const repo = join(dir, "runs", "prior", "repo");
	mkdirSync(repo, { recursive: true });
	const session = "codex:33333333-3333-4333-8333-000000000001";
	writeFileSync(
		receiptPath,
		JSON.stringify({
			itemId: item.id,
			version: item.version,
			phase: "running",
			attemptId: "prior-attempt",
			session,
			repo,
			baseCommit: "a".repeat(40),
		}),
	);
	control.history = [
		{ id: "prior-attempt", outcome: "expired", externalSessionKey: session },
	];
	const dispatcher = create();
	await pass(dispatcher);
	expect(control.threads).toHaveLength(0);
	expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({
		phase: "deferred",
		outcome: "expired",
	});
	retry();
	await pass(dispatcher);
	expect(control.threads[0]?.resume).toBe(session.slice("codex:".length));
	expect(JSON.parse(readFileSync(receiptPath, "utf8")).repo).toBe(repo);
});
it("checks purpose once per Auto revision, including after a restart", async () => {
	const f = fixture();
	f.control.purposeBlocked = true;
	await pass(f.create());
	await pass(f.create());
	expect(
		f.control.events.filter((event) => event === "readiness-projection"),
	).toHaveLength(1);
	expect(f.control.toolChoices).toHaveLength(0);
	f.item.version++;
	f.control.purposeBlocked = false;
	await pass(f.create());
	expect(f.control.toolChoices.length).toBeGreaterThan(0);
});
it("keeps a newer handoff instead of sending expired Work back to the other runner", async () => {
	const f = fixture();
	const { id, version } = f.item;
	const attemptId = "44444444-4444-4444-8444-444444444444";
	const pick = {
		executor: "codex",
		model: "general-example",
		effort: null,
		decider: "Clef",
		reason: "Available",
	};
	const handoff = {
		version,
		to: "codex",
		reason: "chosen",
		at: new Date().toISOString(),
		routingPick: pick,
	};
	f.item.executorId = "codex";
	f.item.metadata = { idleReassignment: handoff };
	writeFileSync(
		join(f.dir, "tool-choices.state"),
		JSON.stringify([
			[
				id + ":" + version + ":" + attemptId,
				{ ...pick, executor: "claude-code" },
			],
		]),
	);
	f.control.clefPick = "claude-code";
	const runner = f.create();
	await readGatewayState(tickGatewayHost(runner));
	const previous = {
		itemId: id,
		version,
		phase: "deferred" as const,
		attemptId,
		outcome: "expired" as const,
		retentionSettledAt: Date.parse(handoff.at) - 1000,
	};
	expect(await runner.placement.chooseTool(f.item, previous)).toBe(false);
	expect(f.control.toolChoices).toHaveLength(0);
	previous.retentionSettledAt = Date.parse(handoff.at) + 1000;
	expect(
		runner.placement.routeWithPick(f.item, runner.policy, previous).route,
	).toBeUndefined();
});
it("switches immediately on weekly limits but only previews alternatives for a locked task", async () => {
	for (const locked of [false, true]) {
		const f = fixture();
		f.item.executorId = "codex";
		f.item.metadata = { onlyExecutor: locked };
		const runner = f.create({ executor: "codex" });
		await readGatewayState(tickGatewayHost(runner));
		runner.identityApprovals.opencode = "Approval needed";
		const paced = new LocalExecutorPaceError("limit", [
			"Codex is over its weekly pace line",
		]);
		const route = runner.offers.route.bind(runner.offers);
		const spy = spyOn(runner.offers, "route").mockImplementation(
			(item, executor, policy, options) => {
				if (executor === "codex") throw paced;
				return route(item, executor, policy, options);
			},
		);
		try {
			f.control.clefPick = "claude-code";
			if (locked) {
				await runner.placement.chooseTool(f.item);
				expect(f.control.toolChoices).toHaveLength(0);
				expect(f.control.comments.join(" ")).toMatch(
					/Automatic switching is off.*Claude Code.*weekly pace/,
				);
				expect(f.control.comments.join(" ")).not.toMatch(/opencode/i);
				expect(f.item.executorId).toBe("codex");
			} else {
				await failOver(runner, f.item, paced);
				expect(f.item.executorId).toBe("claude-code");
				expect(
					f.control.toolChoices.flatMap((c) => c.tools.map((t) => t.executor)),
				).not.toContain("opencode");
			}
		} finally {
			spy.mockRestore();
		}
	}
});
it("accepts a concurrent move to the chosen executor without repeating the edit", async () => {
	const f = fixture();
	f.control.clefPick = "codex";
	f.control.refuseNextMove = (target) => {
		target.executorId = "codex";
		throw new Error(
			"MCP tool error: CONFLICT: NOT_READY: Work executor changed before reassignment",
		);
	};
	const runner = f.create();
	await readGatewayState(tickGatewayHost(runner));
	const choice = await runner.placement.chooseTool({ ...f.item });
	expect(choice).toMatchObject({ executorId: "codex" });
	expect(f.control.events.filter((event) => event === "edit")).toHaveLength(1);
});
it("leaves one 'Clef chose' comment when a pick moves Work, and keeps the note when it does not", async () => {
	for (const assigned of ["any-local", "codex"]) {
		const f = fixture();
		f.item.executorId = assigned;
		f.control.clefPick = "codex";
		await pass(f.create());
		const detail = (f.item.metadata?.idleReassignment as { detail?: string })
			?.detail;
		expect(detail ?? "").not.toContain("Clef chose");
		expect(f.control.comments).toEqual([
			expect.stringMatching(/^Clef chose [^\n:]+\.\nRunner choice: /),
		]);
		expect(f.control.comments[0]).not.toMatch(/usd|scoring|chosen"/i);
		// A restarted runner has only this comment to resume the pick from.
		expect(
			runnerChoice(
				[{ body: f.control.comments[0]!, createdAt: "2026-10-01" }],
				f.item.version,
			),
		).toMatchObject({ selected: { executor: "codex" } });
	}
});
it.each([
	["any-local", { ready: false, state: "approval_blocked" }],
	["any-local", { ready: false, reassignmentWait: "Waiting on a handoff" }],
	["codex", { ready: false, state: "approval_blocked" }],
])("waits before asking Clef for %s Work (%p)", async (assigned, readiness) => {
	const f = fixture();
	f.item.executorId = assigned;
	f.control.clefPick = "codex";
	f.control.readiness = readiness;
	const runner = f.create();
	await pass(runner);
	await pass(runner);
	expect(f.control.toolChoices).toHaveLength(0);
	expect(f.control.events).not.toContain("edit");
	expect(f.control.events).not.toContain("start");
	if ("reassignmentWait" in readiness)
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			readiness.reassignmentWait,
		);
	f.control.readiness = { ready: true };
	await pass(runner);
	expect(f.control.toolChoices.filter((choice) => !choice.shadow)).toHaveLength(
		1,
	);
	expect(f.item.executorId).toBe("codex");
	expect(f.control.events).toContain("start");
});

it("keeps ready Work on its own tool, and starts it, if a handoff opens during routing", async () => {
	const f = fixture();
	f.item.executorId = "opencode";
	f.control.clefPick = "codex";
	f.control.onChooseTool = () => {
		f.control.readiness = {
			ready: true,
			reassignmentWait: "Reassignment is waiting on a handoff",
		};
		f.control.clefPick = undefined;
	};
	await pass(f.create());
	const offers = f.control.toolChoices.filter((choice) => !choice.shadow);
	expect(offers).toHaveLength(2);
	expect(offers[1]!.tools.map(({ executor }) => executor)).toEqual([
		"opencode",
	]);
	expect(f.control.events).not.toContain("edit");
	expect(f.item.executorId).toBe("opencode");
	expect(f.control.events).toContain("start");
});

it("keeps a refused assignment across restarts and retries the move only on a new revision", async () => {
	const f = fixture();
	f.item.executorId = "opencode";
	f.control.clefPick = "codex";
	f.control.refuseNextMove = () => {
		throw new Error(
			"MCP tool error: CONFLICT: NOT_READY: Work changed, is held, or is waiting for a person; assignment preserved",
		);
	};
	await pass(f.create());
	const moves = () =>
		f.control.events.filter((event) => event === "edit").length;
	expect(moves()).toBe(1);
	// Neither elapsed time, new listing fields nor a changed menu lift a refusal.
	f.item.startAt = new Date(Date.now() - 60_000).toISOString();
	f.control.preflightFailures["claude-code"] = "Signed out";
	const tomorrow = Date.now() + 24 * 60 * 60_000;
	const clock = spyOn(Date, "now").mockReturnValue(tomorrow);
	try {
		await pass(f.create());
		expect(moves()).toBe(1);
	} finally {
		clock.mockRestore();
	}
	expect(f.item.executorId).toBe("opencode");
	f.item.version++;
	await pass(f.create());
	expect(moves()).toBe(2);
	expect(f.item.executorId).toBe("codex");
});
function runnerDuty(
	executor: RunnerDuty["executor"],
	repo: string,
	project?: string,
): RunnerDuty {
	return {
		workspace: "acme",
		organization: "org_acme",
		executor,
		repo,
		...(project ? { project } : {}),
		coordinated: true,
		acceptProposed: false,
		enabled: true,
	};
}
it("leaves Work of a project with its own repository to that project's runner", async () => {
	const f = fixture();
	f.item.metadata = { executor: "codex" };
	const ops = runnerDuty("codex", "/runners/ops", f.item.projectId!);
	f.duties.push(runnerDuty("codex", f.dir), ops);
	const general = f.create({ executor: "codex", repo: f.dir });
	await pass(general);
	expect(f.control.launches).toEqual([]);

	// A project runner that is off serves nothing: the same revision starts here.
	ops.enabled = false;
	await pass(general);
	expect(f.control.launches).toEqual(["codex"]);
});
it("offers Clef only the executors with a runner for a project that has its own runners", async () => {
	const f = fixture();
	// Codex uses the source checkout; only Claude Code and a scoped any-local
	// runner have the project's own checkout.
	f.duties.push(
		runnerDuty("codex", "/runners/source"),
		runnerDuty("claude-code", "/runners/ops", f.item.projectId!),
		runnerDuty("any-local", "/runners/ops", f.item.projectId!),
	);
	await f.create({ project: f.item.projectId!, repo: "/runners/ops" }).tick();
	// The live ask and its shadow both leave Codex out.
	expect(
		new Set(
			f.control.toolChoices.flatMap(({ tools }) =>
				tools.map(({ executor }) => executor),
			),
		),
	).toEqual(new Set(["claude-code"]));
});

it.each([
	{ name: "general", usePool: true },
	{ name: "mechanical", size: "small", usePool: true },
	{ name: "hard", size: "large", usePool: false },
	{ name: "exhausted", spend: 10, usePool: false },
	{ name: "Azure first", bedrockFirst: false, usePool: false },
	{ name: "larger success gap", successes: 69, usePool: false },
])(
	"scores the runner's daily credit route against Azure: $name",
	async ({
		size = "medium",
		spend = 0.44,
		successes = 74,
		bedrockFirst = true,
		usePool,
	}) => {
		const f = fixture(false);
		f.item.workKind = "coding";
		f.item.metadata = { ...f.item.metadata, size };
		const executor = "t3";
		const bedrock = "opencode/amazon-bedrock/us.anthropic.claude-sonnet-5-5";
		const azure = "opencode/azure/gpt-6.2-sol";
		const models = bedrockFirst ? [bedrock, azure] : [azure, bedrock];
		f.control.clefPick = executor;
		f.control.policy = () =>
			policyRevision({
				routing: {
					...organizationRouting,
					tools: {
						[executor]: {
							strengths: "Coding",
							menu: models.map((model) => ({ model })),
						},
					},
					rules: [
						{
							name: "coding",
							tags: [],
							sizes: [],
							risks: [],
							routes: models.map((model) => ({ executor, model })),
						},
					],
				},
			});
		const now = Date.parse("2026-12-20T15:36:00Z");
		const pool = creditPoolReading(
			"bedrock",
			"Bedrock",
			{
				originalUsd: 2_000,
				expiresAt: "2026-12-31T00:00:00Z",
				budget: { period: "day", usd: 10 },
				balance: { remainingUsd: 1_775, asOf: "2026-12-20T14:00:00Z" },
			},
			now,
			{ sinceBalanceUsd: spend, inWindowUsd: spend },
		);
		f.control.clefModel = (input) => {
			const offered =
				input.tools.find((tool) => tool.executor === executor)?.menu ?? [];
			return pickRoute({
				choices: offered.map(({ model }) => ({
					key: model,
					tool: executor,
					model,
					effort: null,
					unitCost: model === bedrock ? 0.3 : 0.555,
					...(model === bedrock && { creditPool: pool }),
				})),
				outcomes: [
					{ model: bedrock, successes },
					{ model: azure, successes: 81 },
				].map((row) => ({
					...row,
					tool: executor,
					effort: null,
					attempts: 100,
					weightedAttempts: 100,
					weightedSuccesses: row.successes,
					costMicros: 0,
					pricedAttempts: 0,
				})),
				providers: {},
				allowancePacing: input.allowancePacing,
				preferBudgetedCredits: input.workKind === "coding",
				hardWork: input.size === "large",
				now,
			}).chosen;
		};
		const runner = f.create();
		await readGatewayState(tickGatewayHost(runner));
		const choice = await runner.placement.chooseTool(f.item);
		expect(choice).toMatchObject({
			executorId: executor,
			metadata: {
				idleReassignment: { routingPick: { model: usePool ? bedrock : azure } },
			},
		});
	},
);

it("offers stored Bedrock routes and resumes the retained T3 thread", async () => {
	const f = fixture(false);
	f.item.orgId = "55555555-5555-4555-8555-555555555555";
	const executor = "t3";
	const sonnet = "opencode/amazon-bedrock/us.anthropic.claude-sonnet-5-5";
	const azure = "opencode/azure/gpt-6-luna";
	const opus = "opencode/amazon-bedrock/us.anthropic.claude-opus-5-5";
	f.control.clefPick = executor;
	f.control.policy = () =>
		policyRevision({
			routing: {
				...organizationRouting,
				sharedAccountSlots: {
					bedrock: {
						routes: ["opencode/amazon-bedrock", "t3/opencode/amazon-bedrock"],
						maxRunning: 1,
					},
				},
				tools: {
					[executor]: {
						strengths: "Runs provider models",
						menu: [
							{ model: sonnet, difficulty: "general" },
							{ model: azure, difficulty: "general" },
							{ model: opus, difficulty: "hard" },
						],
					},
				},
				rules: [
					{
						name: "hard",
						tags: [],
						sizes: [],
						risks: ["high"],
						routes: [{ executor, model: opus, tier: "hard" }],
					},
					{
						name: "general",
						tags: [],
						sizes: [],
						risks: [],
						routes: [
							{ executor, model: sonnet, tier: "general" },
							{ executor, model: azure, tier: "general" },
						],
					},
				],
			},
		});

	const threadId = "33333333-3333-4333-8333-000000000099";
	writeFileSync(
		f.receiptPath,
		JSON.stringify({
			itemId: f.item.id,
			version: f.item.version,
			phase: "preparing",
			session: `t3:${threadId}`,
		}),
	);
	await pass(f.create());
	expect(f.control.admittedSession).toBe(`t3:${threadId}`);
	expect(
		JSON.parse(readFileSync(f.receiptPath, "utf8")).sharedAccountSlot,
	).toBe(JSON.stringify([f.item.orgId, "bedrock"]));

	expect(
		f.control.toolChoices.map(({ allowancePacing, shadow, tools }) => ({
			allowancePacing,
			shadow: shadow === true,
			models: tools
				.find((tool) => tool.executor === executor)
				?.menu?.map(({ model }) => model),
		})),
	).toEqual([
		{ allowancePacing: true, shadow: false, models: [sonnet, azure] },
		{
			allowancePacing: true,
			shadow: true,
			models: [sonnet, azure, opus],
		},
	]);
});

it.each(["before scoring", "at the final claim"] as const)(
	"spills to another route when a shared account fills %s",
	async (whenFull) => {
		const f = fixture(false);
		const orgId = "55555555-5555-4555-8555-555555555555";
		f.item.orgId = orgId;
		const executor = "t3";
		const bedrock = "opencode/amazon-bedrock/us.anthropic.claude-sonnet-5-5";
		const azure = "opencode/azure/gpt-6-luna";
		const routes = [bedrock, azure].map(
			(model) =>
				({
					executor,
					model,
					tier: "general",
				}) as const,
		);
		const pool = { routes: ["t3/opencode/amazon-bedrock"], maxRunning: 1 };
		f.control.clefPick = executor;
		f.control.policy = () =>
			policyRevision({
				routing: {
					...organizationRouting,
					routeOffer: "rules",
					sharedAccountSlots: { bedrock: pool },
					rules: [{ name: "general", tags: [], sizes: [], risks: [], routes }],
				},
			});

		const runner = f.create();
		const guard = runner.deps.machineAdmission;
		const peerPath = join(f.dir, "peer.json");
		const reserve = guard.reserve.bind(guard);
		const peer = reserve(peerPath);
		const fillAccount = () => {
			expect(
				peer.claimExecutor?.(executor, undefined, {
					key: JSON.stringify([orgId, "bedrock"]),
					name: "bedrock",
					cap: 1,
				}),
			).toBeNull();
		};
		try {
			if (whenFull === "before scoring") {
				fillAccount();
			} else {
				spyOn(guard, "reserve").mockImplementationOnce((path, continuing) => {
					const reservation = reserve(path, continuing);
					if (reservation.claimExecutor) {
						const claim = reservation.claimExecutor;
						reservation.claimExecutor = (...args) => {
							fillAccount();
							return claim(...args);
						};
					}
					return reservation;
				});
				await pass(runner);
				expect(f.control.launches).toEqual([]);
				expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
					"Shared account bedrock run cap reached (1/1)",
				);
			}

			await pass(runner);
			const menus = f.control.toolChoices.map(({ tools }) =>
				tools[0]?.menu?.map(({ model }) => model),
			);
			expect(menus).toEqual(
				whenFull === "before scoring" ? [[azure]] : [[bedrock, azure], [azure]],
			);
			expect(
				JSON.parse(readFileSync(f.receiptPath, "utf8")).routing,
			).toMatchObject({
				configuredModel: azure,
			});
			expect(f.control.launches).toEqual([executor]);
		} finally {
			peer.release?.();
		}
	},
);

it("replaces a held T3 thread registered under another route's model", async () => {
	const f = fixture(false);
	f.item.orgId = "55555555-5555-4555-8555-555555555555";
	const executor = "t3";
	const azure = "opencode/azure/gpt-6-luna";
	f.control.clefPick = executor;
	f.control.policy = () =>
		policyRevision({
			routing: {
				...organizationRouting,
				tools: {
					[executor]: {
						strengths: "Runs provider models",
						menu: [{ model: azure, difficulty: "general" }],
					},
				},
				rules: [
					{
						name: "general",
						tags: [],
						sizes: [],
						risks: [],
						routes: [{ executor, model: azure, tier: "general" }],
					},
				],
			},
		});
	const held = "t3:33333333-3333-4333-8333-000000000099";
	f.control.conflictingSession = held;
	writeFileSync(
		f.receiptPath,
		JSON.stringify({
			itemId: f.item.id,
			version: f.item.version,
			phase: "preparing",
			session: held,
		}),
	);
	await pass(f.create());
	expect(f.control.admittedSession).toBe(
		"t3:33333333-3333-4333-8333-000000000001",
	);
});

it("moves Work off an executor no runner serves, after saying why", async () => {
	const f = fixture();
	f.item.executorId = "claude-code";
	f.item.executorType = "external_agent";
	f.item.dispatchState = "ready";
	f.item.metadata = {};
	const report = (silentMinutes: number) => ({
		executor: "claude-code",
		running: silentMinutes > 0,
		stale: silentMinutes > 0,
		reportedAt: new Date(Date.now() - silentMinutes * 60_000).toISOString(),
	});
	// Gone just now: the Work says why, and waits.
	f.control.fleet = [report(0)];
	await pass(f.create({ executor: "codex" }));
	expect(f.item.executorId).toBe("claude-code");
	expect(f.control.comments).toEqual([
		expect.stringContaining("runner is serving"),
	]);
	// Silent for longer than the wait: it moves to a serving tool.
	f.control.fleet = [report(30)];
	await pass(f.create({ executor: "codex" }));
	expect(f.item.executorId).toBe("codex");
});

it("leaves Work to its session on this Mac for ten minutes after an outage", async () => {
	const f = fixture();
	const configDir = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = f.dir;
	try {
		const scope = ["--workspace", "acme", "--organization", "org_acme"];
		const lapsed = { ...f.item };
		const idle = { ...f.item, id: "66666666-6666-4666-8666-666666666666" };
		f.control.items = [lapsed, idle];
		const minutesAgo = (minutes: number) =>
			new Date(Date.now() - minutes * 60_000).toISOString();
		createFileWorkAttemptStore().set(
			{
				workspace: "acme",
				actor: "credential",
				agentSession: "claude-code:77777777-7777-4777-8777-777777777777",
				workItemId: lapsed.id,
			},
			f.control.attemptId,
			Date.parse(minutesAgo(42)),
		);
		// The runner last reached Tedix 47 minutes ago, then restarted.
		const contact = (patch: Partial<DispatcherHealthSource>) => {
			writeDispatcherHealthSource(f.dir, { scope, executor: "any-local" });
			updateSource(f.dir, patch, process.pid);
			writeDispatcherHealthSource(f.dir, { scope, executor: "any-local" });
		};
		contact({ contact: { at: minutesAgo(47) } });
		await pass(f.create());
		expect([lapsed.executorId, idle.executorId]).toEqual([undefined, "codex"]);
		// Ten minutes after the return the item is anybody's again.
		contact({
			contact: {
				at: minutesAgo(0),
				gap: { from: minutesAgo(58), to: minutesAgo(11) },
			},
		});
		await pass(f.create());
		expect(lapsed.executorId).toBe("codex");
	} finally {
		if (configDir === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = configDir;
	}
});

it("counts runs that fail together in one agent outage as one lane pause", () => {
	const now = Date.parse("2026-12-15T03:43:00Z");
	const first = unavailableBackoff(undefined, now);
	const budget = unavailableBackoff(first, now + 1_000);
	expect(budget.backoffUntil).toBe(first.backoffUntil);
	// The next outage after the pause ends lengthens it.
	expect(unavailableBackoff(budget, now + 61_000).backoffUntil).toBe(
		now + 61_000 + 120_000,
	);
});
/** Work already placed on a multi-agent app with a saved choice, as a held request finds it. */
function heldOnHostedTool() {
	const f = fixture(false);
	const model = "opencode/example/general";
	const routes = [
		{ executor: "t3" as const, model },
		{ executor: "codex" as const, model: "general-example" },
	];
	f.control.policy = () =>
		policyRevision({
			routing: {
				...organizationRouting,
				tools: {
					t3: { strengths: "Runs provider models", menu: [{ model }] },
					codex: {
						strengths: "Coding",
						menu: [{ model: "general-example" }],
					},
				},
				rules: [{ name: "general", tags: [], sizes: [], risks: [], routes }],
			},
		});
	f.item.executorId = "t3";
	f.item.metadata = {
		idleReassignment: {
			version: f.item.version,
			to: "t3",
			reason: "chosen",
			at: new Date().toISOString(),
			routingPick: {
				executor: "t3",
				model,
				effort: null,
				decider: "Clef",
				reason: "Available",
			},
		},
	};
	f.control.clefPick = "codex";
	return f;
}
it("reads runner health and agent availability before a held request after a restart picks a tool", async () => {
	for (const onlyExecutor of [false, true]) {
		const f = heldOnHostedTool();
		f.item.metadata = { ...f.item.metadata, onlyExecutor };
		const runner = f.create();
		// A pass and the request start together on a new runner.
		const handled = runner.startRequested(f.item.id);
		await Promise.all([handled, runner.tick()]);
		await runner.drain();
		expect(await handled).toBe(true);
		expect(f.control.toolChoices).toHaveLength(0);
		expect(f.control.events).not.toContain("edit");
		expect(f.control.launches).toEqual(["t3"]);
	}
});
it("leaves a held request to the next pass while runner health cannot be read", async () => {
	const f = heldOnHostedTool();
	const runner = f.create();
	const health = spyOn(runner.deps, "health").mockImplementation(() => {
		throw new Error("Runner health unavailable");
	});
	expect(await runner.startRequested(f.item.id)).toBe(true);
	expect(f.control.toolChoices).toHaveLength(0);
	expect(f.control.events).not.toContain("edit");
	expect(f.control.events).not.toContain("start");
	health.mockRestore();
	expect(await runner.startRequested(f.item.id)).toBe(true);
	await runner.drain();
	expect(f.control.events).not.toContain("edit");
	expect(f.control.launches).toEqual(["t3"]);
	// A warm runner reads nothing again and starts nothing twice.
	const reads = spyOn(runner, "readGatewayState");
	expect(await runner.startRequested(f.item.id)).toBe(true);
	await runner.drain();
	expect(reads).not.toHaveBeenCalled();
	expect(f.control.launches).toEqual(["t3"]);
});
it("keeps a waiting run a new runner cannot read health for, and recovers it once", async () => {
	for (const unread of ["cooldown", "health read"] as const) {
		const f = fixture(false);
		const runner = f.create();
		const guard = runner.deps.machineAdmission;
		const receipt = (folder: string, n: number) => {
			mkdirSync(folder, { recursive: true });
			const path = join(
				folder,
				`${n}1111111-1111-4111-8111-111111111111-1.json`,
			);
			writeFileSync(
				path,
				JSON.stringify({ phase: "admitted", attemptId: f.control.attemptId }),
			);
			return path;
		};
		const peer = join(f.dir, "peer");
		const first = receipt(peer, 1);
		const own = receipt(join(f.dir), 2);
		const other = receipt(peer, 3);
		let now = Date.now();
		const nextStep = () => setSystemTime(new Date((now += 30_000)));
		setSystemTime(new Date(now));
		expect(guard.resumeStep(first)).toBeNull();
		expect(guard.resumeStep(own)).toContain("one every");
		const recover = spyOn(runner.recovery, "recoverOrphan").mockImplementation(
			async () => {
				expect(guard.resumeStep(own)).toBeNull();
			},
		);
		const blocked =
			unread === "cooldown"
				? spyOn(runner.deps, "gatewayCooldownUntil").mockImplementation(
						() => Date.now() + 60_000,
					)
				: spyOn(runner.deps, "health").mockImplementation(() => {
						throw new Error("Runner health unavailable");
					});
		nextStep();
		await runner.startWaiting();
		await runner.startWaiting();
		expect(recover).not.toHaveBeenCalled();
		expect(guard.waitingResumes().has(own)).toBe(true);
		// Another runner's run does not wait behind one that cannot be tried.
		expect(guard.reserve(join(peer, "new.json")).token).toBeString();
		nextStep();
		expect(guard.resumeStep(other)).toBeNull();
		blocked.mockRestore();
		nextStep();
		await runner.startWaiting();
		await runner.startWaiting();
		expect(recover).toHaveBeenCalledTimes(1);
		expect(guard.waitingResumes().size).toBe(0);
		recover.mockRestore();
		setSystemTime();
	}
});
