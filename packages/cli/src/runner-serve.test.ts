import { recordRouteResult } from "./lane-route-health";
import { readExecutorBudgets } from "./lane-budget";
import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { laneTurnOutputPaths } from "./lane-output";
import { machineAdmission } from "./scheduler-admission";
import { serveWork } from "./runner-serve";
import { WorkRunner } from "./work-runner";
import { followUpRefusal } from "./run-steering";
import { parseServeOptions, type ServeOptions } from "./lane-serve-options";
import { defaultDeps } from "./runner-deps";
import {
	canPushRetainedLane,
	checkoutRepository,
	landedDeployments,
} from "./lane-landing";
import { cleanupLaneWorktree } from "./lane-worktree-cleanup";
import { gitCommonDir } from "./lane-git";
import {
	provisionLaneWorktree,
	refreshRetainedLaneWorktree,
} from "./lane-worktree";
import type { DispatchItem } from "./lane-dispatch-skips";
import { runnerKey, writeRunnerDuty } from "./supervise-runner-records";
import {
	runnerDutyFromServeOptions,
	runnerServeArgs,
} from "./supervise-runner-process";
import { RUNNER_UPDATE_EXIT_CODE } from "./supervise-runners";
import { laneChildEnv } from "./lane-child-env";
import { dispatchRequestsDirectory } from "./lane-dispatch-wake";
import { dispatcherRestartSignal } from "./dispatcher-health-source";
import { writeWorkspaceCredentials } from "./credential-store";
import { CliReadError } from "./hooks/hook-io";
import { beginFileLock } from "./local-file-lock";
import { refusalSentence } from "../../../scripts/dev/push-gate-failure";

const projectId = "11111111-1111-4111-8111-111111111111";
const dirs: string[] = [];
const fixtureCleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
	await Promise.all(fixtureCleanup.splice(0).map((cleanup) => cleanup()));
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});
const item = (n = 1): DispatchItem => ({
	id: `22222222-2222-4222-8222-${String(n).padStart(12, "0")}`,
	title: "Summarize the guide",
	workKind: "research",
	description: "Write a paragraph as a Work comment.",
	disposition: "accepted",
	startAt: null,
	acceptanceContract: {
		version: 1,
		doneLooksLike: "A paragraph is recorded as a Work comment.",
	},
	projectId,
	version: 2,
	metadata: { executor: "codex" },
	accountableOwnerType: "user",
	accountableOwnerId: "fictional-owner",
});
const options: ServeOptions = {
	executor: "codex",
	coordinated: false,
	acceptProposed: false,
	project: projectId,
	rules: projectId,
	repo: "/fictional/repo",
	scope: ["--workspace", "acme", "--organization", "org_acme"],
	once: true,
	install: false,
};
const completedResult = (work = item()) => ({
	outcome: "completed" as const,
	workItemId: work.id,
	workVersion: work.version,
	contractVersion: work.acceptanceContract!.version,
	outcomeText: work.acceptanceContract?.doneLooksLike ?? work.title,
});
function fixture({
	executor = "codex" as ServeOptions["executor"],
	capBytes = undefined as number | undefined,
	autoCleanup = true,
} = {}) {
	const dir = mkdtempSync(join(tmpdir(), "lane-dispatch-test-"));
	if (autoCleanup) dirs.push(dir);
	const items = [item(1), item(2), item(3)];
	for (const row of items) row.metadata = { executor };
	const events: Array<{
		verb: string;
		args: string[];
		env: NodeJS.ProcessEnv;
		input?: Record<string, unknown>;
	}> = [];
	const briefs: string[] = [];
	const releases: Array<() => void> = [];
	const control = {
		projectionReadiness: new Map<
			string,
			{
				ready: boolean;
				attemptLimitReached?: true;
				reasons: { detail: string }[];
				gates?: unknown[];
			}
		>(),
		spawnPid: undefined as number | undefined,
		uniqueAttempts: false,
		telemetryOutcome: "succeeded" as "succeeded" | "stopped" | "failed",
		exitCode: 0,
		releaseTurnsImmediately: false,
		finalMessage: "Result recorded in OS.",
		declareCompleted: true,
		codexResultFile: undefined as string | null | undefined,
		threadSessions: [] as Array<string | undefined>,
		installed: [] as string[],
		commits: [] as string[],
		unpushedCommits: [] as string[],
		recoveryPush: undefined as
			| ((repo: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>)
			| undefined,
		heartbeatExpiry: false,
		// Parked lease-renewal waits; releasing one runs a single renewal step.
		renewalWaits: [] as Array<{ ms: number; release: () => void }>,
		// What the step tool answers, one entry per call; an Error is thrown.
		stepReplies: [] as Array<Record<string, unknown>[] | Error>,
		stepCalls: [] as Array<{
			attemptId?: string;
			steps: Array<{
				seq: number;
				kind: string;
				text: string;
				choices?: string[];
			}>;
			applied: string[];
		}>,
		// Each native turn saves a recovery marker and never reports it spent.
		checkpointNative: false,
		duringTurn: undefined as ((sessionKey: string) => void) | undefined,
		cleanups: 0,
		cleanupRemoves: false,
		runSize: 0,
		runSizes: new Map<string, number>(),
		settlementError: undefined as Error | undefined,
		evidence: {
			data: [] as Record<string, unknown>[],
			nextCursor: null as unknown,
		},
		history: {
			data: [] as Record<string, unknown>[],
			nextCursor: null as string | null,
		},
	};
	let threadNumber = 0;
	let attemptNumber = 0;
	let cleaning = false;
	const config = { ...options, executor, checkoutCapBytes: capBytes };
	const readiness = { ready: true, reasons: [] };
	const deps: NonNullable<ConstructorParameters<typeof WorkRunner>[2]> = {
		machineAdmission: machineAdmission({
			directory: join(dir, "machine-admission"),
			configRoot: dir,
			memory: () => ({ availableBytes: 64 * 1024 ** 3, pressure: "normal" }),
		}),
		hasRepository: () => true,
		health: () => [],
		createHeartbeat: (scope) => (receipt) =>
			deps.cli!<{ expiresAt: string }>(
				[...scope, "work", "heartbeat", receipt.itemId],
				{
					TEDIX_AGENT_SESSION: receipt.session,
					TEDIX_EXTERNAL_AGENT: receipt.executorKey,
				},
			),
		createStepSender: () => async (receipt, steps, applied) => {
			control.stepCalls.push({
				attemptId: receipt.attemptId,
				steps: [...steps],
				applied,
			});
			const reply = control.stepReplies.shift();
			if (reply instanceof Error) throw reply;
			return { accepted: steps.length, pending: reply ?? [] };
		},
		waitForIdentity: async () => undefined,
		darkWake: () => false,
		leaseTiming: {
			wait: (ms) =>
				new Promise<void>((resolve) => {
					control.renewalWaits.push({ ms, release: resolve });
				}),
		},
		gatewayCooldownUntil: () => 0,
		available: () => ({ available: true }),
		preflight: async () => undefined,
		budgets: () => ({}),
		readBudgets: (policy, env, executors) =>
			readExecutorBudgets(policy, { ...env, PATH: "/missing" }, executors),
		modelCatalog: async () => undefined,
		provision: (_source, destination) => destination,
		refreshRetainedCheckout: async () => undefined,
		baseCommit: () => "a".repeat(40),
		installDependencies: async (repo) => {
			control.installed.push(repo);
		},
		landedCommits: async () => control.commits,
		mainCommits: (_repo, commits) => commits,
		workCommits: async () => control.commits,
		landedDeployments: async () => {
			throw new Error("The live surface does not contain the landed commit");
		},
		unpushedCommits: async () => control.unpushedCommits,
		canPushRetained: async () => !!control.recoveryPush,
		pushRetained: async (repo, env) => control.recoveryPush!(repo, env),
		recall: async (brief) => ({ brief, recall: "", recallStatus: "none" }),
		t3Threads: {
			list: async () => [],
			archive: async () => {},
			listProjects: async () => [],
			removeProject: async () => {},
		},
		cleanup: (_source, destination) => {
			control.cleanups++;
			if (control.cleanupRemoves) rmSync(destination, { recursive: true });
			return true;
		},
		directoryBytes: async (path) =>
			control.runSizes.get(path) ?? control.runSize,
		freeDiskBytes: () => Number.MAX_SAFE_INTEGER,
		thread: async (repo, executor, _model, resume) => {
			control.threadSessions.push(resume);
			if (repo.endsWith("/repo")) expect(control.installed).toContain(repo);
			return {
				thread: {
					id:
						(control.uniqueAttempts ? resume : undefined) ??
						`33333333-3333-4333-8333-${String(++threadNumber).padStart(12, "0")}`,
					cliVersion: "1.2.3",
					path: "/fictional/transcript",
				},
				model: _model ?? "test-model",
				modelProvider: "test-provider",
				...(executor === "codex" || executor === "claude-code"
					? {
							agent: {
								structuredResult: executor === "codex",
								approvals: false,
								steer: undefined,
								close: async () => {},
								confirmStallSafe: async () => false,
								interrupt: async () => {
									throw new Error("No simulated provider connection");
								},
								turn: async () => {
									throw new Error("Use the simulated launcher");
								},
							},
						}
					: {}),
			};
		},
		cli: async <T>(args: string[], env: NodeJS.ProcessEnv): Promise<T> => {
			const verb = args[5]!;
			if (verb === "runner-policy-get") return { current: null } as T;
			const inputIndex = args.indexOf("--input");
			const input =
				inputIndex < 0 ? undefined : JSON.parse(args[inputIndex + 1]!);
			events.push({ verb, args, env, input });
			let response: unknown;
			if (verb === "list")
				// Like the server's ready filter: held Work is not offered.
				response = {
					data: items.filter(
						(row) =>
							(!input.dispatchReadyOnly ||
								(row.metadata?.laneDispatch as { state?: string })?.state !==
									"held") &&
							(!input.idPrefix || row.id === input.idPrefix) &&
							(!input.projectId || row.projectId === input.projectId),
					),
					pagination: { hasMore: false },
				};
			else if (verb === "choose-tool") {
				const item = items.find((row) => row.id === input.workItemId);
				const tool =
					input.tools.find(
						(tool: { executor: string }) =>
							tool.executor === item?.metadata?.executor,
					) ?? input.tools[0];
				const settings = tool.menu?.[0];
				response = {
					status: "ok",
					executor: tool.executor,
					model: "clef/score-v1",
					confidence: 1,
					latencyMs: 0,
					reason: "Fixture decision",
					...(settings && {
						selectedModel: settings.model,
						effort:
							settings.options?.reasoningEffort ??
							settings.options?.effort ??
							settings.effort ??
							null,
						selectionConfidence: 1,
					}),
				};
			} else if (verb === "edit" && (input.laneDispatch || input.startAt)) {
				// Like the server: changing the dispatch plan creates a Work version.
				const row = items.find((row) => row.id === args[6])!;
				row.version++;
				if (input.laneDispatch)
					row.metadata = { ...row.metadata, laneDispatch: input.laneDispatch };
				if (input.startAt) row.startAt = input.startAt;
				response = row;
			} else if (verb === "interaction-create")
				response = { id: "fictional-request" };
			else if (verb === "interaction-list") response = { data: [] };
			else if (verb === "get" && input.detail !== "full") {
				// Like the gateway: a compact read has no dispatch plan or comments.
				const row = items.find((row) => row.id === args[6]);
				response = {
					workItem: row && {
						...row,
						metadata: {
							reviewStep: row.metadata?.reviewStep,
							reviewVersion: row.metadata?.reviewVersion,
						},
					},
				};
			} else if (verb === "get")
				response = {
					workItem: items.find((row) => row.id === args[6]),
					comments: [],
				};
			else if (verb === "attempts-projection") {
				const { data, nextCursor } = control.history;
				response = {
					pages: (input.workItemIds as string[]).map((id) => ({
						workItemId: id,
						data: data.slice(0, 2),
						nextCursor:
							data.length > 2
								? { at: data[1]!.startedAt, id: data[1]!.id }
								: nextCursor,
					})),
				};
			} else if (verb === "readiness-projection") {
				response = {
					data: (input.workItemIds as string[]).map((id) => ({
						workItem: items.find((row) => row.id === id),
						readiness: control.projectionReadiness.get(id) ?? readiness,
					})),
				};
			} else if (verb === "attempts") {
				response = control.history;
				if (input.cursor || control.history.data.length > 100) {
					const offset = input.cursor
						? control.history.data.findIndex(
								(row) => row.id === input.cursor.id,
							) + 1
						: 0;
					const data = control.history.data.slice(offset, offset + input.limit);
					const last = data.at(-1);
					response = {
						data,
						nextCursor:
							offset + data.length < control.history.data.length
								? { at: last!.startedAt, id: last!.id }
								: null,
					};
				}
			} else if (verb === "evidence") response = control.evidence;
			else if (verb === "readiness") response = readiness;
			else if (verb === "runner-rules")
				response = {
					rules: { content: "The dispatcher owns the Attempt.", version: 3 },
				};
			else if (verb === "runner-rules-skill")
				response = input.ifActiveRevision
					? { entry: null, unchanged: true }
					: {
							entry: {
								id: input.id ?? input.slug,
								revision: 7,
								content: "Keep all evidence in OS.",
								lifecycleState: "active",
							},
						};
			else if (verb === "start" && args[4] === "agent")
				response = { principalKey: "local-acme" };
			else if (verb === "start") {
				const workItem = items.find((row) => row.id === args[6])!;
				response = {
					workItem,
					attempt: {
						id: control.uniqueAttempts
							? `fictional-attempt-${++attemptNumber}`
							: "fictional-attempt",
						workItemId: workItem.id,
						executorId: "local-acme",
						executorType: "external_agent",
						externalSessionKey: env.TEDIX_AGENT_SESSION,
						runtimeState: "running",
						outcome: null,
						metadata: { dispatchVersion: workItem.version },
						expiresAt: new Date(Date.now() + 300_000).toISOString(),
					},
				};
			} else if (verb === "settle" && control.settlementError)
				throw control.settlementError;
			else if (verb === "settle" && input?.complete)
				response = {
					workItem: {
						...items.find((row) => row.id === args[6]),
						disposition: "completed",
						completedAt: new Date().toISOString(),
					},
				};
			else if (verb === "heartbeat" && control.heartbeatExpiry)
				response = { expiresAt: new Date(Date.now() + 300_000).toISOString() };
			else response = {};
			return structuredClone(response) as T;
		},
		launch: async (args, deps) => {
			const executor = LocalExecutorSchema.parse(
				args[args.indexOf("--executor") + 1],
			);
			const work = items.find(
				(row) => row.id === args[args.indexOf("--work-item") + 1],
			)!;
			briefs.push(readFileSync(args[args.indexOf("--brief") + 1]!, "utf8"));
			const output = laneTurnOutputPaths(deps!.detachedOutputDirectory!);
			writeFileSync(output.stdout, "", { flag: "wx" });
			writeFileSync(output.stderr, "", { flag: "wx" });
			if (control.checkpointNative)
				deps!.nativeAgent!.checkpoint({
					version: 1,
					sessionId: deps!.sessionKey!,
					cwd: "/fictional",
					settings: {},
					pending: { marker: "pending-turn" },
				});
			deps?.onSpawn?.(control.spawnPid ?? 2_000_000_000);
			control.duringTurn?.(deps!.sessionKey!);
			const completed = completedResult(work);
			await new Promise<void>((done) => {
				releases.push(done);
				if (cleaning || control.releaseTurnsImmediately) done();
			});
			if (executor === "codex") {
				const line = control.finalMessage
					.split("\n")
					.find((line) => line.startsWith("TEDIX_LANE_RESULT "));
				const resultFile =
					control.codexResultFile !== undefined
						? control.codexResultFile
						: (line?.slice("TEDIX_LANE_RESULT ".length) ??
							(control.declareCompleted ? JSON.stringify(completed) : null));
				if (resultFile !== null)
					writeFileSync(deps!.nativeAgent!.outputPath!, resultFile);
			}
			deps?.onTelemetry?.({
				executor,
				model: "test-model",
				provider: "test-provider",
				reasoningEffort: null,
				brief: "test",
				startedAt: "2026-10-01T00:00:00.000Z",
				heartbeatAt: "2026-10-01T00:00:01.000Z",
				finishedAt: "2026-10-01T00:00:01.000Z",
				outcome: control.telemetryOutcome,
				finalMessage:
					control.declareCompleted &&
					!control.finalMessage.includes("TEDIX_LANE_RESULT")
						? `${control.finalMessage}\nTEDIX_LANE_RESULT ${JSON.stringify(completed)}`
						: control.finalMessage,
				tools: { read_file: 3, edit_file: 1 },
				usage: { input: 100, cached: 40, output: 30, reasoning: 10 },
				shas: [],
				workItems: [],
				corrections: [],
				source: "wrapper",
			});
			return control.exitCode;
		},
	};
	const dispatchers: WorkRunner[] = [];
	const restart = (directory = dir) => {
		const dispatcher = new WorkRunner(config, directory, deps);
		dispatchers.push(dispatcher);
		return dispatcher;
	};
	const cleanup = async () => {
		cleaning = true;
		for (const dispatcher of dispatchers) dispatcher.stop();
		for (const release of releases) release();
		await Promise.all(dispatchers.map((dispatcher) => dispatcher.drain()));
	};
	if (autoCleanup) fixtureCleanup.push(cleanup);
	const dispatcher = restart();
	return {
		async [Symbol.asyncDispose]() {
			await cleanup();
			rmSync(dir, { recursive: true, force: true });
		},
		dispatcher,
		cleanup,
		restart,
		deps,
		config,
		dir,
		events,
		releases,
		control,
		items,
		briefs,
		/** Runs one round of parked lease-renewal steps, like the old heartbeat tick. */
		renewOnce: async () => {
			await until(() => control.renewalWaits.length > 0);
			for (const wait of control.renewalWaits.splice(0)) wait.release();
		},
	};
}
async function runProviderRoute(
	executor: "opencode" | "claude-code",
	provider: string,
	model: string,
	modelProvider: string,
	entry: Pick<
		NonNullable<typeof platformRunnerPolicy.providers>[string],
		"name" | "kind" | "apiKey" | "gateway"
	>,
	credential: Record<string, unknown>,
	transport?: "relay",
) {
	const f = fixture({ executor });
	f.items.splice(1);
	f.items[0]!.metadata = {
		executor,
		laneDispatch: { state: "ready", executor, model: `${provider}/${model}` },
	};
	f.control.releaseTurnsImmediately = true;
	const cli = f.deps.cli!;
	const requests: Array<{
		input: unknown;
		session?: string;
		executorKey?: string;
	}> = [];
	f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
		if (args[5] === "runner-policy-get")
			return {
				current: {
					revision: 3,
					updatedAt: "2026-12-10T00:00:00.000Z",
					updatedBy: "owner",
					policy: {
						...platformRunnerPolicy,
						providers: {
							...platformRunnerPolicy.providers,
							[provider]: {
								...entry,
								enabled: true,
								billing: "Your own account",
								efforts: [],
								models: { [model]: {} },
							},
						},
					},
				},
			} as T;
		if (args[5] === "provider-credential") {
			expect(
				f.events.some(
					(event) => event.args[4] === "work" && event.verb === "start",
				),
			).toBe(true);
			requests.push({
				input: JSON.parse(args[args.indexOf("--input") + 1]!),
				session: env.TEDIX_AGENT_SESSION,
				executorKey: env.TEDIX_EXTERNAL_AGENT,
			});
			return { provider, model, ...credential } as T;
		}
		return cli<T>(args, env);
	};
	const setups: Array<{ model?: string; env?: NodeJS.ProcessEnv }> = [];
	const prepare = f.deps.thread!;
	f.deps.thread = async (...args) => {
		setups.push({ model: args[2], env: args[4] });
		return { ...(await prepare(...args)), model, modelProvider };
	};
	const turns: typeof setups = [];
	const launch = f.deps.launch!;
	f.deps.launch = async (args, deps) => {
		turns.push({
			model: args[args.indexOf("--model") + 1],
			env: deps?.providerEnv,
		});
		return launch(args, deps);
	};
	const dispatcher = f.restart();
	await dispatcher.tick();
	await dispatcher.drain();
	const start = f.events.find(
		(event) => event.args[4] === "work" && event.verb === "start",
	)!;
	expect(start.env.TEDIX_AGENT_SESSION).toStartWith(`${executor}:`);
	expect(start.input?.metadata).toMatchObject({
		routing: { model, modelProvider: provider },
	});
	expect(requests).toEqual([
		{
			input: {
				attemptId: "fictional-attempt",
				provider,
				...(transport ? { transport } : {}),
			},
			session: start.env.TEDIX_AGENT_SESSION,
			executorKey: "local-acme",
		},
	]);
	expect(setups).toHaveLength(1);
	expect(turns).toHaveLength(1);
	return { f, setup: setups[0]!, turn: turns[0]! };
}

it("runs Bedrock with the admitted Attempt's temporary credentials and keeps them off disk", async () => {
	const model = "us.amazon.nova-micro-v1:0";
	const provider = "key/aws-bedrock";
	const apiKey = {
		vendor: "aws-bedrock" as const,
		region: "us-east-1",
		accountId: "123456789012",
		secretRef: "PROVIDER_AWS_BEDROCK_KEY",
	};
	const keys = {
		accessKeyId: "ASIAEXAMPLE",
		secretAccessKey: "temporary-secret",
		sessionToken: "temporary-token",
	};
	const { f, setup, turn } = await runProviderRoute(
		"opencode",
		provider,
		model,
		"amazon-bedrock",
		{ name: "Amazon Bedrock key", kind: "api_key", apiKey },
		{
			...keys,
			vendor: apiKey.vendor,
			region: apiKey.region,
			accountId: apiKey.accountId,
			expiresAt: "2099-01-01T00:00:00Z",
		},
	);
	const settings = (env?: NodeJS.ProcessEnv) =>
		JSON.parse(env!.OPENCODE_CONFIG_CONTENT!).providers["amazon-bedrock"]
			.settings;
	expect(setup.model).toBe(`amazon-bedrock/${model}`);
	// Runs that share one OpenCode database fail with "database is locked".
	expect(setup.env?.OPENCODE_DB).toMatch(
		/\/runs\/[^/]+\/opencode\/opencode\.db$/,
	);
	expect(settings(setup.env).region).toBe(apiKey.region);
	expect(settings(setup.env).credentials.accessKeyId).toBeTruthy();
	expect(JSON.stringify(settings(setup.env))).not.toContain(
		keys.secretAccessKey,
	);
	const agent = f.events.find(
		(event) => event.args[4] === "agent" && event.verb === "start",
	)!;
	expect(agent.args[agent.args.indexOf("--model-provider") + 1]).toBe(provider);
	expect(turn.model).toBe(`amazon-bedrock/${model}`);
	expect(settings(turn.env).credentials).toEqual({
		...keys,
		region: apiKey.region,
	});
	const written = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory()
				? written(join(dir, entry.name))
				: [readFileSync(join(dir, entry.name), "utf8")],
		);
	expect(written(f.dir).join("\n")).not.toContain(keys.secretAccessKey);
});

it("runs a Bedrock key's Anthropic model through Tedix's relay so its spend limit applies per call", async () => {
	const model = "anthropic.claude-sonnet-4-6";
	const apiKey = "attempt-scoped-key";
	const baseUrl = "https://api.example.com/work-attempts/gateway/v1";
	const { setup, turn } = await runProviderRoute(
		"opencode",
		"key/aws-bedrock",
		model,
		"anthropic",
		{
			name: "Amazon Bedrock key",
			kind: "api_key",
			apiKey: {
				vendor: "aws-bedrock",
				region: "us-east-1",
				accountId: "123456789012",
				secretRef: "PROVIDER_AWS_BEDROCK_KEY",
			},
		},
		{ vendor: "anthropic", apiKey, baseUrl, expiresAt: "2099-01-01T00:00:00Z" },
		"relay",
	);
	const config = (env?: NodeJS.ProcessEnv) =>
		JSON.parse(env!.OPENCODE_CONFIG_CONTENT!).providers.anthropic;
	expect(setup.model).toBe(`anthropic/${model}`);
	expect(config(setup.env).settings.apiKey).not.toBe(apiKey);
	expect(turn.model).toBe(`anthropic/${model}`);
	expect(config(turn.env).settings).toEqual({ baseURL: baseUrl, apiKey });
	expect(turn.env?.OPENCODE_CONFIG_CONTENT).not.toContain("amazon-bedrock");
});

it("passes an Anthropic relay credential to Claude Code after admitting the pinned route", async () => {
	const model = "claude-sonnet-4-6";
	const { setup, turn } = await runProviderRoute(
		"claude-code",
		"key/anthropic",
		model,
		"anthropic",
		{
			name: "Anthropic key",
			kind: "api_key",
			apiKey: { vendor: "anthropic", secretRef: "PROVIDER_ANTHROPIC_KEY" },
		},
		{
			vendor: "anthropic",
			apiKey: "fictional-relay-key",
			baseUrl: "https://relay.example.com/relay/v1",
		},
	);
	expect(setup.model).toBe(model);
	expect(setup.env?.ANTHROPIC_API_KEY).toBe("tedix-session-setup");
	expect(turn.model).toBe(model);
	expect(turn.env).toMatchObject({
		ANTHROPIC_API_KEY: "fictional-relay-key",
		ANTHROPIC_BASE_URL: "https://relay.example.com/relay",
	});
});

it("runs an OpenCode gateway route through Tedix's relay with the Attempt's key", async () => {
	const model = "openai/gpt-6-mini";
	const apiKey = "attempt-scoped-key";
	const baseUrl = "https://api.example.com/work-attempts/gateway/v1";
	const { setup, turn } = await runProviderRoute(
		"opencode",
		"gateway/acme",
		model,
		"tedix-gateway",
		{
			name: "Acme gateway",
			kind: "gateway",
			gateway: {
				type: "openai-compatible",
				baseUrl: "https://llm.example.com/v1",
				keySecretRef: "ACME_GATEWAY_KEY",
			},
		},
		{ vendor: "gateway", apiKey, baseUrl, expiresAt: "2099-01-01T00:00:00Z" },
	);
	const config = (env?: NodeJS.ProcessEnv) =>
		JSON.parse(env!.OPENCODE_CONFIG_CONTENT!).providers["tedix-gateway"];
	expect(setup.model).toBe(`tedix-gateway/${model}`);
	expect(Object.keys(config(setup.env).models)).toEqual([model]);
	expect(config(setup.env).settings.apiKey).not.toBe(apiKey);
	expect(turn.model).toBe(`tedix-gateway/${model}`);
	expect(config(turn.env).settings).toEqual({ baseURL: baseUrl, apiKey });
});

function requestsCompletion(event: {
	verb: string;
	input?: Record<string, unknown>;
}) {
	return (
		event.verb === "complete" ||
		(event.verb === "settle" && !!event.input?.complete)
	);
}

async function until(test: () => boolean, attempts = 100) {
	for (let n = 0; n < attempts && !test(); n++)
		await new Promise((done) => setTimeout(done, 2));
	expect(test()).toBe(true);
}

it("waits for the predecessor to drain before taking over the dispatcher lock", async () => {
	const directory = mkdtempSync(join(tmpdir(), "lane-handoff-"));
	dirs.push(directory);
	const previous = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = directory;
	const lockDirectory = join(
		directory,
		"dispatchers",
		runnerKey({
			organization: "org_acme",
			workspace: "acme",
			executor: "codex",
		}),
		"lock",
	);
	const predecessor = beginFileLock(lockDirectory);
	const tick = spyOn(WorkRunner.prototype, "tick").mockResolvedValue();
	const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
	let polls = 0;
	const schedule = globalThis.setTimeout;
	const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
		...args: Parameters<typeof setTimeout>
	) => {
		if (args[1] === 250) {
			polls++;
			args[1] = 1;
		}
		return schedule(...args);
	}) as typeof setTimeout);
	const signals = [
		process.listenerCount("SIGTERM"),
		process.listenerCount("SIGINT"),
	] as const;
	const running = serveWork([
		"--executor",
		"codex",
		"--once",
		...options.scope,
	]);
	try {
		await until(() => polls >= 3);
		expect(tick).not.toHaveBeenCalled();
		expect(stderr.mock.calls).toHaveLength(1);
		expect(readdirSync(lockDirectory)).toHaveLength(2);
		predecessor.release();
		expect(await running).toBe(0);
		expect(tick).toHaveBeenCalledTimes(1);
		expect(readdirSync(lockDirectory)).toEqual([]);
	} finally {
		predecessor.release();
		await running.catch(() => {});
		tick.mockRestore();
		stderr.mockRestore();
		timer.mockRestore();
		if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previous;
		expect(process.listenerCount("SIGTERM")).toBe(signals[0]);
		expect(process.listenerCount("SIGINT")).toBe(signals[1]);
	}
});

it.each([
	["codex", "update"],
	["claude-code", "update"],
	["claude-code", "restart"],
] as const)(
	"pauses queued and direct pickup until %s settles or the deadline passes on %s",
	async (executor, action) => {
		await using f = fixture({ executor, autoCleanup: false });
		f.items.splice(1);
		f.control.checkpointNative = executor === "codex";
		f.control.uniqueAttempts = true;
		const previous = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = f.dir;
		const duty = runnerDutyFromServeOptions(f.config);
		const directory = join(f.dir, "dispatchers", runnerKey(duty));
		const delay = spyOn(
			WorkRunner.prototype,
			"nextTickDelayMs",
		).mockReturnValue(5);
		const throughput = spyOn(
			WorkRunner.prototype,
			"reportThroughput",
		).mockImplementation(() => {});
		let elapsed = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
		const resumeUpdateCheck = Promise.withResolvers<void>();
		const originalDrain = WorkRunner.prototype.drain;
		const drain = spyOn(WorkRunner.prototype, "drain").mockImplementation(
			function (this: WorkRunner, deadline) {
				// Let the fixture exits finish once the serve loop has chosen to restart.
				for (const release of f.releases) release();
				return originalDrain.call(this, deadline);
			},
		);
		let updateChecks = 0;
		let exited = false;
		writeRunnerDuty(process.env, duty);
		const running = serveWork(
			[...runnerServeArgs(duty).slice(6), ...options.scope],
			async () => {
				if (!f.releases.length && !elapsed) return;
				if (++updateChecks === 1) {
					f.items.push({ ...item(2), metadata: { executor } });
					if (action === "restart") {
						const signal = dispatcherRestartSignal(directory, process.pid);
						expect(signal).toBe("SIGUSR2");
						process.emit(signal, signal);
						return;
					}
					return "999.0.0";
				}
				if (updateChecks === 2) await resumeUpdateCheck.promise;
				return action === "update" ? "999.0.1" : undefined;
			},
			f.deps,
		).finally(() => {
			exited = true;
		});
		const starts = () =>
			f.events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			);
		try {
			await until(() => updateChecks === 2);
			expect(exited).toBe(false);
			const log = join(directory, "dispatcher.log");
			expect(readFileSync(log, "utf8")).toContain(
				action === "update"
					? '"event":"cli-update-wait"'
					: '"event":"restart-wait"',
			);
			const supervisor = join(f.dir, "supervisor.log");
			expect(readFileSync(supervisor, "utf8")).toContain(
				"waiting up to four minutes",
			);
			f.items.push({ ...item(3), metadata: { executor } });
			const request = join(dispatchRequestsDirectory(directory), item(3).id);
			writeFileSync(request, "");
			await until(() =>
				readFileSync(log, "utf8").includes('"event":"request-held"'),
			);
			expect(existsSync(request)).toBe(true);
			elapsed = 2 * 60_000;
			resumeUpdateCheck.resolve();
			await until(() => updateChecks >= 3);
			expect(f.events.some((event) => event.verb === "settle")).toBe(false);
			await f.renewOnce();
			await until(() => f.events.some((event) => event.verb === "heartbeat"));
			if (executor === "codex") elapsed = 4 * 60_000;
			else f.releases[0]!();
			await until(() => exited);
			expect(await running).toBe(RUNNER_UPDATE_EXIT_CODE);
			expect(starts().map((event) => event.args[6])).toEqual([item().id]);
			expect(existsSync(request)).toBe(true);
			expect(readFileSync(supervisor, "utf8")).toContain(
				executor === "codex"
					? "wait ended with unfinished runs"
					: "no active runs left",
			);
			if (executor === "claude-code")
				expect(f.events.some((event) => event.verb === "settle")).toBe(true);
		} finally {
			elapsed = 4 * 60_000;
			resumeUpdateCheck.resolve();
			await f.cleanup();
			await running;
			drain.mockRestore();
			clock.mockRestore();
			delay.mockRestore();
			throughput.mockRestore();
			if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = previous;
		}
	},
);

describe("dispatcher admission", () => {
	it("starts settlement ahead of queued reads", async () => {
		const f = fixture();
		const release = Promise.withResolvers<void>();
		const started: string[] = [];
		f.deps.cli = async <T>(args: string[]) => {
			started.push(args[5]!);
			await release.promise;
			return {} as T;
		};
		const dispatcher = f.restart();
		const call = (verb: string) =>
			dispatcher["call"](["work", verb, item().id]);
		const reads = Array.from({ length: 42 }, () => call("get"));
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			const inFlight = started.length;
			expect(inFlight).toBeGreaterThan(0);
			expect(inFlight).toBeLessThan(reads.length);
			const settlement = call("settle");
			release.resolve();
			await Promise.all([...reads, settlement]);
			expect(started[inFlight]).toBe("settle");
		} finally {
			release.resolve();
		}
	});

	it("renews while a pickup read is blocked", async () => {
		const f = fixture();
		f.items.splice(1);
		let release!: () => void;
		let blocked = false;
		let blockNext = false;
		const cli = f.deps.cli!;
		f.deps.createHeartbeat = (scope) => async (receipt) => {
			expect(receipt.itemId).toBe(item().id);
			expect(receipt.session).toMatch(/^codex:/);
			expect(receipt.executorKey).toBe("local-acme");
			expect(receipt.attemptId).toBe("fictional-attempt");
			return cli<{ expiresAt: string }>(
				[...scope, "work", "heartbeat", receipt.itemId],
				{
					TEDIX_AGENT_SESSION: receipt.session,
					TEDIX_EXTERNAL_AGENT: receipt.executorKey,
				},
			);
		};
		f.deps.cli = async (args, ...rest) => {
			expect(args[5]).not.toBe("heartbeat");
			if (args[5] === "list" && blockNext && !blocked) {
				blocked = true;
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			}
			return cli(args, ...rest);
		};
		const dispatcher = f.restart();
		try {
			await dispatcher.tick();
			await until(() => f.releases.length === 1);

			const pickup = () =>
				dispatcher["call"]([
					"work",
					"list",
					"--input",
					'{"dispatchReadyOnly":true}',
				]);
			blockNext = true;
			const first = pickup();
			await until(() => Boolean(release));
			const offset = f.events.length;
			await f.renewOnce();
			await until(() =>
				f.events.slice(offset).some((event) => event.verb === "heartbeat"),
			);
			const second = pickup();
			release();
			await Promise.all([first, second]);
			expect(
				f.events
					.slice(offset)
					.filter((event) => ["list", "heartbeat"].includes(event.verb))
					.map((event) => event.verb),
			).toEqual(["heartbeat", "list", "list"]);
		} finally {
			release?.();
			for (const done of f.releases) done();
			await dispatcher.drain();
		}
	});
	it("renews a run the previous runner left before its first pass reads finish", async () => {
		const f = fixture();
		f.items.splice(1);
		writeFileSync(
			join(f.dir, `${item().id}-2.json`),
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "running",
				admissionState: "admitted",
				attemptId: "fictional-left-attempt",
				session: "codex:left-session",
				executorKey: "local-acme",
				repo: f.dir,
			}),
		);
		f.control.history.data = [
			{
				id: "fictional-left-attempt",
				externalSessionKey: "codex:left-session",
				runtimeState: "running",
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			},
		];
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		f.deps.budgets = async () => {
			await blocked;
			return {};
		};
		const tick = f.restart().tick();
		try {
			await until(() =>
				f.events.some(
					(event) =>
						event.verb === "heartbeat" &&
						event.env.TEDIX_AGENT_SESSION === "codex:left-session",
				),
			);
			expect(f.events.some((event) => event.verb === "attempts")).toBe(false);
		} finally {
			release();
			await tick.catch(() => {});
		}
	});
	it("keeps a restarted Attempt admitted while its configured route is in backoff", async () => {
		const f = fixture();
		f.items.splice(1);
		const id = item().id;
		const attemptId = "fictional-left-attempt";
		const session = "codex:left-session";
		const model = "example/resume";
		const routing = { executor: "codex", configuredModel: model };
		const path = join(f.dir, `${id}-2.json`);
		writeFileSync(
			path,
			JSON.stringify({
				itemId: id,
				version: 2,
				phase: "running",
				admissionState: "admitted",
				attemptId,
				session,
				executorKey: "local-acme",
				repo: f.dir,
				routing,
			}),
		);
		const now = Date.now();
		for (const failedAttempt of ["prior-one", "prior-two"]) {
			recordRouteResult(
				f.dir,
				{
					itemId: id,
					version: 2,
					phase: "settled",
					attemptId: failedAttempt,
					outcome: "failed",
					routing,
					failure: {
						source: "runner",
						category: "runner_error",
						step: "execution",
					},
					note: "The ACP turn lost its terminal result.",
				},
				now,
			);
		}
		f.control.history.data = [
			{
				id: attemptId,
				externalSessionKey: session,
				runtimeState: "running",
				expiresAt: new Date(now + 300_000).toISOString(),
			},
		];
		f.control.releaseTurnsImmediately = true;
		const runner = f.restart();
		await runner.tick();
		await runner.drain();
		const events = readFileSync(join(f.dir, "dispatcher.log"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(events.map(({ event }) => event)).not.toContain("restart-resume");
		expect(events.map(({ event }) => event)).not.toContain("routed");
		expect(
			events.find(({ event }) => event === "restart-resume-paused")?.reason,
		).toContain("The ACP turn lost its terminal result.");
		expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
		expect(JSON.parse(readFileSync(path, "utf8")).attemptId).toBe(attemptId);
	});

	it.each(["running", "settled"] as const)(
		"recovers saved commit proof during slow startup when the Attempt is %s",
		async (state) => {
			const f = fixture();
			f.items.splice(1);
			const id = item().id;
			const attemptId = "fictional-proof-attempt";
			const session = "codex:proof-session";
			writeFileSync(
				join(f.dir, `${id}-2.json`),
				JSON.stringify({
					itemId: id,
					version: 2,
					phase: "settling",
					admissionState: "admitted",
					attemptId,
					session,
					executorKey: "local-acme",
					repo: f.dir,
					outcome: "succeeded",
					pendingCommitProof: "Finished work",
					laneResult: completedResult(),
				}),
			);
			f.control.history.data = [
				{
					id: attemptId,
					externalSessionKey: session,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
					runtimeState: "running",
					outcome: null,
				},
			];
			if (state === "settled") {
				// A lost settlement reply can leave proof on disk after the server accepted it.
				const heartbeat = f.deps.createHeartbeat!;
				f.deps.createHeartbeat = (scope) => async (receipt) => {
					await heartbeat(scope)(receipt);
					// Settlement wins the race after the startup projection was read.
					Object.assign(f.control.history.data[0]!, {
						runtimeState: "finished",
						outcome: "succeeded",
					});
					throw new CliReadError("STALE_ATTEMPT", "CONFLICT", 409);
				};
			}
			const reading = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			f.deps.budgets = async () => {
				reading.resolve();
				await release.promise;
				return {};
			};
			const replacement = f.restart();
			const pass = replacement.tick();
			try {
				await reading.promise;
				expect(
					f.events.some(
						(e) =>
							e.verb === "heartbeat" && e.env.TEDIX_AGENT_SESSION === session,
					),
				).toBe(true);
			} finally {
				release.resolve();
				await pass;
			}
			expect(f.briefs).toHaveLength(0);
			expect(f.events.filter((e) => e.verb === "settle")).toHaveLength(
				state === "settled" ? 0 : 1,
			);
			expect(
				JSON.parse(readFileSync(join(f.dir, `${id}-2.json`), "utf8")),
			).toMatchObject({
				phase: "settled",
				outcome: "succeeded",
			});
			expect(replacement.hasActiveRuns).toBe(false);
		},
	);
	describe("unknown admission after a transient error", () => {
		const stuck = (f: ReturnType<typeof fixture>) => {
			const path = join(f.dir, `${item(1).id}-2.json`);
			writeFileSync(
				path,
				JSON.stringify({
					itemId: item(1).id,
					version: 2,
					phase: "deferred",
					admissionState: "unknown",
					session: "codex:lost-session",
					executorKey: "local-acme",
					recheckAt: Date.now() - 60_000,
					note: "Database temporarily unavailable",
				}),
			);
			return path;
		};
		const admissions = (f: ReturnType<typeof fixture>) =>
			f.events.filter((event) => event.verb === "start" && event.input);
		it("finds this session's Attempt on the second history page", async () => {
			const f = fixture();
			f.items.splice(1);
			const path = stuck(f);
			f.control.history.data = Array.from({ length: 120 }, (_, index) => ({
				id: `historical-${index}`,
				startedAt: new Date(Date.now() - index * 1000).toISOString(),
				outcome: "failed",
				metadata: { dispatchVersion: 1 },
			}));
			Object.assign(f.control.history.data[119]!, {
				externalSessionKey: "codex:lost-session",
				outcome: null,
				metadata: { dispatchVersion: 2 },
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			});
			await f.dispatcher.tick();
			await f.dispatcher.drain();
			expect(admissions(f)).toHaveLength(0);
			expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
				attemptId: "historical-119",
				admissionState: "admitted",
				outcome: "failed",
			});
			expect(f.events.filter((event) => event.verb === "settle")).toHaveLength(
				1,
			);
		});
	});
	it("kills a child that ignores SIGTERM after the lease grace period", async () => {
		const child = spawn(
			process.execPath,
			[
				"-e",
				'process.on("SIGTERM", () => console.log("ignored")); console.log("ready"); setInterval(() => {}, 1000)',
			],
			{ detached: true, stdio: ["ignore", "pipe", "pipe"] },
		);
		const exited = once(child, "exit");
		let now = 1_800_000_000_000;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		let leaseCheck!: () => void;
		let heartbeat!: () => void;
		const timer = spyOn(globalThis, "setInterval").mockImplementation(((
			callback: () => void,
			ms: number,
		) => {
			if (ms === 1000) leaseCheck = callback;
			else heartbeat = callback;
			return setTimeout(() => {}, 60_000);
		}) as typeof setInterval);
		const { dispatcher, items, control, releases, events, dir } = fixture();
		items.splice(1);
		control.spawnPid = child.pid;
		const timeouts = spyOn(globalThis, "setTimeout");
		try {
			await once(child.stdout!, "data");
			await dispatcher.tick();
			await until(() => releases.length === 1);
			const ignored = once(child.stdout!, "data");
			const offset = timeouts.mock.calls.length;
			now += 300_001;
			leaseCheck();
			expect(String((await ignored)[0])).toContain("ignored");
			const receiptPath = join(dir, `${item().id}-2.json`);
			expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({
				interrupted: true,
				outcome: "expired",
				phase: "running",
			});
			for (let tick = 0; tick < 10; tick++) {
				leaseCheck();
				heartbeat();
			}
			expect(events.some((event) => event.verb === "heartbeat")).toBe(false);
			expect(child.signalCode).toBeNull();
			const escalation = timeouts.mock.calls
				.slice(offset)
				.filter(([, delay]) => delay === 5_000);
			expect(escalation).toHaveLength(1);
			escalation[0]![0]();
			const [code, signal] = await exited;
			expect(code).toBeNull();
			expect(signal).toBe("SIGKILL");
			releases[0]!();
			await dispatcher.drain();
			expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({
				interrupted: true,
				outcome: "expired",
			});
			const log = readFileSync(join(dir, "dispatcher.log"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(log.filter((row) => row.event === "lease-expired")).toHaveLength(
				1,
			);
		} finally {
			if (child.exitCode === null && child.signalCode === null)
				process.kill(-child.pid!, "SIGKILL");
			await exited;
			for (const release of releases) release();
			await dispatcher.drain();
			timeouts.mockRestore();
			timer.mockRestore();
			clock.mockRestore();
		}
	}, 15_000);
	it.each(["poll", "direct"])(
		"admits only matching cross-project repository Work through %s",
		async (entry) => {
			await using f = fixture({ autoCleanup: false });
			const repository = "example/product";
			const otherProject = "44444444-4444-4444-8444-444444444444";
			const provenance = { githubFullName: repository };
			const otherRepositoryPin = {
				...item(3).metadata,
				laneDispatch: { repository: "example/ops" },
			};
			const rows = [
				{ ...item(1), projectId: otherProject, provenance },
				{
					...item(2),
					projectId: otherProject,
					metadata: { ...item(2).metadata, laneDispatch: { repository } },
				},
				{
					...item(3),
					projectId: otherProject,
					metadata: otherRepositoryPin,
					provenance,
				},
				{ ...item(4), projectId: otherProject },
				item(5),
			];
			f.items.splice(0, f.items.length, ...rows);
			f.deps.repository = async () => repository;
			f.control.releaseTurnsImmediately = true;
			const dispatcher = f.restart();

			if (entry === "poll") await dispatcher.tick();
			else for (const row of rows) await dispatcher.startRequested(row.id);
			await dispatcher.drain();

			const starts = f.events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			);
			expect(starts.map((event) => event.args[6]).sort()).toEqual([
				rows[0]!.id,
				rows[1]!.id,
				rows[4]!.id,
			]);
		},
	);

	it("starts each ready item once under its native session and persists settlement", async () => {
		const { dispatcher, events, releases, dir, items } = fixture();
		const readyIds = items.map(({ id }) => id);
		items.push(
			{ ...item(4), projectId: null },
			{ ...item(5), workKind: "legal", accountableOwnerId: null },
			{ ...item(6), startAt: new Date(Date.now() + 60_000).toISOString() },
		);
		await dispatcher.tick();
		await until(() => releases.length === 3);
		await dispatcher.tick();
		expect(releases).toHaveLength(3);
		const starts = events.filter(
			(event) => event.verb === "start" && event.input,
		);
		expect(starts.map((event) => event.args[6]).sort()).toEqual(readyIds);
		expect(starts[0]!.env.TEDIX_AGENT_SESSION).toMatch(/^codex:33333333/);
		expect(starts[0]!.env.TEDIX_EXTERNAL_AGENT).toBe("local-acme");
		expect(starts[0]!.input).toMatchObject({
			metadata: {
				dispatchVersion: 2,
				runnerRulesVersion: 3,
				rulesRevision: 7,
			},
		});
		for (const release of releases) release();
		await dispatcher.drain();
		expect(events.filter((event) => event.verb === "settle")).toHaveLength(3);
		expect(
			JSON.parse(readFileSync(join(dir, `${item(1).id}-2.json`), "utf8")).phase,
		).toBe("settled");
	});

	it("stops asking to complete once the server refuses this Attempt", async () => {
		const { dispatcher, items, control, events, releases, dir } = fixture();
		items.splice(1);
		control.settlementError = new CliReadError(
			'Tedix CLI read failed (exit 2): {"message":"MCP tool error: FORBIDDEN: Work Item completion requires its owner or steward"}',
		);
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const path = join(dir, `${item().id}-2.json`);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved).toMatchObject({
			phase: "deferred",
			held: true,
			outcome: "succeeded",
			completionPending: false,
		});
		expect(saved.completionError).toContain("FORBIDDEN");
		saved.completionRetryAt = 0;
		writeFileSync(path, JSON.stringify(saved));
		const asks = () =>
			events.filter((e) => ["settle", "complete", "attempts"].includes(e.verb))
				.length;
		const before = asks();
		for (let pass = 0; pass < 3; pass++) await dispatcher.tick();
		expect(asks()).toBe(before);
		expect(releases).toHaveLength(1);
		// The refusal is recorded on the Work and its owner is asked, once.
		const holds = events.filter((e) => e.verb === "edit");
		expect(holds).toHaveLength(1);
		expect(holds[0]!.input).toEqual({
			expectedWorkItemVersion: 2,
			laneDispatch: {
				state: "held",
				reason: "The agent finished, but Tedix refused to complete the task.",
				note: expect.stringContaining("FORBIDDEN"),
			},
		});
		expect(holds[0]!.env.TEDIX_AGENT_SESSION).toBeUndefined();
		const requests = events.filter((e) => e.verb === "interaction-create");
		expect(requests).toHaveLength(1);
		expect(requests[0]!.input).toMatchObject({
			workItemId: item().id,
			kind: "input",
			notificationReason: "failure",
			requestedFrom: { type: "user", id: "fictional-owner" },
			metadata: {
				source: "lane-dispatch-blocker",
				laneBlocker: {
					kind: "execution_hold",
					executor: "codex",
					workVersion: 3,
				},
			},
		});
		expect(JSON.parse(readFileSync(path, "utf8")).holdRecorded).toBe(true);
	});
	it("does not infer completion from a successful process exit", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.declareCompleted = false;
		f.control.finalMessage = "Recovery remains unverified.";
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("failed");
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
	// Work 7fb79539 (Dec 2026): Claude ended its turn while its background
	// type-check ran, and the run settled as agent_gave_up.
	it("continues a turn that ended on a pending background task", async () => {
		const f = fixture({ executor: "claude-code" });
		f.items.splice(1);
		f.control.declareCompleted = false;
		f.control.finalMessage =
			"The type-check is still running; I'll continue when it reports back.";
		const sessions: string[] = [];
		f.control.duringTurn = (sessionKey) => {
			sessions.push(sessionKey);
		};
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await until(() => f.releases.length === 2);
		expect(f.briefs[1]).toContain("wait for it in the foreground");
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		f.control.declareCompleted = true;
		f.control.finalMessage = "Type-check passed.";
		f.releases[1]!();
		await f.dispatcher.drain();
		expect(new Set(sessions).size).toBe(1);
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).not.toBe(
			"failed",
		);
	});
	it("settles a prefixed lane result with note and summary as prose", async () => {
		const f = fixture({ executor: "claude-code" });
		f.items.splice(1);
		f.control.releaseTurnsImmediately = true;
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({
			...completedResult(),
			note: "Recorded the paragraph in the Work comment.",
			summary: "The linked guide was reviewed.",
		})}`;
		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("succeeded");
		const prose = settle.args[settle.args.indexOf("--note") + 1];
		expect(prose).toContain("Recorded the paragraph in the Work comment.");
		expect(prose).toContain("The linked guide was reviewed.");
		expect(f.events.some(requestsCompletion)).toBe(true);
	});
	it("fails a landed but unconfirmed result that has no commit on main", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), outcome: "landed_unverified", unverified: "The deploy could not be read" })}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("failed");
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
	it.each(["retained receipt", "canonical history"])(
		"retries an unproven landing from %s",
		async (source) => {
			const f = fixture();
			f.items.splice(1);
			f.control.releaseTurnsImmediately = true;
			const work = f.items[0]!;
			const laneResult = {
				...completedResult(),
				outcome: "landed_unverified",
				unverified: "The deploy could not be read",
			};
			f.control.history.data = [
				{
					id: "prior-failed-attempt",
					outcome: "failed",
					metadata: { dispatchVersion: work.version, laneResult },
				},
			];
			if (source === "retained receipt")
				writeFileSync(
					join(f.dir, `${work.id}-${work.version}.json`),
					JSON.stringify({
						itemId: work.id,
						version: work.version,
						phase: "settled",
						admissionState: "admitted",
						attemptId: "prior-failed-attempt",
						outcome: "failed",
						laneResult,
					}),
				);
			const restarted = f.restart();
			await restarted.tick();
			await restarted.drain();
			expect(
				f.events.filter((event) => event.verb === "start" && event.input),
			).toHaveLength(1);
			expect(f.events.filter((event) => event.verb === "edit")).toHaveLength(0);
		},
	);
	// Version and outcome-text drift settle with a warning (lane-result.test.ts);
	// only a declaration for another Work Item still fails.
	it("rejects a completion declaration for another Work Item", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), workItemId: item(2).id })}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		expect(f.events.some(requestsCompletion)).toBe(false);
		expect(f.events.find((event) => event.verb === "settle")!.args).toContain(
			"failed",
		);
	});

	it("does not use skill revision evidence from another Attempt", async () => {
		const { dispatcher, items, control, events, releases } = fixture();
		items.splice(1);
		items[0]!.workKind = "coding";
		items[0]!.metadata = {
			...items[0]!.metadata,
			artifactKind: "skill_revision",
			artifactSkillId: "66666666-6666-4666-8666-666666666666",
			artifactSkillRevision: 3,
		};
		control.evidence.data = [
			{
				id: "55555555-5555-4555-8555-555555555555",
				attemptId: "another-attempt",
				kind: "skill_revision",
				uri: "skill://runs/44444444-4444-4444-8444-444444444444",
			},
		];
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const settlement = events.find((event) => event.verb === "settle")!.args;
		expect(settlement[settlement.indexOf("--outcome") + 1]).toBe("failed");
		expect(events.some((event) => event.verb === "status")).toBe(false);
	});
	it("stops before admission when the owner revises Work during preparation, then admits the new revision", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.releaseTurnsImmediately = true;
		const preparing = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const thread = f.deps.thread!;
		f.deps.thread = async (...args) => {
			preparing.resolve();
			await gate.promise;
			return thread(...args);
		};
		const dispatcher = f.restart();
		const starts = () =>
			f.events.filter((e) => e.verb === "start" && e.args[4] === "work");
		try {
			await dispatcher.tick();
			await preparing.promise;
			f.items[0]!.version = 3;
			await dispatcher.tick();
		} finally {
			gate.resolve();
		}
		await dispatcher.drain();
		expect(starts()).toHaveLength(0);
		expect(f.events.some((e) => e.verb === "settle")).toBe(false);
		expect(
			JSON.parse(readFileSync(join(f.dir, `${item().id}-2.json`), "utf8")),
		).toMatchObject({ phase: "deferred", admissionState: "not_sent" });
		await dispatcher.tick();
		await dispatcher.drain();
		expect(starts()).toHaveLength(1);
		expect(starts()[0]!.input?.metadata).toMatchObject({ dispatchVersion: 3 });
	});
	it("hands an admitted Attempt and its checkout to the replacement for its first turn", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		f.control.heartbeatExpiry = true;
		f.control.cleanupRemoves = true;
		const checkouts: string[] = [];
		f.deps.provision = (_source, destination) => {
			checkouts.push(destination);
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		const recall = f.deps.recall!;
		let runner!: ReturnType<typeof f.restart>;
		f.deps.recall = async (...args) => {
			// The stop lands after admission, while the brief is being built.
			runner.stop();
			return recall(...args);
		};
		runner = f.restart();
		const starts = () =>
			f.events.filter((e) => e.verb === "start" && e.args[4] === "work");
		await runner.tick();
		await runner.drain();
		expect(starts()).toHaveLength(1);
		expect(f.releases).toHaveLength(0);
		expect(f.events.filter((e) => e.verb === "settle")).toHaveLength(0);
		const path = join(f.dir, `${item(1).id}-2.json`);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved).toMatchObject({
			phase: "admitted",
			admissionState: "admitted",
			firstTurnPending: true,
		});
		expect(existsSync(saved.repo)).toBe(true);

		f.control.history.data = [
			{
				id: saved.attemptId,
				externalSessionKey: saved.session,
				outcome: null,
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
				metadata: { dispatchVersion: 2 },
			},
		];
		f.deps.recall = recall;
		// The Attempt survived, but the replacement has lost the local registration.
		const heartbeat = f.deps.createHeartbeat!;
		f.deps.createHeartbeat = (scope) => async (receipt) => {
			if (f.control.threadSessions.length === 1)
				throw new Error(
					`Agent-Session "${saved.session}" has not been started.`,
				);
			return heartbeat(scope)(receipt);
		};
		const replacement = f.restart();
		await replacement.tick();
		await until(() => f.releases.length === 1);
		expect(starts()).toHaveLength(1);
		expect(checkouts).toEqual([saved.repo]);
		expect(f.control.threadSessions.at(-1)).toBe(saved.session.split(":")[1]);
		expect(f.briefs[0]).toContain(`already holds Attempt ${saved.attemptId}`);
		expect(f.briefs[0]).toContain(saved.repo);
		expect(
			JSON.parse(readFileSync(path, "utf8")).firstTurnPending,
		).toBeUndefined();
		f.releases[0]!();
		await replacement.drain();
		expect(f.events.filter((e) => e.verb === "settle")).toHaveLength(1);
	});
	it("continues a run whose session was lost in a restart in the same checkout, with its commits", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		f.control.heartbeatExpiry = true;
		const git = (repo: string, ...args: string[]) =>
			spawnSync("git", ["-C", repo, ...args], {
				encoding: "utf8",
			}).stdout.trim();
		const checkouts: string[] = [];
		f.deps.provision = (_source, destination) => {
			checkouts.push(destination);
			mkdirSync(destination, { recursive: true });
			git(destination, "init", "-q");
			git(
				destination,
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.test",
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				"Base",
			);
			return destination;
		};
		f.deps.baseCommit = (repo) => git(repo, "rev-parse", "HEAD");
		const recall = f.deps.recall!;
		let runner!: ReturnType<typeof f.restart>;
		f.deps.recall = async (...args) => {
			runner.stop();
			return recall(...args);
		};
		runner = f.restart();
		await runner.tick();
		await runner.drain();
		const path = join(f.dir, `${item(1).id}-2.json`);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved).toMatchObject({ phase: "admitted", firstTurnPending: true });
		writeFileSync(join(saved.repo, "change.txt"), "work\n");
		git(saved.repo, "add", "change.txt");
		git(
			saved.repo,
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@example.test",
			"commit",
			"-q",
			"-m",
			"Fictional change before the restart",
		);

		f.deps.recall = recall;
		f.control.history.data = [
			{
				id: saved.attemptId,
				externalSessionKey: saved.session,
				outcome: null,
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
				metadata: { dispatchVersion: 2 },
			},
		];
		const thread = f.deps.thread!;
		f.deps.thread = async (...args) => {
			if (args[3]) throw new Error("Claude session not found");
			return thread(...args);
		};
		const replacement = f.restart();
		await replacement.tick();
		await replacement.drain();
		const settle = f.events.find((e) => e.verb === "settle")!.args;
		expect(settle[settle.indexOf("--outcome") + 1]).toBe("expired");
		const note = settle[settle.indexOf("--note") + 1]!;
		expect(note).toContain("Fictional change before the restart");
		expect(note).toContain("change.txt");
		const log = readFileSync(join(f.dir, "dispatcher.log"), "utf8");
		expect(log).toContain('"event":"restart-session-lost"');
		expect(log).not.toContain("clean retry");

		f.control.history.data = [
			{
				id: saved.attemptId,
				externalSessionKey: saved.session,
				outcome: "expired",
				summary: note,
				metadata: { dispatchVersion: 2 },
			},
		];
		await replacement.tick();
		await until(() => f.releases.length === 1);
		expect(checkouts).toEqual([saved.repo]);
		expect(f.briefs[0]).toContain(`Reuse the retained worktree ${saved.repo}`);
		expect(f.briefs[0]).toContain("Fictional change before the restart");
		f.releases[0]!();
		await replacement.drain();
	});
	it("ends a resume whose renewed Attempt lease is already over as a fallback, not a failed run", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		f.control.heartbeatExpiry = true;
		f.control.cleanupRemoves = true;
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		const recall = f.deps.recall!;
		let runner!: ReturnType<typeof f.restart>;
		f.deps.recall = async (...args) => {
			runner.stop();
			return recall(...args);
		};
		runner = f.restart();
		await runner.tick();
		await runner.drain();
		const saved = JSON.parse(
			readFileSync(join(f.dir, `${item(1).id}-2.json`), "utf8"),
		);
		f.control.history.data = [
			{
				id: saved.attemptId,
				externalSessionKey: saved.session,
				outcome: null,
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
				metadata: { dispatchVersion: 2 },
			},
		];
		f.deps.recall = recall;
		f.deps.createHeartbeat = () => async () => ({
			expiresAt: new Date(Date.now() - 1_000).toISOString(),
		});
		const replacement = f.restart();
		await replacement.tick();
		await replacement.drain();
		const log = readFileSync(join(f.dir, "dispatcher.log"), "utf8");
		expect(log).toContain('"event":"restart-resume-fallback"');
		expect(log).not.toContain("Admission returned no live lease");
	});
	it("reads the Attempt limit once per Work version and checks again after a grant", async () => {
		const { dispatcher, items, events, dir, control } = fixture();
		items.splice(2);
		const [held, other] = items as [DispatchItem, DispatchItem];
		held.attemptGrantCount = 0;
		control.releaseTurnsImmediately = true;
		control.projectionReadiness.set(held.id, {
			ready: false,
			attemptLimitReached: true,
			reasons: [{ detail: "Attempt retry limit exhausted" }],
		});
		control.projectionReadiness.set(other.id, {
			ready: false,
			reasons: [{ detail: "Waiting for a dependency" }],
			gates: [
				{
					gate: "dependencies",
					evaluation: "failed",
					detail: "Waiting for a dependency",
				},
			],
		});
		const reads = () =>
			events
				.filter((event) => event.verb === "readiness-projection")
				.map((event) => event.input?.workItemIds);
		const poll = async () => {
			await dispatcher.tick();
			await dispatcher.drain();
		};
		const now = Date.now();
		const clock = spyOn(Date, "now");
		try {
			for (const minutes of [0, 5, 30, 60]) {
				clock.mockReturnValue(now + minutes * 60_000);
				await poll();
			}
			expect(reads()).toEqual([
				[held.id, other.id],
				[other.id],
				[other.id],
				[other.id],
			]);
			expect(events.filter((event) => event.verb === "start")).toHaveLength(0);

			held.version++;
			await poll();
			await poll();
			expect(reads().slice(-2)).toEqual([[held.id, other.id], [other.id]]);

			held.attemptGrantCount++;
			control.projectionReadiness.delete(held.id);
			await poll();
			expect(reads().at(-1)).toEqual([held.id, other.id]);
			expect(
				events
					.filter((event) => event.verb === "start" && event.args[4] === "work")
					.map((event) => event.args[6]),
			).toEqual([held.id]);
			const limitReads = readFileSync(join(dir, "dispatcher.log"), "utf8")
				.split("\n")
				.filter((line) => line.includes('"event":"attempt-limit-read"'))
				.map((line) => JSON.parse(line).workVersion);
			expect(limitReads).toEqual([held.version - 1, held.version]);
		} finally {
			clock.mockRestore();
		}
	}, 15_000);

	it("shares poll projections and retains each fence when settlement fails", async () => {
		const { dispatcher, releases, dir, events, control } = fixture();
		control.settlementError = new Error("Transient settlement failure");
		await dispatcher.tick();
		await until(() => releases.length === 3);
		for (const verb of ["attempts-projection", "readiness-projection"]) {
			expect(
				events
					.filter((event) => event.verb === verb)
					.map((event) => event.input?.workItemIds),
			).toEqual([[item(1).id, item(2).id, item(3).id]]);
		}
		for (const release of releases) release();
		await dispatcher.drain();
		const saved = JSON.parse(
			readFileSync(join(dir, `${item(1).id}-2.json`), "utf8"),
		);
		expect(saved).toMatchObject({
			phase: "settling",
			attemptId: "fictional-attempt",
			outcome: "succeeded",

			settlementRetries: 1,
		});
		expect(saved.recheckAt).toBeGreaterThan(Date.now());
	});
});

it("keeps the selected organization and workspace when dropping inherited identity", () => {
	const args = ["--executor", "codex", "--rules", projectId];
	const env = { TEDIX_WORKSPACE: "acme", TEDIX_ORGANIZATION: "org_acme" };
	expect(() =>
		parseServeOptions(
			[...args, "--organization", "org_acme", "--organization", "org_other"],
			env,
		),
	).toThrow("Conflicting");
	const duty = runnerDutyFromServeOptions(
		parseServeOptions(
			[
				...args,
				"--repo",
				"/repo/a&b",
				"--placement-config",
				"/repo/routes.json",
			],
			env,
		),
	);
	const served = runnerServeArgs(duty);
	expect(
		runnerDutyFromServeOptions(
			parseServeOptions([...served.slice(0, 4), ...served.slice(6)], {}),
		),
	).toEqual(duty);
	expect(
		laneChildEnv({
			...env,
			CODEX_THREAD_ID: "parent",
			TEDIX_EXTERNAL_AGENT: "parent",
		}),
	).toEqual(env);
});

function gitFixture(sourceDirectory = "source") {
	const root = mkdtempSync(join(tmpdir(), "lane-git-test-"));
	dirs.push(root);
	const repo = join(root, sourceDirectory);
	mkdirSync(repo, { recursive: true });
	const git = (args: string[], cwd = repo) => {
		const result = spawnSync("git", args, { cwd, encoding: "utf8" });
		if (result.status !== 0) throw new Error(result.stderr);
		return result.stdout.trim();
	};
	git(["init", "-b", "main"]);
	git(["config", "user.name", "Test"]);
	git(["config", "user.email", "test@example.com"]);
	git(["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "base"]);
	const remote = join(root, "origin.git");
	git(["init", "--bare", remote]);
	git(["remote", "add", "origin", remote]);
	git(["push", "origin", "main"]);
	return { root, repo, git };
}

it("requires product deployment ancestry for the checkout's own repository", async () => {
	const { root, repo, git } = gitFixture();
	const previous = git(["rev-parse", "HEAD"]);
	const commit = (message: string) => {
		const path = message === "first landed commit" ? "apps/api" : "apps/mcp";
		mkdirSync(join(repo, path), { recursive: true });
		writeFileSync(join(repo, path, "source.ts"), message);
		git(["add", "."]);
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			message,
		]);
		return git(["rev-parse", "HEAD"]);
	};
	const first = commit("first landed commit");
	const second = commit("second landed commit");
	const descendant = commit("deployed descendant");
	git(["push", "origin", "main"]);
	const env = {
		TEDIX_CONFIG_DIR: join(root, "config"),
		TEDIX_API_URL: "https://api.example.test:8443/v1/",
		TEDIX_MCP_URL: undefined,
		TEDIX_LANE_VERIFY_HEALTH_URLS: undefined,
	};
	const previousEnv = Object.keys(env).map(
		(key) => [key, process.env[key]] as const,
	);
	fixtureCleanup.push(async () => {
		for (const [key, value] of previousEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	writeWorkspaceCredentials("acme", {
		loginId: "fixture",
		mcpUrl: "https://gateway.example.test/connect/mcp?tenant=acme",
	});
	const check = (deployedSha: string) =>
		landedDeployments(
			repo,
			[first, second],
			undefined,
			options.scope,
			async () => Response.json({ deployedSha }),
		);
	await expect(check(descendant)).resolves.toEqual([
		{ url: "https://api.example.test:8443/health", sha: descendant },
		{ url: "https://gateway.example.test/health", sha: descendant },
	]);
	const read = async (url: string) =>
		Response.json({
			deployedSha: url.includes("api.example") ? first : second,
		});
	await expect(
		landedDeployments(repo, [first], undefined, options.scope, async (url) => {
			expect(url).toBe("https://api.example.test:8443/health");
			return read(url);
		}),
	).resolves.toEqual([
		{ url: "https://api.example.test:8443/health", sha: first },
	]);
	await expect(
		landedDeployments(repo, [first, second], undefined, options.scope, read),
	).resolves.toEqual([
		{ url: "https://api.example.test:8443/health", sha: first },
		{ url: "https://gateway.example.test/health", sha: second },
	]);

	const url = "https://live.example.test/custom-health";
	process.env.TEDIX_LANE_VERIFY_HEALTH_URLS = `  ${url}  ${url}  `;
	await expect(check(previous)).rejects.toThrow("does not prove deployment");
	await expect(check(first)).rejects.toThrow(second);
	await expect(check(descendant)).resolves.toEqual([{ url, sha: descendant }]);
	await expect(check("f".repeat(40))).rejects.toThrow(
		"missing from the product checkout after fetching origin/main",
	);
	await expect(
		landedDeployments(
			repo,
			[first],
			"example/operations",
			options.scope,
			async () => Response.json({ deployedSha: descendant }),
		),
	).rejects.toThrow("requires the checkout's GitHub origin");
});

it("reuses a prepared checkout with the dispatcher's lock", async () => {
	const { root, repo, git } = gitFixture();
	const destination = join(root, "repo");
	expect(await provisionLaneWorktree(repo, destination)).toBe(destination);

	const trace = join(root, "git-trace");
	const previousTrace = process.env.GIT_TRACE;
	process.env.GIT_TRACE = trace;
	try {
		expect(await provisionLaneWorktree(repo, destination)).toBe(destination);
	} finally {
		if (previousTrace === undefined) delete process.env.GIT_TRACE;
		else process.env.GIT_TRACE = previousTrace;
	}
	expect(readFileSync(trace, "utf8")).not.toContain("git worktree lock");
	expect(git(["worktree", "list", "--porcelain"])).toContain(
		"locked Tedix dispatcher checkout:",
	);
}, 30_000);

it("places lane locks in the source's Git folder even when Git answers with a relative path", async () => {
	const { root, repo } = gitFixture();
	const bin = join(root, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "git"), '#!/bin/sh\necho "${GIT_STUB_ANSWER}"\n', {
		mode: 0o755,
	});
	const previous = {
		path: process.env.PATH,
		answer: process.env.GIT_STUB_ANSWER,
	};
	process.env.PATH = `${bin}:${previous.path}`;
	try {
		process.env.GIT_STUB_ANSWER = ".git";
		expect(await gitCommonDir(repo)).toBe(join(repo, ".git"));
		process.env.GIT_STUB_ANSWER = ".";
		expect(await gitCommonDir(repo)).toBe(repo);
		process.env.GIT_STUB_ANSWER = "";
		await expect(gitCommonDir(repo)).rejects.toThrow("no common directory");
	} finally {
		process.env.PATH = previous.path;
		if (previous.answer === undefined) delete process.env.GIT_STUB_ANSWER;
		else process.env.GIT_STUB_ANSWER = previous.answer;
	}
});

it("reuses a recent origin/main when the refresh fetch fails", async () => {
	const { root, repo, git } = gitFixture();
	const head = git(["rev-parse", "HEAD"]);
	expect(await provisionLaneWorktree(repo, join(root, "first"))).toBe(
		join(root, "first"),
	);
	git(["remote", "set-url", "origin", join(root, "missing.git")]);
	const stamp = join(repo, ".git", "tedix-source-refreshed");
	const age = (minutes: number) => {
		const at = new Date(Date.now() - minutes * 60_000);
		utimesSync(stamp, at, at);
	};

	age(5);
	const logs: string[] = [];
	const second = join(root, "second");
	expect(
		await provisionLaneWorktree(repo, second, (line) => logs.push(line)),
	).toBe(second);
	expect(git(["rev-parse", "HEAD"], second)).toBe(head);
	expect(logs.join("\n")).toContain("reused because the refresh failed");

	age(20);
	await expect(
		provisionLaneWorktree(repo, join(root, "third")),
	).rejects.toThrow("missing.git");
}, 30_000);

it("fetches origin/main again when a recent stamp has no resolvable base", async () => {
	const { root, repo, git } = gitFixture();
	const head = git(["rev-parse", "HEAD"]);
	expect(await provisionLaneWorktree(repo, join(root, "first"))).toBe(
		join(root, "first"),
	);
	git(["update-ref", "-d", "refs/remotes/origin/main"]);

	const logs: string[] = [];
	const destination = join(root, "recovered");
	expect(
		await provisionLaneWorktree(repo, destination, (line) => logs.push(line)),
	).toBe(destination);
	expect(git(["rev-parse", "HEAD"], destination)).toBe(head);
	expect(logs.join("\n")).toContain("origin/main fetched");
}, 30_000);

it("prepares from the fetched origin/main when the source checkout cannot move", async () => {
	const { root, repo, git } = gitFixture();
	const before = git(["rev-parse", "HEAD"]);
	const other = join(root, "other");
	git(["clone", join(root, "origin.git"), other], root);
	git(
		[
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			"landed",
		],
		other,
	);
	git(["push", "origin", "main"], other);
	const landed = git(["rev-parse", "HEAD"], other);
	// Another Git command holds the source index, so the merge fails.
	writeFileSync(join(repo, ".git", "index.lock"), "");

	const logs: string[] = [];
	const checkout = join(root, "checkout");
	expect(
		await provisionLaneWorktree(repo, checkout, (line) => logs.push(line)),
	).toBe(checkout);
	expect(git(["rev-parse", "HEAD"], checkout)).toBe(landed);
	expect(git(["rev-parse", "HEAD"])).toBe(before);
	expect(logs.join("\n")).toContain("source checkout not moved forward");
}, 30_000);

it("provisions when a lane folder exists without a worktree record", async () => {
	const { root, repo, git } = gitFixture();
	const destination = join(root, "repo");
	const leftover = join(root, "lane-3f2b8c1e-5d7a-4e9b-8c1d-2a6f4b7e9c10");
	mkdirSync(leftover);
	writeFileSync(join(leftover, ".git"), `gitdir: ${join(root, "gone")}\n`);

	expect(await provisionLaneWorktree(repo, destination)).toBe(destination);
	expect(git(["worktree", "list", "--porcelain"])).toContain(
		"locked Tedix dispatcher checkout: removed by the dispatcher",
	);
}, 30_000);

it("keeps the registration of a checkout a live process is still preparing", async () => {
	const { root, repo, git } = gitFixture();
	const item = "3f2b8c1e-5d7a-4e9b-8c1d-2a6f4b7e9c10";
	const run = join(root, "runs", `${item}-1`);
	mkdirSync(run, { recursive: true });
	writeFileSync(
		join(root, `${item}-1.json`),
		JSON.stringify({ itemId: item, phase: "failed" }),
	);
	const staging = join(run, "lane-3f2b8c1e-5d7a-4e9b-8c1d-2a6f4b7e9c11");
	const lock = (pid: number) =>
		git([
			"worktree",
			"lock",
			"--reason",
			`Tedix dispatcher checkout: being prepared by pid ${pid}`,
			staging,
		]);
	git(["worktree", "add", "--detach", staging]);
	lock(process.pid);
	const refused: string[] = [];
	expect(
		await cleanupLaneWorktree(
			repo,
			staging,
			() => false,
			true,
			(reason) => refused.push(reason),
		),
	).toBe(false);
	expect(refused).toEqual(["a process is still preparing the checkout"]);
	expect(git(["worktree", "list", "--porcelain"])).toContain(staging);

	git(["worktree", "unlock", staging]);
	lock(spawnSync(process.execPath, ["-e", ""]).pid);
	expect(await cleanupLaneWorktree(repo, staging, () => false, true)).toBe(
		true,
	);
	expect(git(["worktree", "list", "--porcelain"])).not.toContain(staging);
}, 30_000);

it("removes a settled checkout a stopped removal left without .gitignore and with untracked dependencies", async () => {
	const { root, repo, git } = gitFixture();
	const item = "3f2b8c1e-5d7a-4e9b-8c1d-2a6f4b7e9c20";
	const run = join(root, "runs", `${item}-1`);
	mkdirSync(run, { recursive: true });
	writeFileSync(
		join(root, `${item}-1.json`),
		JSON.stringify({ itemId: item, phase: "settled", outcome: "succeeded" }),
	);
	writeFileSync(join(repo, ".gitignore"), "node_modules\n");
	git(["add", ".gitignore"]);
	git(["commit", "-q", "-m", "ignore"]);
	git(["push", "-q", "origin", "main"]);
	git(["fetch", "-q", "origin"]);
	const checkout = join(run, "repo");
	git(["worktree", "add", "--detach", checkout]);
	rmSync(join(checkout, ".gitignore"));
	mkdirSync(join(checkout, "node_modules/dep"), { recursive: true });
	writeFileSync(join(checkout, "node_modules/dep/index.js"), "");

	expect(
		await cleanupLaneWorktree(repo, checkout, () => false, "terminal"),
	).toBe(true);
	expect(existsSync(checkout)).toBe(false);
	expect(readdirSync(run)).toEqual([]);
	expect(git(["worktree", "list", "--porcelain"])).not.toContain(checkout);
	// Nothing but dependencies was untracked, so no snapshot of them is saved.
	expect(git(["for-each-ref", "refs/lane-evicted"])).toBe("");
}, 30_000);

it("leaves an externally locked checkout untouched and provisions beside it", async () => {
	const { root, repo, git } = gitFixture();
	const destination = join(root, "repo");
	git(["worktree", "add", "--detach", destination]);
	git(["worktree", "lock", "--reason", "operator hold", destination]);
	const originalHead = git(["rev-parse", "HEAD"], destination);
	git([
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--allow-empty",
		"-m",
		"advance main",
	]);
	git(["push", "origin", "main"]);

	expect(await provisionLaneWorktree(repo, destination)).toBe(
		`${destination}-2`,
	);
	expect(git(["rev-parse", "HEAD"], destination)).toBe(originalHead);
	expect(git(["worktree", "list", "--porcelain"])).toContain(
		"locked operator hold",
	);
}, 30_000);

it("keeps a registered worktree holding unlanded commits and provisions beside it", async () => {
	const { root, repo, git } = gitFixture();
	const destination = join(root, "repo");
	git(["worktree", "add", "--detach", destination]);
	git(
		["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "local"],
		destination,
	);
	const local = git(["rev-parse", "HEAD"], destination);
	expect(await refreshRetainedLaneWorktree(repo, destination)).toBeUndefined();
	expect(await provisionLaneWorktree(repo, destination)).toBe(
		`${destination}-2`,
	);
	expect(git(["rev-parse", "HEAD"], destination)).toBe(local);
}, 30_000);

it("claims repository-bound Work from a registered secondary source", async () => {
	const secondary = gitFixture("runner-repos/web-local");
	const remote = "https://github.com/example/web.git";
	secondary.git([
		"config",
		`url.${join(secondary.root, "origin.git")}.insteadOf`,
		remote,
	]);
	secondary.git(["remote", "set-url", "origin", remote]);
	const f = fixture();
	f.items.splice(2);
	f.items[0]!.projectId = "44444444-4444-4444-8444-444444444444";
	f.items[0]!.metadata = {
		executor: "codex",
		laneDispatch: { repository: "Example/Web" },
	};
	f.items[0]!.provenance = { githubFullName: "example/other" };
	f.items[1]!.provenance = { githubFullName: "example/other" };
	f.deps.hasRepository = defaultDeps.hasRepository;
	f.deps.sourceFolders = () =>
		defaultDeps.sourceFolders({ TEDIX_CONFIG_DIR: secondary.root });
	f.deps.repository = checkoutRepository;
	f.deps.provision = provisionLaneWorktree;
	f.control.declareCompleted = false;
	f.control.exitCode = 1;
	f.control.releaseTurnsImmediately = true;
	const runner = f.restart();

	await runner.tick();
	await runner.drain();
	const starts = f.events.filter(
		(event) => event.verb === "start" && event.input,
	);
	expect(starts).toHaveLength(1);
	expect(starts[0]!.args).toContain(f.items[0]!.id);
	expect(starts[0]!.input?.metadata).toMatchObject({
		checkoutRepository: "example/web",
	});
	const receipt = JSON.parse(
		readFileSync(join(f.dir, `${f.items[0]!.id}-2.json`), "utf8"),
	);
	expect(receipt.sourceRepo).toBe(secondary.repo);
	expect(await checkoutRepository(receipt.repo)).toBe("example/web");
	expect(secondary.git(["worktree", "list"])).toContain(receipt.repo);
	// The failed Attempt awaits a retry; only disk pressure may release it.
	expect(
		await cleanupLaneWorktree(f.config.repo, receipt.repo, () => false, true),
	).toBe(false);
	expect(secondary.git(["worktree", "list"])).toContain(receipt.repo);
	expect(
		await cleanupLaneWorktree(
			f.config.repo,
			receipt.repo,
			() => false,
			"pressure",
		),
	).toBe(true);
	expect(secondary.git(["worktree", "list"])).not.toContain(receipt.repo);
}, 30_000);

it("reuses and refreshes the same checkout after a failed Attempt", async () => {
	const { repo: source, git } = gitFixture();
	const f = fixture();
	f.items.splice(1);
	f.config.repo = source;
	const provision = spyOn(f.deps, "provision").mockImplementation(
		(source, destination) => provisionLaneWorktree(source, destination),
	);
	f.deps.refreshRetainedCheckout = refreshRetainedLaneWorktree;
	f.deps.baseCommit = (repo) => git(["rev-parse", "HEAD"], repo);
	f.control.cleanupRemoves = true;
	f.control.uniqueAttempts = true;
	f.control.declareCompleted = false;
	f.control.exitCode = 1;
	f.control.releaseTurnsImmediately = true;
	const runner = f.restart();
	const receiptPath = join(f.dir, `${item().id}-2.json`);
	const readReceipt = () => JSON.parse(readFileSync(receiptPath, "utf8"));

	await runner.tick();
	await runner.drain();
	const first = readReceipt();
	expect(first.outcome).toBe("failed");
	expect(f.control.cleanups).toBe(0);
	expect(existsSync(first.repo)).toBe(true);

	git([
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--allow-empty",
		"-m",
		"advance main",
	]);
	git(["push", "origin", "main"]);
	const main = git(["rev-parse", "HEAD"]);
	f.control.history.data = [
		{
			id: first.attemptId,
			externalSessionKey: first.session,
			outcome: "failed",
			metadata: { dispatchVersion: 2 },
		},
	];
	await runner.tick();
	await runner.drain();
	const retry = readReceipt();
	expect(retry).toMatchObject({
		repo: first.repo,
		baseCommit: main,
		outcome: "failed",
	});
	expect(retry.attemptId).not.toBe(first.attemptId);
	expect(f.releases).toHaveLength(2);
	expect(git(["rev-parse", "HEAD"], first.repo)).toBe(main);
	expect(provision).toHaveBeenCalledTimes(1);
	expect(f.control.cleanups).toBe(0);
}, 30_000);

it("never sweeps or evicts a checkout whose Attempt process is still live", async () => {
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
		detached: true,
		stdio: "ignore",
	});
	await once(child, "spawn");
	try {
		const { dispatcher, dir, items, control } = fixture();
		items.splice(0);
		const repo = join(dir, "runs", `${item().id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(
			join(dir, `${item().id}-2.json`),
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "settled",
				outcome: "failed",
				attemptId: "attempt",
				session: "codex:live",
				pid: child.pid,
				repo,
			}),
		);
		control.cleanupRemoves = true;
		control.runSize = 100 * 1024 ** 3;
		await dispatcher.tick();
		await dispatcher.drain();
		expect(control.cleanups).toBe(0);
		expect(existsSync(repo)).toBe(true);
	} finally {
		const exited = once(child, "exit");
		process.kill(-child.pid!, "SIGTERM");
		await exited;
	}
});

it("keeps a failed run's checkout for its retry and evicts settled folders first under the cap", async () => {
	const { dispatcher, dir, items, control } = fixture({
		capBytes: 3 * 1024 ** 3,
	});
	items.splice(0);
	const failed = join(dir, "runs", `${item(1).id}-2`, "repo");
	const settled = join(dir, "runs", `${item(2).id}-2`, "repo");
	for (const [repo, id, outcome] of [
		[failed, item(1).id, "failed"],
		[settled, item(2).id, "succeeded"],
	] as const) {
		mkdirSync(repo, { recursive: true });
		writeFileSync(
			join(dir, `${id}-2.json`),
			JSON.stringify({
				itemId: id,
				version: 2,
				phase: "settled",
				outcome,
				admissionState: "admitted",
				attemptId: `attempt-${id}`,
				session: "codex:done",
				repo,
				retentionSettledAt: Date.now(),
			}),
		);
		control.runSizes.set(dirname(repo), 2 * 1024 ** 3);
	}
	// The retry's folder is the older one, which oldest-first eviction took.
	const old = new Date(Date.now() - 3 * 60 * 60_000);
	utimesSync(dirname(failed), old, old);
	const tried = new Set<string>();
	const { deps } = dispatcher as unknown as {
		deps: { cleanup: (source: string, destination: string) => boolean };
	};
	deps.cleanup = (_source, destination) => {
		control.cleanups++;
		// The ordinary sweep refuses once; only the cap's eviction removes.
		if (!tried.has(destination)) {
			tried.add(destination);
			return false;
		}
		rmSync(destination, { recursive: true });
		return true;
	};
	await dispatcher.tick();
	await dispatcher.drain();
	expect(existsSync(settled)).toBe(false);
	expect(existsSync(failed)).toBe(true);
	expect(tried.has(failed)).toBe(false);
});

it.each([
	["keeps", 0, true],
	["evicts after a day", 25 * 60 * 60_000, false],
] as const)(
	"%s the checkout of a run whose lease expired before its resume",
	async (_label, age, kept) => {
		const { dispatcher, dir, items, control } = fixture();
		items.splice(0);
		const repo = join(dir, "runs", `${item(1).id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(
			join(dir, `${item(1).id}-2.json`),
			JSON.stringify({
				itemId: item(1).id,
				version: 2,
				phase: "deferred",
				outcome: "expired",
				interrupted: true,
				leaseRejected: true,
				admissionState: "admitted",
				attemptId: "attempt-expired",
				session: "claude-code:paused-resume",
				repo,
				retentionSettledAt: Date.now() - age,
			}),
		);
		control.cleanupRemoves = true;
		await dispatcher.tick();
		await dispatcher.drain();
		expect(existsSync(repo)).toBe(kept);
	},
);

describe("structured dispatcher outcomes", () => {
	const existing = () => ({
		...completedResult(),
		outcome: "already_satisfied",
		ciApprovalId: "77777777-7777-4777-8777-777777777777",
		commitSha: "b".repeat(40),
		runId: 123,
		workflowName: "Full suite hourly",
		minimumCommit: "abcdef1",
		rootCause: "Fixture parity mismatch",
	});
	function liveFence(f: ReturnType<typeof fixture>) {
		const saved = JSON.parse(
			readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"),
		);
		f.control.history.data = [
			{
				id: saved.attemptId,
				externalSessionKey: saved.session,
				outcome: null,
				expiresAt: new Date(Date.now() + 300000).toISOString(),
				metadata: { dispatchVersion: 2 },
			},
		];
	}
	it("keeps evidence links from a deferred result in the Attempt settlement", async () => {
		const f = fixture();
		f.items.splice(1);
		const evidence = "tedix://example/evidence";
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({
			...completedResult(),
			outcome: "deferred",
			reason: "Measurement window",
			notBefore: "2099-01-01T00:00:00Z",
			evidence,
		})}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		liveFence(f);
		f.releases[0]!();
		await f.dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle");
		expect(settle?.input).toMatchObject({
			metadata: {
				laneResult: { outcome: "deferred", evidenceRefs: [evidence] },
			},
		});
	});

	it("rejects already_satisfied without CI approval with actionable guidance", async () => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		f.control.finalMessage = `Already fixed on main\nTEDIX_LANE_RESULT ${JSON.stringify({ ...existing(), ciApprovalId: undefined })}`;
		f.deps.verifyExisting = async () => {
			throw new Error("Must not request CI proof without CI approval");
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		liveFence(f);
		f.releases[0]!();
		await dispatcher.drain();
		const settle = f.events.find((e) => e.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("rejected");
		const note = settle.args[settle.args.indexOf("--note") + 1]!;
		expect(note).toContain("Result rejected");
		expect(note).toContain("outcome=landed_unverified with existingCommits");
		expect(note).toContain("Already fixed on main");
		expect(note).not.toContain("runner fault");
		expect(f.events.some((e) => e.verb === "approval-audit-list")).toBe(false);
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
});

describe("provider limits from a failed exit", () => {
	// Sanitized from Work c6befc89 (12 Dec 2026): the agent's summary named
	// "rate limits" and the process still exited non-zero.
	const summary = `I cut the test file from 1694 to 782 lines, and its tests pass.\n\n**Removed:**\n- Direct error-mapping checks for not found, bad credentials and both rate limits.`;
	it.each([
		{ name: "an Anthropic completion summary", limited: false },
		{
			name: "an Anthropic rate-limit error",
			message: `API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your rate limit."}}`,
			limited: true,
		},
		{
			name: "an Anthropic usage limit",
			message: "You've hit your limit · resets 3pm (UTC)",
			limited: true,
		},
	])(
		"$name starts cooldown: $limited",
		async ({ message, limited }) => {
			const f = fixture({ executor: "claude-code" });
			f.items.splice(1);
			f.control.releaseTurnsImmediately = true;
			f.control.exitCode = 1;
			if (message) {
				f.control.finalMessage = message;
				f.control.declareCompleted = false;
				f.control.telemetryOutcome = "failed";
			} else f.control.finalMessage = summary;
			const dispatcher = f.restart();
			await dispatcher.tick();
			await dispatcher.drain();
			const receipt = JSON.parse(
				readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"),
			);
			const budgets = join(f.dir, "budgets.state");
			const cooldown =
				existsSync(budgets) &&
				readFileSync(budgets, "utf8").includes("backoffUntil");
			expect(cooldown).toBe(limited);
			expect(receipt.failure?.category === "provider_quota").toBe(limited);
			expect(String(receipt.note).includes("Provider limit reached")).toBe(
				limited,
			);
		},
		30_000,
	);
});

describe("push conflict recovery", () => {
	it.each([
		{ reason: "conflict", turns: 2, recovered: true },
		{ reason: "conflict", turns: 3, recovered: false },
		{ reason: "replaced-history", turns: 1, recovered: false },
	] as const)(
		"$reason settles after $turns turn(s), recovered $recovered",
		async ({ reason, turns, recovered }) => {
			const f = fixture();
			f.items.splice(1);
			f.items[0]!.workKind = "coding";
			const result = completedResult(f.items[0]!);
			f.control.codexResultFile = JSON.stringify({
				...result,
				outcome: "incomplete",
				remaining: refusalSentence({ reason }),
			});
			const sessions: string[] = [];
			f.control.duringTurn = (sessionKey) => {
				sessions.push(sessionKey);
			};
			await f.dispatcher.tick();
			for (let turn = 1; turn <= turns; turn++) {
				await until(() => f.releases.length === turn);
				if (turn > 1) {
					expect(f.briefs[turn - 1]).toContain("rebase your existing commits");
					expect(f.briefs[turn - 1]).toContain("run bun run push again");
					expect(
						f.events.filter((event) => event.verb === "settle"),
					).toHaveLength(0);
				}
				if (recovered && turn === turns) {
					f.control.commits = ["b".repeat(40)];
					f.control.codexResultFile = JSON.stringify({
						...result,
						outcome: "landed_unverified",
						unverified: "Awaiting live verification",
					});
				}
				f.releases[turn - 1]!();
			}
			await f.dispatcher.drain();
			expect(sessions).toHaveLength(turns);
			expect(new Set(sessions).size).toBe(1);
			expect(
				f.events.filter(
					(event) => event.args[4] === "work" && event.verb === "start",
				),
			).toHaveLength(1);
			const settlements = f.events.filter((event) => event.verb === "settle");
			expect(settlements).toHaveLength(1);
			const settle = settlements[0]!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				recovered ? "landed_unverified" : "rejected",
			);
			if (!recovered)
				expect(settle.input?.metadata).toMatchObject(
					reason === "conflict"
						? { failureCategory: "push_conflict", failureClass: "environment" }
						: { failureCategory: "agent_gave_up", failureClass: "task" },
				);
		},
	);
});

describe("push recovery after an agent turn ends", () => {
	const stoppedPush =
		'error: script "push" was terminated by signal SIGTERM (Polite quit request)';

	it.each(["passed", "failed", "interrupted"] as const)(
		"keeps the Attempt open for a queued push that later %s",
		async (terminalState) => {
			const f = fixture();
			f.items.splice(1);
			const work = f.items[0]!;
			work.workKind = "coding";
			const repo = join(f.dir, "checkout");
			f.deps.provision = () => {
				mkdirSync(repo, { recursive: true });
				return repo;
			};
			f.control.declareCompleted = false;
			f.control.codexResultFile = JSON.stringify({
				...completedResult(work),
				outcome: "incomplete",
				remaining: stoppedPush,
			});
			f.control.duringTurn = () => {
				const start = f.events.find((event) => event.verb === "start")!;
				f.control.history.data = [
					{
						id: "fictional-attempt",
						externalSessionKey: start.env.TEDIX_AGENT_SESSION,
						metadata: { dispatchVersion: work.version },
						expiresAt: new Date(Date.now() + 300_000).toISOString(),
					},
				];
			};
			const landedSha = "c".repeat(40);
			let pushes = 0;
			f.control.recoveryPush = async (_repo, env) => {
				expect(state).toBe("interrupted");
				expect(env.TEDIX_AGENT_SESSION).toBe(waiting.session);
				expect(env.TEDIX_EXTERNAL_AGENT).toBe(waiting.executorKey);
				expect(env.TEDIX_LANE_AGENT_STORE).toBe(store);
				expect(renewals).toHaveLength(2);
				pushes++;
				state = "pending";
			};
			let state: "pending" | "passed" | "failed" | "interrupted" = "pending";
			const id = "1234-5678";
			const replacementId = "1235-5679";
			const refusal = refusalSentence({ reason: "conflict" });
			f.deps.inspectPush = async (_repo, workId, session) => {
				expect(workId).toBe(work.id);
				expect(session).toBe(
					String(f.control.history.data[0]?.externalSessionKey),
				);
				return {
					id: pushes ? replacementId : id,
					state,
					refusal: state === "failed" ? refusal : undefined,
				};
			};
			const dispatcher = f.restart();
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await dispatcher.drain();
			expect(f.events.some((event) => event.verb === "settle")).toBe(false);
			expect(f.events.some((event) => event.verb === "heartbeat")).toBe(true);
			expect(f.control.cleanups).toBe(0);
			const path = join(f.dir, `${work.id}-${work.version}.json`);
			const waiting = JSON.parse(readFileSync(path, "utf8"));
			expect(waiting).toMatchObject({
				phase: "settling",
				waitingForLanding: id,
			});

			// The queued push authorizes with the lane's isolated store, which
			// the ended turn no longer renews.
			const store = join(
				f.dir,
				"runs",
				`${work.id}-${work.version}`,
				`${waiting.attemptId}-agent`,
			);
			mkdirSync(store, { recursive: true });
			const renewals: string[] = [];
			f.deps.writeLaneCredential = async (input) => {
				renewals.push(`${input.sessionKey}:${input.storeDir}`);
				return { principalKey: "fictional", expiresAt: 0, usableUntil: 0 };
			};
			writeFileSync(path, JSON.stringify({ ...waiting, recheckAt: 0 }));
			const waitingAgain = f.restart();
			await waitingAgain.tick();
			await waitingAgain.drain();
			expect(renewals).toEqual([`${waiting.session}:${store}`]);

			state = terminalState;
			if (state === "passed") f.control.commits = [landedSha];
			writeFileSync(path, JSON.stringify({ ...waiting, recheckAt: 0 }));
			const restarted = f.restart();
			await restarted.tick();
			await restarted.drain();
			if (terminalState === "interrupted") {
				expect(f.events.some((event) => event.verb === "settle")).toBe(false);
				const recheck = () => {
					const saved = JSON.parse(readFileSync(path, "utf8"));
					writeFileSync(path, JSON.stringify({ ...saved, recheckAt: 0 }));
					return saved;
				};
				recheck();
				const replacement = f.restart();
				await replacement.tick();
				await replacement.drain();
				expect(recheck().waitingForLanding).toBe(replacementId);
				state = "passed";
				f.control.commits = [landedSha];
				await replacement.tick();
				await replacement.drain();
			}
			const settlements = f.events.filter((event) => event.verb === "settle");
			expect(settlements).toHaveLength(1);
			const settle = settlements[0]!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				state === "failed" ? "failed" : "landed_unverified",
			);
			expect(pushes).toBe(terminalState === "interrupted" ? 1 : 0);
			expect(settle.args[settle.args.indexOf("--note") + 1]).not.toContain(
				stoppedPush,
			);
			if (state !== "failed")
				expect(settle.input?.settlement).toEqual({
					mode: "commit",
					commitShas: [landedSha],
				});
			if (state === "failed") {
				expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
					refusal,
				);
				expect(settle.input?.metadata).toMatchObject({
					failureCategory: "push_conflict",
				});
			}
		},
	);

	it.each([
		{ message: stoppedPush, exit: 1, lands: true },
		{ message: "Committed the fix locally.", exit: 0, lands: true },
		{ message: "Ready to push.", exit: 0, lands: true, incomplete: true },
		{ message: "Error: Codex app-server closed", exit: 1, lands: true },
		{
			message:
				"Claude exited without a result: killed with SIGKILL, usually by the system for memory (signal SIGKILL); last stderr: none",
			exit: 1,
			lands: false,
		},
	])(
		"settles from the runner's queue ticket for '$message'",
		async ({ message, exit, lands, incomplete }) => {
			const f = fixture();
			f.items.splice(1);
			const work = f.items[0]!;
			work.workKind = "coding";
			const original = "b".repeat(40);
			const rebased = "c".repeat(40);
			f.deps.provision = (_source, destination) => {
				mkdirSync(destination, { recursive: true });
				return destination;
			};
			f.control.finalMessage = message;
			f.control.declareCompleted = false;
			if (incomplete)
				f.control.codexResultFile = JSON.stringify({
					...completedResult(work),
					outcome: "incomplete",
					remaining: "The committed change still needs to land.",
				});
			f.control.telemetryOutcome = exit === 0 ? "succeeded" : "failed";
			f.control.exitCode = exit;
			f.control.unpushedCommits = [original];
			f.control.duringTurn = () => {
				const start = f.events.find((event) => event.verb === "start")!;
				f.control.history.data = [
					{
						id: "fictional-attempt",
						externalSessionKey: start.env.TEDIX_AGENT_SESSION,
						metadata: { dispatchVersion: work.version },
						expiresAt: new Date(Date.now() + 300000).toISOString(),
					},
				];
			};
			let pushes = 0;
			const refusal = "Push refused: this change conflicts with origin/main.";
			const id = "1234-5678";
			let state: "pending" | "passed" | "failed" = "pending";
			f.deps.inspectPush = async () =>
				pushes
					? { id, state, refusal: state === "failed" ? refusal : undefined }
					: undefined;
			f.control.recoveryPush = async (repo, env) => {
				expect(env.TEDIX_WORK_ID).toBe(work.id);
				expect(env.TEDIX_AGENT_SESSION).toBe(
					String(f.control.history.data[0]?.externalSessionKey),
				);
				expect(repo).toContain(work.id);
				pushes++;
			};
			const dispatcher = f.restart();
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await dispatcher.drain();
			expect(pushes).toBe(1);
			expect(f.events.some((event) => event.verb === "settle")).toBe(false);
			const path = join(f.dir, `${work.id}-${work.version}.json`);
			const receipt = JSON.parse(readFileSync(path, "utf8"));
			expect(receipt.waitingForLanding).toBe(id);
			state = lands ? "passed" : "failed";
			if (lands) {
				f.control.commits = [rebased];
				f.control.unpushedCommits = [];
			}
			writeFileSync(path, JSON.stringify({ ...receipt, recheckAt: 0 }));
			const restarted = f.restart();
			await restarted.tick();
			await restarted.drain();
			expect(pushes).toBe(1);
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				lands ? "landed_unverified" : "failed",
			);
			if (lands) {
				expect(settle.input?.settlement).toEqual({
					mode: "commit",
					commitShas: [rebased],
				});
				expect(settle.args[settle.args.indexOf("--note") + 1]).not.toContain(
					"Unlanded:",
				);
			} else {
				expect(settle.input?.settlement).toBeUndefined();
				expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
					refusal,
				);
			}
		},
	);

	it("requires clean local commits belonging to the Work Item", async () => {
		const { repo, git } = gitFixture();
		const workId = item().id;
		const session = "local:fictional";
		writeFileSync(join(repo, "bun.lock"), "");
		git(["add", "bun.lock"]);
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-m",
			"Work change",
			"-m",
			`Work-Item: ${workId}\nAgent-Session: ${session}`,
		]);
		expect(await canPushRetainedLane(repo, workId, session)).toBe(true);
		expect(await canPushRetainedLane(repo, workId, "local:other")).toBe(false);
		writeFileSync(join(repo, "bun.lock"), "uncommitted");
		expect(await canPushRetainedLane(repo, workId, session)).toBe(false);
		git(["restore", "bun.lock"]);
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			"Unrelated change",
		]);
		expect(await canPushRetainedLane(repo, workId, session)).toBe(false);
	});
});

describe("stale hold recovery", () => {
	const receiptPath = (dir: string, version = 2) =>
		join(dir, `${item().id}-${version}.json`);
	const receipt = (dir: string, version = 2) =>
		JSON.parse(readFileSync(receiptPath(dir, version), "utf8")) as Record<
			string,
			unknown
		>;
	const logText = (dir: string) =>
		readFileSync(join(dir, "dispatcher.log"), "utf8");
	const attempt = (extra: Record<string, unknown> = {}) => ({
		id: "99999999-9999-4999-8999-999999999999",
		externalSessionKey: "codex:other-session",
		executorType: "external_agent",
		runtimeState: "running",
		outcome: null,
		startedAt: new Date(Date.now() - 600_000).toISOString(),
		expiresAt: new Date(Date.now() + 300_000).toISOString(),
		metadata: { dispatchVersion: 2 },
		...extra,
	});
	it("keeps an orphan hold while a foreign Attempt lease is live", async () => {
		const { dispatcher, dir, items, control } = fixture();
		items.splice(1);
		writeFileSync(
			receiptPath(dir),
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "running",
				attemptId: "99999999-9999-4999-8999-999999999999",
				session: "codex:mine",
				executorKey: "key",
				admissionState: "admitted",
			}),
		);
		control.history = { data: [attempt()], nextCursor: null };
		await dispatcher.tick();
		await dispatcher.drain();
		expect(receipt(dir).phase).toBe("running");
		expect(logText(dir)).toContain('"orphan-held"');
	});
});

describe("watching and steering a run", () => {
	const fromOwner = (
		id: string,
		body: string,
		kind: "follow_up" | "stop" = "follow_up",
	) => ({
		id,
		kind,
		body,
		senderType: "user",
		senderId: "fictional-owner",
		createdAt: "2026-11-19T10:00:00.000Z",
	});
	async function deferTurnEnd(failedReads: number) {
		const f = fixture();
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		f.control.releaseTurnsImmediately = true;
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		f.deps.turnEndRetryMs = () => 0;
		const dispatcher = f.restart();
		f.control.stepReplies = Array.from(
			{ length: failedReads },
			() => new Error("Native call deadline elapsed"),
		);
		await dispatcher.tick();
		await dispatcher.drain();
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		const attempt = {
			id: "fictional-attempt-1",
			externalSessionKey: "codex:33333333-3333-4333-8333-000000000001",
			runtimeState: "running",
			outcome: null,
			expiresAt: new Date(Date.now() + 300_000).toISOString(),
		};
		f.control.history.data = [attempt];
		return { ...f, dispatcher, attempt };
	}

	it("sends the original queued steps when a deferred turn-end read recovers", async () => {
		const { dispatcher, control, events } = await deferTurnEnd(3);
		const [original] = control.stepCalls;
		expect(original?.steps.length).toBeGreaterThan(0);
		const retryOffset = control.stepCalls.length;
		await dispatcher.tick();
		await dispatcher.drain();
		expect(control.stepCalls[retryOffset]).toEqual(original!);
		expect(events.find((event) => event.verb === "settle")?.args).toContain(
			"succeeded",
		);
	});

	it("cannot settle succeeded when all turn-end reads fail", async () => {
		const { dispatcher, events } = await deferTurnEnd(15);
		for (let retry = 0; retry < 4; retry++) {
			await dispatcher.tick();
			await dispatcher.drain();
		}
		const settle = events.find((event) => event.verb === "settle")!;
		expect(settle.args).toContain("failed");
		expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
			"Could not read follow-ups at turn end after three tries: Error: Native call deadline elapsed",
		);
		expect(
			events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			),
		).toHaveLength(1);
	});

	it("does not declare success if the original Attempt expired before turn-end recovery", async () => {
		const f = await deferTurnEnd(3);
		const { dispatcher, attempt } = f;
		Object.assign(attempt, {
			runtimeState: "expired",
			outcome: "expired",
			expiresAt: new Date(Date.now() - 60_000).toISOString(),
		});
		f.items.splice(0);
		await dispatcher.tick();
		await dispatcher.drain();
		expect(
			f.events.some(
				(event) => event.verb === "settle" && event.args.includes("succeeded"),
			),
		).toBe(false);
	});

	it("does not pass a reserved action to the agent unless the accountable owner sent it", async () => {
		const body = "Send the invoice to the customer by e-mail.";
		expect(followUpRefusal(item(), fromOwner("m", body))).toBeUndefined();
		expect(
			followUpRefusal(item(), { ...fromOwner("m", body), senderType: "tedi" }),
		).toBe("Follow-up not applied: it needs the owner's own message");
		expect(
			followUpRefusal(
				{ accountableOwnerType: "tedi", accountableOwnerId: "fictional-owner" },
				fromOwner("m", body),
			),
		).toBe("Follow-up not applied: it needs the owner's own message");
		// Consent, MFA and sign-in stay with the person whoever asks.
		expect(
			followUpRefusal(item(), fromOwner("m", "Complete the MFA prompt.")),
		).toBe(
			"Follow-up not applied: consent, MFA and sign-in steps stay with the person",
		);
		expect(
			followUpRefusal(item(), {
				...fromOwner("m", "Also cover pricing."),
				senderId: "fictional-steward",
			}),
		).toBeUndefined();

		const f = fixture();
		f.items.splice(1);
		f.control.stepReplies = [
			[{ ...fromOwner("message-1", body), senderId: "fictional-steward" }],
		];
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		expect(f.briefs).toHaveLength(1);
		expect(f.control.stepCalls.flatMap((call) => call.applied)).toEqual([]);
		expect(
			f.control.stepCalls.flatMap(({ steps }) =>
				steps.map(({ kind, text }) => [kind, text]),
			),
		).toContainEqual([
			"error",
			"Follow-up not applied: it needs the owner's own message",
		]);
		expect(f.events.find((event) => event.verb === "settle")!.args).toContain(
			"succeeded",
		);
	});
});
