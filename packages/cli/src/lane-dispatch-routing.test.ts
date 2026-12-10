import {
	organizationRunnerPolicySchema,
	platformRunnerPolicy,
	type LaneExecutionSettings,
	type OrganizationRunnerPolicy,
	type RunnerPolicyRevision,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	ChooseWorkToolInputSchema,
	ChooseWorkToolResultSchema,
} from "@tedix/api-contract/schemas/agent-turn-triage";
import { runLaneProcess } from "./lane-run";
import { machineAdmission } from "./lane-machine-admission";
import { runLaneRouting } from "./lane-routing-command";
import { afterEach, expect, it, spyOn } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	LaneDispatcher,
	dispatchSkip,
	type DispatchItem,
	parseServeOptions,
	type ServeOptions,
} from "./lane-serve";
import type {
	ExecutorBudgets,
	LocalExecutor,
	NativeModelCatalog,
} from "./lane-routing";
import type { RunnerDuty } from "./supervise-runners";
import { testRoutingPolicy } from "./lane-routing.fixture";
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

function fixture(configured = true, settings: LaneExecutionSettings = {}) {
	const dir = mkdtempSync(join(tmpdir(), "lane-route-integration-"));
	dirs.push(dir);
	const routingConfig = join(dir, "routing.json");
	const policy = structuredClone(testRoutingPolicy);
	Object.assign(policy.rules[2]!.routes[1]!, settings);
	writeFileSync(routingConfig, JSON.stringify(policy));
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
		inherited: undefined as OrganizationRunnerPolicy | undefined,
		policy: undefined as
			| ((organization: string) => RunnerPolicyRevision | null)
			| undefined,
		preflightFailures: {} as Partial<Record<LocalExecutor, string>>,
		modelCatalogs: {} as Partial<Record<LocalExecutor, NativeModelCatalog>>,
		toolChoices: [] as ReturnType<typeof ChooseWorkToolInputSchema.parse>[],
		message: "Verified",
		nativeError: undefined as Error | undefined,
		workError: undefined as Error | undefined,
		reassignErrors: new Map<string, Error>(),
		dispatchPageSize: 100,
		exit: 0,
		stopped: false,
		missing: false,
		history: [] as Record<string, unknown>[],
		clefPick: undefined as LocalExecutor | undefined,
		completeOnSettle: false,
		admittedSession: undefined as string | undefined,
		settledSession: undefined as string | undefined,
		threads: [] as Array<{
			executor: LocalExecutor;
			resume?: string;
			settings?: LaneExecutionSettings;
			model: string;
		}>,
		threadModel: undefined as
			| ((
					model: string | undefined,
					resume: string | undefined,
			  ) => string | undefined)
			| undefined,
		launches: [] as string[][],
		events: [] as string[],
		threadHostProviders: ["example"],
		threadHostAdmissions: [] as Array<{
			session?: string;
			threadHostThreadId?: string;
		}>,
		items: undefined as DispatchItem[] | undefined,
		onLaunch: undefined as
			| ((workItemId: string, args: string[]) => Promise<void> | void)
			| undefined,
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
		return new LaneDispatcher(config, directory, {
			machineAdmission: machineAdmission({
				directory: join(dir, "machine-admission"),
				configRoot: dir,
				memory: () => ({ availableBytes: 64 * 1024 ** 3, pressure: "normal" }),
			}),
			runners: () => duties,
			createHeartbeat: () => async () => ({
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			}),
			createStepSender: () => async () => ({ accepted: 0, pending: [] }),
			waitForIdentity: async () => undefined,
			observe: async (input) => {
				if (control.clefPick && input.harness === control.clefPick)
					expect(`${input.harness}:${input.sessionKey}`).toBe(
						control.admittedSession ?? "no admitted session",
					);
			},
			health: () => [],
			darkWake: () => false,
			freeDiskBytes: () => Number.MAX_SAFE_INTEGER,
			available: () => ({ available: true }),
			preflight: async (executor) => control.preflightFailures[executor],
			modelCatalog: async (executor) => control.modelCatalogs[executor],
			devinAvailability: () => ({ available: true }),
			budgets: () => control.budgets,
			baseCommit: () => "a".repeat(40),
			landedCommits: async () => [],
			workCommits: async () => [],
			unpushedCommits: async () => [],
			cleanup: () => false,
			hasRepository: () => true,
			provision: (_source, destination) => {
				mkdirSync(destination, { recursive: true });
				return destination;
			},
			threadHostProbe: async () => ({
				environmentId: "build-mac",
				capabilities: [],
				providers: control.threadHostProviders.map((id) => ({
					id,
					available: true,
					headroom: () => undefined,
				})),
			}),
			prepareHostedSession: async (_executor, { model }) => {
				control.events.push("native-thread-host");
				return {
					thread: {
						id: "33333333-3333-4333-8333-000000000001",
						cliVersion: "1.2.3",
					},
					model: model!.split("/")[1]!,
					modelProvider: model!.split("/")[0]!,
					openSession: async () => {
						throw new Error("Launch is stubbed by this routing test");
					},
				};
			},
			thread: async (_repo, executor, model, resume, _env, settings) => {
				control.events.push("native");
				if (control.nativeError) throw control.nativeError;
				const reported =
					control.threadModel?.(model, resume) ??
					model?.split("/").at(-1) ??
					"test-model";
				control.threads.push({ executor, resume, settings, model: reported });
				if (resume && control.missing) throw new Error("rollout not found");
				return {
					thread: {
						id:
							resume ??
							(executor === "opencode"
								? "ses_0123456789abABCDEFGHIJKLMN"
								: `33333333-3333-4333-8333-${String(++sequence).padStart(12, "0")}`),
						cliVersion: "1.2.3",
					},
					model: reported,
					modelProvider: executor === "opencode" ? "example" : "test-provider",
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
						inherited: control.inherited,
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
							executors.includes(row.executorId ?? row.metadata?.executor) &&
							(!query.idPrefix || row.id.startsWith(query.idPrefix)),
					);
					const offset = query.offset ?? 0;
					const end =
						offset + Math.min(query.limit ?? 100, control.dispatchPageSize);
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
					const tool = input.tools.find((row) => row.executor === executor);
					if (!tool) throw new Error("Configured tool was not offered to Clef");
					// Within a tool Clef prefers the setting under the least pace pressure.
					const pressure = tool.load?.pacePressure ?? [];
					const index = pressure.length
						? pressure.indexOf(Math.min(...pressure))
						: 0;
					const settings = tool.menu?.[index];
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
					const refusal = control.reassignErrors.get(target.id);
					if (refusal) throw refusal;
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
				if (verb === "get")
					response = { workItem: itemById(args[6]), comments: [] };
				if (verb === "attempts")
					response = { data: control.history, nextCursor: null };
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
				if (verb === "start" && args[4] !== "agent" && control.workError)
					throw control.workError;
				if (
					verb === "settle" &&
					(control.clefPick || control.completeOnSettle)
				) {
					control.settledSession = env.TEDIX_AGENT_SESSION;
					response = {
						workItem: {
							...itemById(args[6]),
							disposition: "completed",
							completedAt: new Date().toISOString(),
						},
					};
				}
				if (verb === "start") {
					if (args[4] === "work")
						control.admittedSession = env.TEDIX_AGENT_SESSION;
					if (
						args[4] === "work" &&
						env.TEDIX_AGENT_SESSION?.startsWith("thread-host:")
					) {
						const input = JSON.parse(args[args.indexOf("--input") + 1]!);
						control.threadHostAdmissions.push({
							session: env.TEDIX_AGENT_SESSION,
							threadHostThreadId: input.metadata.threadHostThreadId,
						});
					}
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
										id: "44444444-4444-4444-8444-444444444444",
										executorId: "local-acme",
										expiresAt: new Date(Date.now() + 300000).toISOString(),
									},
								};
				}
				return response as T;
			},
			writeLaneCredential: async ({ sessionKey }) => {
				if (sessionKey !== control.admittedSession)
					throw new Error("Credential issued before admission");
				return { principalKey: "local-acme", expiresAt: Date.now() + 120_000 };
			},
			launch: async (args, deps) => {
				control.events.push("launch");
				control.launches.push(args);
				if (deps?.configured) return runLaneProcess(args, deps);
				const workItemId = args[args.indexOf("--work-item") + 1]!;
				await control.onLaunch?.(workItemId, args);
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
				if (args[args.indexOf("--executor") + 1] === "codex" && resultPath)
					writeFileSync(resultPath, result);
				deps?.onTelemetry?.({
					executor: args[args.indexOf("--executor") + 1] as LocalExecutor,
					model: "test-model",
					provider: "test-provider",
					reasoningEffort: null,
					brief: "",
					startedAt: at,
					heartbeatAt: at,
					finishedAt: at,
					outcome: control.stopped
						? "stopped"
						: control.exit
							? "failed"
							: "succeeded",
					finalMessage: `${control.message}\nTEDIX_LANE_RESULT ${result}`,
					tools: {},
					usage: null,
					shas: [],
					workItems: [],
					corrections: [],
					source: "wrapper",
				});
				return control.exit;
			},
		});
	};
	const receiptPath = join(dir, `${item.id}-1.json`);
	const retry = () => {
		const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
		receipt.recheckAt = 0;
		writeFileSync(receiptPath, JSON.stringify(receipt));
		return receipt;
	};
	return { dir, item, control, create, receiptPath, retry, duties, options };
}
it("retains unconfigured automatic Work without native allocation or admission", async () => {
	const { control, create, receiptPath } = fixture(false);
	const dispatcher = create();
	await pass(dispatcher);
	expect(control.threads).toEqual([]);
	expect(control.launches).toEqual([]);
	expect(control.events).not.toContain("native");
	expect(control.events).not.toContain("start");
	// No eligible route means no Clef choice and no run record.
	expect(existsSync(receiptPath)).toBe(false);
	expect(control.events).not.toContain("choose-tool");
});

it("runs urgent Work on the inherited policy without a machine routing file", async () => {
	const f = fixture(false);
	f.control.inherited = platformRunnerPolicy;
	f.item.executorId = "codex";
	f.item.priority = "urgent";
	f.item.metadata = { size: "small" };
	const dispatcher = f.create({ executor: "codex" }, f.dir);
	await pass(dispatcher);
	expect(f.control.launches).toHaveLength(1);
	expect(JSON.parse(readFileSync(f.receiptPath, "utf8"))).toMatchObject({
		routing: {
			rule: "important",
			executor: "codex",
			effort: "high",
			policyRevision: 0,
		},
	});
	expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
		"routing: inherited platform default",
	);
});
it("does not fall back outside the OpenCode menu when no difficulty matches", async () => {
	const { dir, item, control, create } = fixture();
	item.metadata = { executor: "opencode" };
	const policy = structuredClone(testRoutingPolicy);
	Object.assign(policy, {
		tools: {
			opencode: {
				strengths: "Routine edits",
				menu: [{ model: "example/allowed", difficulty: "hard" }],
			},
		},
	});
	writeFileSync(join(dir, "routing.json"), JSON.stringify(policy));
	const dispatcher = create();
	await dispatcher.tick();
	await dispatcher.drain();
	expect(control.events).not.toContain("native");
	expect(control.events).not.toContain("start");
	expect(control.launches).toEqual([]);
});

it("allows configured IDs and attemptPricing in the organization runner policy while keeping commands on the machine", () => {
	const { budgetFiles: _budgetFiles, ...routing } = testRoutingPolicy;
	const runners = ["local-review" as const];
	const attemptPricing = {
		codex: { basis: "metered_rate" as const, rateScope: "org-openai-scope" },
		"claude-code": {
			basis: "subscription_share" as const,
			monthlyPriceUsd: 200,
			windowMinutes: 300,
		},
	};
	const parsed = organizationRunnerPolicySchema.parse({
		routing: { ...routing, attemptPricing },
		runners,
	});
	expect(parsed.runners).toEqual(runners);
	expect(parsed.routing.attemptPricing).toEqual(attemptPricing);
	expect(
		organizationRunnerPolicySchema.safeParse({
			routing: {
				...routing,
				executorDefinitions: {
					"local-review": {
						command: ["review-agent"],
						name: "Review agent",
						provider: "review",
						model: "default",
					},
				},
			},
			runners,
		}).success,
	).toBe(false);
});

it("applies an organization policy edit on the next poll without crossing organizations", async () => {
	const f = fixture(false);
	const makeRevision = (
		revision: number,
		executor: "codex" | "claude-code",
	): RunnerPolicyRevision => ({
		revision,
		updatedAt: "2026-11-30T12:20:00.000Z",
		updatedBy: "owner",
		policy: {
			routing: {
				version: 1,
				nearLimitPercent: 10,
				signalMaxAgeMs: 300_000,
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
			runners: ["any-local"],
		},
	});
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
	expect(f.control.threads.map(({ executor }) => executor)).toEqual([
		"codex",
		"claude-code",
	]);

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

it("caches the organization policy in lane-routing.json and stamps its revision on the receipt", async () => {
	const f = fixture(false);
	f.control.policy = (organization) =>
		organization === "org_acme"
			? {
					revision: 7,
					updatedAt: "2026-11-30T12:20:00.000Z",
					updatedBy: "owner",
					policy: {
						routing: {
							version: 1,
							nearLimitPercent: 10,
							signalMaxAgeMs: 300_000,
							attemptPricing: {
								codex: {
									basis: "metered_rate",
									rateScope: "org-codex-rates",
								},
							},
							rules: [
								{
									name: "default",
									tags: [],
									sizes: [],
									risks: [],
									routes: [{ executor: "codex" }],
								},
							],
						},
						runners: ["any-local"],
					},
				}
			: null;
	const dispatcher = f.create();
	await pass(dispatcher);
	const cached = JSON.parse(
		readFileSync(join(f.dir, "lane-routing.json"), "utf8"),
	) as {
		attemptPricing?: Record<string, unknown>;
		rules: { routes: { executor: string }[] }[];
	};
	expect(cached.rules[0]!.routes[0]!.executor).toBe("codex");
	expect(cached.attemptPricing).toEqual({
		codex: { basis: "metered_rate", rateScope: "org-codex-rates" },
	});
	expect(f.control.launches[0]).toContain("org-codex-rates");
	expect(JSON.parse(readFileSync(f.receiptPath, "utf8"))).toMatchObject({
		routing: { executor: "codex", policyRevision: 7 },
	});
});

it("passes the fallback route settings to native preparation and launch", async () => {
	const settings = { effort: "high", permission: { mode: "dontAsk" } } as const;
	const { control, create } = fixture(true, settings);
	control.preflightFailures.codex = "network check failed";
	const dispatcher = create();
	await pass(dispatcher);
	expect(control.threads.map(({ executor }) => executor)).toEqual([
		"claude-code",
	]);
	expect(control.launches).toHaveLength(1);
	expect(control.threads[0]!.settings).toMatchObject(settings);
	const args = control.launches[0]!;
	expect(args[args.indexOf("--reasoning") + 1]).toBe("high");
	expect(JSON.parse(args[args.indexOf("--permission") + 1]!)).toEqual(
		settings.permission,
	);
});
it("routes an any-local Work around a Codex cooldown and Claude allowance reserve and launches native OpenCode after admission", async () => {
	const { control, create } = fixture();
	for (const executor of ["codex", "claude-code"] as const)
		control.budgets[executor] = {
			source: "native",
			observedAt: Date.now(),
			remainingPercent: 1,
			...(executor === "codex" ? { backoffUntil: Date.now() + 60_000 } : {}),
		};
	const dispatcher = create();
	await pass(dispatcher);
	expect(control.threads[0]?.executor).toBe("opencode");
	const args = control.launches[0]!;
	expect(args).toContain("example/general");
	expect(control.events.indexOf("native")).toBeLessThan(
		control.events.indexOf("start"),
	);
	expect(control.events.lastIndexOf("start")).toBeLessThan(
		control.events.indexOf("launch"),
	);
});
it("persists rate-limit cooldown across restarts and routes the next turn elsewhere", async () => {
	const { control, create, retry } = fixture();
	control.message = "429 rate limit retry-after: 300";
	control.exit = 1;
	const first = create();
	await pass(first);
	const receipt = retry();
	expect(receipt.phase).toBe("deferred");
	control.history = [
		{
			id: receipt.attemptId,
			outcome: "failed",
			externalSessionKey: receipt.session,
		},
	];
	control.message = "Verified";
	control.exit = 0;
	const second = create();
	await pass(second);
	expect(control.threads.map((t) => t.executor)).toEqual([
		"codex",
		"claude-code",
	]);
});
it("resumes interrupted native state, allocating fresh only when that rollout is missing", async () => {
	const { control, create, retry, receiptPath } = fixture();
	control.stopped = true;
	control.exit = 1;
	const dispatcher = create();
	await pass(dispatcher);
	const receipt = retry();
	expect(receipt.outcome).toBe("expired");
	control.history = [
		{
			id: receipt.attemptId,
			outcome: "expired",
			externalSessionKey: receipt.session,
		},
	];
	control.stopped = false;
	control.exit = 0;
	control.missing = true;
	await pass(dispatcher);
	expect(control.threads[1]?.resume).toBe(
		receipt.session.slice("codex:".length),
	);
	expect(control.threads[2]?.resume).toBeUndefined();
	expect(JSON.parse(readFileSync(receiptPath, "utf8")).outcome).toBe(
		"succeeded",
	);
});
it("reaps only canonically expired dead runs before resuming their retained worktree", async () => {
	const { dir, control, create, receiptPath, retry } = fixture();
	const repo = join(dir, "runs", "prior", "repo");
	mkdirSync(repo, { recursive: true });
	const session = "codex:33333333-3333-4333-8333-000000000001";
	writeFileSync(
		receiptPath,
		JSON.stringify({
			itemId: "11111111-1111-4111-8111-111111111111",
			version: 1,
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
});

it("readmits with fresh identity when a rollout disappears after allocation", async () => {
	const { control, create, retry } = fixture();
	control.message = "rollout not found";
	control.exit = 1;
	const dispatcher = create();
	await pass(dispatcher);
	const receipt = retry();
	expect(receipt.phase).toBe("deferred");
	control.history = [
		{
			id: receipt.attemptId,
			outcome: "failed",
			externalSessionKey: receipt.session,
		},
	];
	control.message = "Verified";
	control.exit = 0;
	control.missing = true;
	await pass(dispatcher);
	expect(control.threads[1]?.resume).toBe(
		receipt.session.slice("codex:".length),
	);
	expect(control.threads[2]?.resume).toBeUndefined();
});

it("does not misclassify shared Work admission limits as executor quota", async () => {
	const { dir, control, create } = fixture();
	control.workError = new Error("429 shared Work admission rate limit");
	const dispatcher = create();
	await pass(dispatcher);
	expect(
		JSON.parse(readFileSync(join(dir, "budgets.state"), "utf8")).codex
			?.backoffUntil,
	).toBeUndefined();
});
it("records native allocation limits before any Work admission", async () => {
	const { dir, control, create } = fixture();
	control.nativeError = new Error("429 native rate limit");
	const dispatcher = create();
	await pass(dispatcher);
	expect(
		JSON.parse(readFileSync(join(dir, "budgets.state"), "utf8")).codex
			.backoffUntil,
	).toBeGreaterThan(Date.now());
	expect(control.events).not.toContain("start");
});

it("shares failed native setup with Auto selection and permits recovery after backoff", async () => {
	const f = fixture();
	autoItem(f.item);
	for (const executor of ["codex", "claude-code"] as const)
		f.duties.push(autoDuty(executor, f.dir));
	const root = join(f.dir, "dispatchers");
	const codexDirectory = join(root, "codex");
	const claudeDirectory = join(root, "claude");
	const codex = f.create(
		{ executor: "codex", coordinated: true },
		codexDirectory,
	);
	const claude = f.create(
		{ executor: "claude-code", coordinated: true },
		claudeDirectory,
	);
	// The first runner by name asks Clef for every eligible runner.
	f.control.clefPick = "codex";
	await claude.tick();
	await claude.drain();
	expect(f.item.executorId).toBe("codex");
	// Later choices take whichever runner is still offered.
	f.control.clefPick = undefined;
	f.control.nativeError = new SyntaxError("Unexpected token < in JSON");
	await pass(codex);
	expect(f.control.events).not.toContain("start");
	const state = JSON.parse(
		readFileSync(join(codexDirectory, "budgets.state"), "utf8"),
	);
	expect(state.codex.backoffKind).toBe("preparation");
	expect(state.codex.backoffUntil).toBeGreaterThan(Date.now());
	const failedAt = Date.now();
	const clock = spyOn(Date, "now");
	try {
		for (const seconds of [61, 182, 301]) {
			clock.mockReturnValue(failedAt + seconds * 1000);
			const path = join(codexDirectory, `${f.item.id}-1.json`);
			const receipt = JSON.parse(readFileSync(path, "utf8"));
			receipt.recheckAt = 0;
			writeFileSync(path, JSON.stringify(receipt));
			await pass(codex);
		}
		expect(f.item.executorId).toBe("claude-code");
		expect(f.control.events).not.toContain("start");
		f.control.nativeError = undefined;
		await pass(claude);
		expect(f.control.launches).toHaveLength(1);
		expect(f.control.threads.map((thread) => thread.executor)).toEqual([
			"claude-code",
		]);
		const latest = JSON.parse(
			readFileSync(join(codexDirectory, "budgets.state"), "utf8"),
		);
		clock.mockReturnValue(latest.codex.backoffUntil + 1);
		// A later Work is eligible for the recovered executor again.
		f.item.id = "44444444-4444-4444-8444-444444444444";
		f.item.executorId = "any-local";
		const recovered = f.create(
			{ executor: "codex", coordinated: true },
			codexDirectory,
		);
		await recovered.tick();
		await recovered.drain();
		await claude.tick();
		await claude.drain();
		expect(f.item.executorId).toBe("codex");
	} finally {
		clock.mockRestore();
	}
});

it("does not back off a successful result merely mentioning rate-limit handling", async () => {
	const { dir, control, create } = fixture();
	control.message = "Verified rate-limit handling";
	const dispatcher = create();
	await pass(dispatcher);
	expect(
		JSON.parse(readFileSync(join(dir, "budgets.state"), "utf8")).codex
			?.backoffUntil,
	).toBeUndefined();
});

it("keeps interrupted coding Work resumable without requiring a success commit", async () => {
	const { item, control, create, receiptPath } = fixture();
	item.workKind = "coding";
	control.stopped = true;
	control.exit = 1;
	const dispatcher = create();
	await pass(dispatcher);
	const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
	expect(receipt.outcome).toBe("expired");
	expect(receipt.phase).toBe("deferred");
	expect(receipt.note).not.toContain("No landed commit");
});
it("a stopping drain gives up at its deadline instead of holding the lane for a whole model turn", async () => {
	const { create } = fixture();
	const dispatcher = create();
	const running = (
		dispatcher as unknown as { running: Map<string, Promise<void>> }
	).running;
	const id = "33333333-3333-4333-8333-333333333333";
	running.set(id, new Promise<void>(() => {}));
	expect(await dispatcher.drain(20)).toBe(false);
	expect(dispatcher.inFlight()).toEqual([id]);
	running.clear();
	expect(await dispatcher.drain(20)).toBe(true);
});

it.each([false, true])(
	"coordinated runners select Auto once and admit only on the chosen runner (first preflight fails: %s)",
	async (preflightFails) => {
		const f = fixture();
		f.item.executorType = "external_agent";
		f.item.executorId = "any-local";
		f.item.dispatchState = "ready";
		for (const executor of ["codex", "claude-code"] as const)
			f.duties.push({
				workspace: "acme",
				organization: "org_acme",
				executor,
				repo: f.dir,
				coordinated: true,
				enabled: true,
				acceptProposed: false,
			});
		if (preflightFails)
			f.control.preflightFailures.codex = "network check failed";
		const chosen = preflightFails ? "claude-code" : "codex";
		const codex = f.create({ executor: "codex", coordinated: true });
		const claude = f.create({ executor: "claude-code", coordinated: true });
		await Promise.all([codex.tick(), claude.tick()]);
		expect(f.item.executorId).toBe(chosen);
		expect(f.item.metadata?.idleReassignment).toMatchObject({
			detail: expect.stringContaining("general"),
		});
		expect(f.control.events.filter((event) => event === "edit")).toHaveLength(
			1,
		);
		await Promise.all([codex.tick(), claude.tick()]);
		await Promise.all([codex.drain(), claude.drain()]);
		expect(f.control.launches).toHaveLength(1);
		expect(f.control.threads.map((thread) => thread.executor)).toEqual([
			chosen,
		]);
	},
);

const autoDuty = (executor: LocalExecutor, repo: string): RunnerDuty => ({
	workspace: "acme",
	organization: "org_acme",
	executor,
	repo,
	coordinated: true,
	enabled: true,
	acceptProposed: false,
});
it("skips an incapable Auto route and a refused Auto claim, then admits the next Auto item in the same pass", async () => {
	const f = fixture();
	autoItem(f.item);
	const needsOtherCapability = {
		...f.item,
		id: "11111111-1111-4111-8111-111111111112",
		requiredCapabilities: ["authenticated_desktop_ui"],
	};
	const ready = {
		...f.item,
		id: "11111111-1111-4111-8111-111111111113",
		requiredCapabilities: ["live_ui"],
	};
	const policy = structuredClone(testRoutingPolicy);
	policy.rules[2]!.routes[0]!.capabilities = ["live-ui"];
	writeFileSync(join(f.dir, "routing.json"), JSON.stringify(policy));
	f.control.dispatchPageSize = 2;
	f.control.items = [needsOtherCapability, f.item, ready];
	f.duties.push(autoDuty("codex", f.dir));
	f.control.reassignErrors.set(
		f.item.id,
		new Error("CONFLICT: NOT_READY: executor mismatch"),
	);
	const directory = join(f.dir, "codex");
	const runner = f.create({ executor: "codex", coordinated: true });
	await pass(runner);
	expect(
		f.control.launches.map((args) => args[args.indexOf("--work-item") + 1]),
	).toEqual([ready.id]);
	expect(needsOtherCapability.executorId).toBe("any-local");
	expect(f.control.events.filter((event) => event === "edit")).toHaveLength(2);
	// A refused claim leaves no receipt; the Work is chosen again later.
	const path = join(directory, `${f.item.id}-1.json`);
	expect(existsSync(path)).toBe(false);
	f.control.items = [f.item];
	const restarted = f.create({ executor: "codex", coordinated: true });
	await pass(restarted);
	expect(existsSync(path)).toBe(false);
	expect(f.control.launches).toHaveLength(1);
});

it("offers Clef a configured model through another provider from the harness's own model list", async () => {
	const f = fixture();
	autoItem(f.item);
	f.duties.push(autoDuty("opencode", f.dir));
	f.control.clefPick = "opencode";
	f.control.modelCatalogs.opencode = [
		{ provider: "example", models: ["general"] },
		{ provider: "other", models: ["general", "unrelated"] },
	];
	await f.create({ executor: "opencode", coordinated: true }).tick();
	const opencode = f.control.toolChoices[0]?.tools.find(
		(tool) => tool.executor === "opencode",
	);
	expect(opencode?.menu?.map((choice) => choice.model)).toEqual([
		"example/general",
		"other/general",
	]);
	// Each provider reports its own capacity.
	expect(
		opencode?.load?.providerCapacity?.map((capacity) => capacity?.provider),
	).toEqual(["example", "other"]);
});

const markAtCap = (directory: string, executor: LocalExecutor) =>
	writeFileSync(
		join(directory, `at-cap-${executor}.json`),
		JSON.stringify({
			itemId: "99999999-9999-4999-8999-999999999999",
			version: 1,
			phase: "running",
			session: `${executor}:33333333-3333-4333-8333-999999999999`,
		}),
	);
const autoItem = (item: DispatchItem) => {
	item.executorType = "external_agent";
	item.executorId = "any-local";
	item.dispatchState = "ready";
};

it("lists and launches Clef's configuration-only pick under the admitted Attempt", async () => {
	const f = fixture();
	autoItem(f.item);
	const executor = "local-review";
	const routingConfig = join(f.dir, "routing.json");
	const command = join(f.dir, "review-agent");
	const result = {
		outcome: "completed",
		workItemId: f.item.id,
		workVersion: f.item.version,
		contractVersion: f.item.acceptanceContract!.version,
		outcomeText: f.item.acceptanceContract!.doneLooksLike,
	};
	writeFileSync(
		command,
		`#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.2.3; exit 0; fi
set -eu
test "$#" = 4
test "$1 $2 $3 $4" = "--model review-model --effort high"
test "$TEDIX_EXTERNAL_AGENT" = local-acme
test -n "$TEDIX_LANE_AGENT_STORE"
ps -p "$PPID" -o command= | grep -F "\${TEDIX_AGENT_SESSION#*:}" > /dev/null
brief=$(cat)
printf '%s' "$brief" | grep -F "already holds Attempt 44444444-4444-4444-8444-444444444444" > /dev/null
printf '%s' "$brief" | grep -F "$TEDIX_AGENT_SESSION" > /dev/null
printf '%s\n' 'TEDIX_LANE_RESULT ${JSON.stringify(result)}'
`,
		{ mode: 0o700 },
	);
	writeFileSync(
		routingConfig,
		JSON.stringify({
			...testRoutingPolicy,
			executorDefinitions: {
				[executor]: {
					command: [command],
					name: "Review agent",
					provider: "review",
					model: "review-default",
					modelFlag: "--model",
					effortFlag: "--effort",
				},
			},
			tools: {
				codex: { strengths: "General-purpose coding" },
				[executor]: { strengths: "Inspecting widgets" },
			},
			rules: [
				{
					name: "default",
					tags: [],
					sizes: [],
					risks: [],
					routes: [
						{ executor: "codex" },
						{ executor, model: "review-model", effort: "high" },
					],
				},
			],
		}),
	);
	const log = spyOn(console, "log").mockImplementation(() => {});
	const previousConfig = process.env.TEDIX_CONFIG_DIR;
	const previousT3 = process.env.T3CODE_CLI_PATH;
	try {
		// The listing reads machine state and probes the thread host without a route to it.
		process.env.TEDIX_CONFIG_DIR = f.dir;
		process.env.T3CODE_CLI_PATH = join(f.dir, "missing-thread-host-cli");
		expect(
			await runLaneRouting(["--routing-config", routingConfig, "--json"]),
		).toBe(0);
		const listing = JSON.parse(log.mock.calls[0]![0]);
		expect(listing.routingSource).toBe("local-file");
		expect(listing.tools).toContainEqual(
			expect.objectContaining({
				executor,
				description: "Review agent: available",
			}),
		);
	} finally {
		log.mockRestore();
		if (previousConfig === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previousConfig;
		if (previousT3 === undefined) delete process.env.T3CODE_CLI_PATH;
		else process.env.T3CODE_CLI_PATH = previousT3;
	}
	expect(
		parseServeOptions(
			[
				"--workspace",
				"acme",
				"--organization",
				"org_acme",
				"--executor",
				executor,
				"--routing-config",
				routingConfig,
			],
			{},
		).executor,
	).toBe(executor);
	f.control.clefPick = executor;
	f.control.budgets = {
		codex: { source: "native", observedAt: Date.now(), remainingPercent: 20 },
		[executor]: {
			source: "native",
			observedAt: Date.now(),
			remainingPercent: 90,
		},
	};
	const dispatcher = f.create();
	await pass(dispatcher);
	expect(f.item.executorId).toBe(executor);
	// Reassignment and the following pass can run under different runners.
	if (f.control.launches.length === 0) {
		await pass(dispatcher);
	}
	expect(f.control.launches).toHaveLength(1);
	expect(f.control.events.indexOf("choose-tool")).toBeLessThan(
		f.control.events.indexOf("edit"),
	);
	expect(f.control.admittedSession).toStartWith(`${executor}:`);
	expect(f.control.settledSession).toBe(f.control.admittedSession);
	expect(JSON.parse(readFileSync(f.receiptPath, "utf8"))).toMatchObject({
		phase: "settled",
		outcome: "succeeded",
		telemetry: { executor, model: "review-model", provider: "review" },
	});
});

it("routes Auto to the sole eligible alternate when the preferred harness is at its cap", async () => {
	const f = fixture();
	autoItem(f.item);
	for (const executor of ["codex", "claude-code"] as const)
		f.duties.push(autoDuty(executor, f.dir));
	writeFileSync(
		join(f.dir, "routing.json"),
		JSON.stringify({
			...testRoutingPolicy,
			tools: {
				codex: { strengths: "large multi-file changes", maxRunning: 1 },
				"claude-code": { strengths: "careful edits" },
			},
		}),
	);
	const codex = f.create({ executor: "codex", coordinated: true });
	const claude = f.create({ executor: "claude-code", coordinated: true });
	for (const directory of [join(f.dir, "codex"), join(f.dir, "claude-code")])
		markAtCap(directory, "codex");
	await Promise.all([codex.tick(), claude.tick()]);
	expect(f.item.executorId).toBe("claude-code");
	expect(f.control.events.filter((event) => event === "edit")).toHaveLength(1);
	await Promise.all([codex.tick(), claude.tick()]);
	await Promise.all([codex.drain(), claude.drain()]);
	expect(f.control.launches).toHaveLength(1);
	expect(f.control.threads.map((thread) => thread.executor)).toEqual([
		"claude-code",
	]);
});

it("keeps Auto unassigned while every eligible harness is at its cap", async () => {
	const f = fixture();
	autoItem(f.item);
	for (const executor of ["codex", "claude-code"] as const)
		f.duties.push(autoDuty(executor, f.dir));
	writeFileSync(
		join(f.dir, "routing.json"),
		JSON.stringify({
			...testRoutingPolicy,
			tools: {
				codex: { strengths: "large multi-file changes", maxRunning: 1 },
				"claude-code": { strengths: "careful edits", maxRunning: 1 },
			},
		}),
	);
	const codex = f.create({ executor: "codex", coordinated: true });
	const claude = f.create({ executor: "claude-code", coordinated: true });
	for (const directory of [join(f.dir, "codex"), join(f.dir, "claude-code")]) {
		markAtCap(directory, "codex");
		markAtCap(directory, "claude-code");
	}
	await Promise.all([codex.tick(), claude.tick()]);
	await Promise.all([codex.tick(), claude.tick()]);
	expect(f.item.executorId).toBe("any-local");
	expect(f.control.events).not.toContain("edit");
	expect(f.control.events).not.toContain("choose-tool");
	expect(f.control.launches).toHaveLength(0);
	expect(f.control.threads).toHaveLength(0);
});

it("enforces the running cap on the fallback when tool selection fails", async () => {
	const f = fixture();
	autoItem(f.item);
	for (const executor of ["codex", "claude-code", "opencode"] as const)
		f.duties.push(autoDuty(executor, f.dir));
	writeFileSync(
		join(f.dir, "routing.json"),
		JSON.stringify({
			...testRoutingPolicy,
			tools: {
				codex: { strengths: "large multi-file changes", maxRunning: 1 },
				"claude-code": { strengths: "careful edits" },
				opencode: { strengths: "small routine edits" },
			},
		}),
	);
	const codex = f.create({ executor: "codex", coordinated: true });
	const claude = f.create({ executor: "claude-code", coordinated: true });
	for (const directory of [join(f.dir, "codex"), join(f.dir, "claude-code")])
		markAtCap(directory, "codex");
	await Promise.all([codex.tick(), claude.tick()]);
	expect(f.control.events).toContain("choose-tool");
	expect(f.item.executorId).toBe("claude-code");
	expect(f.control.events.filter((event) => event === "edit")).toHaveLength(1);
});

it("runs dispatch-plan pinned Work on its declared executor and model and skips it on other named lanes", async () => {
	const { item, control, create } = fixture();
	item.metadata = {
		...item.metadata,
		laneDispatch: { executor: "claude-code", model: "swe-2" },
	};
	// A named lane on a different harness refuses the pinned Work locally,
	// before any session or admission is attempted.
	const staleAssigned = {
		...item,
		metadata: {
			executor: "codex",
			laneDispatch: { executor: "claude-code", model: "swe-2" },
		},
	};
	expect(dispatchSkip(staleAssigned, [], "codex")).toBe(
		"Work requires claude-code on model swe-2",
	);
	expect(dispatchSkip(staleAssigned, [], "any-local")).toBeUndefined();
	// A second, unpinned Work on the same runner keeps normal routing.
	const unpinned = {
		...item,
		id: "44444444-4444-4444-8444-444444444444",
		metadata: { executor: "codex" },
	};
	expect(dispatchSkip(unpinned, [], "codex")).toBeUndefined();
	// The supporting any-local dispatcher routes the item to its declared model.
	const dispatcher = create();
	await pass(dispatcher);
	expect(control.threads.map((thread) => thread.executor)).toEqual([
		"claude-code",
	]);
	expect(control.threads[0]?.model).toBe("swe-2");
	expect(control.launches).toHaveLength(1);
});

it("routes credit-backed Work using recent metered receipts for each provider", async () => {
	const { control, create, dir, item, options } = fixture();
	item.metadata = { executor: "thread-host" };
	control.threadHostProviders = ["azure", "vertex"];
	const policy = structuredClone(testRoutingPolicy);
	const now = Date.now();
	const day = 86_400_000;
	const expiresAt = new Date(now + 5 * day).toISOString();
	policy.startupCredits = {
		"thread-host/azure": { balanceUsd: 50, expiresAt },
		"thread-host/vertex": { balanceUsd: 100, expiresAt },
	};
	policy.rules[2]!.routes = control.threadHostProviders.map((provider) => ({
		executor: "thread-host",
		model: `${provider}/test-model`,
	}));
	writeFileSync(options.routingConfig!, JSON.stringify(policy));
	const dispatcher = create({ executor: "thread-host" });
	const receipts = [
		{ provider: "azure", cost: 15, age: day / 2 },
		{ provider: "vertex", cost: 15, age: day / 2 },
		{ provider: "vertex", cost: 100, age: 2 * day },
		{ provider: "vertex", cost: 100, age: day / 2, subscription: true },
	];
	for (const [
		index,
		{ provider, cost, age, subscription },
	] of receipts.entries()) {
		const itemId = `22222222-2222-4222-8222-22222222222${index}`;
		writeFileSync(
			join(dir, "thread-host", `${itemId}-1.json`),
			JSON.stringify({
				itemId,
				version: 1,
				phase: "settled",
				outcome: "succeeded",
				attemptId: `33333333-3333-4333-8333-33333333333${index}`,
				routing: {
					executor: "thread-host",
					configuredModel: `${provider}/other-model`,
				},
				telemetry: { finishedAt: new Date(now - age).toISOString() },
				estimatedCostUsd: cost,
				...(subscription ? { pricing: { basis: "subscription_share" } } : {}),
			}),
		);
	}
	await pass(dispatcher);
	const receipt = JSON.parse(
		readFileSync(join(dir, "thread-host", `${item.id}-1.json`), "utf8"),
	);
	expect(receipt.routing).toMatchObject({
		configuredModel: "vertex/test-model",
		decider: "Clef",
	});
});

it("leaves Auto work to its project duty in another repository", async () => {
	const f = fixture();
	f.item.executorType = "external_agent";
	f.item.executorId = "any-local";
	f.item.dispatchState = "ready";
	f.duties.push(
		{
			workspace: "acme",
			organization: "org_acme",
			executor: "codex",
			repo: f.dir,
			coordinated: true,
			enabled: true,
			acceptProposed: false,
		},
		{
			workspace: "acme",
			organization: "org_acme",
			executor: "any-local",
			project: f.item.projectId!,
			repo: join(f.dir, "ops"),
			coordinated: false,
			enabled: true,
			acceptProposed: false,
		},
	);
	const runner = f.create({ executor: "codex", coordinated: true });
	await runner.tick();
	await runner.startRequested(f.item.id);
	await runner.drain();
	expect(f.control.events).not.toContain("edit");
	expect(f.control.launches).toHaveLength(0);
});

it("reloads routing changes from high to max for new admissions while keeping active work and last valid config during partial or invalid writes", async () => {
	const f = fixture(true, {
		effort: "high",
		permission: { mode: "dontAsk" },
	});
	const routingPath = join(f.dir, "routing.json");
	const makeItem = (id: string): DispatchItem => ({
		...structuredClone(f.item),
		id,
		executorType: "external_agent",
		executorId: "claude-code",
		metadata: { executor: "claude-code" },
	});
	const activeItem = makeItem("11111111-1111-4111-8111-111111111111");
	const partialItem = makeItem("22222222-2222-4222-8222-222222222222");
	const invalidItem = makeItem("33333333-3333-4333-8333-333333333333");
	const maxItem = makeItem("44444444-4444-4444-8444-444444444444");

	const launched = new Map<string, () => void>();
	const launchPromise = (id: string) =>
		new Promise<void>((resolve) => {
			launched.set(id, resolve);
		});
	let releaseActive!: () => void;
	const activeHold = new Promise<void>((resolve) => {
		releaseActive = resolve;
	});
	const launchedByItem = new Map<string, string[]>();
	f.control.onLaunch = async (workItemId, args) => {
		launchedByItem.set(workItemId, args);
		launched.get(workItemId)?.();
		if (workItemId === activeItem.id) await activeHold;
	};

	f.control.clefPick = "claude-code";
	const dispatcher = f.create({ executor: "claude-code" });
	const activeStarted = launchPromise(activeItem.id);
	f.control.items = [activeItem];
	await dispatcher.tick();
	await activeStarted;
	expect(dispatcher.inFlight()).toEqual([activeItem.id]);
	expect(
		launchedByItem.get(activeItem.id)![
			launchedByItem.get(activeItem.id)!.indexOf("--reasoning") + 1
		],
	).toBe("high");

	// Partial/truncated write preserves both the active attempt and the last valid policy.
	writeFileSync(routingPath, '{"version": 1, "rules": [{');
	const partialStarted = launchPromise(partialItem.id);
	f.control.items = [activeItem, partialItem];
	await dispatcher.tick();
	await partialStarted;
	expect(dispatcher.inFlight()).toContain(activeItem.id);
	expect(
		launchedByItem.get(partialItem.id)![
			launchedByItem.get(partialItem.id)!.indexOf("--reasoning") + 1
		],
	).toBe("high");

	// Semantically invalid write (max is unsupported by codex) also keeps the last valid policy.
	const invalidPolicy = structuredClone(testRoutingPolicy);
	invalidPolicy.rules[2]!.routes[0] = {
		...invalidPolicy.rules[2]!.routes[0]!,
		effort: "max",
	};
	writeFileSync(routingPath, JSON.stringify(invalidPolicy));
	const invalidStarted = launchPromise(invalidItem.id);
	f.control.items = [activeItem, partialItem, invalidItem];
	await dispatcher.tick();
	await invalidStarted;
	expect(dispatcher.inFlight()).toContain(activeItem.id);
	expect(
		launchedByItem.get(invalidItem.id)![
			launchedByItem.get(invalidItem.id)!.indexOf("--reasoning") + 1
		],
	).toBe("high");

	// Valid replacement of the running rule from High to Max applies to new admissions only.
	const maxPolicy = structuredClone(testRoutingPolicy);
	maxPolicy.rules[2]!.routes[1] = {
		...maxPolicy.rules[2]!.routes[1]!,
		effort: "max",
		permission: { mode: "dontAsk" },
	};
	writeFileSync(routingPath, JSON.stringify(maxPolicy));
	const maxStarted = launchPromise(maxItem.id);
	f.control.items = [activeItem, partialItem, invalidItem, maxItem];
	await dispatcher.tick();
	await maxStarted;
	expect(dispatcher.inFlight()).toContain(activeItem.id);
	expect(
		launchedByItem.get(maxItem.id)![
			launchedByItem.get(maxItem.id)!.indexOf("--reasoning") + 1
		],
	).toBe("max");
	expect(f.control.threads.map((thread) => thread.settings?.effort)).toEqual([
		"high",
		"high",
		"high",
		"max",
	]);

	// Active attempt remains uninterrupted and completes cleanly when released.
	releaseActive();
	expect(await dispatcher.drain()).toBe(true);
	expect(dispatcher.inFlight()).toEqual([]);
	expect(
		launchedByItem.get(activeItem.id)![
			launchedByItem.get(activeItem.id)!.indexOf("--reasoning") + 1
		],
	).toBe("high");
});

it("reloads routing changes before a direct startRequested admission", async () => {
	const f = fixture(true, {
		effort: "high",
		permission: { mode: "dontAsk" },
	});
	f.item.executorType = "external_agent";
	f.item.executorId = "claude-code";
	f.item.metadata = { executor: "claude-code" };
	f.control.clefPick = "claude-code";
	const dispatcher = f.create({ executor: "claude-code" });

	const updated = structuredClone(testRoutingPolicy);
	updated.rules[2]!.routes[1] = {
		...updated.rules[2]!.routes[1]!,
		effort: "max",
		permission: { mode: "dontAsk" },
	};
	writeFileSync(join(f.dir, "routing.json"), JSON.stringify(updated));

	await dispatcher.startRequested(f.item.id);
	await dispatcher.drain();
	expect(f.control.threads).toHaveLength(1);
	expect(f.control.threads[0]!.settings?.effort).toBe("max");
	const args = f.control.launches[0]!;
	expect(args[args.indexOf("--reasoning") + 1]).toBe("max");
});

const pinRouting = (
	dir: string,
	workModels: Array<{ workItemId: string; executor: string; model: string }>,
) => {
	const path = join(dir, "routing.json");
	const policy = JSON.parse(readFileSync(path, "utf8"));
	policy.workModels = workModels;
	writeFileSync(path, JSON.stringify(policy));
	return policy;
};

it("runs a model-pinned Work item on its exact executor with the pinned model", async () => {
	const { dir, item, control, create } = fixture();
	item.executorId = "devin";
	item.metadata = { ...item.metadata, requiresRepository: false };
	pinRouting(dir, [
		{
			workItemId: item.id,
			executor: "devin",
			model: "claude-opus-5-5-medium",
		},
	]);
	const dispatcher = create({ executor: "devin" });
	await pass(dispatcher);
	expect(control.threads.map((thread) => thread.executor)).toEqual(["devin"]);
	expect(control.launches).toHaveLength(1);
	const args = control.launches[0]!;
	expect(args[args.indexOf("--model") + 1]).toBe("claude-opus-5-5-medium");
});

it("fails closed without a native session when a pinned Work item reaches another executor", async () => {
	const { dir, item, control, create } = fixture();
	item.executorId = "codex";
	pinRouting(dir, [
		{
			workItemId: item.id,
			executor: "devin",
			model: "claude-opus-5-5-medium",
		},
	]);
	const dispatcher = create({ executor: "codex" });
	await pass(dispatcher);
	expect(control.threads).toHaveLength(0);
	expect(control.launches).toHaveLength(0);
	expect(control.events).not.toContain("native");
	expect(control.events).not.toContain("start");
	const receipt = JSON.parse(
		readFileSync(join(dir, "codex", `${item.id}-1.json`), "utf8"),
	);
	expect(receipt.phase).toBe("deferred");
	expect(receipt.note).toContain("pins its model to devin");
});

const interruptedPinRun = async (
	f: ReturnType<typeof fixture>,
	model?: (
		model: string | undefined,
		resume: string | undefined,
	) => string | undefined,
) => {
	const { dir, item, control, create } = f;
	item.executorId = "devin";
	item.metadata = { ...item.metadata, requiresRepository: false };
	pinRouting(dir, [
		{
			workItemId: item.id,
			executor: "devin",
			model: "claude-opus-5-5-medium",
		},
	]);
	control.stopped = true;
	control.exit = 1;
	const laneDir = join(dir, "devin");
	const dispatcher = create({ executor: "devin" }, laneDir);
	const receiptFile = join(laneDir, `${item.id}-1.json`);
	await dispatcher.tick();
	await dispatcher.drain();
	const receipt = JSON.parse(readFileSync(receiptFile, "utf8"));
	expect(receipt.outcome).toBe("expired");
	control.history = [
		{
			id: receipt.attemptId,
			outcome: "expired",
			externalSessionKey: receipt.session,
		},
	];
	control.stopped = false;
	control.exit = 0;
	control.threadModel = model;
	receipt.recheckAt = 0;
	writeFileSync(receiptFile, JSON.stringify(receipt));
	await dispatcher.tick();
	await dispatcher.drain();
	return { receipt };
};

it("resumes a pinned Work item's session that still reports the pinned model", async () => {
	const f = fixture();
	const { control } = f;
	const { receipt } = await interruptedPinRun(f);
	// The retained session reported the pinned model and was resumed.
	expect(control.threads).toHaveLength(2);
	expect(control.threads[1]?.executor).toBe("devin");
	expect(control.threads[1]?.resume).toBe(
		receipt.session.slice("devin:".length),
	);
	expect(control.threads[1]?.model).toBe("claude-opus-5-5-medium");
	const args = control.launches.at(-1)!;
	expect(args[args.indexOf("--model") + 1]).toBe("claude-opus-5-5-medium");
});

it("starts a fresh pinned session when a retained session reports another model", async () => {
	const f = fixture();
	const { control } = f;
	// The retained session kept its earlier model: it is not continued.
	const { receipt } = await interruptedPinRun(f, (_model, resume) =>
		resume ? "unpinned-model" : undefined,
	);
	expect(control.threads).toHaveLength(3);
	expect(control.threads[1]?.resume).toBe(
		receipt.session.slice("devin:".length),
	);
	expect(control.threads[1]?.model).toBe("unpinned-model");
	expect(control.threads[2]?.resume).toBeUndefined();
	expect(control.threads[2]?.model).toBe("claude-opus-5-5-medium");
	const args = control.launches.at(-1)!;
	expect(args[args.indexOf("--model") + 1]).toBe("claude-opus-5-5-medium");
});

it("runs tiered thread-host Work on its routed model when routing passes over its model pin", async () => {
	// Work 23f392ac: a pin to a model no route lists refused every session.
	const { control, create, dir, item, options } = fixture();
	item.metadata = { executor: "thread-host" };
	const policy = structuredClone(testRoutingPolicy);
	policy.rules[2]!.routes = (["mechanical", "general", "hard"] as const).map(
		(tier) => ({ executor: "thread-host", model: "example/test-model", tier }),
	);
	policy.workModels = [
		{
			workItemId: item.id,
			executor: "thread-host",
			model: "opencode/amazon-bedrock/us.anthropic.claude-opus-5-5",
		},
	];
	writeFileSync(options.routingConfig!, JSON.stringify(policy));
	const dispatcher = create({ executor: "thread-host" });
	await pass(dispatcher);
	expect(control.events.filter((e) => e === "native-thread-host")).toHaveLength(
		1,
	);
	expect(control.launches).toHaveLength(1);
	const log = readFileSync(join(dir, "thread-host", "dispatcher.log"), "utf8");
	expect(log).toContain("model-pin-passed-over");
	expect(log).not.toContain("not the pinned");
});

it("allocates an idle thread-host thread before admission and launches only the admitted native identity", async () => {
	const { control, create, item, options } = fixture();
	item.metadata = { executor: "thread-host" };
	const policy = structuredClone(testRoutingPolicy);
	policy.rules[2]!.routes = [
		{ executor: "thread-host", model: "example/test-model" },
	];
	writeFileSync(options.routingConfig!, JSON.stringify(policy));
	const dispatcher = create({ executor: "thread-host" });
	await pass(dispatcher);
	expect(control.threadHostAdmissions).toEqual([
		{
			session: "thread-host:33333333-3333-4333-8333-000000000001",
			threadHostThreadId: "33333333-3333-4333-8333-000000000001",
		},
	]);
	expect(control.events.indexOf("native-thread-host")).toBeLessThan(
		control.events.indexOf("start"),
	);
	expect(control.events.lastIndexOf("start")).toBeLessThan(
		control.events.indexOf("launch"),
	);
	expect(control.launches).toHaveLength(1);
});

it("holds a requested thread-host run on another dispatcher until maxRunning has room", async () => {
	const { control, create, dir, item, options } = fixture();
	control.completeOnSettle = true;
	item.metadata = { executor: "thread-host" };
	const next = { ...item, id: "11111111-1111-4111-8111-111111111112" };
	const policy = structuredClone(testRoutingPolicy);
	policy.rules[2]!.routes = [
		{ executor: "thread-host", model: "example/test-model" },
	];
	policy.tools = { "thread-host": { strengths: "Coding", maxRunning: 1 } };
	writeFileSync(options.routingConfig!, JSON.stringify(policy));
	const first = create({ executor: "thread-host" });
	const otherDir = join(dir, "other");
	const second = create({ executor: "thread-host" }, otherDir);
	control.items = [];
	await second.tick();
	control.items = [item];
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	control.onLaunch = (id) => {
		if (id !== item.id) return;
		started.resolve();
		return finish.promise;
	};
	await first.tick();
	try {
		await Promise.race([started.promise, first.drain()]);
		expect(control.launches).toHaveLength(1);
		control.items = [next, item];
		await second.startRequested(next.id);
		await second.drain();
		expect(control.threadHostAdmissions).toHaveLength(1);
		expect(readFileSync(join(otherDir, "dispatcher.log"), "utf8")).toContain(
			"thread-host run cap reached (1/1)",
		);
	} finally {
		finish.resolve();
		await first.drain();
	}
	await second.startRequested(next.id);
	await second.drain();
	expect(control.threadHostAdmissions).toHaveLength(2);
});
