import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import { expect } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { laneTurnOutputPaths } from "./lane-output";
import { machineAdmission } from "./scheduler-admission";
import { WorkRunner } from "./work-runner";
import type { ServeOptions } from "./lane-serve-options";
import type { DispatchItem } from "./lane-dispatch-projection";

export const projectId = "11111111-1111-4111-8111-111111111111";
export const dirs: string[] = [];
export const fixtureCleanup: Array<() => Promise<void>> = [];
export async function cleanupRunnerFixtures() {
	const results = await Promise.allSettled(
		fixtureCleanup.splice(0).map((cleanup) => cleanup()),
	);
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
	for (const result of results) {
		if (result.status === "rejected") throw result.reason;
	}
}
export const item = (n = 1): DispatchItem => ({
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
	attemptGrantCount: 0,
});
export const options: ServeOptions = {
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
export const completedResult = (work = item()) => ({
	outcome: "completed" as const,
	workItemId: work.id,
	workVersion: work.version,
	contractVersion: work.acceptanceContract!.version,
	outcomeText: work.acceptanceContract?.doneLooksLike ?? work.title,
});
export function fixture({
	executor = "codex" as ServeOptions["executor"],
	itemCount = 1,
	capBytes = undefined as number | undefined,
	autoCleanup = true,
} = {}) {
	const dir = mkdtempSync(join(tmpdir(), "lane-dispatch-test-"));
	if (autoCleanup) dirs.push(dir);
	const items = Array.from({ length: itemCount }, (_, index) =>
		item(index + 1),
	);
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
			freeDiskBytes: () => Number.MAX_SAFE_INTEGER,
			memory: () => ({ availableBytes: 64 * 1024 ** 3, pressure: "normal" }),
		}),
		hasRepository: () => true,
		health: () => [],
		repository: async () => undefined,
		runners: () => [],
		sourceFolders: () => [],
		discoverLocalModelServers: async () => [],
		t3Probe: async () => ({
			environmentId: "test",
			capabilities: [],
			providers: [],
		}),
		devinAvailability: () => ({
			available: false,
			reason: "No test Devin host",
		}),
		observe: async () => undefined,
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
		readBudgets: async () => ({}),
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
			archive: async () => false,
			delete: async () => {},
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
	let dispatcher: WorkRunner | undefined;
	return {
		async [Symbol.asyncDispose]() {
			try {
				await cleanup();
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
		get dispatcher() {
			return (dispatcher ??= restart());
		},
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
export function receiptFile(dir: string, work = item()) {
	return join(dir, `${work.id}-${work.version}.json`);
}

export function saveReceipt(
	dir: string,
	state: Record<string, unknown>,
	work = item(),
) {
	writeFileSync(
		receiptFile(dir, work),
		JSON.stringify({
			itemId: work.id,
			version: work.version,
			...state,
		}),
	);
}

export function readReceipt(dir: string, work = item()) {
	return JSON.parse(readFileSync(receiptFile(dir, work), "utf8"));
}

export async function runTurn(
	f: ReturnType<typeof fixture>,
	beforeRelease?: () => void,
) {
	await f.dispatcher.tick();
	await until(() => f.releases.length === 1);
	beforeRelease?.();
	f.releases[0]!();
	await f.dispatcher.drain();
}

export async function until(test: () => boolean, attempts = 100) {
	for (let n = 0; n < attempts && !test(); n++)
		await new Promise((done) => setTimeout(done, 2));
	expect(test()).toBe(true);
}

export function gitFixture(sourceDirectory = "source") {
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
	git(["init", "--bare", "-b", "main", remote]);
	git(["remote", "add", "origin", remote]);
	git(["push", "origin", "main"]);
	return { root, repo, git };
}
