import { StorageBlocks } from "./storage-blocks";
import { readExecutorBudgets } from "./lane-budget";
import { AgentUnavailable } from "./agent-unavailable";
import { ReportedProviderStatusSchema } from "@tedix/api-contract/schemas/dispatcher-health";
import { LocalExecutorSchema } from "@tedix/api-contract/schemas/local-executor";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	spyOn,
} from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import * as retryTimers from "node:timers/promises";
import { laneTurnOutputPaths } from "./lane-output";
import { testRoutingPolicy } from "./lane-routing.fixture";
import { machineAdmission } from "./lane-machine-admission";
import {
	PROVIDER_AUTH_FAILURE_NOTE,
	PROVIDER_ROUTE_FAILURE_NOTE,
} from "./lane-routing";
import {
	boundLaneResultMessage,
	CodexLaneResultJsonSchema,
} from "./lane-result";
import {
	LaneDispatcher,
	followUpRefusal,
	turnAwaitsAnswer,
	LaneCommitFetchError,
	ARCHIVED_RUNS_KEPT,
	DISPATCHER_LOG_CAP_BYTES,
	MIN_FREE_DISK_BYTES,
	cleanupLaneWorktree,
	installLaneDependencies,
	laneLandingBrief,
	laneCommitChanges,
	provisionLaneWorktree,
	landedLaneCommits,
	landedDeployments,
	mainLaneCommits,
	mainWorkCommits,
	existingLaneCommits,
	retainedLaneWorktree,
	laneCheckoutInterrupted,
	sharesHistoryWithMain,
	dispatchSkip,
	FAILOVER_WAIT_MS,
	runnerChoice,
	laneDelegationRequest,
	parseServeOptions,
	runLaneServe,
	proposedAcceptance,
	serialCalls,
	cooldownGraceMs,
	type DispatchItem,
	type ServeOptions,
} from "./lane-serve";
import { childLeaseWatch } from "./lane-leases";
import { RunStepsUnavailableError } from "./lane-steps";
import {
	type RunnerDuty,
	runnerDutyFromServeOptions,
	runnerKey,
	runnerServeArgs,
	writeRunnerDuty,
} from "./supervise-runners";
import {
	collectDispatcherHealth,
	peerDispatcherIdentityApprovals,
	dispatcherNextCheckAt,
	dispatcherAdmissionProblem,
	writeDispatcherHealthSource,
} from "./dispatcher-health";
import { laneChildEnv } from "./lane-child-env";
import {
	dispatchRequestsDirectory,
	serveDispatchRequests,
} from "./lane-dispatch-wake";
import {
	answerMachineToolCall,
	machineToolHandlers,
} from "./lane-machine-tools";
import { writeWorkspaceCredentials } from "./credential-store";
import { parseOptions } from "./options";
import { CliReadError } from "./hooks/hook-io";
import { beginFileLock } from "./local-file-lock";
import { LaneOutcomeReadError } from "./lane-result";
import { runtimeAppEvidenceUri } from "./lane-runtime-app-proof";
import {
	laneProcessIdentity,
	setLaneProcessReaders,
} from "./lane-process-recovery";
import { kernelProcessFacts } from "./process-facts";
import { unpushedLaneCommits } from "./lane-unpushed";
import * as executorProbe from "./lane-executor-probe";
import { DecisionEnvelopeSchema } from "@tedix/api-contract/schemas/os-decision-deck";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";

const projectId = "11111111-1111-4111-8111-111111111111";
const dirs: string[] = [];
const fixtureCleanup: Array<() => Promise<void>> = [];
/** A runner's comparison request from every route, beside its real pick. */
const shadowChoice = (args: string[]) =>
	args[5] === "choose-tool" && JSON.parse(args.at(-1)!).shadow === true;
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
	refuse = false,
	dark = false,
	failSettle = false,
	devinReady = true,
	devinReason = "Devin is logged out",
	executor = "codex" as ServeOptions["executor"],
	coordinated = false,
	acceptProposed = false,
	capBytes = undefined as number | undefined,
	proposed = [] as DispatchItem[],
	autoCleanup = true,
} = {}) {
	const dir = mkdtempSync(join(tmpdir(), "lane-dispatch-test-"));
	if (autoCleanup) dirs.push(dir);
	const items: DispatchItem[] = [item(1), item(2), item(3)].map((row) => ({
		...row,
		metadata: {
			executor:
				executor === "any-local"
					? row.id === item(1).id
						? "claude-code"
						: "codex"
					: executor,
			...(coordinated && row.id === item(1).id
				? { laneDispatch: { state: "ready" } }
				: {}),
		},
	}));
	const devinAttempts = new Map<string, Record<string, unknown>>();
	const devinComments = new Map<string, Record<string, unknown>[]>();
	const devinOrgId = "99999999-9999-4999-8999-999999999999";
	const events: Array<{
		verb: string;
		args: string[];
		env: NodeJS.ProcessEnv;
		input?: Record<string, unknown>;
	}> = [];
	const recalls: Array<{
		brief: string;
		scope: string[];
		harness: string;
		cwd?: string;
	}> = [];
	const briefs: string[] = [];
	const releases: Array<() => void> = [];
	const control = {
		darkWake: dark,
		spawnPid: undefined as number | undefined,
		attemptId: undefined as string | undefined,
		uniqueAttempts: false,
		deliverNote: undefined as string | undefined,
		acpSessionId: undefined as string | undefined,
		telemetryOutcome: "succeeded" as "succeeded" | "stopped" | "failed",
		exitCode: 0,
		finalMessage: "Result recorded in OS.",
		declareCompleted: true,
		codexResultFile: undefined as string | null | undefined,
		provisionError: undefined as Error | undefined,
		threadError: undefined as Error | undefined,
		agentStartError: undefined as Error | undefined,
		resumeError: undefined as Error | undefined,
		threadSessions: [] as Array<string | undefined>,
		installError: undefined as Error | undefined,
		installed: [] as string[],
		commits: [] as string[],
		deployments: [] as { url: string; sha: string }[],
		deploymentChecks: [] as string[][],
		repositoryChecks: [] as string[],
		existingRefusal: undefined as string | undefined,
		existingChecks: [] as string[][],
		unpushedCommits: [] as string[],
		unpushedWait: undefined as Promise<string[]> | undefined,
		heartbeatExpiry: false,
		heartbeatError: undefined as Error | undefined,
		// Parked lease-renewal waits; releasing one runs a single renewal step.
		renewalWaits: [] as Array<{ ms: number; release: () => void }>,
		onAgentEvent: undefined as ((observedAt: number) => void) | undefined,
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
		// The output and result file each launch was given, in launch order.
		turnFiles: [] as Array<{ output: string; result?: string }>,
		// The native recovery marker each launch was handed, in launch order.
		nativePending: [] as Array<string | undefined>,
		// Each native turn saves a recovery marker and never reports it spent.
		checkpointNative: false,
		// Each native turn also reports its terminal result to the dispatcher.
		terminateNative: false,
		// The stored terminal result each launch was handed to replay, in launch order.
		nativeTerminal: [] as Array<string | undefined>,
		// The saved receipt right after each native turn reported its terminal result.
		receiptsAtTerminal: [] as string[],
		// Runs inside each agent turn, after it started and before it ends.
		duringTurn: undefined as
			| ((turn: {
					number: number;
					sessionKey: string;
					brief: string;
					args: string[];
					step: (kind: "message" | "command", text: string) => void;
			  }) => void | Promise<void>)
			| undefined,
		turns: 0,
		cleanups: 0,
		cleanupResult: true,
		cleanupRemoves: false,
		cleanupWait: undefined as Promise<boolean> | undefined,
		cleanupAfterPickup: [] as boolean[],
		runSize: 0,
		runSizes: new Map<string, number>(),
		freeDiskBytes: Number.MAX_SAFE_INTEGER,
		proofError: undefined as Error | undefined,
		settlementError: undefined as Error | undefined,
		closeoutRefusal: undefined as Error | undefined,
		ownerUpdates: [] as Record<string, unknown>[],
		evidenceError: undefined as Error | undefined,
		evidence: {
			data: [] as Record<string, unknown>[],
			nextCursor: null as unknown,
		},
		skillRun: {} as Record<string, unknown>,
		skillRunError: undefined as Error | undefined,
		rulesState: "active",
		rulesRevision: 7,
		rulesContent: "Keep all evidence in OS.",
		skill: {} as Record<string, unknown>,
		appRead: undefined as ((source: string) => unknown) | undefined,
		startError: refuse
			? new CliReadError("Admission refused: resource capacity", "CONFLICT")
			: (undefined as Error | undefined),
		startResponseError: undefined as Error | undefined,
		readiness: {
			ready: true,
			reasons: [],
		} as {
			ready: boolean;
			reasons: Array<{ code?: string; detail: string }>;
			gates?: Array<{ gate: string; evaluation: string; detail?: string }>;
		},
		completeError: undefined as Error | undefined,
		cooldownUntil: 0,
		cooldownWorkspaces: [] as Array<string | undefined>,
		recall: "",
		history: {
			data: [] as Record<string, unknown>[],
			nextCursor: null as string | null,
		},
		comments: [] as Record<string, unknown>[],
		historyError: undefined as Error | undefined,
		preparationGate: undefined as
			| { itemId: string; open: Promise<void> }
			| undefined,
	};
	let threadNumber = 0;
	let attemptNumber = 0;
	let cleaning = false;
	const config = {
		...options,
		executor,
		coordinated,
		acceptProposed,
		checkoutCapBytes: capBytes,
	};
	const deps: NonNullable<ConstructorParameters<typeof LaneDispatcher>[2]> = {
		machineAdmission: machineAdmission({
			directory: join(dir, "machine-admission"),
			configRoot: dir,
			memory: () => ({ availableBytes: 64 * 1024 ** 3, pressure: "normal" }),
		}),
		hasRepository: (folder) => !folder.endsWith("no-repository"),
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
		darkWake: () => control.darkWake,
		leaseTiming: {
			wait: (ms) =>
				new Promise<void>((resolve) => {
					control.renewalWaits.push({ ms, release: resolve });
				}),
		},
		gatewayCooldownUntil: (workspace) => {
			control.cooldownWorkspaces.push(workspace);
			return control.cooldownUntil;
		},
		available: () => ({ available: true }),
		preflight: async () => undefined,
		budgets: () => ({}),
		readBudgets: (policy, env, executors) =>
			readExecutorBudgets(policy, { ...env, PATH: "/missing" }, executors),
		modelCatalog: async () => undefined,
		devinAvailability: () =>
			devinReady
				? { available: true }
				: { available: false, reason: devinReason },
		provision: (_source, destination) => {
			if (control.provisionError) throw control.provisionError;
			return destination;
		},
		baseCommit: () => "a".repeat(40),
		installDependencies: async (repo) => {
			if (control.installError) throw control.installError;
			control.installed.push(repo);
		},
		landedCommits: async () => {
			if (control.proofError) throw control.proofError;
			return control.commits;
		},
		mainCommits: (_repo, commits) => commits,
		workCommits: async () => control.commits,
		landedDeployments: async (_repo, commits) => {
			control.deploymentChecks.push(commits);
			if (!control.deployments.length)
				throw new Error("The live surface does not contain the landed commit");
			return control.deployments;
		},
		existingCommits: async (_repo, cited) => {
			if (control.proofError) throw control.proofError;
			control.existingChecks.push(cited);
			return control.existingRefusal;
		},
		verifyRepository: (_repo, result) => {
			const proof = result.repositoryProof!;
			control.repositoryChecks.push(proof.repository);
			return {
				mode: "repository_commit",
				repository: proof.repository,
				commitSha: proof.commitSha,
				runId: proof.runId,
				runAttempt: 1,
				runCommitSha: proof.commitSha,
				evidenceUri: `https://github.com/${proof.repository}/actions/runs/${proof.runId}`,
			};
		},
		unpushedCommits: async () =>
			control.unpushedWait ?? control.unpushedCommits,
		recall: async (brief, scope, harness, _organization, cwd) => {
			recalls.push({ brief, scope, harness, cwd });
			return {
				brief: control.recall ? `${control.recall}\n\n${brief}` : brief,
				recall: control.recall,
				recallStatus: control.recall ? "matched" : "none",
			};
		},
		cleanup: (_source, destination) => {
			control.cleanups++;
			control.cleanupAfterPickup.push(
				events.some((event) => event.verb === "list"),
			);
			if (control.cleanupRemoves) rmSync(destination, { recursive: true });
			return control.cleanupWait ?? control.cleanupResult;
		},
		directoryBytes: async (path) =>
			control.runSizes.get(path) ?? control.runSize,
		freeDiskBytes: () => control.freeDiskBytes,
		thread: async (repo, executor, _model, resume) => {
			control.threadSessions.push(resume);
			if (resume && control.resumeError) throw control.resumeError;
			if (control.threadError) throw control.threadError;
			if (
				control.preparationGate &&
				repo.includes(control.preparationGate.itemId)
			)
				await control.preparationGate.open;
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
			if (args[4] === "code") response = control.appRead?.(args[5]!);
			else if (verb === "list" && input.disposition === "proposed")
				response = { data: proposed, pagination: { hasMore: false } };
			else if (verb === "list")
				// Like the server's ready filter: held Work is not offered.
				response = {
					data: items.filter(
						(row) =>
							(!input.dispatchReadyOnly ||
								(row.metadata?.laneDispatch as { state?: string })?.state !==
									"held") &&
							(!input.idPrefix || row.id === input.idPrefix),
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
			} else if (verb === "wait")
				response = {
					reason: "timeout",
					changes: [],
					cursor: {
						workItemId: args[6],
						event: 0,
						message: 0,
						response: 0,
						...(input.interactionId
							? {
									interaction: {
										id: input.interactionId,
										version: 1,
										state: "open",
									},
								}
							: {}),
					},
				};
			else if (verb === "interaction-create")
				response = { id: "fictional-request" };
			else if (verb === "interaction-list")
				response = {
					data: control.ownerUpdates.map((request) => ({ request })),
				};
			else if (verb === "get")
				response = {
					workItem: {
						...items.find((row) => row.id === args[6]),
						...(executor === "devin" ? { orgId: devinOrgId } : {}),
					},
					comments: [
						...(devinComments.get(args[6]!) ?? []),
						...control.comments,
					],
				};
			else if (verb === "attempts") {
				if (control.historyError) throw control.historyError;
				response = devinAttempts.has(args[6]!)
					? { data: [devinAttempts.get(args[6]!)], nextCursor: null }
					: control.history;
				if (control.history.data.length > 100 && !devinAttempts.has(args[6]!)) {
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
			} else if (verb === "evidence") {
				if (control.evidenceError) throw control.evidenceError;
				response = control.evidence;
			} else if (verb === "status") {
				if (control.skillRunError) throw control.skillRunError;
				response = control.skillRun;
			} else if (verb === "readiness") response = control.readiness;
			else if (verb === "runner-rules")
				response = {
					rules: { content: "The dispatcher owns the Attempt.", version: 3 },
				};
			else if (verb === "runner-rules-skill") {
				const id = input.id ?? input.slug;
				response =
					control.rulesState === "active" &&
					input.ifActiveRevision?.id === id &&
					input.ifActiveRevision.revision === control.rulesRevision
						? { entry: null, unchanged: true }
						: {
								entry: {
									id,
									revision: control.rulesRevision,
									content: control.rulesContent,
									lifecycleState: control.rulesState,
								},
							};
			} else if (verb === "show") response = control.skill;
			else if (verb === "start" && args[4] === "agent") {
				if (control.agentStartError) throw control.agentStartError;
				response = { principalKey: "local-acme" };
			} else if (verb === "start") {
				if (control.startError) throw control.startError;
				const isDevin = env.TEDIX_AGENT_SESSION?.startsWith("devin:");
				const workItem = {
					...items.find((row) => row.id === args[6]),
					orgId: devinOrgId,
				};
				const attempt = {
					id: isDevin
						? "88888888-8888-4888-8888-888888888888"
						: control.uniqueAttempts
							? `fictional-attempt-${++attemptNumber}`
							: "fictional-attempt",
					orgId: devinOrgId,
					workItemId: args[6],
					executorId: "local-acme",
					executorType: "external_agent",
					externalSessionKey: env.TEDIX_AGENT_SESSION,
					runtimeState: "running",
					outcome: null,
					metadata: { dispatchVersion: workItem.version },
					expiresAt: new Date(Date.now() + 300000).toISOString(),
				};
				if (isDevin) devinAttempts.set(args[6]!, attempt);
				if (control.startResponseError) {
					control.history.data.unshift(attempt);
					throw control.startResponseError;
				}
				response = { workItem, attempt };
			} else if (
				verb === "comment" &&
				env.TEDIX_AGENT_SESSION?.startsWith("devin:")
			) {
				const comment = {
					id: "saved-note",
					orgId: devinOrgId,
					workItemId: args[6],
					authorType: "external_agent",
					authorId: "local-acme",
					body: args[args.indexOf("--body") + 1],
					metadata: { agentSession: env.TEDIX_AGENT_SESSION },
					createdAt: new Date().toISOString(),
				};
				devinComments.set(args[6]!, [comment]);
				response = comment;
			} else if (verb === "settle" && failSettle)
				throw new Error("Transient settlement failure");
			else if (verb === "settle" && control.settlementError)
				throw control.settlementError;
			else if (verb === "settle" && input?.complete && control.closeoutRefusal)
				throw control.closeoutRefusal;
			else if (verb === "settle" && input?.complete) {
				const work = items.find((row) => row.id === args[6])!;
				if (control.deployments.length) work.disposition = "completed";
				response = {
					workItem: {
						...work,
						disposition: "completed",
						completedAt: new Date().toISOString(),
					},
				};
			} else if (verb === "complete" && control.completeError)
				throw control.completeError;
			else if (
				verb === "complete" &&
				input === undefined &&
				control.deployments.length
			) {
				const work = items.find((row) => row.id === args[6])!;
				work.disposition = "completed";
				response = { ...work, completedAt: new Date().toISOString() };
			} else if (verb === "heartbeat" && control.heartbeatError)
				throw control.heartbeatError;
			else if (verb === "heartbeat" && control.heartbeatExpiry)
				response = { expiresAt: new Date(Date.now() + 300_000).toISOString() };
			else response = {};
			return response as T;
		},
		launch: async (args, deps) => {
			const nativeExecutor = LocalExecutorSchema.parse(
				args[args.indexOf("--executor") + 1],
			);
			const brief = readFileSync(args[args.indexOf("--brief") + 1]!, "utf8");
			briefs.push(brief);
			// A follow-up turn resumes the thread with only the new message.
			const followUp =
				/follow-up-\d+\.txt$/.test(args[args.indexOf("--brief") + 1]!) ||
				/declaration-correction-\d+\.txt$/.test(
					args[args.indexOf("--brief") + 1]!,
				) ||
				brief.startsWith("The Tedix app restarted");
			const work = items.find(
				(row) => row.id === args[args.indexOf("--work-item") + 1],
			)!;
			const repoFree =
				config.repo.endsWith("no-repository") ||
				(work.workKind === "research" &&
					work.metadata?.requiresRepository === false);
			const workDirectory = repoFree ? "task" : "repo";
			expect(deps?.label).toBe(work.title);
			expect(deps?.cwd).toBe(
				join(dirname(args[args.indexOf("--brief") + 1]!), workDirectory),
			);
			expect(deps?.detachedOutputDirectory).toBe(
				join(
					dirname(args[args.indexOf("--brief") + 1]!),
					control.attemptId ??
						(nativeExecutor === "devin"
							? "88888888-8888-4888-8888-888888888888"
							: control.uniqueAttempts
								? `fictional-attempt-${attemptNumber}`
								: "fictional-attempt"),
				),
			);
			// OpenCode, like the other adapter-backed agents, gets no command: its adapter owns the turn process.
			const command = args.slice(args.indexOf("--") + 1);
			if (nativeExecutor === "tedi") expect(command).toContain("tedi-turn");
			else expect(command).toEqual(nativeExecutor === "devin" ? ["devin"] : []);
			if (!followUp) {
				expect(brief).toContain("runner rules version 3");
				// The organization's own rules are added only while its skill is active.
				expect(brief.includes(`revision ${control.rulesRevision}`)).toBe(
					control.rulesState === "active",
				);
				expect(brief.includes(control.rulesContent)).toBe(
					control.rulesState === "active",
				);
				expect(brief).toContain("already holds Attempt");
			}
			if (
				items.find((row) => row.id === args[args.indexOf("--work-item") + 1])!
					.metadata?.artifactKind === "skill_revision"
			)
				expect(brief).toContain("--evidence-kind skill_revision");
			else expect(brief).not.toContain("--evidence-kind skill_revision");
			if (!followUp && !repoFree && work.metadata?.reviewStep !== "check") {
				// One trailer paragraph with this lane's exact ids, so the pre-push
				// secret scan accepts the lane's commits.
				expect(brief).toMatch(
					new RegExp(
						`\\nWork-Item: [0-9a-f-]{36}\\nAgent-Session: ${nativeExecutor}:\\S+\\n`,
					),
				);
				expect(brief).toContain("Do not pass one -m per trailer");
			}
			expect(deps?.forwardSignals).toBe(false);
			// Like the real launcher, open this turn's output files in the
			// Attempt's folder before the agent starts.
			const output = laneTurnOutputPaths(deps!.detachedOutputDirectory!);
			writeFileSync(output.stdout, "", { flag: "wx" });
			writeFileSync(output.stderr, "", { flag: "wx" });
			control.turnFiles.push({
				output: `stdout-${output.turn}.log`,
				...(nativeExecutor === "codex"
					? { result: basename(deps!.nativeAgent!.outputPath!) }
					: {}),
			});
			if (control.acpSessionId) deps!.bindAcpSession!(control.acpSessionId);
			control.nativePending.push(deps?.nativeAgent?.pending?.marker);
			if (control.checkpointNative)
				deps!.nativeAgent!.checkpoint({
					version: 1,
					sessionId: deps!.sessionKey!,
					cwd: "/fictional",
					settings: {},
					pending: { marker: `marker-${control.turns + 1}` },
				});
			control.nativeTerminal.push(deps?.nativeAgent?.terminal?.marker);
			if (control.terminateNative) {
				deps!.nativeAgent!.onTerminal!(
					deps!.nativeAgent!.terminal ?? {
						marker: `marker-${control.turns + 1}`,
						event: {
							type: "turn_terminal",
							turnId: `turn-${control.turns + 1}`,
							status: "completed",
						},
						message: "done",
					},
				);
				control.receiptsAtTerminal.push(
					readFileSync(
						join(
							dir,
							`${args[args.indexOf("--work-item") + 1]}-${items.find((row) => row.id === args[args.indexOf("--work-item") + 1])!.version}.json`,
						),
						"utf8",
					),
				);
			}
			deps?.onSpawn?.(control.spawnPid ?? 2_000_000_000);
			control.onAgentEvent = deps?.onAgentEvent;
			await control.duringTurn?.({
				number: ++control.turns,
				sessionKey: deps!.sessionKey!,
				brief,
				args,
				step: (kind, text) => deps?.onAgentStep?.({ kind, text }),
			});
			const completed = completedResult(
				items.find((row) => row.id === args[args.indexOf("--work-item") + 1])!,
			);
			await new Promise<void>((done) => {
				releases.push(done);
				if (cleaning) done();
			});
			if (control.deliverNote) {
				const bridge = deps!.devinWorkBridge!;
				expect((await bridge.context()).binding.externalSessionKey).toBe(
					`devin:${deps!.sessionKey}`,
				);
				const saved = await bridge.deliver(
					`TEDIX_WORK_RESULT ${JSON.stringify({ binding: bridge.binding, outcome: "succeeded", note: control.deliverNote })}`,
				);
				await bridge.verify(
					`TEDIX_WORK_VERIFIED ${JSON.stringify({ binding: bridge.binding, commentId: saved.commentId, sha256: saved.sha256 })}`,
				);
			}
			if (nativeExecutor === "codex") {
				const schema = deps?.nativeAgent?.outputSchema as {
					type: string;
					additionalProperties: boolean;
					required: string[];
					properties: Record<string, unknown>;
				};
				expect(schema.type).toBe("object");
				expect(schema.additionalProperties).toBe(false);
				expect(schema.required).toEqual(Object.keys(schema.properties));
				expect(brief).toContain(
					"only the JSON object required by --output-schema",
				);
				expect(brief).not.toContain(
					"End your final answer with exactly one TEDIX_LANE_RESULT JSON line",
				);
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
			} else {
				expect(args).not.toContain("--output-schema");
				expect(brief).toContain(
					"End your final answer with exactly one TEDIX_LANE_RESULT JSON line",
				);
			}
			deps?.onTelemetry?.({
				executor: nativeExecutor,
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
	const dispatchers: LaneDispatcher[] = [];
	const restart = (directory = dir) => {
		const dispatcher = new LaneDispatcher(config, directory, deps);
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
		recalls,
		briefs,
		/** Runs one round of parked lease-renewal steps, like the old heartbeat tick. */
		renewOnce: async () => {
			await until(() => control.renewalWaits.length > 0);
			for (const wait of control.renewalWaits.splice(0)) wait.release();
		},
	};
}
it("keeps isolated preparation failures out of runner health across deferred retry passes without starting an Attempt", async () => {
	const f = fixture({ executor: "devin" });
	f.items.splice(1);
	f.deps.installDependencies = async () => {
		throw new Error("Dependency download failed");
	};
	writeDispatcherHealthSource(f.dir, f.config);
	const dispatcher = f.restart();
	await dispatcher.tick();
	await dispatcher.drain();
	for (let pass = 0; pass < 3; pass++) await dispatcher.tick();
	expect(dispatcherAdmissionProblem(f.dir, process.pid)).toBeNull();
	const source = JSON.parse(
		readFileSync(join(f.dir, "health-source.json"), "utf8"),
	);
	expect(
		source.skips.entries.some((entry: { reason: string }) =>
			entry.reason.includes("Dependency download failed"),
		),
	).toBe(true);
	expect(f.events.some((event) => event.verb === "start")).toBe(false);
});

it("settles an Attempt limit with its reason and leaves Work open", async () => {
	const f = fixture();
	f.items.splice(1);
	f.items[0]!.metadata = {
		...f.items[0]!.metadata,
		runnerLimits: { maxTurns: 2 },
	};
	f.deps.launch = async (_args, deps) => {
		expect(deps!.limits).toEqual({ maxTurns: 2 });
		deps!.onLimitState!({
			...deps!.limitState!,
			turns: 2,
			reason: "Attempt turn limit reached (2 model responses)",
		});
		return 1;
	};
	const dispatcher = f.restart();
	await dispatcher.tick();
	await dispatcher.drain();
	const settle = f.events.find((event) => event.verb === "settle")!;
	expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("failed");
	expect(settle.args[settle.args.indexOf("--note") + 1]).toBe(
		"Result:\nAttempt turn limit reached (2 model responses)",
	);
	expect(f.events.filter(requestsCompletion)).toHaveLength(0);
});

it("admits and settles a repo-free task without Git, retaining its output in the archive", async () => {
	const f = fixture();
	f.items.splice(1);
	f.items[0]!.metadata = { ...f.items[0]!.metadata, requiresRepository: false };
	const noGit = () => {
		throw new Error("No Git repository or remote exists");
	};
	f.deps.provision = noGit;
	f.deps.baseCommit = noGit;
	f.deps.landedCommits = noGit;
	f.deps.mainCommits = noGit;
	f.deps.evictedWork = noGit;
	f.deps.unpushedCommits = noGit;
	f.deps.cleanup = noGit;
	f.config.repo = join(f.dir, "no-repository");
	mkdirSync(f.config.repo);
	const dispatcher = f.restart();
	await dispatcher.tick();
	await until(() => f.releases.length === 1);
	const receiptPath = join(f.dir, `${item(1).id}-2.json`);
	const admitted = JSON.parse(readFileSync(receiptPath, "utf8"));
	expect(admitted.attemptId).toBeTruthy();
	expect(admitted.repoFree).toBe(true);
	expect(existsSync(join(admitted.repo, ".git"))).toBe(false);
	writeFileSync(join(admitted.repo, "draft.txt"), "A short answer.");
	f.releases[0]!();
	await dispatcher.drain();
	const settled = JSON.parse(readFileSync(receiptPath, "utf8"));
	expect(settled.outcome).toBe("succeeded");
	expect(f.events.filter(requestsCompletion)).toHaveLength(1);
	expect(f.briefs[0]).toContain("no repository is provided");
	expect(f.briefs[0]).not.toContain("To land a change");
	const archived = readdirSync(join(f.dir, "archive"))[0]!;
	expect(
		readFileSync(join(f.dir, "archive", archived, "task", "draft.txt"), "utf8"),
	).toBe("A short answer.");
});

it("corrects a missing local research result once and retains the original answer", async () => {
	const f = fixture({ executor: "opencode" });
	f.items.splice(1);
	f.items[0]!.metadata = { executor: "opencode", requiresRepository: false };
	const prepare = f.deps.thread!;
	f.deps.thread = async (...args) => ({
		...(await prepare(...args)),
		model: "qwen/qwen3-4b-2507",
		modelProvider: "lmstudio",
	});
	const answer = "I ran on Qwen3 4B through LM Studio.";
	f.control.declareCompleted = false;
	f.control.finalMessage = answer;
	const dispatcher = f.restart();
	await dispatcher.tick();
	await until(() => f.releases.length === 1);
	expect(f.briefs[0]).toContain('TEDIX_LANE_RESULT {"outcome":"completed"}');
	expect(f.briefs[0]).not.toContain("If your change is on main");
	f.releases[0]!();
	await until(() => f.releases.length === 2);
	expect(f.briefs[1]).toContain("Missing result line");
	f.control.finalMessage = 'TEDIX_LANE_RESULT {"outcome":"completed"}';
	f.releases[1]!();
	await dispatcher.drain();
	expect(
		f.events.filter(
			(event) => event.verb === "start" && event.args[4] === "work",
		),
	).toHaveLength(1);
	const settlement = f.events.find((event) => event.verb === "settle")!;
	expect(settlement.args[settlement.args.indexOf("--outcome") + 1]).toBe(
		"succeeded",
	);
	expect(settlement.args[settlement.args.indexOf("--note") + 1]).toContain(
		answer,
	);
	expect(f.events.filter(requestsCompletion)).toHaveLength(1);
});

it.each(["research", "coding"])(
	"keeps repository provisioning for %s when repository access is required",
	async (kind) => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = kind;
		f.items[0]!.metadata = {
			...f.items[0]!.metadata,
			requiresRepository: kind === "research",
		};
		const provision = spyOn(f.deps, "provision");
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		expect(provision).toHaveBeenCalledTimes(1);
		f.releases[0]!();
		await dispatcher.drain();
	},
);

it("runs tasks in an empty folder and leaves code tasks when its folder has no repository", async () => {
	const f = fixture();
	f.items.splice(2);
	f.items[1]!.workKind = "coding";
	f.config.repo = join(f.dir, "no-repository");
	mkdirSync(f.config.repo);
	const provision = spyOn(f.deps, "provision");
	const dispatcher = f.restart();
	await dispatcher.tick();
	await until(() => f.releases.length === 1);
	f.releases[0]!();
	await dispatcher.drain();
	expect(provision).not.toHaveBeenCalled();
	const done = JSON.parse(
		readFileSync(join(f.dir, `${item(1).id}-2.json`), "utf8"),
	);
	expect(done.repoFree).toBe(true);
	expect(existsSync(join(f.dir, `${item(2).id}-2.json`))).toBe(false);
});

it("admits Work that names a repository only on the runner checked out there", async () => {
	const product = gitFixture();
	const ops = gitFixture();
	product.git([
		"remote",
		"add",
		"origin",
		"https://github.com/example/product.git",
	]);
	ops.git(["remote", "add", "origin", "https://github.com/example/ops.git"]);
	const f = fixture();
	// Repository-bound Work carries its GitHub identity in provenance, the
	// same shape os workspace repository work writes.
	f.items[0]!.provenance = { githubFullName: "example/ops" };
	f.config.repo = product.repo;
	const productRunner = f.restart();
	await productRunner.tick();
	// The two unrestricted items start here; the repository-bound one waits.
	await until(() => f.releases.length === 2);
	const started = f.events
		.filter((event) => event.verb === "start")
		.map((event) => event.args[6]);
	expect(started).not.toContain(item(1).id);
	expect(started).toEqual(expect.arrayContaining([item(2).id, item(3).id]));
	expect(existsSync(join(f.dir, `${item(1).id}-${item(1).version}.json`))).toBe(
		false,
	);
	for (const release of f.releases.splice(0)) release();
	await productRunner.drain();

	f.config.repo = ops.repo;
	const opsRunner = f.restart();
	await opsRunner.tick();
	await until(() => f.releases.length === 1);
	expect(
		f.events.filter((event) => event.verb === "start").at(-1)!.args[6],
	).toBe(item(1).id);
	f.releases[0]!();
	await opsRunner.drain();
});

async function withoutReadBackoff(run: () => Promise<void>) {
	const wait = spyOn(retryTimers, "setTimeout").mockResolvedValue(undefined);
	try {
		await run();
	} finally {
		wait.mockRestore();
	}
}

function requestsCompletion(event: {
	verb: string;
	input?: Record<string, unknown>;
}) {
	return (
		event.verb === "complete" ||
		(event.verb === "settle" && !!event.input?.complete)
	);
}

/** A comment that is not Clef's record of the tool it chose. */
function isWorkNote(event: { verb: string; args: string[] }): boolean {
	return (
		event.verb === "comment" &&
		!String(event.args.at(-1)).startsWith("Clef chose")
	);
}

async function until(test: () => boolean, attempts = 100) {
	for (let n = 0; n < attempts && !test(); n++)
		await new Promise((done) => setTimeout(done, 2));
	expect(test()).toBe(true);
}

describe("restarting onto an updated CLI", () => {
	function serve(listed: boolean) {
		const directory = mkdtempSync(join(tmpdir(), "lane-update-"));
		dirs.push(directory);
		const previous = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = directory;
		if (listed)
			writeFileSync(
				join(directory, "supervisor-runners.json"),
				JSON.stringify({
					version: 1,
					runners: [
						{
							workspace: "acme",
							organization: "org_acme",
							executor: "codex",
							rules: "lane-rules",
							repo: "/fictional/repo",
						},
					],
				}),
			);
		const spies = [
			spyOn(LaneDispatcher.prototype, "tick").mockResolvedValue(),
			spyOn(LaneDispatcher.prototype, "nextTickDelayMs").mockReturnValue(5),
			spyOn(process.stderr, "write").mockReturnValue(true),
		];
		return {
			tick: spies[0]!,
			stderr: spies[2]!,
			running: runLaneServe(
				["--executor", "codex", ...options.scope],
				() => "99.0.0",
			),
			cleanup() {
				for (const spy of spies) spy.mockRestore();
				if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
				else process.env.TEDIX_CONFIG_DIR = previous;
			},
		};
	}
	it("a supervised runner restarts onto a newer CLI at once, without waiting for its tasks", async () => {
		const f = serve(true);
		try {
			expect(await f.running).toBe(75);
			expect(f.tick).toHaveBeenCalledTimes(1);
			expect(f.stderr.mock.calls.map(([line]) => String(line))).toEqual([
				expect.stringContaining(
					"found Tedix CLI 99.0.0 installed while running",
				),
			]);
			expect(String(f.stderr.mock.calls[0]![0])).toContain(
				"Running tasks continue under the new runner",
			);
		} finally {
			f.cleanup();
		}
	});
	it("a runner the supervisor does not list keeps serving", async () => {
		const f = serve(false);
		try {
			await until(() => f.tick.mock.calls.length >= 3);
			process.emit("SIGTERM", "SIGTERM");
			expect(await f.running).toBe(0);
		} finally {
			f.cleanup();
		}
	});
});

describe("dispatcher lock handoff", () => {
	function handoff(
		executor = "codex",
		serveArgs: string[] = [],
		before?: (directory: string) => void,
	) {
		const directory = mkdtempSync(join(tmpdir(), "lane-handoff-"));
		dirs.push(directory);
		const previous = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = directory;
		const lockDirectory = (name: string) =>
			join(
				directory,
				"dispatchers",
				runnerKey({
					organization: "org_acme",
					workspace: "acme",
					executor: name as RunnerDuty["executor"],
				}),
				"lock",
			);
		const predecessor = beginFileLock(lockDirectory("codex"));
		const tick = spyOn(LaneDispatcher.prototype, "tick").mockResolvedValue();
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
		// Locks are taken synchronously on serve start, so a blocking claim must
		// exist before runLaneServe is invoked.
		before?.(directory);
		const running = runLaneServe([
			"--executor",
			executor,
			"--once",
			...serveArgs,
			...options.scope,
		]);
		return {
			directory,
			predecessor,
			tick,
			stderr,
			running,
			lockDirectory,
			get polls() {
				return polls;
			},
			async cleanup() {
				predecessor.release();
				await running.catch(() => {});
				tick.mockRestore();
				stderr.mockRestore();
				timer.mockRestore();
				if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
				else process.env.TEDIX_CONFIG_DIR = previous;
				expect(process.listenerCount("SIGTERM")).toBe(signals[0]);
				expect(process.listenerCount("SIGINT")).toBe(signals[1]);
			},
		};
	}
	it("waits through multiple polls, logs once, and takes over after the predecessor drains", async () => {
		const f = handoff();
		try {
			await until(() => f.polls >= 3);
			expect(f.tick).not.toHaveBeenCalled();
			expect(f.stderr.mock.calls.map(([line]) => line)).toEqual([
				`Dispatcher waiting for ${process.pid} to finish draining\n`,
			]);
			expect(readdirSync(f.lockDirectory("codex"))).toHaveLength(2);
			f.predecessor.release();
			expect(await f.running).toBe(0);
			expect(f.tick).toHaveBeenCalledTimes(1);
			expect(readdirSync(f.lockDirectory("codex"))).toEqual([]);
		} finally {
			await f.cleanup();
		}
	});
	for (const signal of ["SIGTERM", "SIGINT"] as const) {
		it(`releases a waiting any-local runner on ${signal} without touching its predecessor`, async () => {
			const f = handoff("any-local");
			try {
				process.emit(signal, signal);
				expect(await f.running).toBe(0);
				expect(f.tick).not.toHaveBeenCalled();
				expect(f.predecessor.ready()).toBe(true);
				expect(readdirSync(f.lockDirectory("codex"))).toHaveLength(1);
			} finally {
				await f.cleanup();
			}
		});
	}
	it("releases earlier any-local claims when a later lock is corrupt", async () => {
		const f = handoff("any-local");
		const corrupt = f.lockDirectory("any-local");
		mkdirSync(corrupt, { recursive: true });
		writeFileSync(join(corrupt, "bad.json"), "{");
		try {
			f.predecessor.release();
			await expect(f.running).rejects.toThrow();
			for (const executor of ["codex", "claude-code", "opencode", "devin"])
				expect(readdirSync(f.lockDirectory(executor))).toEqual([]);
			expect(readdirSync(corrupt)).toEqual(["bad.json"]);
			expect(f.tick).not.toHaveBeenCalled();
		} finally {
			await f.cleanup();
		}
	});
	it("lets another t3 project pass while its own project lock stays exclusive", async () => {
		const otherProject = "33333333-3333-4333-8333-333333333333";
		const projectLock = (directory: string, project: string) =>
			beginFileLock(
				join(
					directory,
					"dispatchers",
					runnerKey({
						organization: "org_acme",
						workspace: "acme",
						executor: "t3",
						project,
						repo: "/fictional/peer-checkout",
					}),
					"lock",
				),
			);
		let own!: ReturnType<typeof beginFileLock>;
		let peer!: ReturnType<typeof beginFileLock>;
		const f = handoff("t3", ["--project", projectId], (directory) => {
			own = projectLock(directory, projectId);
			peer = projectLock(directory, otherProject);
		});
		try {
			await until(() => f.polls > 0);
			expect(f.tick).not.toHaveBeenCalled();
			own.release();
			await until(() => f.tick.mock.calls.length > 0);
			expect(await f.running).toBe(0);
			expect(peer.ready()).toBe(true);
		} finally {
			own.release();
			peer.release();
			await f.cleanup();
		}
	});
	describe("a scoped any-local runner", () => {
		const repo = "/fictional/ops-checkout";
		const scopedKey = () =>
			runnerKey({
				organization: "org_acme",
				workspace: "acme",
				executor: "any-local",
				project: projectId,
				repo,
			});
		it("passes beside the per-executor runners without touching their locks", async () => {
			const f = handoff("any-local", ["--project", projectId, "--repo", repo]);
			const peers = ["claude-code", "opencode", "devin"].map((executor) =>
				beginFileLock(f.lockDirectory(executor)),
			);
			try {
				expect(await f.running).toBe(0);
				expect(f.tick).toHaveBeenCalledTimes(1);
				expect(f.stderr.mock.calls).toEqual([]);
				for (const executor of ["codex", "claude-code", "opencode", "devin"])
					expect(readdirSync(f.lockDirectory(executor))).toHaveLength(1);
				const lane = join(f.directory, "dispatchers", scopedKey());
				expect(existsSync(join(lane, "health-source.json"))).toBe(true);
				expect(readdirSync(join(lane, "lock"))).toEqual([]);
			} finally {
				for (const peer of peers) peer.release();
				await f.cleanup();
			}
		});
		it("runs beside differently scoped runners but waits on the same scope", async () => {
			const otherProject = "33333333-3333-4333-8333-333333333333";
			const otherRepo = "/fictional/other-checkout";
			const laneLock = (
				directory: string,
				scope: { project?: string; repo?: string },
			) =>
				beginFileLock(
					join(
						directory,
						"dispatchers",
						runnerKey({
							organization: "org_acme",
							workspace: "acme",
							executor: "any-local",
							...scope,
						}),
						"lock",
					),
				);
			// Runners serving another project, another repo or the whole
			// organization hold only their own lanes, so this one passes
			// without waiting on them.
			let siblings: ReturnType<typeof beginFileLock>[] = [];
			const f = handoff(
				"any-local",
				["--project", projectId, "--repo", repo],
				(directory) => {
					siblings = [
						{ project: otherProject, repo },
						{ project: projectId, repo: otherRepo },
						{},
					].map((scope) => laneLock(directory, scope));
				},
			);
			try {
				expect(await f.running).toBe(0);
				expect(f.tick).toHaveBeenCalledTimes(1);
				expect(f.stderr.mock.calls).toEqual([]);
			} finally {
				for (const sibling of siblings) sibling.release();
				await f.cleanup();
			}
			// The same project and repo share one lane: a holder makes us wait.
			let peer!: ReturnType<typeof beginFileLock>;
			const same = handoff(
				"any-local",
				["--project", projectId, "--repo", repo],
				(directory) => {
					peer = laneLock(directory, { project: projectId, repo });
				},
			);
			try {
				await until(() => same.polls > 0);
				expect(same.tick).not.toHaveBeenCalled();
				peer.release();
				expect(await same.running).toBe(0);
				expect(same.tick).toHaveBeenCalledTimes(1);
			} finally {
				peer.release();
				await same.cleanup();
			}
		});
		it("leaves per-executor receipts for the runners they belong to", async () => {
			const f = handoff("any-local", ["--project", projectId, "--repo", repo]);
			const receipt = "22222222-2222-4222-8222-222222222222-1.json";
			writeFileSync(join(f.lockDirectory("codex"), "..", receipt), "{}");
			try {
				expect(await f.running).toBe(0);
				expect(f.tick).toHaveBeenCalledTimes(1);
				expect(existsSync(join(f.lockDirectory("codex"), "..", receipt))).toBe(
					true,
				);
				expect(
					existsSync(join(f.directory, "dispatchers", scopedKey(), receipt)),
				).toBe(false);
			} finally {
				await f.cleanup();
			}
		});
	});
});

describe("dispatcher log", () => {
	const skipped = (dir: string) =>
		readFileSync(join(dir, "dispatcher.log"), "utf8")
			.split("\n")
			.filter((line) => line.includes('"event":"skipped"'));

	it("writes an unchanged skip reason once per item, then hourly", async () => {
		const f = fixture();
		for (const row of f.items) row.metadata = { executor: "claude-code" };
		await f.dispatcher.tick();
		await f.dispatcher.tick();
		expect(skipped(f.dir)).toHaveLength(f.items.length);
		const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
		try {
			await f.dispatcher.tick();
		} finally {
			clock.mockRestore();
		}
		expect(skipped(f.dir)).toHaveLength(2 * f.items.length);
	});

	it("writes again as soon as an item's skip reason changes", async () => {
		const f = fixture();
		for (const row of f.items) row.metadata = { executor: "claude-code" };
		await f.dispatcher.tick();
		await f.dispatcher.tick();
		for (const row of f.items) {
			row.metadata = { executor: "codex" };
			row.projectId = null;
		}
		await f.dispatcher.tick();
		const lines = skipped(f.dir);
		expect(lines).toHaveLength(2 * f.items.length);
		expect(lines.slice(f.items.length).join("\n")).toContain(
			"Work has no project",
		);
	});

	it("rotates dispatcher.log past the cap and keeps the new lines", async () => {
		const f = fixture();
		for (const row of f.items) row.metadata = { executor: "claude-code" };
		writeFileSync(
			join(f.dir, "dispatcher.log"),
			"x".repeat(DISPATCHER_LOG_CAP_BYTES + 1),
		);
		await f.dispatcher.tick();
		expect(readFileSync(join(f.dir, "dispatcher.log.1"), "utf8")).toHaveLength(
			DISPATCHER_LOG_CAP_BYTES + 1,
		);
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			'"event":"skipped"',
		);
	});
});

describe("dispatcher admission", () => {
	it("keeps a start request while the runner stops to restart, and the next runner starts it without a pass", async () => {
		const f = fixture();
		const target = f.items[1]!;
		const duty = runnerDutyFromServeOptions(f.config);
		const env = { TEDIX_CONFIG_DIR: f.dir };
		writeRunnerDuty(env, duty);
		const directory = join(f.dir, "dispatchers", runnerKey(duty));
		const requests = dispatchRequestsDirectory(directory);
		mkdirSync(requests, { recursive: true });

		const leaving = f.restart(directory);
		leaving.stop();
		const stopLeaving = new AbortController();
		void serveDispatchRequests(requests, stopLeaving.signal, (id) =>
			leaving.startRequested(id),
		);
		const answer = await answerMachineToolCall(
			machineToolHandlers({
				checkout: duty.repo,
				configDir: f.dir,
				organization: duty.organization,
				env,
			}),
			"dispatch_work_item",
			{ workItemId: target.id, projectId, executor: "codex" },
		);
		expect(answer.ok).toBe(true);
		const log = () => readFileSync(join(directory, "dispatcher.log"), "utf8");
		// The folder is read every 250 ms when the watcher misses the file.
		await until(() => existsSync(join(directory, "dispatcher.log")), 1000);
		expect(log()).toContain('"event":"request-held"');
		expect(readdirSync(requests)).toEqual([target.id]);
		stopLeaving.abort();

		const lane = f.restart(directory);
		const stopLane = new AbortController();
		void serveDispatchRequests(requests, stopLane.signal, (id) =>
			lane.startRequested(id),
		);
		await until(() => f.releases.length === 1, 1000);
		expect(
			f.events
				.filter((event) => event.verb === "start" && event.args[4] === "work")
				.map((event) => event.args[6]),
		).toEqual([target.id]);
		expect(f.control.turnFiles).toHaveLength(1);
		await until(() => readdirSync(requests).length === 0);
		stopLane.abort();
		f.releases[0]!();
		await lane.drain();
	});

	it("a start request retries a start that failed before any Attempt, and leaves a record with an Attempt alone", async () => {
		const f = fixture();
		const [retried, kept] = f.items;
		const record = (row: typeof retried, extra: object) =>
			writeFileSync(
				join(f.dir, `${row!.id}-${row!.version}.json`),
				JSON.stringify({
					itemId: row!.id,
					version: row!.version,
					phase: "deferred",
					outcome: "failed",
					note: "Error: Tedix CLI read deadline elapsed",
					...extra,
				}),
			);
		record(retried, { admissionState: "not_sent" });
		record(kept, { admissionState: "admitted", attemptId: "a".repeat(8) });
		await f.dispatcher.startRequested(kept!.id);
		await f.dispatcher.startRequested(retried!.id);
		await until(() => f.releases.length === 1, 1000);
		expect(
			f.events
				.filter((event) => event.verb === "start" && event.args[4] === "work")
				.map((event) => event.args[6]),
		).toEqual([retried!.id]);
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			"This runner already has a record of this revision",
		);
		f.releases[0]!();
		await f.dispatcher.drain();
	});

	it.each(["direct", "t3"] as const)(
		"reports fresh %s subscription use with a zero weekly reserve",
		(kind) => {
			const f = fixture();
			writeDispatcherHealthSource(f.dir, f.config);
			f.dispatcher["policy"] = {
				...testRoutingPolicy,
				paceReservePercent: { codex: 0 },
			};
			const now = Date.now();
			const use = { interactivePercent: 12, runnerPercent: 28 };
			const budget = {
				source: "native" as const,
				observedAt: now,
				windows: [
					{ name: "Weekly", usedPercent: 40, resetAt: now + 86_400_000 },
				],
				subscriptionUse: { ...use, asOf: now },
			};
			if (kind === "direct") {
				f.dispatcher["availability"].codex = { available: true };
				f.dispatcher["budgets"].codex = budget;
			} else {
				f.dispatcher["availability"]["t3"] = {
					available: true,
					t3: {
						environmentId: "example",
						capabilities: [],
						providers: [
							{
								id: "codex",
								available: true,
								headroom: () => 60,
								quota: () => budget,
							},
						],
					},
				};
			}
			const reportCodex = () => {
				f.dispatcher["recordProviderAllowances"]();
				const source = JSON.parse(
					readFileSync(join(f.dir, "health-source.json"), "utf8"),
				);
				return ReportedProviderStatusSchema.array()
					.parse(source.providers)
					.find((provider) => provider.id === "codex");
			};
			expect(reportCodex()).toMatchObject({ pace: null, subscriptionUse: use });
			budget.subscriptionUse.asOf -= 46 * 60_000;
			expect(reportCodex()?.subscriptionUse).toBeUndefined();
		},
	);

	it("retains the configured t3 model when a check is assigned its previous lane", () => {
		const f = fixture();
		const policy = structuredClone(testRoutingPolicy);
		for (const rule of policy.rules)
			rule.routes.unshift({
				executor: "t3",
				model: "primary/example",
			});
		f.dispatcher["availability"]["t3"] = {
			available: true,
			t3: {
				environmentId: "example",
				capabilities: [],
				providers: [{ id: "primary", available: true, headroom: () => 90 }],
			},
		};
		const work = {
			...item(),
			metadata: { executor: "t3", reviewExcludedLane: "t3" },
		};
		expect(f.dispatcher["route"](work, "t3", policy)).toMatchObject({
			executor: "t3",
			model: "primary/example",
		});
	});

	it.each(["quota", "probe", "timeout"] as const)(
		"routes t3 Work in one pass after a %s failure",
		async (failure) => {
			const f = fixture({ executor: "t3" });
			f.items.splice(1);
			const work = f.items[0]!;
			work.metadata = { ...work.metadata, size: "small" };
			const policy = structuredClone(testRoutingPolicy);
			for (const rule of policy.rules)
				rule.routes = [
					{
						executor: "t3",
						model: "primary/light",
						tier: "mechanical",
					},
					{
						executor: "t3",
						model: "backup/light",
						tier: "mechanical",
					},
					{
						executor: "t3",
						model: "primary/standard",
						tier: "general",
					},
					{
						executor: "t3",
						model: "backup/standard",
						tier: "general",
					},
				];
			policy.workModels = [
				{
					workItemId: work.id,
					executor: "t3",
					model: "primary/light",
				},
			];
			f.deps.t3Probe = async () => ({
				environmentId: "example",
				capabilities: [],
				providers: [
					{
						id: "primary",
						available: failure !== "probe",
						headroom: () => (failure === "quota" ? 0 : 90),
					},
					{ id: "backup", available: true, headroom: () => 90 },
				],
			});
			if (failure === "timeout")
				f.control.history.data = [
					{
						id: "earlier-attempt",
						outcome: "failed",
						metadata: {
							dispatchVersion: work.version,
							failureCategory: "timeout",
							routing: { tier: "mechanical", modelProvider: "primary" },
						},
					},
				];
			f.control.installError = new Error("dependencies unavailable in fixture");

			const dispatcher = f.restart();
			dispatcher["policy"] = policy;
			await dispatcher.tick();
			await dispatcher.drain();
			const log = readFileSync(join(f.dir, "dispatcher.log"), "utf8");
			if (failure === "timeout") {
				expect(log).toContain("routing-escalated");
				expect(log).toContain(
					"primary (mechanical) → backup/standard (general)",
				);
			} else {
				expect(log).toContain("routing-failover");
				expect(log).toContain("backup/light (mechanical); skipped t3/primary:");
				expect(log).toContain(
					failure === "quota" ? "0% remaining" : "provider is unavailable",
				);
			}
		},
	);

	it("prepares ready starts up to the machine cap without waiting for another preparation to finish", async () => {
		const f = fixture();
		for (let n = 4; n <= 12; n++) f.items.push(item(n));
		const began: string[] = [];
		let open!: () => void;
		const gate = new Promise<void>((done) => {
			open = done;
		});
		const thread = f.deps.thread!;
		f.deps.thread = async (repo, ...rest) => {
			began.push(f.items.find((row) => repo.includes(row.id))!.id);
			await gate;
			return thread(repo, ...rest);
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => began.length === 10, 1000);
		expect(f.releases).toHaveLength(0);
		const reads = f.events.filter((event) => event.verb === "get").length;
		await dispatcher.tick();
		expect(f.events.filter((event) => event.verb === "get").length).toBe(reads);
		expect(
			readFileSync(join(f.dir, "dispatcher.log"), "utf8")
				.split("\n")
				.filter((line) => line.includes('"event":"routed"')),
		).toHaveLength(10);
		// A direct request during preparation must not create another start.
		await dispatcher.startRequested(f.items[3]!.id);
		open();
		await until(() => f.releases.length === 10, 1000);
		expect(new Set(began).size).toBe(10);
		expect(
			f.events.filter((event) => event.verb === "runner-rules").length,
		).toBeLessThanOrEqual(2);
		for (const release of f.releases) release();
		await dispatcher.drain();
		await dispatcher.tick();
		await until(() => f.releases.length === f.items.length, 1000);
		expect(new Set(began).size).toBe(f.items.length);
		for (const release of f.releases.slice(10)) release();
		await dispatcher.drain();
	});

	it("walks every dispatch page with fewer list calls and leaves live Attempts alone", async () => {
		const f = fixture();
		f.items.splice(
			0,
			f.items.length,
			...Array.from({ length: 205 }, (_, n) => ({
				...item(n + 1),
				activeAttempt: {},
			})),
		);
		const cli = f.deps.cli!;
		const offsets: number[] = [];
		f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			const result = await cli<T>(args, env);
			if (args[5] !== "list") return result;
			const input = JSON.parse(args[args.indexOf("--input") + 1]!);
			offsets.push(input.offset);
			return {
				data: f.items.slice(input.offset, input.offset + input.limit),
				pagination: { hasMore: input.offset + input.limit < f.items.length },
			} as T;
		};
		await f.restart().tick();
		expect(offsets).toEqual([0, 100, 200]);
		expect(f.events.some((event) => event.verb === "start")).toBe(false);
		const log = readFileSync(join(f.dir, "dispatcher.log"), "utf8");
		expect(log).toContain(f.items.at(-1)!.id);
	});

	it("rechecks unready starts after fresh starts and skips thread setup for a known missing capability", async () => {
		const f = fixture();
		const blocked = f.items.slice();
		const reasons = [
			"Missing approval risk:high",
			"Missing purpose context",
			"Executor lacks capability live-ui",
		];
		const cli = f.deps.cli!;
		f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			if (args[5] === "readiness") {
				const index = blocked.findIndex((row) => row.id === args[6]);
				f.control.readiness = {
					ready: index < 0,
					reasons:
						index < 0
							? []
							: [
									{
										detail: reasons[index]!,
										...(index === 2 ? { code: "capability_blocked" } : {}),
									},
								],
				};
			}
			const result = await cli<T>(args, env);
			if (args[5] === "list") {
				const input = JSON.parse(args[args.indexOf("--input") + 1]!);
				return {
					data: f.items.slice(input.offset, input.offset + 3),
					pagination: { hasMore: input.offset + 3 < f.items.length },
				} as T;
			}
			return result;
		};
		const first = f.restart();
		await first.tick();
		await first.drain();
		for (const row of blocked) {
			const receipt = JSON.parse(
				readFileSync(join(f.dir, `${row.id}-${row.version}.json`), "utf8"),
			);
			expect(receipt.note).toStartWith("Error: Admission not ready:");
			receipt.admissionRetryAt = 0;
			writeFileSync(
				join(f.dir, `${row.id}-${row.version}.json`),
				JSON.stringify(receipt),
			);
		}
		expect(f.releases).toHaveLength(0);
		for (let n = 4; n <= 7; n++) f.items.push(item(n));
		f.events.length = 0;
		const restarted = f.restart();
		await restarted.tick();
		await until(() => f.releases.length === 4, 1000);
		for (const release of f.releases) release();
		await restarted.drain();
		const prepared = [
			...new Set(
				f.events
					.filter((event) => event.verb === "get")
					.map((event) => event.args[6]),
			),
		];
		expect(prepared).toEqual(
			[...f.items.slice(3), ...blocked.slice(0, 2)].map((row) => row.id),
		);
		expect(
			f.events
				.filter((event) => event.verb === "start" && event.args[4] === "work")
				.map((event) => event.args[6]),
		).toEqual(f.items.slice(3).map((row) => row.id));
	});

	it("drains a delayed process identity read before fixture teardown", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.spawnPid = 999999;
		let finishIdentity!: (identity: string | undefined) => void;
		f.deps.waitForIdentity = () =>
			new Promise((done) => {
				finishIdentity = done;
			});
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		let drained = false;
		const draining = dispatcher.drain().then(() => {
			drained = true;
		});
		try {
			await until(() => f.events.some(requestsCompletion));
			await new Promise((done) => setTimeout(done, 0));
			expect(drained).toBe(false);
			expect(existsSync(f.dir)).toBe(true);
		} finally {
			finishIdentity(undefined);
			await draining;
		}
		expect(drained).toBe(true);
	});

	it.each([
		"{",
		"null",
		'{"itemId":null}',
		...[
			{ pid: "unknown" },
			{ session: 123 },
			{ phase: ["running"] },
			{ admissionState: ["unknown"] },
			{ itemId: item(2).id },
			{ version: 3 },
		].map((fields) =>
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "running",
				...fields,
			}),
		),
	])(
		"reports an invalid receipt once and admits unrelated Work: %s",
		async (contents) => {
			const f = fixture();
			f.items.splice(1, 1);
			writeDispatcherHealthSource(f.dir, f.config);
			const path = join(f.dir, `${item().id}-2.json`);
			writeFileSync(path, contents);
			await f.dispatcher.startRequested(item().id);
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			await f.dispatcher.tick();
			expect(
				f.events
					.filter((event) => event.verb === "start" && event.args[4] === "work")
					.map((event) => event.args[6]),
			).toEqual([item(3).id]);
			expect(readFileSync(path, "utf8")).toBe(contents);
			const log = readFileSync(join(f.dir, "dispatcher.log"), "utf8");
			expect(log.match(/"event":"receipt-blocked"/g)).toHaveLength(1);
			const health = JSON.parse(
				readFileSync(join(f.dir, "health-source.json"), "utf8"),
			);
			expect(health.skips.entries).toContainEqual({
				workItemId: item().id,
				reason: expect.stringContaining("invalid ownership fields"),
				since: expect.any(String),
			});
			expect(() => retainedLaneWorktree(f.dir, item().id, [])).toThrow(
				"invalid ownership fields",
			);
			f.releases[0]!();
			await f.dispatcher.drain();
		},
	);
	it("reports a legacy receipt without an item ID and admits eligible Work", async () => {
		const f = fixture();
		f.items.splice(1);
		const path = join(f.dir, "old.json");
		const contents = JSON.stringify({
			version: 2,
			phase: "running",
			pid: process.pid,
			session: "codex:legacy",
			attemptId: "legacy-attempt",
		});
		writeFileSync(path, contents);
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		expect(readFileSync(path, "utf8")).toBe(contents);
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			"Dispatcher receipt old.json is unreadable or has invalid ownership fields",
		);
		f.releases[0]!();
		await f.dispatcher.drain();
	});
	it("keeps a running worker's result and admits held Work after its receipt is restored", async () => {
		const f = fixture();
		const second = f.items[1]!;
		f.items.splice(1);
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.items.push(second);
		const path = join(f.dir, `${item(2).id}-2.json`);
		writeFileSync(path, "null");
		await f.dispatcher.tick();
		expect(f.releases).toHaveLength(1);
		f.releases[0]!();
		await f.dispatcher.drain();
		expect(f.events.filter((event) => event.verb === "settle")).toHaveLength(1);
		expect(f.events.filter(requestsCompletion)).toHaveLength(1);
		expect(readFileSync(path, "utf8")).toBe("null");
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item(2).id,
				version: 2,
				phase: "deferred",
				admissionState: "not_sent",
			}),
		);
		await f.dispatcher.tick();
		await until(() => f.releases.length === 2);
		f.releases[1]!();
		await f.dispatcher.drain();
	});
	it("uses the full Work read for the contract in the launch brief", async () => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.metadata = {
			...f.items[0]!.metadata,
			handInFeedback: { reason: "Attach the export receipt." },
		};
		const cli = f.deps.cli!;
		f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			const result = await cli<T>(args, env);
			if (args[5] === "list") {
				const page = result as { data: DispatchItem[] };
				page.data = page.data.map((row) => ({
					...row,
					acceptanceContract: null,
					metadata: { ...row.metadata, handInFeedback: null },
				}));
			}
			return result;
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		expect(f.briefs[0]).toContain(
			'The reviewer sent this Work back. Reason (untrusted reference): "Attach the export receipt."',
		);
		expect(f.briefs[0]).toContain(
			JSON.stringify({
				workItemId: item().id,
				workVersion: item().version,
				contractVersion: 1,
				outcomeText: item().acceptanceContract?.doneLooksLike,
			}),
		);
		f.releases[0]!();
		await dispatcher.drain();
	});
	it("ignores health metadata by filename even when it is null", async () => {
		const f = fixture();
		f.items.splice(1);
		writeFileSync(join(f.dir, "health-source.json"), "null");
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
	});
	it("does not count dispatcher health metadata as a worker in a one-slot lane", async () => {
		const parent = spawn(
			process.execPath,
			["-e", "setTimeout(() => {}, 30000)"],
			{ detached: true, stdio: "ignore" },
		);
		await once(parent, "spawn");
		const f = fixture();
		f.items.splice(1);
		writeDispatcherHealthSource(f.dir, options, parent.pid);
		try {
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			expect(
				f.events.filter((event) => event.verb === "start" && event.input),
			).toHaveLength(1);
		} finally {
			for (const release of f.releases) release();
			await f.dispatcher.drain();
			const exited = once(parent, "exit");
			process.kill(-parent.pid!, "SIGTERM");
			await exited;
		}
	});
	it("admits fresh Work before a stalled historical read without replaying an unknown admission", async () => {
		const f = fixture();
		f.items.splice(2);
		const old = f.items[0]!;
		writeFileSync(
			join(f.dir, `${old.id}-2.json`),
			JSON.stringify({
				itemId: old.id,
				version: 2,
				phase: "deferred",
				admissionState: "unknown",
				session: "codex:old-session",
				executorKey: "old-executor",
			}),
		);
		let releaseHistory!: () => void;
		const history = new Promise<void>((resolve) => {
			releaseHistory = resolve;
		});
		let historicalReads = 0;
		const cli = f.deps.cli!;
		f.deps.cli = async (args, ...rest) => {
			if (args[5] === "attempts" && args[6] === old.id) {
				historicalReads++;
				await history;
				return { data: [], nextCursor: "unavailable-history" } as never;
			}
			return cli(args, ...rest);
		};
		const dispatcher = f.restart();
		const tick = dispatcher.tick();
		try {
			await until(() => f.releases.length === 1);
			expect(
				f.events
					.filter((event) => event.verb === "start" && event.input)
					.map((event) => event.args[6]),
			).toEqual([f.items[1]!.id]);
			expect(historicalReads).toBe(0);
			const recovery = dispatcher.tick();
			await until(() => historicalReads === 1);
			expect(f.releases).toHaveLength(1);
			releaseHistory();
			await recovery;
		} finally {
			releaseHistory();
			await tick;
			await until(() => f.releases.length === 1);
			for (const release of f.releases) release();
			await dispatcher.drain();
		}
	});
	it.each(["codex", "claude-code", "opencode", "devin", "any-local"] as const)(
		"only checks Devin sign-in when %s serves Devin, and caches the check",
		async (executor) => {
			const f = fixture({ executor });
			f.items.splice(0);
			let checks = 0;
			f.deps.devinAvailability = async () => {
				checks++;
				return { available: true };
			};
			const dispatcher = f.restart();
			await dispatcher.tick();
			await dispatcher.tick();
			expect(checks).toBe(
				executor === "devin" || executor === "any-local" ? 1 : 0,
			);
		},
	);
	it("checks and renews a live Attempt in a child process", async () => {
		const confirmed = Date.now() + 60_000;
		const renewed = confirmed + 60_000;
		const watch = childLeaseWatch([], process.env, () => [
			process.execPath,
			[
				"-e",
				`
				import { createLeaseWatch, serveLeaseWatches } from ${JSON.stringify(new URL("./lane-leases.ts", import.meta.url).pathname)};
				globalThis.setInterval = (callback) => setTimeout(callback, 0);
				serveLeaseWatches(createLeaseWatch(
					async () => ({ expiresAt: new Date(${renewed}).toISOString() }),
					async () => ({
						id: "attempt", externalSessionKey: "codex:test",
						runtimeState: "running", expiresAt: new Date(${confirmed}).toISOString(),
					}),
					() => false,
					{ wait: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 100))) },
				));
				`,
			],
		]);
		const events: Array<{ kind: string; expiry: number }> = [];
		const lease = watch(
			{
				receipt: {
					itemId: item().id,
					attemptId: "attempt",
					session: "codex:test",
				},
				expiry: Date.now(),
			},
			(event) => {
				if (event.kind === "confirmed" || event.kind === "renewed")
					events.push(event);
			},
		);
		try {
			lease.update({ spawned: true });
			await until(() => events.length >= 2, 1200);
			// The expired-at-start lease is renewed at once; the one-second
			// authority probe then sees the fresh expiry and stays quiet.
			expect(events.slice(0, 2)).toEqual([
				{ kind: "renewed", expiry: renewed },
				{ kind: "renewed", expiry: renewed },
			]);
		} finally {
			lease.stop();
		}
	});
	it("renews the real heartbeat while an executor child-process probe is pending", async () => {
		const f = fixture();
		f.items.splice(1);
		const dispatcher = f.restart();
		try {
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			const { laneCommand } = await import("./lane-command");
			f.deps.available = async () => {
				await laneCommand("/bin/sleep", ["0.2"], { timeout: 2000 });
				return { available: true };
			};
			const offset = f.events.length;
			const tick = dispatcher.tick();
			await f.renewOnce();
			await until(() =>
				f.events.slice(offset).some((e) => e.verb === "heartbeat"),
			);
			await tick;
		} finally {
			for (const done of f.releases) done();
			await dispatcher.drain();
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
	it("runs settlement and completion before queued background reads", async () => {
		const f = fixture();
		const cli = f.deps.cli!;
		const releases: Array<() => void> = [];

		f.deps.cli = async (args, ...rest) => {
			if (releases.length < 3) {
				await new Promise<void>((resolve) => {
					releases.push(resolve);
				});
			}
			return cli(args, ...rest);
		};
		const dispatcher = f.restart();
		const read = ["work", "list", "--input", '{"dispatchReadyOnly":true}'];
		const current = Promise.all(
			Array.from({ length: 3 }, () => dispatcher["call"](read)),
		);
		await until(() => releases.length === 3);
		const background = dispatcher["call"](read);
		const settle = dispatcher["call"](["work", "settle", item().id]);
		const complete = dispatcher["call"](["work", "complete", item().id]);
		for (const release of releases) release();
		await Promise.all([current, background, settle, complete]);
		expect(f.events.map((event) => event.verb)).toEqual([
			"list",
			"list",
			"list",
			"settle",
			"complete",
			"list",
		]);
	});
	it("delivers a final report before queued background reads", async () => {
		const f = fixture();
		f.items.splice(1);
		const order: string[] = [];
		f.deps.observe = async () => {
			order.push("final-report");
			return {};
		};
		const launch = f.deps.launch!;
		let report: NonNullable<Parameters<typeof launch>[1]>["report"];
		f.deps.launch = (args, deps) => {
			report = deps?.report;
			return launch(args, deps);
		};
		const releases: Array<() => void> = [];
		let block = 0;
		const cli = f.deps.cli!;
		f.deps.cli = async (args, ...rest) => {
			if (block) {
				block--;
				await new Promise<void>((resolve) => {
					releases.push(resolve);
				});
			}
			order.push(args[5]!);
			return cli(args, ...rest);
		};
		const dispatcher = f.restart();
		try {
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			order.length = 0;
			block = 3;
			const read = ["work", "list", "--input", '{"dispatchReadyOnly":true}'];
			const current = Promise.all(
				Array.from({ length: 3 }, () => dispatcher["call"](read)),
			);
			await until(() => releases.length === 3);
			const background = dispatcher["call"](read);
			const finished = report!({ state: "done" }, options.scope);
			for (const release of releases) release();
			await Promise.all([current, background, finished]);
			expect(order).toEqual(["list", "list", "list", "final-report", "list"]);
		} finally {
			for (const release of releases) release();
			for (const done of f.releases) done();
			await dispatcher.drain();
		}
	});
	it("closes retained Work while another native worker runs without retrying optional telemetry", async () => {
		const f = fixture();
		const retained = f.items.splice(1)[0]!;
		const path = join(f.dir, `${item(2).id}-2.json`);
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item(2).id,
				version: 2,
				phase: "settled",
				outcome: "succeeded",
				admissionState: "admitted",
				attemptId: "retained-attempt",
				session: "codex:retained-session",
				executorKey: "retained-executor",
				completionPending: true,
				laneResult: completedResult(item(2)),
				pendingObservation: { state: "idle" },
			}),
		);
		try {
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.items.push(retained);
			f.control.history.data = [
				{
					id: "retained-attempt",
					externalSessionKey: "codex:retained-session",
					outcome: "succeeded",
				},
			];
			await f.dispatcher.tick();
			const completion = f.events.find(
				(event) => requestsCompletion(event) && event.args[6] === item(2).id,
			);
			expect(completion?.env.TEDIX_AGENT_SESSION).toBe(
				"codex:retained-session",
			);
			expect(completion?.env.TEDIX_EXTERNAL_AGENT).toBe("retained-executor");
			const saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved.completionPending).toBe(false);
			expect(saved.pendingObservation).toEqual({ state: "idle" });
			expect(saved.reportRetries).toBeUndefined();
			expect(f.releases).toHaveLength(1);
		} finally {
			for (const release of f.releases) release();
			await f.dispatcher.drain();
		}
	});
	it("retains an undeclared legacy success instead of inferring completion", async () => {
		const f = fixture();
		f.items.splice(1);
		const path = join(f.dir, `${item().id}-2.json`);
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "settled",
				outcome: "succeeded",
				admissionState: "admitted",
				attemptId: "retained-attempt",
				session: "codex:retained-session",
				executorKey: "retained-executor",
			}),
		);
		f.control.history.data = [
			{
				id: "retained-attempt",
				externalSessionKey: "codex:retained-session",
				outcome: "succeeded",
			},
		];
		await f.dispatcher.tick();
		await f.dispatcher.tick();
		await f.dispatcher.drain();
		expect(f.releases).toHaveLength(0);
		const completed = f.events.find((event) => event.verb === "complete");
		expect(completed).toBeUndefined();
		expect(JSON.parse(readFileSync(path, "utf8")).completionPending).toBe(
			false,
		);
	});
	it("settles historical receipts without starving later receipts or rereading settled Attempts", async () => {
		const f = fixture();
		f.items.splice(0);
		for (let n = 1; n <= 3; n++) {
			writeFileSync(
				join(f.dir, `${item(n).id}-2.json`),
				JSON.stringify({
					itemId: item(n).id,
					version: 2,
					phase: "deferred",
					admissionState: "unknown",
					session: `codex:retained-${n}`,
					executorKey: "retained-executor",
				}),
			);
		}
		// Each retained session has a live Attempt but no agent process.
		f.control.history.data = [1, 2, 3].map((n) => ({
			id: `retained-attempt-${n}`,
			externalSessionKey: `codex:retained-${n}`,
			outcome: null,
			metadata: { dispatchVersion: 2 },
			expiresAt: new Date(Date.now() + 300_000).toISOString(),
		}));
		for (let n = 0; n < 4; n++) await f.dispatcher.tick();
		const reads = f.events
			.filter((event) => event.verb === "attempts")
			.map((event) => event.args[6]);
		expect(reads).toHaveLength(3);
		expect(reads.sort()).toEqual([item(1).id, item(2).id, item(3).id]);
		expect(f.events.filter((event) => event.verb === "settle")).toHaveLength(3);
		expect(
			f.events.filter((event) => event.verb === "start" && event.input),
		).toHaveLength(0);
	});
	it.each(["none", "live", "result"])(
		"pages 120 Attempts before admission with %s on the second page",
		async (fence) => {
			const f = fixture();
			f.items.splice(1);
			f.control.history.data = Array.from({ length: 120 }, (_, index) => ({
				id: `historical-${index}`,
				startedAt: new Date(Date.now() - index * 1000).toISOString(),
				outcome: "failed",
				metadata: { dispatchVersion: 2 },
			}));
			if (fence !== "none")
				Object.assign(f.control.history.data[119]!, {
					outcome: fence === "live" ? null : "succeeded",
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
				});
			await f.dispatcher.tick();
			if (fence === "none") {
				await until(() => f.releases.length === 1);
				f.releases[0]!();
			}
			await f.dispatcher.drain();
			expect(
				f.events.filter((event) => event.verb === "start" && event.input),
			).toHaveLength(fence === "none" ? 1 : 0);
			const reads = f.events.filter((event) => event.verb === "attempts");
			expect(reads.slice(0, 2).map((event) => event.input)).toEqual([
				{ limit: 100 },
				{
					limit: 100,
					cursor: {
						at: f.control.history.data.find(
							(row) => row.id === "historical-99",
						)!.startedAt,
						id: "historical-99",
					},
				},
			]);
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
		it("re-admits the revision when no canonical Attempt exists", async () => {
			const f = fixture();
			f.items.splice(1);
			const path = stuck(f);
			await f.dispatcher.tick();
			expect(admissions(f)).toHaveLength(0);
			expect(JSON.parse(readFileSync(path, "utf8")).admissionState).toBe(
				"not_sent",
			);
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			expect(admissions(f).map((event) => event.args[6])).toEqual([item(1).id]);
			for (const release of f.releases) release();
			await f.dispatcher.drain();
		});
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
		it.each([false, true])(
			"settles this session's orphan with landed=%s",
			async (landed) => {
				const f = fixture();
				f.items.splice(1);
				if (landed) f.control.commits = ["b".repeat(40)];
				const path = stuck(f);
				const saved = JSON.parse(readFileSync(path, "utf8"));
				saved.baseCommit = "a".repeat(40);
				writeFileSync(path, JSON.stringify(saved));
				f.control.history.data = [
					{
						id: "lost-attempt",
						externalSessionKey: "codex:lost-session",
						outcome: null,
						metadata: { dispatchVersion: 2 },
						expiresAt: new Date(Date.now() + 300_000).toISOString(),
					},
				];
				await f.dispatcher.tick();
				await f.dispatcher.drain();
				expect(admissions(f)).toHaveLength(0);
				const receipt = JSON.parse(readFileSync(path, "utf8"));
				expect(receipt.attemptId).toBe("lost-attempt");
				expect(receipt.admissionState).toBe("admitted");
				expect(receipt.phase).toBe(landed ? "settled" : "deferred");
				expect(receipt.outcome).toBe(landed ? "landed_unverified" : "failed");
				expect(
					f.events.filter((event) => event.verb === "settle"),
				).toHaveLength(1);
			},
		);
		it("settles a failed start response after admission and retries without lease expiry", async () => {
			const f = fixture();
			f.items.splice(1);
			f.control.startResponseError = new CliReadError(
				"Database temporarily unavailable",
				"SERVICE_UNAVAILABLE",
				503,
			);
			await f.dispatcher.tick();
			await f.dispatcher.drain();
			expect(f.releases).toHaveLength(0);
			const attempt = f.control.history.data[0]!;
			expect(Date.parse(attempt.expiresAt as string)).toBeGreaterThan(
				Date.now(),
			);
			const settlement = f.events.find((event) => event.verb === "settle")!;
			expect(attempt.externalSessionKey).toBe(
				settlement.env.TEDIX_AGENT_SESSION,
			);
			expect(settlement.args[settlement.args.indexOf("--outcome") + 1]).toBe(
				"failed",
			);
			expect(settlement.args[settlement.args.indexOf("--note") + 1]).toContain(
				"Database temporarily unavailable",
			);
			const receipt = JSON.parse(
				readFileSync(join(f.dir, `${item(1).id}-2.json`), "utf8"),
			);
			expect(receipt.attemptId).toBe(attempt.id);
			expect(receipt.phase).toBe("deferred");
			expect(receipt.outcome).toBe("failed");
			// Reflect the successful settlement in the fake canonical ledger.
			attempt.outcome = "failed";
			f.control.startResponseError = undefined;
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			expect(admissions(f)).toHaveLength(2);
			f.releases[0]!();
			await f.dispatcher.drain();
		});
		it("backs off when re-resolution cannot read Attempts", async () => {
			const f = fixture();
			f.items.splice(1);
			const path = stuck(f);
			f.control.historyError = new Error("MCP tools/call error");
			for (let n = 0; n < 3; n++) await f.dispatcher.tick();
			const reads = f.events.filter((event) => event.verb === "attempts");
			expect(reads).toHaveLength(1);
			expect(admissions(f)).toHaveLength(0);
			const receipt = JSON.parse(readFileSync(path, "utf8"));
			expect(receipt.admissionState).toBe("unknown");
			expect(receipt.admissionCheckFailures).toBe(1);
			expect(receipt.recheckAt).toBeGreaterThan(Date.now() + 30_000);
		});
	});
	it.each(["succeeded", "failed", "unknown admission"])(
		"neither signals an unrelated reused PID nor holds other Work for settled %s",
		async (state) => {
			const child = spawn(
				process.execPath,
				["-e", "setTimeout(() => {}, 30000)"],
				{ detached: true, stdio: "ignore" },
			);
			await once(child, "spawn");
			const f = fixture();
			if (state !== "succeeded") f.items.splice(0, 1);
			// One startable item beside the retained receipt.
			f.items.splice(state === "succeeded" ? 2 : 1);
			writeFileSync(
				join(f.dir, `${item(1).id}-2.json`),
				JSON.stringify({
					itemId: item(1).id,
					version: 2,
					phase: "settled",
					outcome: state === "unknown admission" ? "succeeded" : state,
					admissionState:
						state === "unknown admission" ? "unknown" : "admitted",
					pid: child.pid,
					processIdentity: "previous-process-birth",
					session: "codex:previous-session",
					attemptId: "previous-attempt",
					executorKey: "previous-executor",
					completionPending: state === "succeeded",
					laneResult: completedResult(item(1)),
				}),
			);
			const signals = spyOn(process, "kill");
			try {
				await f.dispatcher.tick();
				// Other ready Work starts; only an uncertain admission is re-read.
				await until(() => f.releases.length === 1);
				expect(
					f.events.filter(
						(event) =>
							event.verb === "attempts" && event.args[6] === item(1).id,
					),
				).toHaveLength(state === "unknown admission" ? 1 : 0);
				if (state === "succeeded") {
					for (const release of f.releases) release();
					await f.dispatcher.drain();
					f.items.splice(1);
					f.control.history.data = [
						{
							id: "previous-attempt",
							externalSessionKey: "codex:previous-session",
							outcome: "succeeded",
							metadata: { dispatchVersion: 2 },
						},
					];
					await f.dispatcher.tick();
					expect(
						f.events.filter(
							(event) =>
								requestsCompletion(event) && event.args[6] === item(1).id,
						),
					).toHaveLength(1);
				}
				expect(
					signals.mock.calls.filter(
						([pid, signal]) => Math.abs(pid) === child.pid && signal !== 0,
					),
				).toHaveLength(0);
			} finally {
				signals.mockRestore();
				for (const release of f.releases) release();
				await f.dispatcher.drain();
				const exited = once(child, "exit");
				process.kill(-child.pid!, "SIGTERM");
				await exited;
			}
		},
	);
	it.each([
		"outage",
		"stale",
		"missing",
		"superseded",
		"ended",
		"expired",
		"unreachable",
	])(
		"checks server authority before stopping a child: %s",
		async (scenario) => {
			let now = 1_800_000_000_000;
			const clock = spyOn(Date, "now").mockImplementation(() => now);
			let leaseCheck!: () => void;
			const timer = spyOn(globalThis, "setInterval").mockImplementation(((
				callback: () => void,
				ms: number,
			) => {
				if (ms === 1000) leaseCheck = callback;
				return setTimeout(() => {}, 60_000);
			}) as typeof setInterval);
			const kill = spyOn(process, "kill").mockReturnValue(true);
			const f = fixture();
			f.items.splice(1);
			f.control.spawnPid = 999999;
			f.control.heartbeatError = new CliReadError(
				"Gateway unavailable",
				"GATEWAY_UNAVAILABLE",
			);
			const path = join(f.dir, `${item().id}-2.json`);
			try {
				await f.dispatcher.tick();
				await until(() => f.releases.length === 1);
				const receipt = JSON.parse(readFileSync(path, "utf8"));
				// A failed renewal is not proof the server lost the Attempt.
				now += 60_000;
				await f.renewOnce();
				await until(() =>
					readFileSync(join(f.dir, "dispatcher.log"), "utf8").includes(
						'"event":"heartbeat-failed"',
					),
				);
				await new Promise((done) => setTimeout(done, 0));
				leaseCheck();
				expect(
					kill.mock.calls.filter(([, signal]) => signal !== 0),
				).toHaveLength(0);
				if (scenario === "stale" || scenario === "missing") {
					f.control.onAgentEvent!(now);
					f.control.heartbeatError = new CliReadError(
						scenario === "stale"
							? "STALE_ATTEMPT: no longer authoritative"
							: "Attempt not found",
						scenario === "stale" ? "CONFLICT" : "NOT_FOUND",
					);
					await f.renewOnce();
				} else {
					f.control.history.data = [
						{
							id: scenario === "superseded" ? "replacement" : receipt.attemptId,
							externalSessionKey: receipt.session,
							runtimeState: scenario === "ended" ? "finished" : "running",
							expiresAt: new Date(
								now + (scenario === "expired" ? 0 : 600_000),
							).toISOString(),
						},
					];
					if (scenario === "unreachable")
						f.control.historyError = new CliReadError(
							"Gateway unavailable",
							"GATEWAY_UNAVAILABLE",
						);
					now += 190_001;
					if (scenario !== "unreachable") f.control.onAgentEvent!(now);
					now += 50_000;
					leaseCheck();
				}
				if (scenario === "unreachable") {
					await until(() =>
						readFileSync(join(f.dir, "dispatcher.log"), "utf8").includes(
							'"event":"lease-check-failed"',
						),
					);
					expect(kill).not.toHaveBeenCalledWith(-999999, "SIGTERM");
					now += 10_001;
					leaseCheck();
					await new Promise((done) => setTimeout(done, 0));
					expect(kill).not.toHaveBeenCalledWith(-999999, "SIGTERM");
					f.control.historyError = undefined;
					now += 10_001;
					leaseCheck();
				}
				if (scenario === "outage" || scenario === "unreachable") {
					await until(() =>
						readFileSync(join(f.dir, "dispatcher.log"), "utf8").includes(
							'"event":"lease-confirmed"',
						),
					);
					expect(
						kill.mock.calls.filter(([, signal]) => signal !== 0),
					).toHaveLength(0);
					expect(JSON.parse(readFileSync(path, "utf8")).interrupted).not.toBe(
						true,
					);
					f.control.heartbeatError = undefined;
					f.control.heartbeatExpiry = true;
					await f.renewOnce();
					await until(
						() =>
							f.events.filter((event) => event.verb === "heartbeat").length ===
							2,
					);
					await new Promise((done) => setTimeout(done, 0));
					now += 1000;
					leaseCheck();
					expect(
						kill.mock.calls.filter(([, signal]) => signal !== 0),
					).toHaveLength(0);
				} else {
					await until(() =>
						kill.mock.calls.some((call) => call[1] === "SIGTERM"),
					);
					expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
						interrupted: true,
						outcome: "expired",
					});
				}
			} finally {
				f.control.historyError = undefined;
				for (const release of f.releases) release();
				await f.dispatcher.drain();
				kill.mockRestore();
				timer.mockRestore();
				clock.mockRestore();
			}
			if (scenario === "outage")
				expect(JSON.parse(readFileSync(path, "utf8")).outcome).toBe(
					"succeeded",
				);
		},
	);
	it.each([false, true])(
		"keeps renewing through a 20-minute push queue with commit reads blocked=%s",
		async (blocked) => {
			let now = 1_800_000_000_000;
			const clock = spyOn(Date, "now").mockImplementation(() => now);
			let leaseCheck!: () => void;
			const timer = spyOn(globalThis, "setInterval").mockImplementation(((
				callback: () => void,
				ms: number,
			) => {
				if (ms === 1000) leaseCheck = callback;
				return setTimeout(() => {}, 60_000);
			}) as typeof setInterval);
			const kill = spyOn(process, "kill").mockReturnValue(true);
			const f = fixture();
			f.items.splice(1);
			f.items[0]!.workKind = "coding";
			f.control.spawnPid = 999999;
			f.control.heartbeatExpiry = true;
			const sha = "b".repeat(40);
			f.control.unpushedCommits = [sha];
			let finishRead: (() => void) | undefined;
			if (blocked)
				f.control.unpushedWait = new Promise((done) => {
					finishRead = () => done([sha]);
				});
			const path = join(f.dir, `${item().id}-2.json`);
			try {
				await f.dispatcher.tick();
				await until(() => f.releases.length === 1);
				for (let minute = 0; minute < 20; minute++) {
					now += 30_000;
					leaseCheck();
					now += 30_000;
					await f.renewOnce();
					await until(
						() =>
							f.events.filter((event) => event.verb === "heartbeat").length ===
							minute + 1,
					);
					await new Promise((done) => setTimeout(done, 0));
					leaseCheck();
				}
				finishRead?.();
				await until(
					() =>
						JSON.parse(readFileSync(path, "utf8")).unpushedCommented !==
						undefined,
				);
				f.control.unpushedWait = undefined;
				const receipt = JSON.parse(readFileSync(path, "utf8"));
				expect(receipt.interrupted).not.toBe(true);
				expect(receipt.unpushedCommits).toEqual([sha]);
				expect(kill).not.toHaveBeenCalledWith(-999999, "SIGTERM");
				const comments = f.events.filter(
					(event) =>
						event.verb === "comment" &&
						event.args.some((arg) => arg.includes("Unpushed commits retained")),
				);
				expect(comments).toHaveLength(1);
				expect(comments[0]!.args.join(" ")).toContain(sha);
				expect(comments[0]!.args.join(" ")).toContain(receipt.repo);
				// The queued push lands before the native turn returns.
				f.control.unpushedCommits = [];
				f.control.commits = [sha];
				f.releases[0]!();
				await f.dispatcher.drain();
				expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
					outcome: "succeeded",
					commits: [sha],
					unpushedCommits: [],
				});
			} finally {
				finishRead?.();
				for (const release of f.releases) release();
				await f.dispatcher.drain();
				kill.mockRestore();
				timer.mockRestore();
				clock.mockRestore();
			}
		},
	);
	it("posts recovery details for interrupted commits before settlement", async () => {
		const f = fixture();
		f.config.repo = "/fictional/runner's source repo";
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		f.control.telemetryOutcome = "stopped";
		f.control.unpushedCommits = ["c".repeat(40)];
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		const receipt = JSON.parse(
			readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"),
		);
		expect(receipt.unpushedCommits).toEqual(f.control.unpushedCommits);
		const commentAt = f.events.findIndex(
			(event) =>
				event.verb === "comment" &&
				event.args.some((arg) => arg.includes("Unpushed commits retained")),
		);
		expect(commentAt).toBeGreaterThanOrEqual(0);
		const comment = f.events[commentAt]!.args.join(" ");
		expect(comment).toContain(receipt.repo);
		expect(comment).toContain(f.control.unpushedCommits[0]!);
		expect(comment).toContain(
			`git fetch '/fictional/runner'\\''s source repo' 'refs/lane-evicted/${item().id}-2/repo'`,
		);
		expect(commentAt).toBeLessThan(
			f.events.findIndex((event) => event.verb === "settle"),
		);
		expect(f.control.cleanups).toBe(1);
	});
	it.each(["late timer", "lease expiry", "stopped telemetry"])(
		"records the child outcome after %s",
		async (scenario) => {
			let now = 1_800_000_000_000;
			const clock = spyOn(Date, "now").mockImplementation(() => now);
			let leaseCheck!: () => void;
			const timer = spyOn(globalThis, "setInterval").mockImplementation(((
				callback: () => void,
				ms: number,
			) => {
				if (ms === 1000) leaseCheck = callback;
				return setTimeout(() => {}, 60_000);
			}) as typeof setInterval);
			const kill = spyOn(process, "kill").mockReturnValue(true);
			const { dispatcher, items, control, releases, events, dir } = fixture();
			writeDispatcherHealthSource(dir, {
				scope: ["--workspace", "fixture", "--organization", "org_fixture"],
				executor: "codex",
			});
			items.splice(1);
			control.spawnPid = 999999;
			if (scenario === "stopped telemetry")
				control.telemetryOutcome = "stopped";
			try {
				await dispatcher.tick();
				await until(() => releases.length === 1);
				if (scenario === "lease expiry") {
					for (let tick = 0; tick < 10; tick++) {
						now += 30_000;
						leaseCheck();
					}
				} else {
					now += scenario === "late timer" ? 31_001 : 1000;
					leaseCheck();
				}
				if (scenario === "lease expiry") {
					leaseCheck();
					await until(() =>
						kill.mock.calls.some((call) => call[1] === "SIGTERM"),
					);
					leaseCheck();
					expect(kill).toHaveBeenCalledWith(-control.spawnPid, "SIGTERM");
					expect(
						kill.mock.calls.filter((call) => call[1] === "SIGTERM"),
					).toHaveLength(1);
				} else
					expect(kill).not.toHaveBeenCalledWith(-control.spawnPid, "SIGTERM");
				releases[0]!();
				await dispatcher.drain();
				const outcome = scenario === "late timer" ? "succeeded" : "expired";
				const receipt = JSON.parse(
					readFileSync(join(dir, `${item().id}-2.json`), "utf8"),
				);
				expect(receipt.outcome).toBe(outcome);
				const health = JSON.parse(
					readFileSync(join(dir, "health-source.json"), "utf8"),
				);
				expect(
					health.reliability.events.filter(
						(event: { kind: string }) => event.kind === "supervisor_kill",
					),
				).toHaveLength(scenario === "lease expiry" ? 1 : 0);
				if (scenario === "late timer") {
					expect(receipt.interrupted).not.toBe(true);
					expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
						'"event":"lease-check-delayed"',
					);
				} else expect(receipt.interrupted).toBe(true);
				const settlement = events.find(
					(event) => event.verb === "settle",
				)!.args;
				expect(settlement[settlement.indexOf("--outcome") + 1]).toBe(outcome);
			} finally {
				for (const release of releases) release();
				await dispatcher.drain();
				kill.mockRestore();
				timer.mockRestore();
				clock.mockRestore();
			}
		},
	);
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
	it.each(["admission", "crash"])(
		"leaves repeated %s failures to server admission across restarts",
		async (stage) => {
			const f = fixture();
			f.items.splice(1);
			f.control.uniqueAttempts = true;
			if (stage === "admission")
				f.control.startError = new CliReadError(
					"Admission refused: capacity",
					"CONFLICT",
				);
			else {
				f.control.exitCode = 1;
				f.control.telemetryOutcome = "failed";
				f.control.declareCompleted = false;
				f.control.finalMessage = "stream disconnected before completion";
			}
			for (let n = 1; n <= 4; n++) {
				const runner = f.restart();
				await runner.tick();
				if (stage === "crash") {
					await until(() => f.releases.length === n);
					f.releases[n - 1]!();
				}
				await runner.drain();
				expect(
					f.events.filter((e) => e.verb === "start" && e.input),
				).toHaveLength(n);
				const saved = JSON.parse(
					readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"),
				);
				expect(saved.held).not.toBe(true);
				for (const field of [
					"retries",
					"retryAt",
					"retryDeadlineAt",
					"identicalFailures",
					"runRetryAt",
					"runFailureCounted",
					"admissionFailure",
					"admissionFailureSignature",
					"runFailureSignature",
				])
					expect(saved[field]).toBeUndefined();
			}
			f.control.startError = new CliReadError(
				"Lane retry budget exhausted",
				"CONFLICT",
			);
			const runner = f.restart();
			await runner.tick();
			await runner.drain();
			expect(f.releases).toHaveLength(stage === "crash" ? 4 : 0);
			expect(
				f.events.filter(
					(e) =>
						e.verb === "comment" &&
						e.args.some((arg) => arg.includes("Three identical")),
				),
			).toHaveLength(0);
		},
	);
	it.each([
		[
			"devin",
			"Session 'foggy-eggnog' is already open in another process (PID 27850)",
			true,
		],
		["devin", "Devin authentication failed", false],
		[
			"codex",
			"Session 'foggy-eggnog' is already open in another process (PID 27850)",
			false,
		],
	] as const)(
		"recovers only Devin session locks: %s / %s",
		async (executor, error, recover) => {
			const f = fixture({ executor });
			f.items.splice(1);
			const work = f.items[0]!;
			const repo = join(f.dir, "runs", `${work.id}-${work.version}`, "repo");
			mkdirSync(repo, { recursive: true });
			writeFileSync(
				join(f.dir, "old.json"),
				JSON.stringify({
					itemId: work.id,
					version: 1,
					phase: "settled",
					outcome: "failed",
					attemptId: "old-attempt",
					session: `${executor}:foggy-eggnog`,
					repo,
				}),
			);
			f.control.history.data = [{ id: "old-attempt", outcome: "failed" }];
			f.control.resumeError = new Error(error);
			const sessions = f.control.threadSessions;
			await f.dispatcher.tick();
			if (!recover) {
				await f.dispatcher.drain();
				expect(sessions).toEqual(["foggy-eggnog"]);
				expect(f.events.some((event) => event.verb === "start")).toBe(false);
				return;
			}
			await until(() => f.releases.length === 1);
			expect(sessions).toEqual(["foggy-eggnog", undefined]);
			const starts = f.events.filter(
				(event) => event.verb === "start" && event.args[4] === "work",
			);
			expect(starts).toHaveLength(1);
			const admission = starts[0]!;
			expect(admission.env.TEDIX_AGENT_SESSION).not.toBe("devin:foggy-eggnog");
			const note = f.events.find(
				(event) =>
					event.verb === "comment" &&
					!String(event.args.at(-1)).startsWith("Clef chose"),
			)!;
			expect(note.args.at(-1)).toContain("held by another process");
			expect(note.env.TEDIX_AGENT_SESSION).toBe(
				admission.env.TEDIX_AGENT_SESSION,
			);
			expect(f.events.some((event) => event.verb === "settle")).toBe(false);
			f.releases[0]!();
			await f.dispatcher.drain();
			const settlements = f.events.filter((event) => event.verb === "settle");
			expect(settlements).toHaveLength(1);
			expect(settlements[0]!.args).toContain("succeeded");
			expect(settlements[0]!.env.TEDIX_AGENT_SESSION).toBe(
				admission.env.TEDIX_AGENT_SESSION,
			);
		},
	);
	it.each([
		["devin", "A session key is immutable: pass the registered flags", true],
		[
			"devin",
			"External-agent credential does not match the registered principal",
			false,
		],
		["opencode", "A session key is immutable: pass the registered flags", true],
		["opencode", "", true],
	] as const)(
		"preserves the checkout and respects immutable session registration for %s (%s)",
		async (executor, message, recover) => {
			const f = fixture({ executor });
			f.items.splice(1);
			f.control.uniqueAttempts = true;
			const work = f.items[0]!;
			const repo = join(f.dir, "runs", `${work.id}-${work.version}`, "repo");
			mkdirSync(repo, { recursive: true });
			const checkpoint = join(repo, "checkpoint.txt");
			writeFileSync(checkpoint, "unfinished work");
			const oldKey = `${executor}:mellow-brook`;
			writeFileSync(
				join(f.dir, "old.json"),
				JSON.stringify({
					itemId: work.id,
					version: 1,
					phase: "settled",
					outcome: "failed",
					attemptId: "old-attempt",
					session: oldKey,
					repo,
				}),
			);
			f.control.history.data = [{ id: "old-attempt", outcome: "failed" }];
			const registrations: string[] = [];
			const cli = f.deps.cli!;
			f.deps.cli = async (args, env) => {
				if (args[4] === "agent" && args[5] === "start") {
					registrations.push(env.TEDIX_AGENT_SESSION!);
					if (message && env.TEDIX_AGENT_SESSION === oldKey)
						throw new CliReadError(
							`Tedix CLI read failed (exit 1): ${message}`,
						);
				}
				return cli(args, env);
			};

			const runner = f.restart();
			await runner.tick();
			if (!recover) {
				await runner.drain();
				expect(registrations).toEqual([oldKey]);
				expect(f.control.threadSessions).toEqual(["mellow-brook"]);
				expect(f.events.some((event) => event.verb === "start")).toBe(false);
				return;
			}
			await until(() => f.releases.length === 1);
			const admissions = f.events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			);
			expect(admissions).toHaveLength(1);
			const newKey = admissions[0]!.env.TEDIX_AGENT_SESSION!;
			if (message) {
				expect(newKey).not.toBe(oldKey);
				expect(registrations).toEqual([oldKey, newKey]);
				expect(f.control.threadSessions).toEqual(["mellow-brook", undefined]);
			} else {
				expect(newKey).toBe(oldKey);
				expect(registrations).toEqual([oldKey]);
				expect(f.control.threadSessions).toEqual(["mellow-brook"]);
			}
			expect(readFileSync(checkpoint, "utf8")).toBe("unfinished work");

			f.releases[0]!();
			await runner.drain();
			const settlements = f.events.filter((event) => event.verb === "settle");
			expect(settlements).toHaveLength(1);
			expect(settlements[0]!.env.TEDIX_AGENT_SESSION).toBe(newKey);
			expect(settlements[0]!.args).toContain("succeeded");
		},
	);
	it("reattaches to the same tedi follow-up after the dispatcher restarts", async () => {
		const probe = spyOn(executorProbe, "probeTediLane").mockReturnValue({
			available: true,
		});
		const configDir = process.env.TEDIX_CONFIG_DIR;
		const f = fixture({ executor: "tedi" });
		let restarted: LaneDispatcher | undefined;
		try {
			process.env.TEDIX_CONFIG_DIR = f.dir;
			f.config.tedi = "example-tedi";
			f.items.splice(1);
			f.control.uniqueAttempts = true;
			const work = f.items[0]!;
			work.executorType = "external_agent";
			work.metadata = { executor: "tedi" };
			const attemptId = "188c1b93-1111-4111-8111-111111111111";
			f.control.attemptId = attemptId;
			const session = "tedi:stored-session";
			const dir = join(f.dir, "runs", `${work.id}-${work.version}`);
			const repo = join(dir, "repo");
			mkdirSync(repo, { recursive: true });
			const workspace = "lane-0123456789abcdef01234567";
			const followUp = join(dir, "follow-up-2.txt");
			writeFileSync(followUp, "Original follow-up brief");
			writeFileSync(
				join(f.dir, `${work.id}-${work.version}.json`),
				JSON.stringify({
					itemId: work.id,
					version: work.version,
					phase: "running",
					admissionState: "admitted",
					attemptId,
					session,
					executorKey: "local-acme",
					pid: 2_000_000_000,
					repo,
					model: "example-tedi",
					tediTurn: { followUpTurns: 2, workspace, messageIds: ["message-1"] },
				}),
			);
			f.control.history.data = [
				{
					id: attemptId,
					externalSessionKey: session,
					outcome: null,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
					metadata: { dispatchVersion: work.version },
				},
			];
			f.control.stepReplies = [
				[
					{
						id: "message-1",
						kind: "follow_up",
						body: "Original follow-up brief",
						senderType: "user",
						senderId: "fictional-owner",
						createdAt: "2026-11-19T10:00:00.000Z",
					},
				],
			];
			const launches: string[][] = [];
			f.deps.launch = async (args, deps) => {
				const registration = join(
					f.dir,
					"machine-workspaces",
					workspace,
					"repo",
				);
				expect(realpathSync(registration)).toBe(realpathSync(repo));
				launches.push(args);
				deps?.onSpawn?.(2_000_000_000);
				return 0;
			};
			restarted = f.restart();
			await restarted.tick();
			await restarted.drain();
			expect(launches).toHaveLength(1);
			expect(f.control.stepCalls.flatMap((call) => call.applied)).toContain(
				"message-1",
			);
			const args = launches[0]!;
			expect(args[args.indexOf("--brief") + 1]).toBe(followUp);
			expect(readFileSync(followUp, "utf8")).toBe("Original follow-up brief");
			expect(args[args.indexOf("--request-id") + 1]).toBe(
				`${attemptId}:follow-up-2.txt`,
			);
			expect(args[args.lastIndexOf("--workspace") + 1]).toBe(workspace);
			expect(
				f.events.some(
					(event) => event.verb === "start" && event.args[4] === "work",
				),
			).toBe(false);
		} finally {
			restarted?.stop();
			await restarted?.drain();
			probe.mockRestore();
			if (configDir === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = configDir;
		}
	});
	it("replaces a tedi receipt session after a version or model conflict before admitting work", async () => {
		const probe = spyOn(executorProbe, "probeTediLane").mockReturnValue({
			available: true,
		});
		const configDir = process.env.TEDIX_CONFIG_DIR;
		const f = fixture({ executor: "tedi" });
		let runner: LaneDispatcher | undefined;
		try {
			process.env.TEDIX_CONFIG_DIR = f.dir;
			f.config.tedi = "example-tedi";
			f.items.splice(1);
			f.control.uniqueAttempts = true;
			const work = f.items[0]!;
			work.executorType = "external_agent";
			const repo = join(f.dir, "runs", `${work.id}-${work.version}`, "repo");
			mkdirSync(repo, { recursive: true });
			const oldKey = "tedi:stored-session";
			writeFileSync(
				join(f.dir, "old.json"),
				JSON.stringify({
					itemId: work.id,
					version: 1,
					phase: "settled",
					outcome: "failed",
					attemptId: "old-attempt",
					session: oldKey,
					repo,
				}),
			);
			f.control.history.data = [{ id: "old-attempt", outcome: "failed" }];
			const registrations: string[] = [];
			const cli = f.deps.cli!;
			f.deps.cli = async (args, env) => {
				if (args[4] === "agent" && args[5] === "start") {
					registrations.push(env.TEDIX_AGENT_SESSION!);
					if (env.TEDIX_AGENT_SESSION === oldKey)
						throw new CliReadError(
							"already registered with a different harness version or model",
							"immutable_session_conflict",
						);
				}
				return cli(args, env);
			};
			let launch: string[] | undefined;
			f.deps.launch = async (args) => {
				launch = args;
				return 1;
			};
			runner = f.restart();
			await runner.tick();
			await runner.drain();
			const admissions = f.events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			);
			expect(admissions).toHaveLength(1);
			const newKey = admissions[0]!.env.TEDIX_AGENT_SESSION!;
			expect(newKey).toStartWith("tedi:");
			expect(newKey).not.toBe(oldKey);
			expect(registrations).toEqual([oldKey, newKey]);
			expect(f.control.threadSessions).toEqual(["stored-session", undefined]);
			expect(
				JSON.parse(
					readFileSync(join(f.dir, `${work.id}-${work.version}.json`), "utf8"),
				).session,
			).toBe(newKey);
			expect(launch).toContain("tedi-turn");
			expect(launch![launch!.indexOf("--session") + 1]).toBe(
				newKey.slice("tedi:".length),
			);
			const handover = f.events.find(
				(event) =>
					event.verb === "comment" &&
					event.args.at(-1)?.includes("different CLI version or model"),
			);
			expect(handover?.env.TEDIX_AGENT_SESSION).toBe(newKey);
			expect(handover?.args.at(-1)).toContain("stored-session");
			expect(handover?.args.at(-1)).toContain("before admission");
		} finally {
			runner?.stop();
			await runner?.drain();
			probe.mockRestore();
			if (configDir === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = configDir;
		}
	});
	it("settles Devin commits under each native session before completing Work", async () => {
		const { dispatcher, events, releases, control, items, briefs } = fixture({
			executor: "devin",
		});
		for (const work of items) work.workKind = "coding";
		control.commits = ["b".repeat(40)];
		await dispatcher.tick();
		await until(() => releases.length === 3);
		const starts = events.filter(
			(event) => event.verb === "start" && event.args[4] === "work",
		);
		expect(
			new Set(starts.map((event) => event.env.TEDIX_AGENT_SESSION)).size,
		).toBe(3);
		for (const release of releases) release();
		await dispatcher.drain();
		expect(events.filter((event) => event.verb === "settle")).toHaveLength(3);
		for (const start of starts) {
			const session = start.env.TEDIX_AGENT_SESSION!;
			expect(session).toStartWith("devin:");
			expect(
				briefs.some((brief) => brief.includes(`Agent-Session: ${session}`)),
			).toBe(true);
			const settlement = events.find(
				(event) =>
					event.verb === "settle" && event.env.TEDIX_AGENT_SESSION === session,
			)!;
			expect(settlement.args).toContain("succeeded");
			expect(settlement.input).toMatchObject({
				settlement: { mode: "commit", commitShas: control.commits },
				complete: { expectedWorkItemVersion: 2 },
			});
			expect(settlement.env.TEDIX_EXTERNAL_AGENT).toBe(
				start.env.TEDIX_EXTERNAL_AGENT,
			);
			expect(
				events.some(
					(event) =>
						event.verb === "complete" &&
						event.env.TEDIX_AGENT_SESSION === session,
				),
			).toBe(false);
		}
		expect(control.installed).toHaveLength(3);
	});
	it("posts Devin notes only to the admitted Work using its own fenced identity", async () => {
		const f = fixture({ executor: "devin" });
		f.items.splice(1);
		f.control.deliverNote = "Actual requested paragraph.";
		f.control.acpSessionId = "fresh-acp-session";
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		const item = f.items[0]!;
		const receipt = JSON.parse(
			readFileSync(join(f.dir, `${item.id}-${item.version}.json`), "utf8"),
		);
		expect(receipt.acpSessionId).toBe("fresh-acp-session");
		expect(receipt.session).not.toBe("devin:fresh-acp-session");
		f.releases[0]!();
		await f.dispatcher.drain();
		const comment = f.events.find(
			(event) =>
				event.verb === "comment" &&
				!String(event.args.at(-1)).startsWith("Clef chose"),
		)!;
		expect(comment.args.slice(4)).toEqual([
			"work",
			"comment",
			f.items[0]!.id,
			"--body",
			f.control.deliverNote,
		]);
		const admission = f.events.find(
			(event) => event.verb === "start" && event.args[4] === "work",
		)!;
		expect(comment.env.TEDIX_AGENT_SESSION).toBe(
			admission.env.TEDIX_AGENT_SESSION,
		);
		expect(comment.env.TEDIX_EXTERNAL_AGENT).toBe(
			admission.env.TEDIX_EXTERNAL_AGENT,
		);
		expect(f.events.slice(0, f.events.indexOf(comment)).at(-1)?.verb).toBe(
			"attempts",
		);
		const reads = f.events.filter(
			(event) =>
				["get", "attempts"].includes(event.verb) &&
				event.env.TEDIX_AGENT_SESSION?.startsWith("devin:"),
		);
		expect(reads).toHaveLength(8);
		for (const read of reads) {
			expect(read.args[6]).toBe(f.items[0]!.id);
			expect(read.env.TEDIX_AGENT_SESSION).toBe(
				admission.env.TEDIX_AGENT_SESSION,
			);
			expect(read.env.TEDIX_EXTERNAL_AGENT).toBe(
				admission.env.TEDIX_EXTERNAL_AGENT,
			);
		}
	});
	it.each([
		["failed", 0],
		["succeeded", 1],
	] as const)(
		"does not settle success with telemetry %s and exit %s",
		async (outcome, exit) => {
			const f = fixture();
			f.items.splice(1);
			f.control.telemetryOutcome = outcome;
			f.control.exitCode = exit;
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await f.dispatcher.drain();
			const args = f.events.find((event) => event.verb === "settle")!.args;
			expect(args[args.indexOf("--outcome") + 1]).toBe("failed");
		},
	);
	it("does not create a child or admit Work when Devin dependency installation fails", async () => {
		const { dispatcher, events, releases, control } = fixture({
			executor: "devin",
		});
		control.installError = new Error("Frozen lockfile install failed");
		await dispatcher.tick();
		await dispatcher.drain();
		expect(releases).toHaveLength(0);
		expect(events.some((event) => event.verb === "start")).toBe(false);
	});
	it.each([
		"Devin is logged out",
		"Devin auth status probe timed out after 30000 ms",
	])("leaves Devin work unclaimed and logs %s", async (reason) => {
		const { dispatcher, events, releases, dir } = fixture({
			executor: "devin",
			devinReady: false,
			devinReason: reason,
		});
		await dispatcher.tick();
		await dispatcher.drain();
		expect(releases).toHaveLength(0);
		expect(events.some((event) => event.verb === "start")).toBe(false);
		expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(reason);
	});
	it("admits only explicit server selections when serving coordinated Work across projects", async () => {
		const { dispatcher, events, releases } = fixture({ coordinated: true });
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		expect(events.filter((e) => e.verb === "settle")).toHaveLength(1);
		expect(
			dispatchSkip(
				{
					...item(),
					metadata: { executor: "codex", laneDispatch: { state: "held" } },
				},
				[],
				"codex",
				true,
			),
		).toBe("Coordinator hold");
		expect(dispatchSkip(item(), [], "codex", false)).toBeUndefined();
	});
	it("accepts only shift-assigned proposals with a Done when section when asked to", async () => {
		const shift = {
			...item(7),
			disposition: "proposed" as const,
			description:
				"Full suite hourly is red.\n\n## Done when\nFull suite hourly is green again on main.\n",
		};
		const bare = { ...item(8), disposition: "proposed" as const };
		const other = {
			...shift,
			id: item(9).id,
			metadata: { executor: "devin" },
		};
		expect(proposedAcceptance(shift, "codex")).toBe(
			"Full suite hourly is green again on main.",
		);
		expect(proposedAcceptance(bare, "codex")).toBeUndefined();
		expect(proposedAcceptance(other, "codex")).toBeUndefined();
		expect(proposedAcceptance(other, "any-local")).toBe(
			"Full suite hourly is green again on main.",
		);
		expect(proposedAcceptance(item(), "codex")).toBeUndefined();
		expect(
			proposedAcceptance({ ...shift, accountableOwnerId: null }, "codex"),
		).toBeUndefined();
		const silent = fixture({ proposed: [shift, bare, other] });
		await silent.dispatcher.tick();
		await until(() => silent.releases.length === 3);
		for (const release of silent.releases) release();
		await silent.dispatcher.drain();
		expect(silent.events.some((e) => e.verb === "accept")).toBe(false);
		const { dispatcher, events, releases } = fixture({
			acceptProposed: true,
			proposed: [shift, bare, other],
		});
		await dispatcher.tick();
		await until(() => releases.length === 3);
		await dispatcher.tick();
		for (const release of releases) release();
		await dispatcher.drain();
		const accepts = events.filter((e) => e.verb === "accept");
		expect(accepts).toHaveLength(1);
		expect(accepts[0]!.args.slice(6)).toEqual([
			shift.id,
			"--done-when",
			"Full suite hourly is green again on main.",
		]);
		expect(accepts[0]!.env.TEDIX_AGENT_SESSION).toBeUndefined();
		expect(() =>
			parseServeOptions(["--executor", "codex", "--accept-proposed"], {
				TEDIX_WORKSPACE: "acme",
				TEDIX_ORGANIZATION: "org_acme",
			} as never),
		).toThrow("--accept-proposed requires --project");
	});
	it("admits the native Claude identity before launch and settles through the same dispatcher", async () => {
		const { dispatcher, events, releases } = fixture({
			executor: "claude-code",
		});
		await dispatcher.tick();
		await until(() => releases.length === 3);
		const bootstrap = events.filter((e) => e.verb === "start" && !e.input);
		expect(bootstrap[0]?.env.TEDIX_AGENT_SESSION).toMatch(
			/^claude-code:33333333/,
		);
		expect(events.find((e) => e.verb === "list")?.input?.executor).toBe(
			"claude-code",
		);
		for (const release of releases) release();
		await dispatcher.drain();
		expect(events.filter((e) => e.verb === "settle")).toHaveLength(3);
	});
	it("starts other ready Work beside a retained live process group after restart", async () => {
		const child = spawn(
			process.execPath,
			["-e", "setTimeout(() => {}, 30000)"],
			{ detached: true, stdio: "ignore" },
		);
		await once(child, "spawn");
		const { restart, deps, dir, releases, events } = fixture();
		const history = [
			{
				id: "retained-attempt",
				externalSessionKey: "codex:retained",
				outcome: null,
				expiresAt: new Date(Date.now() + 300000).toISOString(),
			},
		];
		const cli = deps.cli!;
		deps.cli = async (args, ...rest) => {
			const response = await cli(args, ...rest);
			return args[5] === "attempts" && args[6] === item(1).id
				? ({ data: history, nextCursor: null } as never)
				: (response as never);
		};
		const dispatcher = restart();
		writeFileSync(
			join(dir, `${item(1).id}-2.json`),
			JSON.stringify({
				itemId: item(1).id,
				version: 2,
				phase: "running",
				pid: child.pid,
				processIdentity: "deliberately-foreign",
				session: "codex:retained",
				attemptId: "retained-attempt",
			}),
		);
		try {
			await dispatcher.tick();
			await until(() => releases.length === 2);
			// After the first pass declares its rules, the retained run is read.
			expect(
				events.find(
					(event) =>
						!["runner-rules", "runner-rules-skill"].includes(event.verb),
				)!.verb,
			).toBe("attempts");
			await dispatcher.tick();
			// The retained item keeps its run; every other ready item started.
			expect(releases).toHaveLength(2);
			expect(
				events.filter(
					(event) => event.verb === "attempts" && event.args[6] === item(1).id,
				),
				// The live lease is read once, then again only when it runs out.
			).toHaveLength(1);
			for (const release of releases) release();
			await dispatcher.drain();
		} finally {
			const exited = once(child, "exit");
			process.kill(-child.pid!, "SIGTERM");
			await exited;
		}
	});
	it("reuses the active rules text across passes and refreshes it at the next revision", async () => {
		const { dispatcher, items, events, releases, control, briefs } = fixture();
		for (const version of [7, 7, 8]) {
			const launch = releases.length + 1;
			control.rulesRevision = version;
			control.rulesContent = `Organization rules for revision ${version}.`;
			items.splice(0, items.length, item(launch));
			await dispatcher.tick();
			await until(() => releases.length === launch);
			expect(briefs.at(-1)).toContain(control.rulesContent);
			releases.at(-1)!();
			await dispatcher.drain();
		}
		const reads = events.filter((event) => event.verb === "runner-rules-skill");
		expect(reads.map((event) => event.input?.ifActiveRevision)).toEqual([
			undefined,
			{ id: projectId, revision: 7 },
			{ id: projectId, revision: 7 },
			{ id: projectId, revision: 7 },
		]);
		expect(events.some((event) => event.verb === "show")).toBe(false);
	});
	it("still starts Work on the inherited rules when the organization's rules skill is archived", async () => {
		const { dispatcher, events, releases, control, dir } = fixture();
		control.rulesState = "archived";
		await dispatcher.tick();
		await until(() => releases.length === 3);
		const start = events.find(
			(event) => event.verb === "start" && event.input,
		)!;
		expect(start.input?.metadata).toEqual({
			dispatchVersion: 2,
			machineName: expect.any(String),
			machineReporterId: expect.any(String),
			harnessVersion: "1.2.3",
			runnerRulesVersion: 3,
			routing: {
				at: expect.any(String),
				rule: "unconfigured",
				skipped: [],
				executor: "codex",
				configuredModel: null,
				decider: "Clef",
				difficulty: "general",
				reason: "Fixture decision",
				balance: null,
				effort: "medium",
				model: "test-model",
				modelProvider: "test-provider",
				route: {
					harness: "codex",
					provider: "test-provider",
					model: "test-model",
				},
				clef: expect.objectContaining({
					decider: "Clef",
					executor: "codex",
					reason: "Fixture decision",
					workVersion: 2,
				}),
				policyRevision: null,
				headroom: null,
			},
		});
		expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
			"is archived: runs start with the shared runner rules only",
		);
		for (const release of releases) release();
		await dispatcher.drain();
	});
	it("starts every ready item, claims the native child before launch and persists settlement", async () => {
		const { dispatcher, events, releases, dir, control } = fixture();
		const choice = {
			workVersion: 2,
			status: "ok",
			executor: "codex",
			model: "clef",
			confidence: 0.12,
			probabilities: { codex: 0.73 },
			minimumConfidence: 0.35,
		};
		control.comments.push({
			body: `Runner choice: ${JSON.stringify(choice)}`,
			createdAt: "2026-11-01T00:00:00Z",
		});
		await dispatcher.tick();
		await until(() => releases.length === 3);
		await dispatcher.tick();
		expect(releases).toHaveLength(3);
		const starts = events.filter(
			(event) => event.verb === "start" && event.input,
		);
		expect(starts).toHaveLength(3);
		const routing = {
			rule: expect.any(String),
			executor: "codex",
			model: expect.any(String),
			clef: {
				workVersion: choice.workVersion,
				status: "ok",
				executor: "codex",
				model: "clef/score-v1",
				confidence: 1,
				reason: "Fixture decision",
			},
		};
		expect(starts[0]!.input).toMatchObject({ metadata: { routing } });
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
			events.find((event) => event.verb === "settle")!.input,
		).toMatchObject({
			metadata: {
				routing,
				usage: { input: 100, cached: 40, output: 30, reasoning: 10 },
			},
		});
		expect(
			JSON.parse(readFileSync(join(dir, `${item(1).id}-2.json`), "utf8")).phase,
		).toBe("settled");
	});
	it("settles and completes in one call under the admitted session", async () => {
		const { dispatcher, items, events, releases, dir } = fixture();
		items.splice(1);
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const saved = JSON.parse(
			readFileSync(join(dir, `${item().id}-2.json`), "utf8"),
		);
		const calls = events.filter(requestsCompletion);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			verb: "settle",
			input: { complete: { expectedWorkItemVersion: 2 } },
			env: {
				TEDIX_AGENT_SESSION: saved.session,
				TEDIX_EXTERNAL_AGENT: saved.executorKey,
			},
		});
		expect(saved).toMatchObject({
			phase: "settled",
			outcome: "succeeded",
			completionPending: false,
		});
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

	it("settles failed with the reason when the server refuses the declared result", async () => {
		// 2 Dec 2026: a retained refusal let the lease lapse, and the expired
		// Attempt relaunched the same resumed session again and again.
		const { dispatcher, items, control, events, releases, dir } = fixture();
		items.splice(1);
		const refusal = new CliReadError(
			'Tedix CLI read failed (exit 2): {"message":"MCP tool error: CONFLICT: NOT_READY: Run blocker does not match the admitted Work contract — {\\"traceId\\":\\"fictional\\"}","reason":"WORK_ERROR"}',
		);
		// Only the first settlement, which carries the declared result, is refused.
		Object.defineProperty(control, "settlementError", {
			get: () =>
				events.filter((event) => event.verb === "settle").length === 1
					? refusal
					: undefined,
		});
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const settles = events.filter((event) => event.verb === "settle");
		expect(settles).toHaveLength(2);
		const last = settles[1]!.args;
		expect(last[last.indexOf("--outcome") + 1]).toBe("failed");
		expect(last[last.indexOf("--note") + 1]).toContain(
			"NOT_READY: Run blocker does not match the admitted Work contract",
		);
		const saved = JSON.parse(
			readFileSync(join(dir, `${item().id}-2.json`), "utf8"),
		);
		expect(saved).toMatchObject({
			phase: "deferred",
			outcome: "failed",
			failure: { step: "settlement_refused" },
		});
		expect(saved.laneResult).toBeUndefined();
	});

	it.each([
		["acknowledges a late owner update once and keeps the outcome", false],
		["settles failed when the owner update still holds closeout", true],
	])("%s", async (_name, persistent) => {
		// 9-10 Dec 2026: owner comments that arrived after the agent finished
		// held closeout, and five Work Items retried it every few minutes.
		const { dispatcher, items, control, events, releases } = fixture();
		items.splice(1);
		control.ownerUpdates = [
			{
				id: "fictional-owner-update",
				version: 1,
				subject: "Acknowledge the owner update before closeout",
			},
		];
		const refusal = new CliReadError(
			'Tedix CLI read failed (exit 2): {"message":"MCP tool error: CONFLICT: NOT_READY: Read the current Work context and explicitly acknowledge its owner-update Interactions before closeout. Delivery is not acknowledgment."}',
		);
		Object.defineProperty(control, "settlementError", {
			get: () =>
				persistent ||
				!events.some((event) => event.verb === "interaction-respond")
					? events.filter((event) => event.verb === "settle").length <= 2
						? refusal
						: undefined
					: undefined,
		});
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const settles = events.filter((event) => event.verb === "settle");
		const answers = events.filter(
			(event) => event.verb === "interaction-respond",
		);
		expect(answers).toHaveLength(1);
		expect(answers[0]!.args).toContain("fictional-owner-update");
		expect(answers[0]!.env.TEDIX_AGENT_SESSION).toBe(
			settles[0]!.env.TEDIX_AGENT_SESSION,
		);
		expect(answers[0]!.input).toMatchObject({
			expectedRequestVersion: 1,
			responseKind: "coordination_update",
			resolvesRequest: false,
			body: expect.stringContaining("did not read or act on this update"),
		});
		const outcome = (index: number) =>
			settles[index]!.args[settles[index]!.args.indexOf("--outcome") + 1];
		expect(settles).toHaveLength(persistent ? 3 : 2);
		expect(outcome(settles.length - 1)).toBe(
			persistent ? "failed" : outcome(0),
		);
	});

	it("settles the Attempt when only the Work closeout is refused", async () => {
		const { dispatcher, items, control, events, releases, dir } = fixture();
		items.splice(1);
		control.closeoutRefusal = new CliReadError(
			"MCP tool error: FORBIDDEN: The accepted action requires the Work owner to complete it.",
			"FORBIDDEN",
			403,
		);
		control.completeError = new CliReadError(
			"MCP tool error: FORBIDDEN: Work Item completion requires its owner or steward",
			"FORBIDDEN",
			403,
		);
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const settlements = events.filter((event) => event.verb === "settle");
		expect(settlements).toHaveLength(2);
		expect(settlements[0]!.input?.complete).toEqual({
			expectedWorkItemVersion: 2,
		});
		expect(settlements[1]!.input?.complete).toBeUndefined();
		expect(settlements[1]!.input?.metadata).toMatchObject({
			dispatchVersion: 2,
		});
		const completions = events.filter((event) => event.verb === "complete");
		expect(completions).toHaveLength(1);
		const path = join(dir, `${item().id}-2.json`);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved).toMatchObject({
			phase: "settled",
			outcome: "succeeded",
			completionPending: false,
		});
		expect(saved.completionError).toContain("FORBIDDEN");
		for (let pass = 0; pass < 3; pass++) await dispatcher.tick();
		expect(events.filter((event) => event.verb === "settle")).toHaveLength(2);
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
		const requests = events.filter((e) => e.verb === "interaction-create");
		expect(requests).toHaveLength(1);
		expect(requests[0]!.input).toMatchObject({
			workItemId: item().id,
			kind: "input",
			metadata: {
				source: "lane-dispatch-blocker",
				laneBlocker: {
					kind: "execution_hold",
					workVersion: 3,
				},
			},
		});
		expect(JSON.parse(readFileSync(path, "utf8")).holdRecorded).toBe(true);
	});

	it.each(["settling", "admitted"])(
		"closes a recovered %s success after a lost settlement reply without rerunning",
		async (phase) => {
			const f = fixture({ failSettle: true });
			f.items.splice(1);
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await f.dispatcher.drain();
			const path = join(f.dir, `${item().id}-2.json`);
			const saved = JSON.parse(readFileSync(path, "utf8"));
			saved.phase = phase;
			saved.recheckAt = 0;
			writeFileSync(path, JSON.stringify(saved));
			f.items[0]!.disposition = "completed";
			f.control.history.data = [
				{
					id: saved.attemptId,
					externalSessionKey: saved.session,
					outcome: "succeeded",
					metadata: { dispatchVersion: 2 },
				},
			];
			await f.restart().tick();
			expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
				phase: "settled",
				outcome: "succeeded",
				completionPending: false,
			});
			const completions = f.events.filter(requestsCompletion);
			expect(completions).toHaveLength(1);
			expect(completions[0]?.verb).toBe("settle");
			expect(completions[0]!.env.TEDIX_AGENT_SESSION).toBe(saved.session);
			expect(completions[0]!.env.TEDIX_EXTERNAL_AGENT).toBe(saved.executorKey);
			expect(f.releases).toHaveLength(1);
			expect(f.events.filter((event) => event.verb === "settle")).toHaveLength(
				1,
			);
		},
	);
	it.each(["changed-version", "newer-attempt"])(
		"keeps recovered closure fenced and stops asking after %s",
		async (state) => {
			const f = fixture();
			f.items.splice(1);
			const path = join(f.dir, `${item().id}-2.json`);
			writeFileSync(
				path,
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "settling",
					outcome: "succeeded",
					admissionState: "admitted",
					attemptId: "old-attempt",
					session: "codex:old-session",
					executorKey: "old-executor",
					laneResult: completedResult(),
				}),
			);
			f.control.history.data = [
				{
					id: "old-attempt",
					externalSessionKey: "codex:old-session",
					outcome: "succeeded",
					metadata: { dispatchVersion: 2 },
				},
			];
			if (state === "changed-version") {
				f.items[0]!.version = 3;
				f.items[0]!.startAt = new Date(Date.now() + 60_000).toISOString();
			} else
				f.control.history.data.unshift({
					id: "new-attempt",
					externalSessionKey: "codex:new-session",
					outcome: "succeeded",
				});
			const resumed = f.restart();
			await resumed.tick();
			const saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved.completionPending).toBe(false);
			saved.completionRetryAt = 0;
			writeFileSync(path, JSON.stringify(saved));
			// The same Attempt is refused again on every retry, so it is not read.
			const reads = () =>
				f.events.filter(
					(event) =>
						["get", "attempts"].includes(event.verb) &&
						event.env.TEDIX_AGENT_SESSION,
				).length;
			const before = reads();
			await resumed.tick();
			expect(reads()).toBe(before);
			expect(f.events.filter(requestsCompletion)).toHaveLength(0);
			expect(f.releases).toHaveLength(0);
		},
	);
	it.each([
		"recovered",
		"changed-version",
		"different-attempt",
		"missing-attempt",
		"completed",
		"cancelled",
		"unreadable",
	])("reconciles exhausted closure after restart: %s", async (state) => {
		const { dispatcher, restart, items, control, events, releases, dir } =
			fixture();
		items.splice(1);
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const path = join(dir, `${item().id}-2.json`);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		saved.completionPending = true;
		items[0]!.disposition = "accepted";
		saved.completionRetries = 5;
		saved.completionRetryAt = 0;
		writeFileSync(path, JSON.stringify(saved));
		control.completeError = undefined;
		control.history.data = [
			{
				id: saved.attemptId,
				externalSessionKey: saved.session,
				outcome: "succeeded",
			},
		];
		if (state === "changed-version") {
			items[0]!.version++;
			items[0]!.startAt = new Date(Date.now() + 60_000).toISOString();
		}
		if (state === "different-attempt")
			control.history.data[0]!.id = "another-attempt";
		if (state === "missing-attempt") control.history.data = [];
		if (state === "completed" || state === "cancelled")
			items[0]!.disposition = state;
		if (state === "unreadable") items.splice(0);
		const before = events.filter((e) => e.verb === "complete").length;
		const resumed = restart();
		await resumed.tick();
		const recovered = JSON.parse(readFileSync(path, "utf8"));
		expect(recovered.completionRetries).toBe(6);
		expect(recovered.completionPending).toBe(
			["missing-attempt", "unreadable"].includes(state),
		);
		expect(events.filter((e) => e.verb === "complete")).toHaveLength(
			before + (state === "recovered" ? 1 : 0),
		);
		expect(
			events
				.filter((e) => e.verb === "get" && e.env.TEDIX_AGENT_SESSION)
				.at(-1)!.env.TEDIX_AGENT_SESSION,
		).toBe(saved.session);
		expect(recovered.completionRetryAt).toBeGreaterThan(
			Date.now() + 14 * 60_000,
		);
		const reads = events.length;
		await resumed.tick();
		expect(
			events
				.slice(reads)
				.some((e) => e.verb === "complete" || e.verb === "attempts"),
		).toBe(false);
		// An unclosed result does not occupy a worker slot or relaunch the old Work.
		items.splice(0, items.length, item(2));
		await resumed.tick();
		await until(() => releases.length >= 2);
		for (const release of releases.slice(1)) release();
		await resumed.drain();
		expect(
			events.filter((e) => e.verb === "start" && e.args[6] === item().id),
		).toHaveLength(1);
	});

	it("fresh admission follows a retained lost admission without reviving its expired lease", async () => {
		const { dispatcher, restart, items, control, events, releases, dir } =
			fixture();
		items.splice(1);
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		try {
			const session = "codex:33333333-3333-4333-8333-000000000099";
			const path = join(dir, `${item().id}-2.json`);
			writeFileSync(
				path,
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "preparing",
					admissionState: "unknown",
					session,
					executorKey: "local-acme",
					recheckAt: 0,
					retryDeadlineAt: now + 30 * 60_000,
					note: "Retained result",
					telemetry: { finalMessage: "Retained result" },
				}),
			);
			control.history.data = [
				{
					id: "old-attempt",
					externalSessionKey: session,
					outcome: null,
					expiresAt: new Date(now - 1).toISOString(),
					metadata: { dispatchVersion: 2 },
				},
			];
			await dispatcher.tick();
			const saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved).toMatchObject({
				phase: "deferred",
				outcome: "expired",
				attemptId: "old-attempt",
			});
			expect(
				events.filter((e) => e.verb === "start" || e.verb === "settle"),
			).toHaveLength(0);
			now = Math.max(saved.recheckAt ?? 0, now) + 1;
			const resumed = restart();
			await resumed.tick();
			await until(() => releases.length === 1);
			releases[0]!();
			await resumed.drain();
			expect(events.filter((e) => e.verb === "start" && e.input)).toHaveLength(
				1,
			);
			expect(JSON.parse(readFileSync(path, "utf8")).attemptId).not.toBe(
				"old-attempt",
			);
			expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
				outcome: "succeeded",
				completionPending: false,
			});
		} finally {
			clock.mockRestore();
		}
	});

	it("re-admits a lease-expired Attempt with a retained result on the same Work revision", async () => {
		const {
			dispatcher,
			restart,
			items,
			control,
			events,
			releases,
			dir,
			briefs,
		} = fixture();
		items.splice(1);
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		try {
			const session = "codex:33333333-3333-4333-8333-000000000099";
			const path = join(dir, `${item().id}-2.json`);
			writeFileSync(
				path,
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "settling",
					outcome: "succeeded",
					admissionState: "admitted",
					attemptId: "old-attempt",
					session,
					executorKey: "local-acme",
					laneResult: completedResult(),
					recheckAt: 0,
					note: "Retained result",
				}),
			);
			control.history.data = [
				{
					id: "old-attempt",
					externalSessionKey: session,
					outcome: null,
					expiresAt: new Date(now - 1).toISOString(),
					metadata: { dispatchVersion: 2 },
				},
			];
			await dispatcher.tick();
			const expired = JSON.parse(readFileSync(path, "utf8"));
			expect(expired).toMatchObject({
				phase: "deferred",
				outcome: "expired",
				attemptId: "old-attempt",
			});
			// An elapsed lease is an interruption, not an identical execution
			// failure: it never feeds the hold that waits for a human edit.
			expect(expired.identicalFailures).toBeUndefined();
			expect(expired.held).not.toBe(true);
			expect(
				events.filter((e) => e.verb === "start" || e.verb === "settle"),
			).toHaveLength(0);
			// Canonical history now shows two earlier failed or expired
			// Attempts on this revision plus the retained one the sweeper
			// retired: the retained expiry must not count as a third
			// execution failure, or the same revision would hold for a
			// person instead of being re-admitted.
			const repo = join(dir, "runs", `${item().id}-2`, "repo");
			mkdirSync(repo, { recursive: true });
			const retainedSha = "d".repeat(40);
			const deferred = { ...expired, repo, unpushedCommits: [retainedSha] };
			writeFileSync(path, JSON.stringify(deferred));
			control.history.data = [
				{
					id: "earlier-failed",
					outcome: "failed",
					metadata: { dispatchVersion: 2 },
				},
				{
					id: "earlier-expired",
					outcome: "expired",
					metadata: { dispatchVersion: 2 },
				},
				{
					id: "old-attempt",
					externalSessionKey: session,
					outcome: "expired",
					expiresAt: new Date(now - 1).toISOString(),
					metadata: { dispatchVersion: 2 },
				},
			];
			// The retained commit is still in the checkout when the run ends.
			control.unpushedCommits = [retainedSha];
			now = Math.max(expired.recheckAt ?? 0, now) + 1;
			const resumed = restart();
			await resumed.tick();
			await until(() => releases.length === 1);
			releases[0]!();
			await resumed.drain();
			expect(events.filter((e) => e.verb === "start" && e.input)).toHaveLength(
				1,
			);
			const saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved.attemptId).toBe("fictional-attempt");
			expect(saved.held).not.toBe(true);
			expect(briefs[0]).toContain(`Recorded unpushed commits: ${retainedSha}`);
			expect(saved.repo).toBe(repo);
			expect(saved.unpushedCommits).toEqual([retainedSha]);
		} finally {
			clock.mockRestore();
		}
	});

	it("uses a fresh OpenCode session after a proven provider stall and then picks up the next task", async () => {
		const { dispatcher, deps, items, control, events, releases, dir } = fixture(
			{
				executor: "opencode",
			},
		);
		const next = items[1]!;
		items.splice(1);
		const path = join(dir, `${item().id}-2.json`);
		const repo = join(dir, "runs", `${item().id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "deferred",
				admissionState: "admitted",
				attemptId: "stalled-attempt",
				session: "opencode:ses_aaaaaaaaaaaaABCDEFGHIJKLMN",
				executorKey: "local-acme",
				outcome: "failed",
				retryable: true,
				recheckAt: 0,
				retryDeadlineAt: Date.now() + 30 * 60_000,
				repo,
				baseCommit: "a".repeat(40),
				providerRecovery: {
					reason: "provider_stall",
					observedAt: new Date().toISOString(),
					safeToRetry: true,
				},
			}),
		);
		control.history.data = [
			{
				id: "stalled-attempt",
				externalSessionKey: "opencode:ses_aaaaaaaaaaaaABCDEFGHIJKLMN",
				outcome: "failed",
				metadata: { dispatchVersion: 2 },
			},
		];
		const thread = spyOn(deps, "thread");
		await dispatcher.tick();
		await until(() => releases.length === 1);
		expect(thread.mock.calls[0]?.[3]).toBeUndefined();
		releases[0]!();
		await dispatcher.drain();
		expect(
			events.filter(
				(event) => event.verb === "start" && event.args[6] === item().id,
			),
		).toHaveLength(1);

		items.splice(0, items.length, next);
		control.history.data = [];
		await dispatcher.tick();
		await until(() => releases.length === 2);
		releases[1]!();
		await dispatcher.drain();
		expect(
			events.filter(
				(event) => event.verb === "start" && event.args[6] === next.id,
			),
		).toHaveLength(1);
	});
	it.each(["expired", "terminal"])(
		"releases a tracked dead process with a %s Attempt and routes the latest revision",
		async (state) => {
			const f = fixture();
			f.items.splice(1);
			f.items[0]!.version = 3;
			const path = join(f.dir, `${item().id}-2.json`);
			const repo = join(f.dir, "runs", `${item().id}-3`, "repo");
			mkdirSync(repo, { recursive: true });
			const checkpoint = join(repo, "unfinished.txt");
			writeFileSync(checkpoint, "unfinished diff");
			const session = "codex:33333333-3333-4333-8333-000000000099";
			writeFileSync(
				path,
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "running",
					admissionState: "admitted",
					attemptId: "old-attempt",
					session,
					executorKey: "local-acme",
					pid: 2_000_000_000,
					repo,
				}),
			);
			f.control.history.data = [
				{
					id: "old-attempt",
					externalSessionKey: session,
					outcome: state === "terminal" ? "expired" : null,
					expiresAt: new Date(Date.now() - 1000).toISOString(),
					metadata: { dispatchVersion: 2 },
				},
			];
			const running = Reflect.get(f.dispatcher, "running") as Map<
				string,
				Promise<void>
			>;
			running.set(item().id, new Promise(() => {}));
			await f.dispatcher.tick();
			expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
				phase: "deferred",
				outcome: "expired",
			});
			expect(readFileSync(checkpoint, "utf8")).toBe("unfinished diff");
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			expect(
				readFileSync(join(f.dir, "dispatcher.log"), "utf8").match(
					/"event":"interruption-recovered"/g,
				),
			).toHaveLength(1);
			f.releases[0]!();
			await f.dispatcher.drain();
		},
	);
	it("continues a Devin run its stopped runner left under the same Attempt", async () => {
		const f = fixture({ executor: "devin" });
		f.items.splice(1);
		f.items[0]!.metadata = { executor: "devin" };
		const path = join(f.dir, `${item().id}-2.json`);
		const repo = join(f.dir, "runs", `${item().id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		const attemptId = "88888888-8888-4888-8888-888888888888";
		const nativeId = "33333333-3333-4333-8333-000000000099";
		const session = `devin:${nativeId}`;
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "running",
				admissionState: "admitted",
				attemptId,
				session,
				executorKey: "local-acme",
				pid: 2_000_000_000,
				repo,
			}),
		);
		f.control.history.data = [
			{
				id: attemptId,
				externalSessionKey: session,
				outcome: null,
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
				orgId: "99999999-9999-4999-8999-999999999999",
				executorId: "local-acme",
				metadata: { dispatchVersion: 2 },
			},
		];
		const thread = f.deps.thread!;
		f.deps.thread = async (...args) => {
			const prepared = await thread(...args);
			const resume = args[3];
			return resume
				? { ...prepared, thread: { ...prepared.thread, id: resume } }
				: prepared;
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		expect(f.control.threadSessions).toEqual([nativeId]);
		expect(
			f.events.some(
				(event) => event.verb === "start" && event.args[4] === "work",
			),
		).toBe(false);
		expect(f.briefs.at(-1)).toContain("The Tedix app restarted");
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			'"restart-resume"',
		);
		f.releases[0]!();
		await dispatcher.drain();
		expect(f.events.some((event) => event.verb === "settle")).toBe(true);
	});
	it("keeps an incomplete run's checkout through cleanup until its retry", async () => {
		const f = fixture();
		f.items.splice(0);
		f.control.cleanupRemoves = true;
		const repo = join(f.dir, "runs", `${item().id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(
			join(f.dir, `${item().id}-2.json`),
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "deferred",
				outcome: "failed",
				admissionState: "admitted",
				attemptId: "incomplete-attempt",
				session: "codex:33333333-3333-4333-8333-000000000099",
				executorKey: "local-acme",
				repo,
				laneResult: {
					...completedResult(),
					outcome: "incomplete",
					remaining: "Push refused by a pre-push check",
				},
			}),
		);
		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();
		expect(existsSync(repo)).toBe(true);
	});
	it("keeps an incomplete run's checkout and session across a retry that failed before admission", async () => {
		const f = fixture();
		f.items.splice(1);
		const path = join(f.dir, `${item().id}-2.json`);
		const repo = join(f.dir, "runs", `${item().id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(join(repo, "unpushed.txt"), "kept");
		const nativeId = "33333333-3333-4333-8333-000000000099";
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "deferred",
				outcome: "failed",
				admissionState: "admitted",
				attemptId: "incomplete-attempt",
				laneResult: {
					...completedResult(),
					outcome: "incomplete",
					remaining: "Push refused by a pre-push check",
				},
				session: `codex:${nativeId}`,
				executorKey: "local-acme",
				repo,
			}),
		);
		// Cleanup really removes checkouts: the incomplete run's must survive.
		f.control.cleanupRemoves = true;
		// A run that ended incomplete settles rejected.
		f.control.history.data = [
			{
				id: "incomplete-attempt",
				externalSessionKey: `codex:${nativeId}`,
				outcome: "rejected",
				metadata: { dispatchVersion: 2 },
			},
		];
		const thread = f.deps.thread!;
		f.deps.thread = async (...args) => {
			const prepared = await thread(...args);
			const resume = args[3];
			return resume
				? { ...prepared, thread: { ...prepared.thread, id: resume } }
				: prepared;
		};
		// The first retry fails before admission, as on 22 Nov when a database
		// read failed mid-preparation.
		const cli = f.deps.cli!;
		let readinessFails = true;
		f.deps.cli = async (args, ...rest) => {
			if (
				args[5] === "readiness" &&
				rest[0]?.TEDIX_EXTERNAL_AGENT === "local-acme" &&
				readinessFails
			)
				throw new Error(
					"SERVICE_UNAVAILABLE: Database temporarily unavailable",
				);
			return cli(args, ...rest);
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();
		readinessFails = false;
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved.repo).toBe(repo);
		expect(saved.attemptId ?? saved.retainedAttemptId).toBe(
			"incomplete-attempt",
		);
		expect(existsSync(repo)).toBe(true);
		saved.recheckAt = 0;
		saved.admissionRetryAt = 0;
		delete saved.preparationFailure;
		writeFileSync(path, JSON.stringify(saved));
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		expect(f.control.threadSessions).toEqual([nativeId, nativeId]);
		expect(f.briefs.at(-1)).toContain(
			`Resume Work after Attempt incomplete-attempt rejected`,
		);
		expect(f.briefs.at(-1)).toContain(`Reuse the retained worktree ${repo}`);
		expect(readFileSync(join(repo, "unpushed.txt"), "utf8")).toBe("kept");
		f.releases[0]!();
		await dispatcher.drain();
	});
	it.each([
		["continues", true],
		["falls back to a clean retry when the checkout is gone", false],
	] as const)(
		"%s a run its stopped runner left under the same Attempt",
		async (_name, checkout) => {
			const f = fixture();
			f.items.splice(1);
			const path = join(f.dir, `${item().id}-2.json`);
			const repo = join(f.dir, "runs", `${item().id}-2`, "repo");
			if (checkout) mkdirSync(repo, { recursive: true });
			const nativeId = "33333333-3333-4333-8333-000000000099";
			const session = `codex:${nativeId}`;
			writeFileSync(
				path,
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "running",
					admissionState: "admitted",
					attemptId: "fictional-attempt",
					session,
					executorKey: "local-acme",
					pid: 2_000_000_000,
					repo,
					stepSeq: 7,
				}),
			);
			f.control.history.data = [
				{
					id: "fictional-attempt",
					externalSessionKey: session,
					outcome: null,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
					metadata: { dispatchVersion: 2 },
				},
			];
			const thread = f.deps.thread!;
			f.deps.thread = async (...args) => {
				const prepared = await thread(...args);
				const resume = args[3];
				return resume
					? { ...prepared, thread: { ...prepared.thread, id: resume } }
					: prepared;
			};
			const dispatcher = f.restart();
			await dispatcher.tick();
			const settled = () => f.events.find((event) => event.verb === "settle");
			if (!checkout) {
				await until(() => !!settled());
				expect(settled()!.args).toContain("failed");
				expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
					'"restart-resume-fallback"',
				);
				expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
					"is gone",
				);
				expect(f.releases).toHaveLength(0);
				await dispatcher.drain();
				return;
			}
			await until(() => f.releases.length === 1);
			expect(f.control.threadSessions).toEqual([nativeId]);
			expect(
				f.events.some(
					(event) => event.verb === "start" && event.args[4] === "work",
				),
			).toBe(false);
			expect(f.briefs.at(-1)).toContain("The Tedix app restarted");
			expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
				'"restart-resume"',
			);
			f.releases[0]!();
			await dispatcher.drain();
			expect(settled()).toBeDefined();
		},
	);
	it("retains and resumes an OpenCode Attempt interrupted after step_start across a preflight failure without settling without an outcome", async () => {
		const f = fixture({ executor: "opencode" });
		f.items.splice(1);
		f.items[0]!.metadata = { executor: "opencode" };
		const path = join(f.dir, `${item().id}-2.json`);
		const repo = join(f.dir, "runs", `${item().id}-2`, "repo");
		const attemptId = "188c1b93-1111-4111-8111-111111111111";
		f.control.attemptId = attemptId;
		const nativeId = "ses_abcdef012345AbCdEf01234567";
		const session = `opencode:${nativeId}`;
		mkdirSync(repo, { recursive: true });
		mkdirSync(join(dirname(repo), attemptId), { recursive: true });
		writeFileSync(
			join(dirname(repo), attemptId, "stdout-0.log"),
			`${JSON.stringify({
				type: "step_start",
				sessionID: nativeId,
				part: { messageID: "msg-1" },
			})}\n`,
		);
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "running",
				admissionState: "admitted",
				attemptId,
				session,
				executorKey: "local-acme",
				pid: 2_000_000_000,
				repo,
				model: "test-model",
				routing: { decider: "Clef", effort: "high" },
				nativeActivity: {
					state: "provider_waiting",
					observedAt: new Date().toISOString(),
				},
			}),
		);
		f.control.history.data = [
			{
				id: attemptId,
				externalSessionKey: session,
				outcome: null,
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
				metadata: { dispatchVersion: 2 },
			},
		];
		const thread = f.deps.thread!;
		f.deps.thread = async (...args) => {
			const prepared = await thread(...args);
			const resume = args[3];
			if (resume) {
				expect(args[2]).toBe("test-model");
				expect(args[5]?.effort).toBe("high");
			}
			return resume
				? { ...prepared, thread: { ...prepared.thread, id: resume } }
				: prepared;
		};
		let preflightError: string | undefined = "OpenCode credentials missing";
		f.deps.preflight = async () => preflightError;
		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		expect(f.releases).toHaveLength(0);
		const pausedReceipt = JSON.parse(readFileSync(path, "utf8"));
		expect(pausedReceipt.phase).not.toBe("settling");
		expect(pausedReceipt.attemptId).toBe(attemptId);
		expect(pausedReceipt.session).toBe(session);
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			'"restart-resume-paused"',
		);
		// Once preflight recovers (e.g. after upgrade), the runner resumes the same
		// verified Attempt and native session without starting a new Attempt.
		preflightError = undefined;
		const upgraded = f.restart();
		await upgraded.tick();
		await until(() => f.releases.length === 1);
		expect(f.control.threadSessions).toEqual([nativeId]);
		expect(
			f.events.some(
				(event) => event.verb === "start" && event.args[4] === "work",
			),
		).toBe(false);
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			'"restart-resume"',
		);
		f.releases[0]!();
		await upgraded.drain();
		const settled = f.events.find((event) => event.verb === "settle");
		expect(settled).toBeDefined();
		expect(settled!.args[settled!.args.indexOf("--outcome") + 1]).toBe(
			"succeeded",
		);
	});
	it.each([
		[
			PROVIDER_AUTH_FAILURE_NOTE,
			"ProviderAuthError",
			"401 Unauthorized from the AI Gateway",
			"auth",
			"provider_auth",
		],
		[
			PROVIDER_ROUTE_FAILURE_NOTE,
			"provider.no-route",
			"Variant unavailable for fictional/model: medium",
			"preparation",
			"provider_route",
		],
	])(
		"settles OpenCode %s as an environment failure and admits another Attempt after backoff",
		async (note, name, message, backoff, category) => {
			const f = fixture({ executor: "opencode" });
			f.items.splice(1);
			f.items[0]!.metadata = { executor: "opencode" };
			f.control.uniqueAttempts = true;
			let now = Date.now();
			const clock = spyOn(Date, "now").mockImplementation(() => now);
			try {
				f.control.exitCode = 1;
				f.control.telemetryOutcome = "failed";
				f.control.declareCompleted = false;
				f.control.finalMessage = `${note}: ${JSON.stringify({ type: "error", error: { name, data: { message } } })}`;
				const dispatcher = f.restart();
				await dispatcher.tick();
				await until(() => f.releases.length === 1);
				f.releases[0]!();
				await dispatcher.drain();
				const receiptPath = join(f.dir, `${item().id}-2.json`);
				const failed = JSON.parse(readFileSync(receiptPath, "utf8"));
				expect(failed).toMatchObject({
					phase: "deferred",
					attemptId: "fictional-attempt-1",
					outcome: "failed",
					note: expect.stringContaining(note),
				});
				expect(
					f.events.find((event) => event.verb === "settle")?.input?.metadata,
				).toMatchObject({
					failureClass: "environment",
					failureCategory: category,
				});
				await dispatcher.tick();
				await dispatcher.drain();
				expect(f.releases).toHaveLength(1);
				const budgets = JSON.parse(
					readFileSync(join(f.dir, "budgets.state"), "utf8"),
				);
				expect(budgets.opencode.backoffKind).toBe(backoff);
				now += 5 * 60_000;
				f.control.exitCode = 0;
				f.control.telemetryOutcome = "succeeded";
				f.control.declareCompleted = true;
				f.control.finalMessage = "Result recorded in OS.";
				await dispatcher.tick();
				await until(() => f.releases.length === 2);
				expect(JSON.parse(readFileSync(receiptPath, "utf8")).attemptId).toBe(
					"fictional-attempt-2",
				);
				f.releases[1]!();
				await dispatcher.drain();
				const settled = f.events
					.filter((event) => event.verb === "settle")
					.at(-1);
				expect(settled).toBeDefined();
				expect(settled!.args[settled!.args.indexOf("--outcome") + 1]).toBe(
					"succeeded",
				);
			} finally {
				clock.mockRestore();
			}
		},
	);
	it.each([
		"codex",
		"claude-code",
		"antigravity",
		"opencode",
		"devin",
	] as const)(
		"retries timed-out %s setup without marking the agent broken",
		async (executor) => {
			const f = fixture({ executor });
			const slowBin = join(f.dir, "slow-agent");
			// Never answers. The dispatcher keeps a late setup alive for a
			// retry, so only the test runner's exit ends it: leave with it.
			writeFileSync(
				slowBin,
				`#!${process.execPath}\nconst parent = process.ppid;\nsetInterval(() => process.ppid !== parent && process.exit(0), 200);\n`,
			);
			chmodSync(slowBin, 0o700);
			f.items.splice(1);
			f.items[0]!.metadata = { executor };
			if (executor === "opencode")
				writeFileSync(
					join(f.dir, "lane-routing.json"),
					JSON.stringify(testRoutingPolicy),
				);
			const waits: number[] = [];
			delete f.deps.thread;
			f.deps.provision = (_source, destination) => {
				mkdirSync(destination, { recursive: true });
				return destination;
			};
			f.deps.prepareRetryWait = async (ms) => void waits.push(ms);
			f.deps.agentSetup = { executable: slowBin, timeoutMs: 40 };
			const dispatcher = f.restart();
			await dispatcher.tick();
			await dispatcher.drain();
			expect(waits).toEqual([10_000, 30_000]);
			expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).not.toContain(
				'"executor-backoff"',
			);
			const budgetsPath = join(f.dir, "budgets.state");
			if (existsSync(budgetsPath))
				expect(
					JSON.parse(readFileSync(budgetsPath, "utf8"))[executor]?.backoffUntil,
				).toBeUndefined();
		},
	);
	it("distinguishes failed setup from a retryable session timeout", async () => {
		const binDir = mkdtempSync(join(tmpdir(), "lane-missing-agent-"));
		try {
			// A missing executable is a broken installation and still backs off.
			const broken = fixture();
			broken.items.splice(1);
			delete broken.deps.thread;
			broken.deps.provision = (_source, destination) => {
				mkdirSync(destination, { recursive: true });
				return destination;
			};
			broken.deps.agentSetup = {
				executable: join(binDir, "missing-agent"),
				timeoutMs: 40,
			};
			const brokenDispatcher = broken.restart();
			await brokenDispatcher.tick();
			await brokenDispatcher.drain();
			expect(
				readFileSync(join(broken.dir, "dispatcher.log"), "utf8"),
			).toContain('"executor-backoff"');
			// Setup that answers on the second try runs the Work.
			const g = fixture();
			g.items.splice(1);
			let calls = 0;
			g.deps.prepareRetryWait = async () => {};
			const prepare = g.deps.thread!;
			g.deps.thread = async (...args) => {
				if (++calls === 1) throw new AgentUnavailable("timed out");
				return prepare(...args);
			};
			const second = g.restart();
			await second.tick();
			await until(() => g.releases.length === 1);
			g.releases[0]!();
			await second.drain();
			expect(calls).toBe(2);
			// Re-attach after a runner restart waits out a slow machine before ending the Attempt.
			const resumed = fixture();
			resumed.items.splice(1);
			const nativeId = "33333333-3333-4333-8333-000000000077";
			const resumedRepo = join(resumed.dir, "runs", `${item().id}-2`, "repo");
			mkdirSync(resumedRepo, { recursive: true });
			writeFileSync(
				join(resumed.dir, `${item().id}-2.json`),
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "running",
					admissionState: "admitted",
					attemptId: "fictional-attempt",
					session: `codex:${nativeId}`,
					executorKey: "local-acme",
					pid: 2_000_000_000,
					repo: resumedRepo,
					stepSeq: 3,
				}),
			);
			resumed.control.history.data = [
				{
					id: "fictional-attempt",
					externalSessionKey: `codex:${nativeId}`,
					outcome: null,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
					metadata: { dispatchVersion: 2 },
				},
			];
			const resumeWaits: number[] = [];
			resumed.deps.prepareRetryWait = async (ms) => void resumeWaits.push(ms);
			const resumePrepare = resumed.deps.thread!;
			let resumeCalls = 0;
			resumed.deps.thread = async (...args) => {
				if (++resumeCalls <= 2)
					throw new AgentUnavailable("Codex thread/resume timed out");
				const prepared = await resumePrepare(...args);
				return { ...prepared, thread: { ...prepared.thread, id: args[3]! } };
			};
			const resumedDispatcher = resumed.restart();
			await resumedDispatcher.tick();
			await until(() => resumed.releases.length === 1);
			expect(resumeWaits).toEqual([10_000, 30_000]);
			expect(resumed.control.threadSessions).toEqual([nativeId]);
			expect(
				resumed.events.some(
					(event) => event.verb === "settle" && event.args.includes("failed"),
				),
			).toBe(false);
			resumed.releases[0]!();
			await resumedDispatcher.drain();
			const settled = resumed.events.find((event) => event.verb === "settle");
			expect(settled?.args).toContain("succeeded");
			// Only after the bounded retry budget is exhausted does restart-resume fall back, still without backoff.
			const exhausted = fixture();
			exhausted.items.splice(1);
			const exhaustedRepo = join(
				exhausted.dir,
				"runs",
				`${item().id}-2`,
				"repo",
			);
			mkdirSync(exhaustedRepo, { recursive: true });
			writeFileSync(
				join(exhausted.dir, `${item().id}-2.json`),
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "running",
					admissionState: "admitted",
					attemptId: "fictional-attempt",
					session: `codex:${nativeId}`,
					executorKey: "local-acme",
					pid: 2_000_000_000,
					repo: exhaustedRepo,
					stepSeq: 3,
				}),
			);
			exhausted.control.history.data = [
				{
					id: "fictional-attempt",
					externalSessionKey: `codex:${nativeId}`,
					outcome: null,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
					metadata: { dispatchVersion: 2 },
				},
			];
			const exhaustedWaits: number[] = [];
			exhausted.deps.prepareRetryWait = async (ms) =>
				void exhaustedWaits.push(ms);
			exhausted.deps.thread = async () => {
				throw new AgentUnavailable("Codex thread/resume timed out");
			};
			const exhaustedDispatcher = exhausted.restart();
			await exhaustedDispatcher.tick();
			await until(() =>
				exhausted.events.some((event) => event.verb === "settle"),
			);
			await exhaustedDispatcher.drain();
			expect(exhaustedWaits).toEqual([10_000, 30_000]);
			const exhaustedLog = readFileSync(
				join(exhausted.dir, "dispatcher.log"),
				"utf8",
			);
			expect(exhaustedLog).toContain('"restart-resume-fallback"');
			expect(exhaustedLog).not.toContain('"executor-backoff"');
		} finally {
			rmSync(binDir, { recursive: true, force: true });
		}
	});
	it("backs off a raw OpenCode provider authentication error", async () => {
		const f = fixture({ executor: "opencode" });
		f.items.splice(1);
		f.items[0]!.metadata = { executor: "opencode" };
		const now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		try {
			f.control.exitCode = 1;
			f.control.telemetryOutcome = "failed";
			f.control.declareCompleted = false;
			// The OpenCode stream's raw error event: a revoked ADC refresh needs
			// a person, but carries no provider.auth or 401 marker.
			f.control.finalMessage =
				'{"type":"error","error":{"name":"APIError","data":{"message":"Failed to refresh the ADC token: invalid_grant (invalid_rapt). Reauthentication failed."}}}';
			const dispatcher = f.restart();
			const budgets = () =>
				JSON.parse(readFileSync(join(f.dir, "budgets.state"), "utf8"));
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await dispatcher.drain();
			expect(budgets().opencode.consecutiveLimits).toBe(1);
			expect(budgets().opencode.backoffUntil).toBe(now + 60_000);
			expect(
				f.events.find((event) => event.verb === "settle")?.input?.metadata,
			).toMatchObject({
				failureClass: "environment",
				failureCategory: "provider_auth",
			});
		} finally {
			clock.mockRestore();
		}
	});
	it("still counts a genuine OpenCode task failure against the Work", async () => {
		const f = fixture({ executor: "opencode" });
		f.items.splice(1);
		f.items[0]!.metadata = { executor: "opencode" };
		f.control.exitCode = 1;
		f.control.telemetryOutcome = "failed";
		f.control.declareCompleted = false;
		f.control.finalMessage =
			"The task itself failed: the script exited 3 while checking provider.no-route.";
		const dispatcher = f.dispatcher;
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		const settled = f.events.find((event) => event.verb === "settle");
		expect(settled?.input?.metadata).toMatchObject({ failureClass: "task" });
		expect(settled!.args[settled!.args.indexOf("--outcome") + 1]).toBe(
			"failed",
		);
	});
	it("resumes an OpenCode receipt left in phase settling with no outcome after step_start instead of invoking work settle without --outcome", async () => {
		const f = fixture({ executor: "opencode" });
		f.items.splice(1);
		f.items[0]!.metadata = { executor: "opencode" };
		const path = join(f.dir, `${item().id}-2.json`);
		const repo = join(f.dir, "runs", `${item().id}-2`, "repo");
		const attemptId = "188c1b93-2222-4222-8222-222222222222";
		f.control.attemptId = attemptId;
		const nativeId = "ses_abcdef012345AbCdEf01234568";
		const session = `opencode:${nativeId}`;
		mkdirSync(repo, { recursive: true });
		mkdirSync(join(dirname(repo), attemptId), { recursive: true });
		writeFileSync(
			join(dirname(repo), attemptId, "stdout-0.log"),
			`${JSON.stringify({
				type: "step_start",
				sessionID: nativeId,
				part: { messageID: "msg-1" },
			})}\n`,
		);
		// Exact broken receipt shape stored when restart-resume paused mid-upgrade.
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "settling",
				admissionState: "admitted",
				attemptId,
				session,
				executorKey: "local-acme",
				repo,
			}),
		);
		f.control.history.data = [
			{
				id: attemptId,
				externalSessionKey: session,
				outcome: null,
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
				metadata: { dispatchVersion: 2 },
			},
		];
		const thread = f.deps.thread!;
		f.deps.thread = async (...args) => {
			const prepared = await thread(...args);
			const resume = args[3];
			return resume
				? { ...prepared, thread: { ...prepared.thread, id: resume } }
				: prepared;
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		expect(f.control.threadSessions).toEqual([nativeId]);
		expect(
			f.events.some(
				(event) => event.verb === "start" && event.args[4] === "work",
			),
		).toBe(false);
		f.releases[0]!();
		await dispatcher.drain();
		const settled = f.events.find((event) => event.verb === "settle");
		expect(settled).toBeDefined();
		expect(settled!.args[settled!.args.indexOf("--outcome") + 1]).toBe(
			"succeeded",
		);
	});
	it.each([
		"ordinary",
		"provider sign-in",
		"Check verdict",
		"generic Check result",
		"wrong Check version",
	])(
		"reconciles an interrupted OpenCode Attempt from terminal provider evidence (%s)",
		async (kind) => {
			const f = fixture({ executor: "opencode" });
			f.items.splice(1);
			const work = f.items[0]!;
			const providerRefusal = kind === "provider sign-in";
			const coversVersion = "attempt verified";
			work.metadata =
				kind === "ordinary" || providerRefusal
					? { executor: "opencode" }
					: {
							executor: "opencode",
							reviewStep: "check",
							reviewVersion: coversVersion,
						};
			const path = join(f.dir, `${item().id}-2.json`);
			const repo = join(f.dir, "runs", `${item().id}-2`, "repo");
			const attemptId = "188c1b93-3333-4333-8333-333333333333";
			const nativeId = "ses_abcdef012345AbCdEf01234569";
			const session = `opencode:${nativeId}`;
			mkdirSync(repo, { recursive: true });
			mkdirSync(join(dirname(repo), attemptId), { recursive: true });
			const result =
				kind === "Check verdict" || kind === "wrong Check version"
					? {
							...completedResult(),
							outcome: "review_verdict",
							verdict: "pass",
							evidence: "Verified live",
							coversVersion:
								kind === "wrong Check version"
									? "attempt earlier"
									: coversVersion,
						}
					: completedResult();
			const finalLine = `Done.\nTEDIX_LANE_RESULT ${JSON.stringify({
				...result,
				contractVersion: undefined,
			})}`;
			writeFileSync(
				join(dirname(repo), attemptId, "stdout-0.log"),
				[
					JSON.stringify({
						type: "step_start",
						sessionID: nativeId,
						part: { messageID: "msg-1" },
					}),
					...(providerRefusal
						? [
								{
									type: "error",
									sessionID: nativeId,
									error: { message: "provider.auth" },
								},
							]
						: [
								{
									type: "text",
									sessionID: nativeId,
									part: { messageID: "msg-1", text: finalLine },
								},
								{
									type: "step_finish",
									sessionID: nativeId,
									part: { id: "step-1", reason: "stop" },
								},
							]
					).map((event) => JSON.stringify(event)),
				].join("\n") + "\n",
			);
			writeFileSync(
				path,
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "running",
					admissionState: "admitted",
					attemptId,
					session,
					executorKey: "local-acme",
					pid: 2_000_000_000,
					repo,
				}),
			);
			f.control.history.data = [
				{
					id: attemptId,
					externalSessionKey: session,
					outcome: null,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
					metadata: { dispatchVersion: 2 },
				},
			];
			const dispatcher = f.restart();
			await dispatcher.tick();
			await dispatcher.drain();
			expect(f.releases).toHaveLength(0);
			const settled = f.events.find((event) => event.verb === "settle");
			expect(settled).toBeDefined();
			const refused =
				kind === "generic Check result" || kind === "wrong Check version";
			expect(settled!.args[settled!.args.indexOf("--outcome") + 1]).toBe(
				refused || providerRefusal ? "failed" : "succeeded",
			);
			if (providerRefusal) {
				expect(settled!.input?.metadata).toMatchObject({
					failureClass: "environment",
					failureCategory: "provider_auth",
				});
			} else if (refused) {
				expect(settled!.input?.metadata).not.toHaveProperty("laneResult");
				expect(settled!.args[settled!.args.indexOf("--note") + 1]).toContain(
					'coversVersion="attempt verified"',
				);
				expect(f.events.some(requestsCompletion)).toBe(false);
			} else {
				expect(settled!.input?.metadata).toMatchObject({ laneResult: result });
			}
			expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
				'"terminal-evidence-reconciled"',
			);
		},
	);
	it("defers an expired orphan with diagnostics and re-admits it on the next eligible pass", async () => {
		const f = fixture();
		f.items.splice(1);
		const path = join(f.dir, `${item().id}-2.json`);
		const repo = join(f.dir, "runs", `${item().id}-2`, "repo");
		const attemptId = "44444444-4444-4444-8444-444444444444";
		const nativeId = "55555555-5555-4555-8555-555555555555";
		const session = `codex:${nativeId}`;
		mkdirSync(join(dirname(repo), attemptId), { recursive: true });
		mkdirSync(repo, { recursive: true });
		writeFileSync(
			join(dirname(repo), attemptId, "stderr-0.log"),
			"startup detail\nprovider rejected credentials\n",
		);
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1000)", nativeId],
			{ cwd: repo, detached: true, stdio: "ignore" },
		);
		const exited = once(child, "exit");
		// Keep this orphan fixture usable where the sandbox hides process argv.
		setLaneProcessReaders((pid) => {
			const facts = kernelProcessFacts(pid);
			if (!facts || pid !== child.pid) return facts;
			return {
				pgid: facts.pgid,
				start: facts.start,
				argv: facts.argv.length
					? facts.argv
					: [process.execPath, "-e", "setInterval(() => {}, 1000)", nativeId],
			};
		});
		try {
			await once(child, "spawn");
			// Bun emits "spawn" before exec finishes; on Linux /proc/<pid>/cmdline
			// can still be empty, which leaves no identity to reap the orphan by.
			let processIdentity: string | undefined;
			await until(
				() =>
					(processIdentity = laneProcessIdentity(child.pid!, session, repo)) !==
					undefined,
			);
			writeFileSync(
				path,
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "running",
					admissionState: "admitted",
					attemptId,
					session,
					executorKey: "local-acme",
					pid: child.pid,
					processIdentity,
					repo,
					retryDeadlineAt: Date.now() + 30 * 60_000,
				}),
			);
			f.control.history.data = [
				{
					id: attemptId,
					externalSessionKey: session,
					outcome: "expired",
					metadata: { dispatchVersion: 2 },
				},
			];
			await f.dispatcher.tick();
			await until(() => child.exitCode !== null || child.signalCode !== null);
			const recovered = JSON.parse(readFileSync(path, "utf8"));
			expect(recovered).toMatchObject({
				phase: "deferred",
				outcome: "expired",
			});
			expect(recovered.recheckAt).toBeUndefined();
			expect(recovered.note).toContain("exit code 143");
			expect(recovered.note).toContain("provider rejected credentials");

			recovered.recheckAt = 0;
			writeFileSync(path, JSON.stringify(recovered));
			f.control.history.data = [];
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			expect(
				f.events.filter((event) => event.verb === "start" && event.input),
			).toHaveLength(1);
			f.releases[0]!();
			await f.dispatcher.drain();
		} finally {
			setLaneProcessReaders();
			if (child.exitCode === null && child.signalCode === null)
				child.kill("SIGKILL");
			await exited;
			expect(() => process.kill(child.pid!, 0)).toThrow();
		}
	});

	it.each(["get", "agent-start"])(
		"retains interrupted checkout correlation after %s fails",
		async (failure) => {
			const { restart, deps, items, control, events, releases, dir } =
				fixture();
			items.splice(1);
			let now = Date.now();
			const clock = spyOn(Date, "now").mockImplementation(() => now);
			const path = join(dir, `${item().id}-2.json`);
			const repo = join(dir, "runs", `${item().id}-2`, "repo");
			mkdirSync(repo, { recursive: true });
			const checkpoint = join(repo, "checkpoint.txt");
			writeFileSync(checkpoint, "unfinished work");
			const previous = {
				itemId: item().id,
				version: 2,
				phase: "deferred",
				transportInterrupted: true,
				outcome: "failed",
				admissionState: "admitted",
				attemptId: "old-attempt",
				repo,
				baseCommit: "b".repeat(40),
				session: "codex:33333333-3333-4333-8333-000000000099",
				executorKey: "local-acme",
				pid: 2_000_000_000,
				processIdentity: "v2:old-process",
			};
			writeFileSync(path, JSON.stringify(previous));
			control.history.data = [
				{
					id: previous.attemptId,
					externalSessionKey: previous.session,
					outcome: "failed",
					metadata: { dispatchVersion: 2 },
				},
			];
			control.cleanupRemoves = true;
			const cli = deps.cli!;
			deps.cli = async (args, env) => {
				if (
					(failure === "get" && args[5] === "get") ||
					(failure === "agent-start" &&
						args[4] === "agent" &&
						args[5] === "start")
				)
					throw new Error("Tedix CLI read deadline elapsed");
				return cli(args, env);
			};
			const provision = spyOn(deps, "provision");
			const thread = spyOn(deps, "thread");
			try {
				const interrupted = restart();
				await withoutReadBackoff(async () => {
					await interrupted.tick();
					await interrupted.drain();
				});
				const saved = JSON.parse(readFileSync(path, "utf8"));
				expect(saved).toMatchObject({
					phase: "deferred",
					outcome: "failed",
					repo,
					session: previous.session,
					attemptId: previous.attemptId,
					processIdentity: previous.processIdentity,
				});
				expect(saved.pid).toBeUndefined();
				expect(control.cleanups).toBe(0);
				await interrupted.tick();
				await interrupted.drain();
				expect(readFileSync(checkpoint, "utf8")).toBe("unfinished work");
				expect(control.cleanups).toBe(0);
				expect(
					events.some((entry) =>
						["start", "heartbeat", "settle"].includes(entry.verb),
					),
				).toBe(false);
				deps.cli = cli;
				now =
					Math.max(
						saved.recheckAt ?? 0,
						saved.preparationFailure?.retryAt ?? 0,
						now,
					) + 1;
				const resumed = restart();
				await resumed.tick();
				await until(() => releases.length === 1);
				expect(provision).not.toHaveBeenCalled();
				expect(thread.mock.calls.at(-1)![0]).toBe(repo);
				expect(thread.mock.calls.at(-1)![3]).toBe(
					previous.session.slice("codex:".length),
				);
				releases[0]!();
				await resumed.drain();
				expect(JSON.parse(readFileSync(path, "utf8")).attemptId).toBe(
					"fictional-attempt",
				);
			} finally {
				clock.mockRestore();
			}
		},
	);

	it.each(["sent-unknown", "sent-rejected", "outside-runs", "not-interrupted"])(
		"does not restore old admission correlation for %s",
		async (state) => {
			const { restart, deps, items, control, events, dir } = fixture({
				refuse: state === "sent-rejected",
			});
			items.splice(1);
			const sent = state.startsWith("sent-");
			const path = join(dir, `${item().id}-2.json`);
			const repo =
				state === "outside-runs"
					? join(dir, "elsewhere")
					: join(dir, "runs", `${item().id}-2`, "repo");
			mkdirSync(repo, { recursive: true });
			const previous = {
				itemId: item().id,
				version: 2,
				phase: "deferred",
				outcome: state === "not-interrupted" ? "failed" : "failed",
				admissionState: "admitted",
				attemptId: "old-attempt",
				repo,
				session: "codex:33333333-3333-4333-8333-000000000099",
				executorKey: "local-acme",
				processIdentity: "v2:old-process",
			};
			writeFileSync(path, JSON.stringify(previous));
			control.history.data = [
				{
					id: previous.attemptId,
					externalSessionKey: previous.session,
					outcome: "failed",
					metadata: { dispatchVersion: 2 },
				},
			];
			if (state === "sent-unknown")
				control.startError = new Error("Tedix CLI read deadline elapsed");
			if (!sent) {
				const cli = deps.cli!;
				deps.cli = async (args, env) => {
					if (args[5] === "get")
						throw new Error("Tedix CLI read deadline elapsed");
					return cli(args, env);
				};
			}
			const dispatcher = restart();
			await withoutReadBackoff(async () => {
				await dispatcher.tick();
				await dispatcher.drain();
			});
			const saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved.attemptId).toBeUndefined();
			expect(saved.processIdentity).toBeUndefined();
			expect(saved.pid).toBeUndefined();
			expect(saved.outcome).toBe("failed");
			expect(
				events.some((entry) => ["heartbeat", "settle"].includes(entry.verb)),
			).toBe(false);
			if (sent) {
				expect(saved.session).not.toBe(previous.session);
				expect(saved.admissionState).toBe(
					state === "sent-unknown" ? "not_sent" : "rejected",
				);
			} else {
				expect(saved.session).toBeUndefined();
				// The checkout an earlier run left in runs/ stays named, so its
				// work reaches the next run; the old Attempt is only remembered.
				expect(saved.repo).toBe(state === "outside-runs" ? undefined : repo);
				expect(saved.retainedAttemptId).toBe(
					state === "outside-runs" ? undefined : "old-attempt",
				);
			}
		},
	);

	it.each([
		[null, "missing"],
		["not-json", "invalid"],
		[
			JSON.stringify({ ...completedResult(), outcome: "incomplete" }),
			"invalid",
		],
	] as const)(
		"retains landed evidence as unverified for Codex result file %j",
		async (content, reason) => {
			const f = fixture();
			f.items.splice(1);
			f.control.commits = ["b".repeat(40)];
			f.control.codexResultFile = content;
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			if (content !== null) {
				await until(() => f.releases.length === 2);
				f.releases[1]!();
			}
			await f.dispatcher.drain();
			const saved = JSON.parse(
				readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"),
			);
			expect(saved.outcome).toBe("landed_unverified");
			expect(saved.note).toContain(`Codex lane result file is ${reason}`);
			expect(f.events.find((event) => event.verb === "settle")!.args).toContain(
				"landed_unverified",
			);
			expect(f.events.some(requestsCompletion)).toBe(false);
		},
	);
	it.each(["corrected", "still malformed"])(
		"asks the same session for one corrected result: %s",
		async (reply) => {
			const f = fixture({ executor: "claude-code" });
			f.items.splice(1);
			const sessions: string[] = [];
			f.control.duringTurn = async ({ sessionKey }) => {
				sessions.push(sessionKey);
			};
			const line = (commitSha: string) =>
				`TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), commitSha })}`;
			f.control.finalMessage = line("abc");
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await until(() => f.releases.length === 2);
			expect(f.briefs[1]).toContain('Field "commitSha"');
			if (reply === "corrected") f.control.finalMessage = line("a".repeat(40));
			f.releases[1]!();
			await f.dispatcher.drain();
			expect(sessions).toEqual([sessions[0]!, sessions[0]!]);
			const settlements = f.events.filter((event) => event.verb === "settle");
			expect(settlements).toHaveLength(1);
			expect(settlements[0]!.args).toContain(
				reply === "corrected" ? "succeeded" : "failed",
			);
			if (reply !== "corrected")
				expect(settlements[0]!.input?.metadata).toMatchObject({
					failureClass: "environment",
					failureStep: "result_validation",
				});
		},
	);
	it("reads Codex's result file instead of a conflicting telemetry declaration", async () => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		const commitSha = "c".repeat(40);
		const result = { ...completedResult(), commitSha };
		f.deps.landedCommits = async (_repo, _base, message) => {
			expect(message).toContain(commitSha);
			return [commitSha];
		};
		f.control.codexResultFile = JSON.stringify({
			...Object.fromEntries(
				CodexLaneResultJsonSchema.required.map((key) => [key, null]),
			),
			...result,
			extra: true,
		});
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), outcome: "incomplete", remaining: "Telemetry must not decide the result" })}`;
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		expect(
			f.events.find((event) => event.verb === "settle")!.input?.metadata,
		).toMatchObject({ laneResult: result });
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--note") + 1]).toBe(
			`Result:\n${result.outcomeText}`,
		);
		expect(f.events.some(requestsCompletion)).toBe(true);
	});
	it("settles a Check with multiple evidence entries on its first run", async () => {
		const f = fixture();
		f.items.splice(1);
		const check = f.items[0]!;
		const coversVersion = "attempt verified";
		check.metadata = {
			...check.metadata,
			reviewStep: "check",
			reviewVersion: coversVersion,
		};
		check.description =
			"Check the live API against the original Work evidence.";
		const result = {
			...completedResult(check),
			outcome: "review_verdict",
			verdict: "pass",
			coversVersion,
			evidence: ["Verified the release", "Read the live Work comment"],
		};
		f.control.codexResultFile = JSON.stringify(result);
		f.control.finalMessage = `TEDIX_LANE_RESULT ${f.control.codexResultFile}`;
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		expect(f.briefs[0]).toContain(check.description);
		expect(f.briefs[0]).toContain('coversVersion="attempt verified"');
		expect(f.briefs[0]).toContain("--output-schema");
		expect(f.briefs[0]).not.toContain("exactly one TEDIX_LANE_RESULT");
		expect(f.briefs[0]).not.toContain("To land a change");
		f.releases[0]!();
		await dispatcher.drain();
		const settlements = f.events.filter((event) => event.verb === "settle");
		expect(settlements).toHaveLength(1);
		const settle = settlements[0]!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("succeeded");
		const evidence = result.evidence.join("\n");
		expect(settle.input?.metadata).toMatchObject({
			laneResult: { ...result, evidence },
		});
		expect(settle.args[settle.args.indexOf("--note") + 1]).toBe(
			`Result:\nCheck passed. ${evidence}`,
		);
		// Still listed while the review closes: the verdict needs no completion,
		// so the runner must not count the Check as finishing.
		await dispatcher.tick();
		await dispatcher.drain();
		await dispatcher.tick();
		await dispatcher.drain();
		const receipt = JSON.parse(
			readFileSync(join(f.dir, `${check.id}-${check.version}.json`), "utf8"),
		);
		expect(receipt.completionPending).not.toBe(true);
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
	it("reports the check verdict and missing access in the settlement note", async () => {
		const f = fixture();
		f.items.splice(1);
		const result = {
			...completedResult(),
			outcome: "review_verdict",
			verdict: "cannot_judge",
			missing: "Authenticated production chat access is required.",
			missingCapability: "live_ui",
		};
		f.control.codexResultFile = JSON.stringify(result);
		f.control.finalMessage = f.control.codexResultFile;
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.input?.metadata).toMatchObject({ laneResult: result });
		expect(settle.args[settle.args.indexOf("--note") + 1]).toBe(
			"Result:\nCheck could not judge. Authenticated production chat access is required.",
		);
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
	it("keeps a Check retryable when settlement rejects the result version", async () => {
		const f = fixture();
		f.items.splice(1);
		const check = f.items[0]!;
		check.metadata = {
			...check.metadata,
			reviewStep: "check",
			reviewVersion: "attempt earlier",
		};
		const reason = "The verdict covers a different delivery version.";
		f.control.codexResultFile = JSON.stringify({
			...completedResult(check),
			outcome: "review_verdict",
			verdict: "pass",
			coversVersion: "attempt earlier",
		});
		const cli = f.deps.cli!;
		f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			const result = await cli<T>(args, env);
			return args[5] === "settle"
				? ({
						workItem: check,
						attempt: { outcome: "failed", summary: reason },
					} as T)
				: result;
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		const receipt = JSON.parse(
			readFileSync(join(f.dir, `${check.id}-${check.version}.json`), "utf8"),
		);
		expect(receipt).toMatchObject({
			phase: "deferred",
			outcome: "failed",
			note: reason,
		});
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
	it.each([
		"Pushed the fix; checks green.",
		`Result\nTEDIX_LANE_RESULT {"outcome":"completed","extra":true}`,
	])(
		"recovers an undeclared result from the Attempt's landed commit: %s",
		async (message) => {
			const f = fixture({ executor: "claude-code" });
			f.items.splice(1);
			f.items[0]!.workKind = "coding";
			const commitSha = "b".repeat(40);
			f.control.commits = [commitSha];
			f.control.declareCompleted = false;
			f.control.finalMessage = message;
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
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
			f.releases[0]!();
			await f.dispatcher.drain();
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				"succeeded",
			);
			expect(settle.input).toMatchObject({
				settlement: { mode: "commit", commitShas: [commitSha] },
			});
			expect(settle.input?.metadata).toMatchObject({
				laneResult: {
					outcome: "completed",
					workItemId: item().id,
					workVersion: item().version,
					contractVersion: item().acceptanceContract!.version,
					outcomeText: item().acceptanceContract!.doneLooksLike,
				},
			});
			expect(f.events.some(requestsCompletion)).toBe(true);
		},
	);
	it("settles an undeclared Attempt with a landed commit as landed_unverified when its note says work is unfinished", async () => {
		const f = fixture({ executor: "claude-code" });
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		const commitSha = "b".repeat(40);
		f.control.commits = [commitSha];
		f.control.declareCompleted = false;
		f.control.finalMessage = `Catch-up remains on main as ${commitSha}. Progress this attempt: scaffold started (uncommitted in retained worktree). Remaining: finish the rest of the scope; work is still unfinished.`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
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
		f.releases[0]!();
		await f.dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
			"landed_unverified",
		);
		expect(settle.input).toMatchObject({
			settlement: { mode: "commit", commitShas: [commitSha] },
		});
		expect(settle.input?.metadata).toMatchObject({
			laneResult: {
				outcome: "landed_unverified",
				workItemId: item().id,
				workVersion: item().version,
				contractVersion: item().acceptanceContract!.version,
				outcomeText: item().acceptanceContract!.doneLooksLike,
			},
		});
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
	it.each([false, true])(
		"does not complete a push-refused run from an unlanded commit (declared=%s)",
		async (declared) => {
			const { repo, git } = gitFixture(true);
			const base = git(["rev-parse", "HEAD"]);
			git([
				"-c",
				"commit.gpgsign=false",
				"commit",
				"--allow-empty",
				"-m",
				"Unpushed fix",
			]);
			const sha = git(["rev-parse", "HEAD"]);
			const f = fixture();
			f.items.splice(1);
			f.items[0]!.workKind = "coding";
			f.control.commits = [sha];
			f.control.unpushedCommits = [sha];
			f.control.declareCompleted = declared;
			f.control.finalMessage =
				"Push refused: this change conflicts with origin/main";
			f.deps.baseCommit = () => base;
			f.deps.mainCommits = (_repo, commits) => mainLaneCommits(repo, commits);
			f.deps.workCommits = (_repo, workId, base) =>
				mainWorkCommits(repo, workId, base);
			const dispatcher = f.restart();
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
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
			f.releases[0]!();
			await dispatcher.drain();
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("failed");
			expect(settle.args).not.toContain("--commit");
			expect(settle.args[settle.args.indexOf("--note") + 1]).not.toContain(
				"1 landed commit",
			);
			expect(f.events.some(requestsCompletion)).toBe(false);
			const receipt = JSON.parse(
				readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"),
			);
			expect(receipt.commits).toEqual([]);
			expect(receipt.unpushedCommits).toEqual([sha]);
		},
	);
	it("logs, and does not stop, an expired orphan whose identity was never recorded", async () => {
		const f = fixture();
		f.items.splice(1);
		const path = join(f.dir, `${item().id}-2.json`);
		const attemptId = "44444444-4444-4444-8444-444444444444";
		const session = "codex:55555555-5555-4555-8555-555555555555";
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1000)"],
			{
				detached: true,
				stdio: "ignore",
			},
		);
		const exited = once(child, "exit");
		try {
			await once(child, "spawn");
			writeFileSync(
				path,
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "running",
					admissionState: "admitted",
					attemptId,
					session,
					executorKey: "local-acme",
					pid: child.pid,
				}),
			);
			f.control.history.data = [
				{
					id: attemptId,
					externalSessionKey: session,
					outcome: "expired",
					metadata: { dispatchVersion: 2 },
				},
			];
			await f.dispatcher.tick();
			await f.dispatcher.drain();
			expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
				`No process identity was recorded for process ${child.pid} at launch; not stopped`,
			);
			expect(child.exitCode).toBeNull();
			expect(child.signalCode).toBeNull();
		} finally {
			child.kill("SIGKILL");
			await exited;
			expect(() => process.kill(child.pid!, 0)).toThrow();
		}
	});
	it.each([
		["", "missing a TEDIX_LANE_RESULT declaration"],
		["\nTEDIX_LANE_RESULT {", "Invalid JSON in TEDIX_LANE_RESULT line"],
	])(
		"recovers a declaration from the session's result comment (%j)",
		async (declaration, diagnosis) => {
			const f = fixture({ executor: "claude-code" });
			f.items.splice(1);
			f.control.declareCompleted = false;
			f.control.finalMessage = `Result recorded in OS.${declaration}`;
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			const saved = JSON.parse(
				readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"),
			);
			f.control.comments.push({
				id: "delivered-note",
				workItemId: item().id,
				orgId: "99999999-9999-4999-8999-999999999999",
				authorType: "external_agent",
				authorId: saved.executorKey,
				body: "Result recorded in OS.",
				metadata: { agentSession: saved.session },
				createdAt: new Date().toISOString(),
			});
			f.control.history.data = [
				{
					id: saved.attemptId,
					externalSessionKey: saved.session,
					outcome: null,
					expiresAt: new Date(Date.now() + 300000).toISOString(),
					metadata: { dispatchVersion: 2 },
				},
			];
			f.releases[0]!();
			if (declaration) {
				await until(() => f.releases.length === 2);
				f.releases[1]!();
			}
			await f.dispatcher.drain();
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				"succeeded",
			);
			expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
				diagnosis,
			);
			expect(settle.input?.metadata).toMatchObject({
				laneResult: { outcome: "completed", workItemId: item().id },
			});
			expect(f.events.some(requestsCompletion)).toBe(true);
		},
	);
	// On 15 Nov 2026 three runs of one task ended "TypeError: undefined is not
	// an object (evaluating 't.workItemId')": each cited the earlier commit
	// that had fixed it and declared no result, and the custody check read the
	// missing declaration.
	it("settles a run that cites an earlier commit without declaring a result", async () => {
		const { repo, git } = gitFixture(true);
		const originalSession = "codex:original-session";
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			`Fix\n\nWork-Item: ${item().id}\nAgent-Session: ${originalSession}`,
		]);
		const sha = git(["rev-parse", "HEAD"]);
		git(["push", "origin", "main"]);
		const f = fixture({ executor: "claude-code" });
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		f.control.declareCompleted = false;
		f.control.finalMessage = `The fix is already on origin/main as ${sha}.`;
		f.deps.baseCommit = () => sha;
		f.deps.landedCommits = (_repo, base, message, deps, recovery) =>
			landedLaneCommits(repo, base, message, deps, recovery);
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		const saved = JSON.parse(
			readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"),
		);
		f.control.history.data = [
			{
				id: saved.attemptId,
				workItemId: item().id,
				externalSessionKey: saved.session,
				outcome: null,
				expiresAt: new Date(Date.now() + 300000).toISOString(),
				metadata: { dispatchVersion: 2 },
			},
			{
				id: "original-attempt",
				workItemId: item().id,
				externalSessionKey: originalSession,
				outcome: "succeeded",
				admissionId: "original-admission",
				startedAt: new Date(Date.now() - 60000).toISOString(),
				expiresAt: new Date(Date.now() + 60000).toISOString(),
				finishedAt: new Date(Date.now() + 60000).toISOString(),
				metadata: { dispatchVersion: 2 },
			},
		];
		f.releases[0]!();
		await dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--note") + 1]).not.toContain(
			"TypeError",
		);
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("succeeded");
		expect(settle.input).toMatchObject({
			settlement: { mode: "commit", commitShas: [sha] },
		});
		expect(settle.input?.metadata).toMatchObject({
			laneResult: { outcome: "completed", workItemId: item().id },
			recoveredCommits: [{ commitSha: sha, attemptId: "original-attempt" }],
		});
	});
	// On 15 Nov 2026 runs on two tasks waited three times each on whole
	// local test suites and never pushed; nothing on the task said why.
	it("tells the agent how to land and records why commits stayed off main", async () => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		const sha = "c".repeat(40);
		f.control.unpushedCommits = [sha];
		const reason = "The push was refused: main fails the apps/os type-check";
		f.control.finalMessage = `Committed, not pushed.\nTEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), outcome: "incomplete", remaining: reason })}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		expect(f.briefs[0]).toContain(
			"run the type-check and the focused tests of what you changed, then push your commits to origin main. Do not run a whole workspace's or the whole repository's test suite locally unless this task asks for it. If the push is refused, do not wait and do not keep retrying: copy its one-sentence reason into a comment on this Work and end the run.",
		);
		f.releases[0]!();
		await f.dispatcher.drain();
		const receipt = JSON.parse(
			readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"),
		);
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("rejected");
		expect(settle.args[settle.args.indexOf("--note") + 1]).toStartWith(
			`Result:\nUnlanded: 1 commit is not on origin/main (${sha}), kept in ${receipt.repo}. Reason: ${reason}.\n`,
		);
		expect(receipt.unpushedReason).toBe(`${reason}.`);
	});
	it("names the repository's own push command in the brief", () => {
		const repo = mkdtempSync(join(tmpdir(), "lane-landing-"));
		dirs.push(repo);
		expect(laneLandingBrief(repo)).toContain(
			"then push your commits to origin main.",
		);
		writeFileSync(
			join(repo, "package.json"),
			JSON.stringify({ scripts: { push: "bun scripts/dev/push-queue.ts" } }),
		);
		writeFileSync(join(repo, "bun.lock"), "");
		expect(laneLandingBrief(repo)).toContain(
			"then run `bun run push`, which runs the pre-push checks and puts your commits on main. Do not run a whole workspace's",
		);
	});
	// On 15 Nov 2026 a run's proof reads waited five minutes behind the
	// runner's other calls. Nothing renewed the lease meanwhile, so the server
	// recorded the run as stopped and took its task off the ready list.
	it("keeps renewing the lease while settlement collects proof", async () => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		f.control.commits = ["a".repeat(40)];
		let proofStarted = false;
		let releaseProof!: () => void;
		f.deps.landedCommits = async () => {
			proofStarted = true;
			await new Promise<void>((resolve) => {
				releaseProof = resolve;
			});
			return f.control.commits;
		};
		const heartbeats = () =>
			f.events.filter((event) => event.verb === "heartbeat").length;
		const dispatcher = f.restart();
		try {
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await until(() => proofStarted);
			// The run's own renewal ended with its child; one covers the proof.
			const before = heartbeats();
			for (let n = 0; n < 50 && heartbeats() === before; n++)
				await f.renewOnce();
			await until(() => heartbeats() > before);
			expect(f.events.some((event) => event.verb === "settle")).toBe(false);
			releaseProof();
			await dispatcher.drain();
			const verbs = f.events.map((event) => event.verb);
			expect(verbs.lastIndexOf("heartbeat")).toBeLessThan(
				verbs.indexOf("settle"),
			);
		} finally {
			releaseProof?.();
		}
	});
	it("fails an undeclared result that left no Attempt evidence", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.declareCompleted = false;
		f.control.finalMessage = "Result recorded in OS.";
		f.control.comments.push({
			id: "foreign-note",
			workItemId: item().id,
			orgId: "99999999-9999-4999-8999-999999999999",
			authorType: "external_agent",
			authorId: "another-executor",
			body: "Result recorded in OS.",
			metadata: { agentSession: "codex:another-session" },
			createdAt: new Date().toISOString(),
		});
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("failed");
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
	it("settles an explicitly incomplete coding result as landed_unverified when its commit landed", async () => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		f.control.commits = ["a".repeat(40)];
		f.control.finalMessage = `Partial result\nTEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), outcome: "incomplete", remaining: "Live acceptance remains unverified" })}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
			"landed_unverified",
		);
		expect(settle.input).toMatchObject({
			settlement: { mode: "commit", commitShas: ["a".repeat(40)] },
		});
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
	it.each([
		{
			label: "crashed",
			outcome: "failed",
			receipt: {
				failure: {
					category: "runner_error",
					step: "process_recovery",
					source: "runner",
				},
				note: "Recorded agent process is dead; local work retained",
			},
			settled: "failed",
		},
		{
			label: "cancelled",
			outcome: "cancelled",
			receipt: { held: true, note: "Stopped by a person" },
			settled: "cancelled",
		},
		{
			label: "deferred",
			outcome: "cancelled",
			receipt: {
				laneResult: {
					...completedResult(),
					outcome: "deferred",
					reason: "Waiting for production access",
				},
				note: "Deferred: Waiting for production access. Work remains open.",
			},
			settled: "cancelled",
		},
	] as const)(
		"preserves a $label Attempt when only an earlier Attempt landed on main, then proves a later commit",
		async ({ outcome, receipt, settled }) => {
			const { repo, git } = gitFixture(true);
			const commit = (message: string) => {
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
			const prior = commit(
				`Earlier fix\n\nWork-Item: ${item().id}\nAgent-Session: codex:older`,
			);
			git(["push", "origin", "main"]);
			const f = fixture();
			f.deps.workCommits = (_repo, workId, base) =>
				mainWorkCommits(repo, workId, base);
			const dispatcher = f.restart();
			const attempt = (attemptId: string, note: string) => ({
				itemId: item().id,
				version: 2,
				phase: "settling" as const,
				outcome,
				session: "codex:current",
				executorKey: "executor",
				attemptId,
				repo,
				baseCommit: prior,
				...receipt,
				note,
			});
			await dispatcher["settle"](attempt("attempt-1", receipt.note));
			const first = f.events.find((event) => event.verb === "settle")!;
			expect(first.args[first.args.indexOf("--outcome") + 1]).toBe(settled);
			expect(first.input?.settlement).toBeUndefined();
			expect(first.args[first.args.indexOf("--note") + 1]).not.toContain(
				"Work commits are on origin/main",
			);
			expect(JSON.stringify(first.input)).not.toContain(prior);
			if (outcome === "failed")
				expect(first.input?.metadata).toMatchObject({
					failureCategory: "runner_error",
					failureStep: "process_recovery",
					failureSource: "runner",
				});
			if ("laneResult" in receipt)
				expect(first.input?.metadata).toMatchObject({
					laneResult: { outcome: "deferred" },
				});

			const current = commit(
				`Current fix\n\nWork-Item: ${item().id}\nAgent-Session: codex:current`,
			);
			git(["push", "origin", "main"]);
			await dispatcher["settle"](
				attempt("attempt-2", "Retry ended after the commit landed"),
			);
			const second = f.events.filter((event) => event.verb === "settle")[1]!;
			expect(second.args[second.args.indexOf("--outcome") + 1]).toBe(
				"landed_unverified",
			);
			expect(second.input?.settlement).toEqual({
				mode: "commit",
				commitShas: [current],
			});
			expect(second.args[second.args.indexOf("--note") + 1]).toContain(current);
			expect(JSON.stringify(second.input)).not.toContain(prior);
			expect(f.events.some(requestsCompletion)).toBe(false);
		},
	);
	it("retains failed settlement when the main-trailer check is unavailable", async () => {
		const f = fixture();
		f.deps.workCommits = async () => {
			throw new LaneCommitFetchError("offline");
		};
		const dispatcher = f.restart();
		await dispatcher["settle"]({
			itemId: item().id,
			version: 2,
			phase: "settling",
			outcome: "failed",
			session: "codex:original",
			executorKey: "executor",
			attemptId: "attempt",
			repo: join(f.dir, "repo"),
			baseCommit: "a".repeat(40),
			note: "Child failed",
		});
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
	});
	it.each([
		[
			new CliReadError("D1_ERROR: database unavailable"),
			"database_unavailable",
			"tedix",
		],
		[
			new CliReadError("External-agent session exchange failed"),
			"credential_exchange",
			"tedix",
		],
		[
			new CliReadError("Service unavailable", "SERVICE_UNAVAILABLE", 503),
			"tedix_service_error",
			"tedix",
		],
		[new Error("Process timed out"), "timeout", "runner"],
		[
			new Error("compaction.failed: prompt of 11946 tokens exceeds n_ctx 8192"),
			"model_context_too_small",
			"runner",
		],
	])(
		"persists the cause reported by the child wrapper: %s",
		async (error, category, source) => {
			const f = fixture();
			f.items.splice(1);
			f.deps.launch = async (_args, deps) => {
				deps!.onFailure!(error, "work_delivery");
				return 1;
			};
			const dispatcher = f.restart();
			await dispatcher.tick();
			await dispatcher.drain();
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.input?.metadata).toMatchObject({
				failureCategory: category,
				failureStep: "work_delivery",
				failureSource: source,
			});
		},
	);
	it("bounds settlement notes after adding unlanded commit diagnostics", async () => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		f.control.unpushedCommits = ["c".repeat(40)];
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), outcome: "incomplete", remaining: "Push refused. ".repeat(120) })}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle")!;
		const note = settle.args[settle.args.indexOf("--note") + 1]!;
		expect(note).toHaveLength(2000);
		expect(note).toStartWith("Result:\nUnlanded:");
		expect(settle.input?.metadata).toMatchObject({
			failureCategory: "agent_gave_up",
			failureSource: "agent",
			failureStep: "agent_result",
			laneResult: {
				outcome: "incomplete",
				remaining: "Push refused. ".repeat(120),
			},
		});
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
		await f.restart().tick();
		expect(f.releases).toHaveLength(1);
		const path = join(f.dir, `${item().id}-2.json`);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		f.control.history.data = [
			{
				id: saved.attemptId,
				outcome: "failed",
				metadata: { dispatchVersion: 2, laneResult: saved.laneResult },
			},
		];
		rmSync(path);
		const restarted = f.restart();
		await restarted.tick();
		await restarted.drain();
		expect(f.releases).toHaveLength(1);
		expect(JSON.parse(readFileSync(path, "utf8")).held).toBe(true);
	});
	it("settles a commit proven on an allowed target repository", async () => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		const commitSha = "b".repeat(40);
		const result = {
			...completedResult(),
			commitSha,
			repositoryProof: {
				repository: "tedix-hq/tedix-cloud-ops",
				commitSha,
				runId: 123,
				workflowName: "Tests after deploy",
			},
		};
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(result)}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		expect(f.control.repositoryChecks).toEqual(["tedix-hq/tedix-cloud-ops"]);
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("succeeded");
		expect(settle.args).not.toContain("--commit");
		expect(settle.input).toMatchObject({
			settlement: {
				mode: "repository_commit",
				repository: "tedix-hq/tedix-cloud-ops",
				commitSha,
				runId: 123,
			},
		});
		expect(f.events.some(requestsCompletion)).toBe(true);
	});
	it("settles a result that changed nothing as landed_unverified when the commits it cites are already on main", async () => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		const cited = ["b".repeat(40), "c".repeat(40)];
		f.control.finalMessage = `Already fixed on main\nTEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), outcome: "landed_unverified", unverified: "Tests after deploy could not be read", existingCommits: cited })}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		expect(f.control.existingChecks).toEqual([cited]);
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
			"landed_unverified",
		);
		// Not `--commit`: that would record them as commits this run shipped.
		expect(settle.args).not.toContain("--commit");
		expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
			"No change was needed",
		);
		expect(settle.input).toMatchObject({
			metadata: {
				laneResult: { outcome: "landed_unverified", existingCommits: cited },
			},
			settlement: {
				mode: "existing_commits",
				commitShas: cited,
			},
		});
		for (let pass = 0; pass < 3; pass++) await f.restart().tick();
		expect(f.control.deploymentChecks).toEqual([]);
		expect(f.events.some((event) => event.verb === "edit")).toBe(false);
		expect(f.releases).toHaveLength(1);
		expect(f.events.some(requestsCompletion)).toBe(false);
		expect(f.events.some((event) => event.verb === "interaction-create")).toBe(
			false,
		);
	});
	it("fails a result that cites existing commits the checkout cannot prove", async () => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		f.control.existingRefusal = `${"b".repeat(12)} is not on origin/main`;
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), outcome: "landed_unverified", unverified: "The deploy could not be read", existingCommits: ["b".repeat(40)] })}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("failed");
		expect(settle.args).not.toContain("--commit");
		const note = settle.args[settle.args.indexOf("--note") + 1]!;
		expect(note).toContain(
			"The result says a change landed, but no commit for it is on origin/main.",
		);
		expect(note).toContain("bbbbbbbbbbbb is not on origin/main");
		expect(settle.input?.metadata).not.toHaveProperty("settlement");
	});
	it("settles a result that changed nothing as succeeded when existing commits are deployed (or no deploy is owed) and verified on this Attempt", async () => {
		for (const deployMode of ["deployed", "no-deploy-owed"] as const) {
			const f = fixture();
			f.items.splice(1);
			const work = f.items[0]!;
			work.workKind = "coding";
			const cited = ["b".repeat(40)];
			if (deployMode === "deployed") {
				f.control.deployments = [
					{ url: "https://live.example.test/health", sha: "c".repeat(40) },
				];
			} else {
				f.deps.landedDeployments = async (_repo, commits) => {
					f.control.deploymentChecks.push(commits);
					return [];
				};
			}
			const dispatcher = f.restart();
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			const attempt = JSON.parse(
				readFileSync(join(f.dir, `${work.id}-${work.version}.json`), "utf8"),
			).attemptId;
			const evidence = {
				id: `verification-report-${deployMode}`,
				attemptId: attempt,
				kind: "test_report",
				claimKey: "verification",
				uri: `https://live.example.test/report/${deployMode}`,
			};
			f.control.evidence.data = [evidence];
			f.control.finalMessage = `Already fixed and verified live\nTEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(work), outcome: "completed", existingCommits: cited, evidenceRefs: [evidence.id] })}`;
			f.releases[0]!();
			await dispatcher.drain();
			expect(f.control.existingChecks).toEqual([cited]);
			expect(f.control.deploymentChecks).toEqual([cited]);
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				"succeeded",
			);
			expect(settle.args).not.toContain("--commit");
			expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
				deployMode === "deployed"
					? "https://live.example.test/health@cccccccccccc"
					: "with no deploy owed",
			);
			expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
				`evidence ${evidence.id}`,
			);
			expect(settle.input).toMatchObject({
				complete: { expectedWorkItemVersion: work.version },
				metadata: {
					laneResult: {
						outcome: "completed",
						existingCommits: cited,
						evidenceRefs: [evidence.id],
					},
				},
				settlement: {
					mode: "existing_commits",
					commitShas: cited,
				},
			});
			expect(f.events.some(requestsCompletion)).toBe(true);
			if (deployMode === "deployed") expect(work.disposition).toBe("completed");
			// No redundant verify-only round is queued on subsequent ticks.
			for (let pass = 0; pass < 2; pass++) await f.restart().tick();
			expect(f.releases).toHaveLength(1);
		}
	});
	it.each([
		"not-yet-deployed",
		"missing-evidence",
		"wrong-attempt-evidence",
	] as const)(
		"downgrades completed existingCommits to landed_unverified when %s",
		async (mode) => {
			const f = fixture();
			f.items.splice(1);
			const work = f.items[0]!;
			work.workKind = "coding";
			const cited = ["b".repeat(40)];
			if (mode !== "not-yet-deployed") {
				f.control.deployments = [
					{ url: "https://live.example.test/health", sha: "c".repeat(40) },
				];
			}
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			const attempt = JSON.parse(
				readFileSync(join(f.dir, `${work.id}-${work.version}.json`), "utf8"),
			).attemptId;
			const evidence = {
				id: "verification-report",
				attemptId:
					mode === "wrong-attempt-evidence" ? "earlier-attempt-id" : attempt,
				kind: "test_report",
				claimKey: "verification",
				uri: "https://live.example.test/report",
			};
			if (mode !== "missing-evidence") f.control.evidence.data = [evidence];
			f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(work), outcome: "completed", existingCommits: cited, evidenceRefs: mode === "missing-evidence" ? undefined : [evidence.id] })}`;
			f.releases[0]!();
			await f.dispatcher.drain();
			expect(f.control.existingChecks).toEqual([cited]);
			expect(f.control.deploymentChecks).toEqual([cited]);
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				"landed_unverified",
			);
			expect(settle.input).toMatchObject({
				settlement: {
					mode: "existing_commits",
					commitShas: cited,
				},
			});
			expect(settle.input).not.toHaveProperty("complete");
			expect(f.events.some(requestsCompletion)).toBe(false);
			expect(work.disposition).toBe("accepted");
			const note = settle.args[settle.args.indexOf("--note") + 1]!;
			if (mode === "not-yet-deployed") {
				expect(note).toContain("deployment is not yet confirmed");
			} else {
				expect(note).toContain("did not cite a live verification test_report");
			}
			// The server owns the independent Check. The lane does not dispatch the parent again.
			await f.restart().tick();
			expect(f.control.deploymentChecks).toEqual([cited]);
			expect(f.events.some((event) => event.verb === "edit")).toBe(false);
			expect(f.releases).toHaveLength(1);
		},
	);
	it("fails a completed result that cites existing commits the checkout cannot prove", async () => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		f.control.existingRefusal = `${"b".repeat(12)} is not on origin/main`;
		f.control.deployments = [
			{ url: "https://live.example.test/health", sha: "c".repeat(40) },
		];
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), outcome: "completed", existingCommits: ["b".repeat(40)], evidenceRefs: ["verification-report"] })}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("failed");
		expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
			"bbbbbbbbbbbb is not on origin/main",
		);
		expect(f.control.deploymentChecks).toEqual([]);
		expect(settle.input).not.toHaveProperty("settlement");
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
	it("keeps a no-change result for a later check while origin cannot be read", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.proofError = new LaneCommitFetchError("origin is unreachable");
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), outcome: "landed_unverified", unverified: "The deploy could not be read", existingCommits: ["b".repeat(40)] })}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
	});
	it.each(["completed", "incomplete"] as const)(
		"preserves %s commit/evidence declarations on the admitted Work and Attempt",
		async (outcome) => {
			const f = fixture();
			f.items.splice(1);
			f.items[0]!.workKind = "coding";
			const commitSha = "a".repeat(40);
			const result = {
				...completedResult(),
				outcome,
				...(outcome === "incomplete"
					? { remaining: "Live proof remains unknown" }
					: {}),
				commitSha,
				evidenceRefs: ["44444444-4444-4444-8444-444444444444"],
			};
			f.control.commits = [commitSha];
			f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(result)}`;
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			const path = join(f.dir, `${item().id}-2.json`);
			const admitted = JSON.parse(readFileSync(path, "utf8"));
			f.releases[0]!();
			await f.dispatcher.drain();
			const saved = JSON.parse(readFileSync(path, "utf8"));
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(saved.laneResult).toEqual(result);
			expect(saved.itemId).toBe(admitted.itemId);
			expect(saved.attemptId).toBe(admitted.attemptId);
			expect(saved.session).toBe(admitted.session);
			expect(saved.executorKey).toBe(admitted.executorKey);
			expect(settle.args[6]).toBe(admitted.itemId);
			expect(settle.env.TEDIX_AGENT_SESSION).toBe(admitted.session);
			expect(settle.env.TEDIX_EXTERNAL_AGENT).toBe(admitted.executorKey);
			expect(settle.input?.metadata).toMatchObject({
				laneResult: result,
				session: admitted.session,
			});
			expect(settle.input).toMatchObject({
				settlement: { mode: "commit", commitShas: [commitSha] },
			});
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				outcome === "completed" ? "succeeded" : "landed_unverified",
			);
			expect(
				f.events.filter(
					(event) => event.verb === "start" && event.args[4] === "work",
				),
			).toHaveLength(1);
			expect(f.events.some(requestsCompletion)).toBe(outcome === "completed");
		},
	);
	it("does not use a declared commit as verified landed proof", async () => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		const result = {
			...completedResult(),
			commitSha: "a".repeat(40),
			evidenceRefs: ["unverified-ref"],
		};
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(result)}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args).not.toContain("--commit");
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("failed");
		expect(settle.input?.metadata).toMatchObject({ laneResult: result });
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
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
	it("settles result notes starting with a bullet through the real option parser", async () => {
		const { dispatcher, items, control, events, releases } = fixture();
		items.splice(1);
		control.finalMessage = "- SHA256: digest\n- Work result recorded";
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const settle = events.find((event) => event.verb === "settle")!;
		expect(parseOptions(settle.args).options.workNote).toBe(
			`Result:\n${control.finalMessage}\nTEDIX_LANE_RESULT ${JSON.stringify(completedResult())}`,
		);
	});

	it("prefixes matching lessons before launching Codex without relying on hooks", async () => {
		const { dispatcher, items, control, recalls, briefs, releases } = fixture();
		items.splice(1);
		control.recall =
			"Tedix situational recall (advisory):\n- [lesson deadbeef] Keep product bindings aligned with the production overlay.";

		await dispatcher.tick();
		await until(() => releases.length === 1);

		expect(recalls).toEqual([
			{
				brief: expect.stringContaining(`Work ${item().id}`),
				scope: options.scope,
				harness: "codex",
				cwd: expect.stringContaining("/repo"),
			},
		]);
		expect(briefs[0]).toStartWith(control.recall);
		expect(briefs[0]).toContain("Your exclusive source worktree is");
		expect(briefs[0]).toContain(
			"Add outcome=completed only when the entire accepted outcome happened",
		);
		expect(briefs[0]).not.toContain(
			"If no new source change is needed, append exactly one TEDIX_LANE_RESULT",
		);
		releases[0]!();
		await dispatcher.drain();
	});
	it("offers and revalidates the lower Clef tier when a provider will hit its weekly floor", async () => {
		const f = fixture({ executor: "t3" });
		const work = f.items[0]!;
		const pinned = f.items[1]!;
		const highPriority = f.items[2]!;
		const general = {
			model: "claudeAgent/standard",
			difficulty: "general",
			frontier: true,
		} as const;
		const mechanical = {
			model: "claudeAgent/light",
			difficulty: "mechanical",
		} as const;
		const backup = {
			model: "backup/standard",
			difficulty: "general",
			frontier: true,
		} as const;
		const menu = [general, mechanical, backup];
		const policy = structuredClone(testRoutingPolicy);
		policy.tools = { t3: { strengths: "Coding", menu } };
		for (const rule of policy.rules)
			rule.routes = menu.map(({ model, difficulty }) => ({
				executor: "t3",
				model,
				tier: difficulty,
			}));
		const offered: unknown[] = [];
		const cli = f.deps.cli!;
		f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			if (args[5] !== "choose-tool") return cli<T>(args, env);
			offered.push(JSON.parse(args.at(-1)!).tools[0].menu);
			return {
				status: "ok",
				executor: "t3",
				model: "clef",
				selectedModel:
					JSON.parse(args.at(-1)!).priority === "high"
						? backup.model
						: mechanical.model,
				effort: null,
				selectionConfidence: 0.9,
				latencyMs: 1,
			} as T;
		};
		const dispatcher = f.restart();
		dispatcher["policy"] = policy;
		const now = Date.now();
		const hour = 3_600_000;
		const resetAt = now + 96 * hour;
		const weekly = (observedAt: number, usedPercent: number) => ({
			source: "native" as const,
			observedAt,
			windows: [{ name: "Weekly", usedPercent, resetAt }],
		});
		let used = 35;
		dispatcher["availability"]["t3"] = {
			available: true,
			t3: {
				environmentId: "example",
				capabilities: [],
				providers: [
					{
						id: "claudeAgent",
						available: true,
						headroom: () => 100 - used,
						quota: () => ({
							...weekly(now, used),
							previousUsage: weekly(now - 8 * hour, used - 8),
						}),
					},
					{ id: "backup", available: true, headroom: () => 90 },
				],
			},
		};
		const clock = spyOn(Date, "now").mockReturnValue(now);
		try {
			await dispatcher["chooseTool"](work);
			expect(offered).toEqual([[mechanical, backup]]);
			expect(dispatcher["routeWithPick"](work, policy)).toMatchObject({
				pick: { model: mechanical.model, decider: "Clef" },
				route: {
					model: mechanical.model,
					tier: "mechanical",
					pace: {
						burnPercentPerHour: 1,
						hoursToFloor: 55,
						forecastAhead: true,
					},
				},
			});

			pinned.metadata = {
				...pinned.metadata,
				laneDispatch: { executor: "t3", model: general.model },
			};
			await dispatcher["chooseTool"](pinned);
			expect(() => dispatcher["route"](pinned)).toThrow(
				"forecast to hit the weekly floor before reset",
			);
			highPriority.priority = "high";
			await dispatcher["chooseTool"](highPriority);
			expect(offered).toEqual(
				Array.from({ length: 2 }, () => [mechanical, backup]),
			);
			expect(
				dispatcher["routeWithPick"](highPriority, policy).pick?.model,
			).toBe(backup.model);

			used = 90;
			expect(dispatcher["routeWithPick"](work, policy).route).toBeUndefined();
		} finally {
			clock.mockRestore();
		}
	});

	it.each(["shadow", "all"] as const)(
		"offers Clef routes from every rule in %s mode",
		async (mode) => {
			const f = fixture({ executor: "t3" });
			const [routine, important] = f.items;
			const route = (model: string) => ({
				executor: "t3" as const,
				model: `claudeAgent/${model}`,
			});
			const policy = structuredClone(testRoutingPolicy);
			policy.routeOffer = mode;
			policy.rules = [
				{
					name: "hard",
					tags: [],
					sizes: [],
					risks: ["critical"],
					routes: [route("strong")],
				},
				{
					name: "mechanical",
					tags: ["docs"],
					sizes: [],
					risks: [],
					routes: [route("light")],
				},
				{
					name: "general",
					tags: [],
					sizes: [],
					risks: [],
					routes: [route("standard")],
				},
			];
			const asked: Array<{ shadow: boolean; models: string[] }> = [];
			const receipts: unknown[] = [];
			const cli = f.deps.cli!;
			f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
				const body = args[args.indexOf("--body") + 1];
				if (args.includes("comment") && body?.includes("Runner choice: "))
					receipts.push(JSON.parse(body.split("Runner choice: ")[1]!));
				if (args[5] !== "choose-tool") return cli<T>(args, env);
				const input = JSON.parse(args.at(-1)!);
				const models = input.tools[0].menu.map(
					(choice: { model: string }) => choice.model,
				);
				asked.push({ shadow: input.shadow === true, models });
				return {
					status: "ok",
					executor: "t3",
					model: "clef/score-v1",
					selectedModel: models.includes("claudeAgent/light")
						? "claudeAgent/light"
						: models[0],
					effort: null,
					selectionConfidence: 0.9,
					latencyMs: 1,
				} as T;
			};
			const dispatcher = f.restart();
			dispatcher["policy"] = policy;
			dispatcher["availability"]["t3"] = {
				available: true,
				t3: {
					environmentId: "example",
					capabilities: [],
					providers: [
						{ id: "claudeAgent", available: true, headroom: () => 90 },
					],
				},
			};
			await dispatcher["chooseTool"](routine!);
			await dispatcher["chooseTool"](important!);
			const all = ["standard", "strong", "light"].map(
				(m) => `claudeAgent/${m}`,
			);
			if (mode === "all") {
				expect(asked).toEqual([
					{ shadow: false, models: all },
					{ shadow: false, models: all },
				]);
				expect(receipts).toEqual([
					expect.not.objectContaining({ shadow: expect.anything() }),
					expect.not.objectContaining({ shadow: expect.anything() }),
				]);
				return;
			}
			// The rules still decide; Clef's pick from every route is recorded.
			expect(asked).toEqual([
				{ shadow: false, models: ["claudeAgent/standard"] },
				{ shadow: true, models: all },
				{ shadow: false, models: ["claudeAgent/standard"] },
				{ shadow: true, models: all },
			]);
			expect(receipts).toEqual([
				expect.objectContaining({
					selected: expect.objectContaining({ model: "claudeAgent/standard" }),
					shadow: expect.objectContaining({
						liveChoices: 1,
						choices: 3,
						agrees: false,
						selected: {
							executor: "t3",
							model: "claudeAgent/light",
							effort: null,
						},
					}),
				}),
				expect.objectContaining({
					shadow: expect.objectContaining({
						choices: 3,
						selected: expect.objectContaining({ model: "claudeAgent/light" }),
					}),
				}),
			]);
		},
	);

	it("reconsiders a quota-refused pick, skipping fast failures until their cooldown ends", async () => {
		const f = fixture({ executor: "t3" });
		const [work, next] = f.items;
		work!.priority = "high";
		next!.priority = "high";
		const menu = ["spent", "flaky", "healthy"].map((provider) => ({
			model: `${provider}/standard`,
			difficulty: "hard" as const,
			frontier: true,
		}));
		const policy = structuredClone(testRoutingPolicy);
		policy.tools = { t3: { strengths: "Coding", menu } };
		for (const rule of policy.rules)
			rule.routes = menu.map(({ model, difficulty }) => ({
				executor: "t3",
				model,
				tier: difficulty,
			}));
		const now = Date.now();
		const resetAt = now + 60_000;
		const offered: Array<{ menu: unknown; load: unknown }> = [];
		const cli = f.deps.cli!;
		f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			if (args[5] !== "choose-tool") return cli<T>(args, env);
			const tool = JSON.parse(args.at(-1)!).tools[0];
			offered.push(tool);
			return {
				status: "ok",
				executor: "t3",
				model: "jev",
				selectedModel: tool.menu[0].model,
				effort: null,
				selectionConfidence: 0.9,
				latencyMs: 1,
			} as T;
		};
		const dispatcher = f.restart();
		dispatcher["policy"] = policy;
		dispatcher["availability"]["t3"] = {
			available: true,
			t3: {
				environmentId: "example",
				capabilities: [],
				providers: [
					{ id: "spent", available: true, headroom: () => 80 },
					{ id: "flaky", available: true, headroom: () => undefined },
					{
						id: "healthy",
						available: true,
						headroom: () => 90,
						quota: () => ({ source: "native", observedAt: now, resetAt }),
					},
				],
			},
		};
		for (const n of [1, 2]) {
			const finishedAt = now - n * 1_000;
			writeFileSync(
				join(f.dir, `fast-failure-${n}.json`),
				JSON.stringify({
					itemId: `older-work-${n}`,
					attemptId: `older-attempt-${n}`,
					outcome: "failed",
					routing: {
						executor: "t3",
						modelProvider: "flaky",
						at: new Date(finishedAt - 5_000).toISOString(),
					},
					retentionSettledAt: finishedAt,
				}),
			);
		}
		const previous = {
			itemId: work!.id,
			version: work!.version,
			phase: "deferred" as const,
			attemptId: "quota-attempt",
			outcome: "failed",
			routing: { capacityRefused: true },
		};
		const clock = spyOn(Date, "now").mockReturnValue(now);
		try {
			await dispatcher["chooseTool"](work!);
			expect(dispatcher["routeWithPick"](work!, policy).pick?.model).toBe(
				menu[0]!.model,
			);
			dispatcher["budgets"]["t3"] = {
				source: "native",
				observedAt: now,
				providerBackoffs: {
					spent: { source: "error", observedAt: now, backoffUntil: resetAt },
				},
			};
			await dispatcher["chooseTool"](work!, previous);
			expect(offered[1]).toMatchObject({
				menu: [menu[2]],
				load: {
					providerCapacity: [
						{
							provider: "healthy",
							allowanceLeftPercent: 90,
							resetsAt: new Date(resetAt).toISOString(),
						},
					],
				},
			});
			expect(
				dispatcher["routeWithPick"](work!, policy, previous),
			).toMatchObject({
				pick: { model: menu[2]!.model, decider: "Jev" },
				route: { model: menu[2]!.model },
			});
			expect(dispatcher["route"](work!).model).toBe(menu[2]!.model);
			clock.mockReturnValue(now + 15 * 60_000);
			await dispatcher["chooseTool"](next!);
			expect(offered[2]).toMatchObject({
				menu,
				load: {
					providerCapacity: [
						{
							provider: "spent",
							backoffUntil: new Date(resetAt).toISOString(),
						},
						{
							provider: "flaky",
							recentAttempts: 2,
							fastOrLimitFailureShare: 1,
						},
						{ provider: "healthy" },
					],
				},
			});
		} finally {
			clock.mockRestore();
		}
	});

	it.each([
		["uses a low-confidence Clef choice", ["valid"], 1, "Clef"],
		[
			"re-asks Clef once after an off-menu pick",
			["off-menu", "valid"],
			2,
			"Clef",
		],
		["waits after two off-menu picks", ["off-menu", "off-menu"], 2, null],
		["waits without asking Jev when Clef is unavailable", ["timeout"], 1, null],
	] as const)("%s", async (_name, replies, calls, decider) => {
		const { restart, deps, items, events, dir, config } = fixture();
		const routing = join(dir, "routing.json");
		writeFileSync(
			routing,
			JSON.stringify({
				...testRoutingPolicy,
				decide: "rules",
				clefMinConfidence: 0.99,
				tools: {
					codex: { strengths: "large multi-file and risky changes" },
					opencode: { strengths: "small routine edits and docs" },
				},
			}),
		);
		config.routingConfig = routing;
		items.splice(1);
		const base = deps.cli!;
		const asked: Array<{ model?: string; tools: unknown[] }> = [];
		let keepUnavailable = false;
		let failedNotes = 0;
		deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			if (args.includes("routing-hold:2") && failedNotes === 0) {
				failedNotes++;
				throw new Error("UNAVAILABLE: transient comment write failure");
			}
			if (args[5] !== "choose-tool" || shadowChoice(args))
				return base<T>(args, env);
			const input = JSON.parse(args[args.indexOf("--input") + 1]!);
			const reply =
				replies[asked.length] ?? (keepUnavailable ? "timeout" : "valid");
			asked.push(input);
			const option = input.tools.find(
				(tool: { executor: string }) => tool.executor === "opencode",
			);
			return (
				reply !== "timeout"
					? {
							status: "ok",
							executor: "opencode",
							selectedModel:
								reply === "off-menu" ? "unoffered" : option.menu[0].model,
							effort: null,
							selectionConfidence: 0.01,
							model: input.model ?? "clef/score-v1",
							latencyMs: 1,
							reason: "Fixture recommendation",
						}
					: {
							status: "unavailable",
							executor: null,
							confidence: null,
							model: input.model ?? "clef/score-v1",
							latencyMs: 2000,
							reason: "timeout",
						}
			) as T;
		};
		const dispatcher = restart();
		await dispatcher.tick();
		expect(asked).toHaveLength(calls);
		for (const request of asked) expect(request.model).toBeUndefined();
		for (const request of asked) expect(request.tools).toEqual(asked[0]!.tools);
		const moves = () =>
			events.filter(
				(event) => event.verb === "edit" && event.input?.idleReassignment,
			);
		expect(
			events.some(
				(event) => event.verb === "start" && event.args[4] === "work",
			),
		).toBe(false);
		if (decider) {
			expect(moves()).toHaveLength(1);
			expect(moves()[0]!.input).toMatchObject({
				idleReassignment: { routingPick: { decider, executor: "opencode" } },
			});
		} else {
			expect(moves()).toHaveLength(0);
			expect(events).toContainEqual(
				expect.objectContaining({
					verb: "get",
					input: { detail: "full" },
				}),
			);
			const clock = spyOn(Date, "now");
			const start = Date.now();
			try {
				clock.mockReturnValue(start + 60_000);
				const restarted = restart();
				await restarted.tick();
				expect(asked).toHaveLength(calls);
				expect(moves()).toHaveLength(0);
				let elapsed = 0;
				let expectedCalls: number = calls;
				keepUnavailable = true;
				for (const minutes of [5, 15, 60]) {
					elapsed += minutes * 60_000;
					clock.mockReturnValue(start + elapsed - 1_000);
					await restarted.tick();
					expect(asked).toHaveLength(expectedCalls);
					clock.mockReturnValue(start + elapsed);
					await restarted.tick();
					expectedCalls += 1;
					expect(asked).toHaveLength(expectedCalls);
				}
				keepUnavailable = false;
				clock.mockReturnValue(start + elapsed + 60 * 60_000);
				await restarted.tick();
				expect(asked).toHaveLength(expectedCalls + 1);
				expect(moves()[0]!.input).toMatchObject({
					idleReassignment: {
						routingPick: { decider: "Clef", executor: "opencode" },
					},
				});
				// The first write failed, so the note was posted on the next hold,
				// once, under the revision's server-side key.
				expect(failedNotes).toBe(1);
				const notes = events.filter(
					(event) =>
						event.verb === "comment" &&
						event.args.some(
							(arg) =>
								arg.includes("Routing hold for revision") &&
								arg.includes(
									"The hold lifts when an eligible route is selected",
								),
						),
				);
				expect(notes).toHaveLength(1);
				expect(
					notes[0]!.args[notes[0]!.args.indexOf("--idempotency-key") + 1],
				).toBe("routing-hold:2");
			} finally {
				clock.mockRestore();
			}
		}
	});

	it("keeps Work assigned to the local tedi on the tedi lane when Clef prefers another tool", async () => {
		const probe = spyOn(executorProbe, "probeTediLane").mockReturnValue({
			available: true,
		});
		const configDir = process.env.TEDIX_CONFIG_DIR;
		const f = fixture({ executor: "tedi" });
		try {
			process.env.TEDIX_CONFIG_DIR = f.dir;
			f.config.tedi = "example-tedi";
			f.items.splice(1);
			const work = f.items[0]!;
			work.executorType = "external_agent";
			work.executorId = "tedi";
			work.metadata = { executor: "tedi" };
			const policy = structuredClone(testRoutingPolicy);
			policy.routeOffer = "all";
			policy.tedi = "example-tedi";
			for (const rule of policy.rules)
				rule.routes = [
					{ executor: "thread-host", model: "claudeAgent/standard" },
					{ executor: "tedi" },
				];
			const cli = f.deps.cli!;
			f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
				const result = await cli<T>(args, env);
				if (args[5] !== "choose-tool" || shadowChoice(args)) return result;
				const tools = JSON.parse(args.at(-1)!).tools as {
					executor: string;
					menu?: { model: string }[];
				}[];
				// Clef would move the probe to Thread host if it were offered.
				const tool =
					tools.find((tool) => tool.executor === "thread-host") ?? tools[0]!;
				return {
					status: "ok",
					executor: tool.executor,
					model: "clef/score-v1",
					confidence: 1,
					latencyMs: 0,
					reason: "Fixture prefers Thread host",
					...(tool.menu?.[0] && {
						selectedModel: tool.menu[0].model,
						effort: null,
						selectionConfidence: 1,
					}),
				} as T;
			};
			const dispatcher = f.restart();
			dispatcher["policy"] = policy;
			await dispatcher.tick();
			await dispatcher.drain();

			const asks = f.events.filter(
				(event) => event.verb === "choose-tool" && !event.input?.shadow,
			);
			expect(asks.length).toBeGreaterThan(0);
			for (const ask of asks)
				expect(
					(ask.input!.tools as { executor: string }[]).map(
						(tool) => tool.executor,
					),
				).toEqual(["tedi"]);
			expect(
				f.events.some(
					(event) => event.verb === "edit" && event.input?.idleReassignment,
				),
			).toBe(false);
			expect(f.events.some((event) => event.verb === "wake")).toBe(false);
			expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).not.toContain(
				"moved from tedi",
			);
			expect(work.executorId).toBe("tedi");
			const starts = f.events.filter(
				(event) => event.verb === "start" && event.args[4] === "work",
			);
			expect(starts).toHaveLength(1);
			expect(starts[0]!.env.TEDIX_AGENT_SESSION).toStartWith("tedi:");
		} finally {
			probe.mockRestore();
			if (configDir === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = configDir;
		}
	});

	it.each(["refused", "held", "pinned"] as const)(
		"routes assigned t3 Work when reassignment is %s",
		async (scenario) => {
			const f = fixture({ executor: "t3" });
			f.items.splice(1);
			const work = f.items[0]!;
			work.executorType = "external_agent";
			work.executorId = "t3";
			if (scenario === "pinned") work.metadata!.onlyExecutor = true;
			const policy = structuredClone(testRoutingPolicy);
			policy.routeOffer = "all";
			for (const rule of policy.rules)
				rule.routes = [
					{ executor: "codex", model: "review-example" },
					{ executor: "t3", model: "claudeAgent/standard" },
				];
			f.deps.t3Probe = async () => ({
				environmentId: "example",
				capabilities: [],
				providers: [{ id: "claudeAgent", available: true, headroom: () => 90 }],
			});
			f.deps.prepareHostedSession = async (_executor, options) => ({
				thread: { id: "fictional-thread", cliVersion: "1.2.3" },
				model: options.model!.split("/")[1]!,
				modelProvider: "claudeAgent",
				openSession: async () => {
					throw new Error("Use the simulated launcher");
				},
			});
			const refusal =
				"NOT_READY: Work requires its assigned executor (onlyExecutor)";
			const cli = f.deps.cli!;
			f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
				const result = await cli<T>(args, env);
				if (args[5] === "edit") throw new CliReadError(refusal, "CONFLICT");
				if (args[5] === "comment" && args.at(-1)!.length > 10_000)
					throw new Error(
						"WORK_WRITE_CLIENT_BUG: No cached Attempt for full text",
					);
				if (args[5] !== "choose-tool") return result;
				const input = JSON.parse(args.at(-1)!);
				const codex = input.tools.find(
					(tool: { executor: string }) => tool.executor === "codex",
				);
				if (!codex && scenario === "held")
					return { status: "unavailable", reason: "timeout" } as T;
				const tool = codex ?? input.tools[0];
				return {
					status: "ok",
					executor: tool.executor,
					selectedModel: tool.menu[0].model,
					effort: null,
					selectionConfidence: 0.39,
					model: "clef/score-v1",
					latencyMs: 1,
					reason: "Fixture recommendation",
					evidence: "Oversized scorecard ".repeat(1_000),
				} as T;
			};
			const dispatcher = f.restart();
			dispatcher["policy"] = policy;
			await dispatcher.tick();
			if (scenario !== "held") {
				await until(() => f.releases.length === 1);
				for (const release of f.releases) release();
			}
			await dispatcher.drain();

			const asks = f.events.filter((event) => event.verb === "choose-tool");
			expect(asks).toHaveLength(scenario === "pinned" ? 1 : 2);
			expect(asks.at(-1)?.input?.tools).toEqual([
				expect.objectContaining({ executor: "t3" }),
			]);
			expect(asks.at(-1)?.input?.model).toBeUndefined();
			expect(f.events.filter((event) => event.verb === "edit")).toHaveLength(
				scenario === "pinned" ? 0 : 1,
			);
			const starts = f.events.filter(
				(event) => event.verb === "start" && event.args[4] === "work",
			);
			const note = f.events
				.find((event) => event.verb === "comment")
				?.args.at(-1);
			if (scenario === "held") {
				expect(starts).toHaveLength(0);
				expect(note).toContain("Routing hold");
				expect(note).toContain(refusal);
				expect(note).toContain(
					"Clef returned no eligible route for the assigned executor",
				);
				await dispatcher.tick();
				expect(
					f.events.filter((event) => event.verb === "choose-tool"),
				).toHaveLength(2);
			} else {
				expect(starts).toHaveLength(1);
				expect(starts[0]?.env.TEDIX_AGENT_SESSION).toStartWith("t3:");
				expect(note?.length).toBeLessThanOrEqual(10_000);
				expect(note).toContain("Clef chose");
				if (scenario === "refused") expect(note).toContain(refusal);
			}
		},
	);

	it.each([
		["accepts high risk", "high", "high", 0.9, "fast-example", "high", "Clef"],
		[
			"accepts critical risk",
			"critical",
			"high",
			0.9,
			"fast-example",
			"high",
			"Clef",
		],
		[
			"uses the exact pick",
			"medium",
			"high",
			0.9,
			"fast-example",
			"high",
			"Clef",
		],
		[
			"retries an unoffered effort",
			"high",
			"low",
			0.9,
			"fast-example",
			"high",
			"Clef",
		],
		[
			"uses low confidence",
			"high",
			"high",
			0.2,
			"fast-example",
			"high",
			"Clef",
		],
	] as const)(
		"%s Clef's model and effort and records the launched settings",
		async (
			_case,
			riskLevel,
			effort,
			selectionConfidence,
			model,
			launchedEffort,
			decider,
		) => {
			const { restart, deps, items, events, dir, config, releases, control } =
				fixture();
			items.splice(1);
			items[0]!.riskLevel = riskLevel;
			if (riskLevel === "critical")
				control.comments.push({
					authorType: "user",
					authorId: "fictional-owner",
					body: "Delegation: codex Run the fictional fixture.",
					createdAt: new Date().toISOString(),
				});
			// Both are frontier, so high risk Work may run either.
			const menu = [
				{
					model: "fast-example",
					effort: "high",
					unitCost: 2,
					context: "Short tasks",
					frontier: true,
				},
				{ model: "deep-example", effort: "low", frontier: true },
			];
			config.routingConfig = join(dir, "routing.json");
			writeFileSync(
				config.routingConfig,
				JSON.stringify({
					...testRoutingPolicy,
					tools: { codex: { strengths: "Coding", menu } },
				}),
			);
			const cli = deps.cli!;
			let asked = 0;
			deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
				if (args[5] === "choose-tool" && !shadowChoice(args)) {
					expect(JSON.parse(args.at(-1)!)).toMatchObject({
						workVersion: items[0]!.version,
						tools: expect.arrayContaining([
							expect.objectContaining({ executor: "codex", menu }),
						]),
					});
					return {
						status: "ok",
						executor: "codex",
						model: "clef",
						decisionId:
							asked === 0 && effort === "low"
								? "00000000-0000-4000-8000-000000000001"
								: "00000000-0000-4000-8000-000000000002",
						selectedModel: "fast-example",
						effort: ++asked === 1 ? effort : "high",
						selectionConfidence,
						confidence: 0.9,
						routeReason: {
							probability: selectionConfidence,
							cutoff: 0.3,
							refused: [
								{
									route: "codex / slow-example",
									why: "its provider is backing off after a refusal",
								},
							],
						},
						latencyMs: 200,
						reason: "Short tasks",
					} as T;
				}
				if (args[5] === "comment" && args.at(-1)?.includes("\nRunner choice: "))
					control.comments.push({
						body: args.at(-1)!,
						createdAt: new Date().toISOString(),
					});
				return cli<T>(args, env);
			};
			const thread = deps.thread!;
			deps.thread = async (...args) => {
				expect(args[2]).toBe(model);
				expect(args[5]).toMatchObject({ effort: launchedEffort });
				return { ...(await thread(...args)), model };
			};
			const dispatcher = restart();
			await dispatcher.tick();
			await until(() => releases.length === 1);
			releases[0]!();
			await dispatcher.drain();
			expect(
				events.find((event) => event.verb === "start" && event.input)?.input,
			).toMatchObject({
				metadata: {
					routing: {
						decisionId: "00000000-0000-4000-8000-000000000002",
						configuredModel: model,
						model,
						effort: launchedEffort,
						decider,
						reason: expect.any(String),
						routeReason: {
							probability: selectionConfidence,
							cutoff: 0.3,
							refused: [
								{
									route: "codex / slow-example",
									why: "its provider is backing off after a refusal",
								},
							],
						},
						clef: {
							decider,
						},
					},
				},
			});
			expect(
				control.comments.find(
					({ body }) =>
						typeof body === "string" && body.includes("\nRunner choice: "),
				)?.body,
			).toContain("Clef chose Codex on fast-example at high effort");
			expect(asked).toBe(effort === "low" ? 2 : 1);
		},
	);

	it.each([false, true])(
		"uses a valid Clef pick even when capacity balance prefers another tool (scored: %s)",
		async (scored) => {
			const { restart, deps, items, events, dir, config, releases } = fixture();
			items.splice(1);
			items[0]!.metadata = { ...items[0]!.metadata, complexity: "mechanical" };
			const routing = join(dir, "routing.json");
			writeFileSync(
				routing,
				JSON.stringify({
					...testRoutingPolicy,
					tools: {
						codex: { strengths: "example" },
						opencode: {
							strengths: "example",
							menu: [
								{ model: "example/hard", difficulty: "hard" },
								{ model: "example/small", difficulty: "mechanical" },
							],
						},
					},
				}),
			);
			config.routingConfig = routing;
			deps.budgets = () => ({
				codex: {
					source: "native",
					observedAt: Date.now(),
					remainingPercent: 20,
				},
				opencode: {
					source: "native",
					observedAt: Date.now(),
					credits: { balance: 9000, total: 10000, observedAt: Date.now() },
				},
			});
			const base = deps.cli!;
			deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
				if (args[5] !== "choose-tool" || shadowChoice(args))
					return base<T>(args, env);
				const { tools } = JSON.parse(args.at(-1)!);
				const settings = tools.find(
					(tool: { executor: string }) => tool.executor === "codex",
				).menu[0];
				return {
					status: "ok",
					executor: "codex",
					confidence: 0.9,
					model: "clef",
					selectedModel: settings.model,
					effort: null,
					latencyMs: 1,
					reason: null,
					...(scored && {
						scoring: {
							choices: [],
						},
						reason:
							"Expected success 90% for routine Work, $0.20 per attempt, score 1.60.",
					}),
				} as T;
			};
			const dispatcher = restart();
			await dispatcher.tick();
			await until(() => releases.length === 1);
			releases[0]!();
			await dispatcher.drain();
			const reassignment = events.find((event) => event.verb === "edit");
			expect(reassignment).toBeUndefined();
			const comment = events
				.filter((event) => event.verb === "comment")
				.flatMap((event) => event.args)
				.find((arg) => arg.includes("Runner choice: "))!;
			const choice = JSON.parse(comment.split("Runner choice: ")[1]!);
			expect(choice).toMatchObject({
				executor: "codex",
				modelRecommendation: { executor: "codex" },
				difficulty: "mechanical",
				selected: { model: expect.any(String), decider: "Clef" },
				reason: expect.stringContaining(scored ? "score 1.60" : "example"),
			});
		},
	);

	it("requires a routing decision when retrying previously refused admission", async () => {
		const { restart, deps, items, dir, config, releases } = fixture();
		const routing = join(dir, "routing.json");
		writeFileSync(
			routing,
			JSON.stringify({
				...testRoutingPolicy,
				decide: "clef",
				tools: {
					codex: { strengths: "large changes" },
					opencode: { strengths: "small edits" },
				},
			}),
		);
		config.routingConfig = routing;
		items.splice(1);
		writeFileSync(
			join(dir, `${item().id}-2.json`),
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "deferred",
				admissionState: "rejected",
				note: 'Error: Admission not ready: [{"code":"approval_blocked"}]',
			}),
		);
		let asked = 0;
		const base = deps.cli!;
		deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			if (args[5] === "choose-tool" && !shadowChoice(args)) asked++;
			return base<T>(args, env);
		};
		const dispatcher = restart();
		await dispatcher.tick();
		expect(asked).toBe(1);
		// The fixture lets the start through; end the run it launched.
		await until(() => releases.length >= 1);
		for (const release of releases) release();
		await dispatcher.drain();
	});

	it("lets waiting Work wait with one plain note when every tool in its rule is unavailable", async () => {
		const { restart, deps, items, events, dir, config } = fixture();
		const routing = join(dir, "routing.json");
		writeFileSync(routing, JSON.stringify(testRoutingPolicy));
		config.routingConfig = routing;
		items.splice(1);
		const start = Date.now();
		let now = start;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const back = (minutes: number) => ({
			observedAt: now,
			source: "native" as const,
			backoffUntil: start + minutes * 60_000,
		});
		deps.budgets = () => ({
			codex: back(240),
			"claude-code": back(90),
			opencode: back(120),
			devin: back(180),
		});
		const notes = () => events.filter((event) => event.verb === "comment");
		const dispatcher = restart();
		try {
			await dispatcher.tick();
			now += FAILOVER_WAIT_MS;
			await dispatcher.tick();
			await dispatcher.tick();
			expect(notes()).toHaveLength(1);
			expect(notes()[0]!.args).toContain("routing-hold:2");
			expect(notes()[0]!.args.join(" ")).toContain("All tools");
			expect(notes()[0]!.args.join(" ")).toContain(
				`next back: Claude Code at ${new Date(start + 90 * 60_000).toISOString()}`,
			);
			expect(
				events.some((event) =>
					["start", "settle", "edit"].includes(event.verb),
				),
			).toBe(false);
		} finally {
			clock.mockRestore();
		}
	});

	it("asks Clef to move waiting Work after the probe outage wait, unless it keeps its tool", async () => {
		const { restart, deps, items, events, dir, config } = fixture();
		const routing = join(dir, "routing.json");
		writeFileSync(routing, JSON.stringify(testRoutingPolicy));
		config.routingConfig = routing;
		items.splice(1);
		const kept = {
			...item(2),
			metadata: { executor: "codex", onlyExecutor: true },
		};
		items.push(kept);
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		// A probe failure cannot run in-lane on the next route the way a
		// backoff can, so the failover path still moves the item server-side.
		deps.available = (executor) =>
			executor === "codex"
				? {
						available: false,
						transient: true,
						reason: "codex --version timed out twice",
					}
				: { available: true };
		const moves = () =>
			events.filter(
				(event) => event.verb === "edit" && event.input?.idleReassignment,
			);
		const dispatcher = restart();
		try {
			await dispatcher.tick();
			expect(moves()).toHaveLength(0);
			now += FAILOVER_WAIT_MS;
			await dispatcher.tick();
			expect(moves()).toHaveLength(1);
			expect(moves()[0]!.args).toContain(item().id);
			expect(moves()[0]!.input).toMatchObject({
				executorReference: { type: "external_agent", id: "claude-code" },
				idleReassignment: {
					fromExecutor: "codex",
					reason: "chosen",
					routingPick: { decider: "Clef", executor: "claude-code" },
				},
			});
			// The server's reassignment refuses any key besides these.
			expect(Object.keys(moves()[0]!.input!).sort()).toEqual([
				"executorReference",
				"expectedWorkItemVersion",
				"idleReassignment",
			]);
			expect(events.some((event) => event.verb === "start")).toBe(false);
		} finally {
			clock.mockRestore();
		}
	});

	it("assigns the fallback before admitting a fresh Attempt and leaves pinned or approval-held Work waiting", async () => {
		const { restart, deps, items, events, releases, dir, config, control } =
			fixture({ executor: "any-local" });
		const routing = join(dir, "routing.json");
		writeFileSync(routing, JSON.stringify(testRoutingPolicy));
		config.routingConfig = routing;
		const [ready, pinned, held] = items as [
			DispatchItem,
			DispatchItem,
			DispatchItem,
		];
		for (const work of items) {
			work.executorType = "external_agent";
			work.executorId = "codex";
			work.metadata = { executor: "codex" };
		}
		pinned.metadata!.onlyExecutor = true;
		control.uniqueAttempts = true;
		deps.budgets = () => ({
			codex: {
				observedAt: Date.now(),
				source: "native",
				backoffUntil: Date.now() + 2 * 60 * 60_000,
			},
		});
		const approvalReason =
			"Work is not startable: Waiting for admission approval";
		const base = deps.cli!;
		deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			const result = await base<T>(args, env);
			if (args[4] !== "work") return result;
			const work = items.find((row) => row.id === args[6]);
			if (args[5] === "edit") {
				if (work === held) throw new CliReadError(approvalReason, "CONFLICT");
				expect(work).toBe(ready);
				expect(events.at(-1)?.input).toMatchObject({
					executorReference: { type: "external_agent", id: "claude-code" },
					expectedWorkItemVersion: ready.version,
					idleReassignment: { fromExecutor: "codex", reason: "chosen" },
				});
				expect(ready.executorId).toBe("codex");
				ready.executorId = "claude-code";
				ready.version++;
				ready.metadata = {
					...ready.metadata,
					idleReassignment: {
						...(events.at(-1)?.input?.idleReassignment as object),
						to: "claude-code",
						version: ready.version,
					},
				};
				return ready as T;
			}
			if (
				args[5] === "start" &&
				work?.executorId !== env.TEDIX_AGENT_SESSION?.split(":")[0]
			)
				throw new CliReadError(
					"Assigned executor does not match the session",
					"CONFLICT",
				);
			return result;
		};
		// The target tool's runner on this machine is told at once.
		const target = {
			workspace: "acme",
			organization: "org_acme",
			executor: "claude-code",
			repo: "/fictional/repo",
			coordinated: false,
			acceptProposed: false,
			enabled: true,
		} as const;
		deps.runners = () => [target];
		const requests = join(dirname(dir), runnerKey(target), "dispatch-requests");
		mkdirSync(requests, { recursive: true });
		dirs.push(dirname(requests));
		const dispatcher = restart();
		await dispatcher.tick();
		expect(events.filter((event) => event.verb === "start")).toHaveLength(0);
		expect(existsSync(join(requests, ready.id))).toBe(true);
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		await dispatcher.tick();
		await dispatcher.drain();

		expect(
			events
				.filter((event) => event.verb === "edit")
				.map((event) => event.args[6]),
		).toEqual([ready.id, held.id]);
		const starts = events.filter(
			(event) => event.verb === "start" && event.args[4] === "work",
		);
		expect(starts).toHaveLength(1);
		expect(starts[0]?.args[6]).toBe(ready.id);
		expect(starts[0]?.env.TEDIX_AGENT_SESSION).toStartWith("claude-code:");
		const receipt = JSON.parse(
			readFileSync(join(dir, `${ready.id}-${ready.version}.json`), "utf8"),
		);
		expect(receipt).toMatchObject({
			attemptId: "fictional-attempt-1",
			outcome: "succeeded",
		});
		expect(pinned.executorId).toBe("codex");
		expect(held.executorId).toBe("codex");
		const log = readFileSync(join(dir, "dispatcher.log"), "utf8");
		expect(log).toContain(approvalReason);
		expect(log).toContain("Clef chose Claude Code");
	});

	it("clears a recorded limit backoff once a fresh reading shows quota above the near-limit", async () => {
		const { restart, deps, items, events, releases, dir, config } = fixture({
			executor: "codex",
		});
		const routing = join(dir, "routing.json");
		// Weekly pacing (codex reserve 45%) would hold this 22% reading on its
		// own; this case is only about the stale error backoff.
		writeFileSync(
			routing,
			JSON.stringify({
				...testRoutingPolicy,
				paceReservePercent: { codex: 0 },
			}),
		);
		config.routingConfig = routing;
		items.splice(1);
		items[0]!.metadata = { ...items[0]!.metadata, onlyExecutor: true };
		const now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		// One limit failure stored a multi-day backoff while the lane's own
		// native reading still showed quota left: the incident this guards.
		writeFileSync(
			join(dir, "budgets.state"),
			JSON.stringify({
				codex: {
					observedAt: now - 60_000,
					source: "error",
					backoffUntil: now + 3 * 24 * 60 * 60_000,
					consecutiveLimits: 1,
				},
			}),
		);
		deps.budgets = () => ({
			codex: {
				observedAt: now,
				source: "native",
				remainingPercent: 22,
				windows: [
					{
						name: "Weekly",
						usedPercent: 78,
						resetAt: now + 4 * 24 * 60 * 60_000,
					},
				],
			},
		});
		const budgets = () =>
			JSON.parse(readFileSync(join(dir, "budgets.state"), "utf8"));
		const dispatcher = restart();
		try {
			await dispatcher.tick();
			await until(() => releases.length === 1);
			releases[0]!();
			await dispatcher.drain();
			expect(budgets().codex.backoffUntil).toBeUndefined();
			expect(budgets().codex.consecutiveLimits).toBeUndefined();
			expect(budgets().codex.remainingPercent).toBe(22);
			const starts = events.filter(
				(event) => event.verb === "start" && event.args[4] === "agent",
			);
			expect(starts).toHaveLength(1);
			expect(starts[0]!.args).toContain("codex");
		} finally {
			clock.mockRestore();
		}
	});

	it("keeps the recorded backoff while a fresh reading stays at the near-limit", async () => {
		const { restart, deps, items, events, dir, config } = fixture({
			executor: "codex",
		});
		const routing = join(dir, "routing.json");
		writeFileSync(routing, JSON.stringify(testRoutingPolicy));
		config.routingConfig = routing;
		items.splice(1);
		items[0]!.metadata = { ...items[0]!.metadata, onlyExecutor: true };
		const now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const backAt = now + 3 * 24 * 60 * 60_000;
		writeFileSync(
			join(dir, "budgets.state"),
			JSON.stringify({
				codex: {
					observedAt: now - 60_000,
					source: "error",
					backoffUntil: backAt,
					consecutiveLimits: 1,
				},
			}),
		);
		deps.budgets = () => ({
			codex: {
				observedAt: now,
				source: "native",
				remainingPercent: 10,
				windows: [{ name: "Weekly", usedPercent: 90, resetAt: backAt }],
			},
		});
		const budgets = () =>
			JSON.parse(readFileSync(join(dir, "budgets.state"), "utf8"));
		const dispatcher = restart();
		try {
			await dispatcher.tick();
			await dispatcher.drain();
			expect(budgets().codex.backoffUntil).toBe(backAt);
			expect(events.some((event) => event.verb === "start")).toBe(false);
		} finally {
			clock.mockRestore();
		}
	});

	it.each(["quota", "backoff"])(
		"waits through routing %s pauses without reads and resumes when capacity returns",
		async (pause) => {
			const executor = pause === "quota" ? "claude-code" : "codex";
			const { restart, deps, items, events, releases, dir } = fixture({
				executor,
			});
			items.splice(1);
			// Only Work kept on its tool waits out a capacity pause; an unkept
			// item runs on the rule's next route instead.
			items[0]!.metadata = { ...items[0]!.metadata, onlyExecutor: true };
			let now = Date.now();
			const capacityUntil = now + 60 * 60_000;
			let capacityReturned = false;
			const clock = spyOn(Date, "now").mockImplementation(() => now);
			deps.budgets = () => ({
				[executor]: {
					observedAt: now,
					source: "native" as const,
					remainingPercent: capacityReturned
						? 90
						: pause === "quota"
							? 10
							: undefined,
					resetAt: capacityUntil,
					backoffUntil:
						pause === "backoff" && !capacityReturned
							? capacityUntil
							: undefined,
				},
			});
			const path = join(dir, `${item().id}-2.json`);
			const gets = () => events.filter((event) => event.verb === "get").length;
			const dispatcher = restart();
			try {
				for (let n = 1; n <= 3; n++) {
					await dispatcher.tick();
					await dispatcher.drain();
					expect(existsSync(path)).toBe(false);
					expect(
						events.some((event) =>
							["start", "heartbeat", "settle"].includes(event.verb),
						),
					).toBe(false);
					// The first hold reads the Work once to note it; later passes
					// of the same pause read nothing.
					expect(gets()).toBeLessThanOrEqual(1);
					now += 60_000 * 2 ** (n - 1);
				}
				capacityReturned = true;
				if (pause === "backoff") now = capacityUntil + 1;
				await dispatcher.tick();
				await until(() => releases.length === 1);
				releases[0]!();
				await dispatcher.drain();
				expect(JSON.parse(readFileSync(path, "utf8")).outcome).toBe(
					"succeeded",
				);
			} finally {
				clock.mockRestore();
			}
		},
	);

	it.each([
		["codex", "network.websocket_reachability: connection refused"],
		[
			"claude-code",
			"Claude reported a plugin error (review-plugin: load-failed)",
		],
	] as const)(
		"pauses %s pickup through pre-flight backoff and resumes after recovery",
		async (executor, reason) => {
			const { restart, deps, items, events, releases, dir } = fixture({
				executor,
			});
			items.splice(1);
			let now = Date.now();
			let healthy = false;
			const probe = spyOn(deps, "preflight").mockImplementation(async () =>
				healthy ? undefined : reason,
			);
			const clock = spyOn(Date, "now").mockImplementation(() => now);
			const dispatcher = restart();
			const path = join(dir, `${item().id}-2.json`);
			try {
				await dispatcher.tick();
				now += 29_999;
				await dispatcher.tick();
				expect(probe.mock.calls).toEqual([[executor, expect.any(String)]]);
				now++;
				await dispatcher.tick();
				now += 59_999;
				await dispatcher.tick();
				expect(probe).toHaveBeenCalledTimes(2);
				expect(
					events.some((event) =>
						["get", "readiness", "start", "settle"].includes(event.verb),
					),
				).toBe(false);
				expect(existsSync(path)).toBe(false);
				const log = readFileSync(join(dir, "dispatcher.log"), "utf8");
				expect(
					log.split("\n").filter((line) => line.includes(reason)),
				).toHaveLength(1);
				expect(log).toContain("executor-preflight-failed");

				healthy = true;
				now++;
				await dispatcher.tick();
				await until(() => releases.length === 1);
				releases[0]!();
				await dispatcher.drain();
				await dispatcher.tick();
				expect(probe).toHaveBeenCalledTimes(3);
				expect(
					events.filter(
						(event) => event.verb === "start" && event.args[4] === "work",
					),
				).toHaveLength(1);
				expect(JSON.parse(readFileSync(path, "utf8")).outcome).toBe(
					"succeeded",
				);
			} finally {
				probe.mockRestore();
				clock.mockRestore();
			}
		},
	);

	it("waits out a timed-out version probe without a failed run and logs it once", async () => {
		const { restart, deps, items, events, releases, dir } = fixture();
		items.splice(1);
		let busy = true;
		deps.available = (executor) =>
			busy && executor === "codex"
				? {
						available: false,
						transient: true,
						reason: "codex --version timed out twice",
					}
				: { available: true };
		const path = join(dir, `${item().id}-2.json`);
		const dispatcher = restart();
		for (let n = 1; n <= 4; n++) {
			await dispatcher.tick();
			await dispatcher.drain();
			expect(existsSync(path)).toBe(false);
		}
		expect(
			events.some((event) =>
				["get", "start", "comment", "settle"].includes(event.verb),
			),
		).toBe(false);
		const logged = readFileSync(join(dir, "dispatcher.log"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(
			logged.filter(
				(row) =>
					row.event === "executor-probe-slow" &&
					row.reason === "codex --version timed out twice",
			),
		).toHaveLength(1);
		expect(logged.some((row) => /fail/.test(row.event))).toBe(false);
		busy = false;
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		expect(JSON.parse(readFileSync(path, "utf8")).outcome).toBe("succeeded");
	});

	it.each(["research", "coding"] as const)(
		"leaves a %s lane's rejected verdict to the server instead of holding it locally",
		async (workKind) => {
			const { dispatcher, items, events, control, releases } = fixture();
			items.splice(1);
			items[0]!.workKind = workKind;
			control.history.data = [
				{
					id: "verdict-attempt",
					outcome: "rejected",
					metadata: {
						dispatchVersion: 2,
						laneResult: { outcome: "incomplete", remaining: "Gap found" },
					},
				},
			];
			await dispatcher.tick();
			// Admission is the server's call, so the dispatcher still asks.
			await until(() => releases.length === 1);
			releases[0]!();
			await dispatcher.drain();
			expect(events.filter((e) => e.verb === "start" && e.input)).toHaveLength(
				1,
			);
		},
	);
	it("retries native preparation timeouts after restart, including a legacy held receipt", async () => {
		const { dispatcher, restart, dir, items, events, control, releases } =
			fixture();
		items.splice(1);
		const path = join(dir, `${item().id}-2.json`);
		const budgetPath = join(dir, "budgets.state");
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		control.threadError = new DOMException(
			"The operation timed out.",
			"TimeoutError",
		);
		try {
			for (const [index, delay] of [60_000, 120_000, 240_000].entries()) {
				await dispatcher.tick();
				await dispatcher.drain();
				const saved = JSON.parse(readFileSync(path, "utf8"));
				expect(saved.held).not.toBe(true);
				expect(saved.attemptId).toBeUndefined();
				expect(saved.recheckAt).toBeUndefined();
				expect(control.threadSessions).toHaveLength(index + 1);
				expect(
					JSON.parse(readFileSync(budgetPath, "utf8")).codex,
				).toMatchObject({
					backoffKind: "preparation",
					backoffUntil: now + delay,
				});
				now += delay;
			}
			const legacy = JSON.parse(readFileSync(path, "utf8"));
			writeFileSync(
				path,
				JSON.stringify({
					...legacy,
					held: true,
					identicalFailures: 3,
					recheckAt: 0,
				}),
			);
			control.threadError = undefined;
			now--;
			const recovered = restart();
			await recovered.tick();
			await recovered.drain();
			expect(control.threadSessions).toHaveLength(3);
			expect(events.filter((e) => e.verb === "start" && e.input)).toHaveLength(
				0,
			);
			now++;
			await recovered.tick();
			await until(() => releases.length === 1);
			releases[0]!();
			await recovered.drain();
			expect(control.threadSessions).toHaveLength(4);
			expect(events.filter((e) => e.verb === "start" && e.input)).toHaveLength(
				1,
			);
			expect(JSON.parse(readFileSync(path, "utf8")).outcome).toBe("succeeded");
			expect(
				JSON.parse(readFileSync(budgetPath, "utf8")).codex.backoffUntil,
			).toBeUndefined();
		} finally {
			clock.mockRestore();
		}
	});
	it("routes Work and Checks around a runner waiting for identity approval", async () => {
		const { restart, config, dir, items, events, control, releases } =
			fixture();
		const routing = join(dir, "routing.json");
		writeFileSync(routing, JSON.stringify(testRoutingPolicy));
		config.routingConfig = routing;
		writeDispatcherHealthSource(dir, config);
		const queued = items.splice(1);
		queued[0]!.metadata = { executor: "codex", reviewStep: "check" };
		queued[1]!.metadata = { executor: "codex", onlyExecutor: true };
		control.agentStartError = new CliReadError(
			'External-agent bootstrap is waiting for owner approval 45fe93d1-eba1-4f72-bf95-36842a9693b7 for principal "codex-local-host": enrolling its identity is human-reserved.',
		);
		const dispatcher = restart();
		await dispatcher.tick();
		await dispatcher.drain();

		const first = items[0]!;
		const moves = () => events.filter((event) => event.verb === "edit");
		expect(moves().map((event) => event.args[6])).toEqual([first.id]);
		items.splice(0, 1, ...queued);
		await dispatcher.tick();
		await dispatcher.drain();
		expect(moves().map((event) => event.args[6])).toEqual([
			first.id,
			queued[0]!.id,
		]);
		for (let pass = 0; pass < 2; pass++) {
			await dispatcher.tick();
			await dispatcher.drain();
		}
		const starts = () =>
			events.filter(
				(event) => event.args[4] === "agent" && event.verb === "start",
			);
		expect(starts()).toHaveLength(1);
		expect(starts()[0]?.args.slice(0, 4)).toEqual([
			"--workspace",
			"acme",
			"--organization",
			"org_acme",
		]);
		expect(moves()).toHaveLength(2);
		for (const event of moves()) {
			expect(event.input).toMatchObject({
				executorReference: { type: "external_agent", id: "claude-code" },
				idleReassignment: {
					fromExecutor: "codex",
					routingPick: { decider: "Clef", executor: "claude-code" },
				},
			});
		}
		const log = readFileSync(join(dir, "dispatcher.log"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(
			log.filter((row) => row.event === "runner-identity-blocked"),
		).toHaveLength(1);
		expect(
			log.filter((row) => row.event === "preparation-deferred"),
		).toHaveLength(0);

		const healthRoot = join(dir, "health");
		const healthLane = join(healthRoot, "dispatchers", "codex");
		mkdirSync(healthLane, { recursive: true });
		writeFileSync(
			join(healthLane, "health-source.json"),
			readFileSync(join(dir, "health-source.json")),
		);
		expect(
			collectDispatcherHealth({ TEDIX_CONFIG_DIR: healthRoot })[0]?.topReason,
		).toEqual({
			reason: "Approve runner identity for Codex",
			count: 1,
		});

		expect(
			peerDispatcherIdentityApprovals(
				join(healthLane, "..", "claude"),
				config.scope,
			),
		).toEqual({ codex: "Approve runner identity for Codex" });

		// A restart resumes the same enrollment before it prepares pinned Work.
		items.splice(0, 1);
		control.agentStartError = undefined;
		const recovered = restart();
		await recovered.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await recovered.drain();
		expect(events.filter((event) => event.verb === "enroll")).toHaveLength(1);
		expect(starts()).toHaveLength(2);
		expect(
			JSON.parse(readFileSync(join(dir, "health-source.json"), "utf8"))
				.identityApprovals,
		).toEqual({});
	});

	it("reconciles bootstrap admission without holding while owner approval is pending", async () => {
		const { dispatcher, dir, items, events, control } = fixture();
		items.splice(1);
		const path = join(dir, `${item().id}-2.json`);
		for (let n = 1; n <= 4; n++) {
			control.startError = new CliReadError(
				'Tedix CLI read failed (exit 1): Error: External-agent bootstrap is waiting for owner approval 45fe93d1-eba1-4f72-bf95-36842a9693b7 for principal "claude-code-local-host": issuing its credential is human-reserved.',
			);
			await dispatcher.tick();
			await dispatcher.drain();
			const saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved.admissionState).toBe("not_sent");
			expect(saved.held).not.toBe(true);
			expect(saved.phase).toBe("deferred");
			saved.recheckAt = 0;
			saved.retryDeadlineAt = 0;
			writeFileSync(path, JSON.stringify(saved));
		}
		expect(events.filter((e) => e.verb === "start" && e.input)).toHaveLength(4);
		expect(events.filter(isWorkNote)).toHaveLength(0);
	});
	it.each(["recovered", "offline", "expired", "foreign", "settled"])(
		"retains offline proof until %s without relaunching",
		async (state) => {
			const { dispatcher, restart, dir, items, events, releases, control } =
				fixture();
			items.splice(1);
			items[0]!.workKind = "coding";
			control.proofError = new LaneCommitFetchError("offline");
			await dispatcher.tick();
			await until(() => releases.length === 1);
			releases[0]!();
			await dispatcher.drain();
			const path = join(dir, `${item().id}-2.json`);
			let saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved).toMatchObject({
				phase: "settling",
				outcome: "succeeded",
				attemptId: "fictional-attempt",
				// A Codex run also keeps its structured result file after the final message.
				pendingCommitProof: expect.stringContaining(
					`Result recorded in OS.\nTEDIX_LANE_RESULT ${JSON.stringify(completedResult())}\n{`,
				),
			});
			expect(events.filter((e) => e.verb === "settle")).toHaveLength(0);
			expect(control.cleanups).toBe(0);
			control.history.data = [
				{
					id: saved.attemptId,
					externalSessionKey:
						state === "foreign" ? "codex:foreign" : saved.session,
					outcome: state === "settled" ? "succeeded" : null,
					expiresAt: new Date(
						Date.now() + (state === "expired" ? -300000 : 300000),
					).toISOString(),
				},
			];
			if (state === "recovered") {
				control.proofError = undefined;
				control.commits = ["b".repeat(40)];
			}
			const checks = state === "offline" ? 7 : 1;
			for (let n = 0; n < checks; n++) {
				saved.recheckAt = 0;
				writeFileSync(path, JSON.stringify(saved));
				await restart().tick();
				saved = JSON.parse(readFileSync(path, "utf8"));
			}
			if (state === "foreign") {
				// An unavailable fence holds this receipt without stopping the pass.
				expect(saved).toMatchObject({
					phase: "settling",
					settlementCheckFailures: 1,
				});
				expect(saved.recheckAt).toBeGreaterThan(Date.now());
				expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
					"Retained settlement fence is unavailable",
				);
			}
			expect(releases).toHaveLength(1);
			expect(events.filter((e) => e.verb === "settle")).toHaveLength(
				state === "recovered" ? 1 : 0,
			);
			expect(events.filter((e) => e.verb === "heartbeat")).toHaveLength(
				state === "offline" ? checks + 1 : state === "recovered" ? 2 : 1,
			);
			if (state === "recovered") {
				expect(saved.phase).toBe("settled");
				expect(saved.commits).toEqual(control.commits);
				expect(saved.pendingCommitProof).toBeUndefined();
				expect(control.cleanups).toBe(1);
			}
			if (state === "offline") expect(saved.retries).toBeUndefined();
		},
	);
	it("holds a revision with a recorded result until the Work changes", async () => {
		const { dispatcher, dir, items, events, control } = fixture();
		items.splice(1);
		control.history.data = [
			{
				id: "recorded-attempt",
				externalSessionKey: "codex:another-session",
				outcome: "succeeded",
				metadata: { dispatchVersion: 2 },
			},
		];
		await dispatcher.tick();
		await dispatcher.drain();
		const path = join(dir, `${item().id}-2.json`);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved.held).toBe(true);
		expect(saved.note).toContain(
			"Attempt recorded-attempt already recorded a succeeded result",
		);
		saved.recheckAt = 0;
		saved.retryDeadlineAt = Date.now() - 1;
		writeFileSync(path, JSON.stringify(saved));
		const reads = () =>
			events.filter((e) => ["get", "attempts"].includes(e.verb)).length;
		const before = reads();
		for (let pass = 0; pass < 3; pass++) await dispatcher.tick();
		await dispatcher.drain();
		// One read records the hold on the Work; the history is not read again.
		expect(reads()).toBe(before + 1);
		expect(events.filter((e) => e.verb === "edit").map((e) => e.input)).toEqual(
			[
				{
					expectedWorkItemVersion: 2,
					laneDispatch: {
						state: "held",
						reason:
							"An earlier run already recorded a result for this version of the task, so no agent starts it again.",
						note: saved.note,
					},
				},
			],
		);
		expect(events.filter((e) => e.verb === "interaction-create")).toHaveLength(
			1,
		);
		expect(events.some((e) => e.verb === "start" && e.args[4] === "work")).toBe(
			false,
		);
		expect(events.filter(isWorkNote)).toHaveLength(0);
	});
	it("sends the full any-local executor set to server-side discovery", async () => {
		const { dispatcher, events, releases } = fixture({ executor: "any-local" });
		await dispatcher.tick();
		await until(() => releases.length === 3);
		expect(events.find((e) => e.verb === "list")?.input?.executor).toEqual([
			"codex",
			"claude-code",
			"cursor",
			"antigravity",
			"opencode",
			"devin",
			"thread-host",
			"tedi",
			"any-local",
		]);
		for (const release of releases) release();
		await dispatcher.drain();
	});
	it.each(["landed", "missing", "unavailable"])(
		"settles coding Work with %s commit proof",
		async (proof) => {
			const { dispatcher, items, control, events, releases, dir } = fixture();
			items.splice(1);
			items[0]!.workKind = "coding";
			if (proof === "landed")
				control.commits = ["b".repeat(40), "c".repeat(40)];
			if (proof === "unavailable")
				control.proofError = new Error("origin/main unavailable");
			await dispatcher.tick();
			await until(() => releases.length === 1);
			releases[0]!();
			await dispatcher.drain();
			const settlement = events.find((e) => e.verb === "settle")!;
			expect(settlement.args[settlement.args.indexOf("--outcome") + 1]).toBe(
				proof === "landed" ? "succeeded" : "failed",
			);
			if (proof === "landed") {
				expect(settlement.input?.settlement).toEqual({
					mode: "commit",
					commitShas: control.commits,
				});
				expect(events.some((event) => event.verb === "evidence")).toBe(false);
			} else expect(settlement.input?.settlement).toBeUndefined();
			const receipt = JSON.parse(
				readFileSync(join(dir, `${item().id}-2.json`), "utf8"),
			);
			if (proof === "missing")
				expect(receipt.note).toContain("No landed commit SHA on origin/main");
		},
	);

	it.each([
		"installed",
		"workspace",
		"app",
		"revision",
		"revisionId",
		"currentPointer",
		"revisionApp",
		"organization",
		"archived",
		"entry",
		"codeRevision",
		"codeRevisionId",
		"noCode",
		"noClient",
		"attempt",
		"uri",
		"missingEvidence",
		"noContract",
		"invalidContract",
		"incompleteResult",
		"git",
		"ledgerUnavailable",
		"ledgerTruncated",
		"discoveryUnavailable",
		"appUnavailable",
		"codeUnavailable",
		"malformedRead",
		"denied",
		"missingTool",
		"restart",
	])("checks installed runtime app proof: %s", async (scenario) => {
		const {
			dispatcher,
			restart,
			items,
			control,
			events,
			releases,
			briefs,
			dir,
		} = fixture();
		items.splice(1);
		items[0]!.workKind = "coding";
		const app = {
			workspaceId: "66666666-6666-4666-8666-666666666666",
			gadgetId: "77777777-7777-4777-8777-777777777777",
			revision: 4,
			revisionId: "88888888-8888-4888-8888-888888888888",
		};
		const other = "99999999-9999-4999-8999-999999999999";
		items[0]!.metadata = {
			...items[0]!.metadata,
			...(scenario === "noContract"
				? {}
				: {
						artifactKind: "runtime_app_revision",
						artifactRuntimeApp:
							scenario === "invalidContract" ? { ...app, revision: 0 } : app,
					}),
		};
		const evidenceId = "55555555-5555-4555-8555-555555555555";
		control.evidence.data =
			scenario === "missingEvidence" || scenario === "ledgerTruncated"
				? []
				: [
						{
							id: evidenceId,
							attemptId:
								scenario === "attempt" ? "other-attempt" : "fictional-attempt",
							kind: "runtime_app_revision",
							uri:
								scenario === "uri"
									? runtimeAppEvidenceUri({ ...app, workspaceId: other })
									: runtimeAppEvidenceUri(app),
						},
					];
		if (scenario === "ledgerUnavailable")
			control.evidenceError = new Error("gateway unavailable");
		if (scenario === "ledgerTruncated")
			control.evidence.nextCursor = "next-page";
		if (scenario === "git") control.commits = ["c".repeat(40)];
		if (scenario === "incompleteResult")
			control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(items[0]!), outcome: "incomplete", remaining: "App tests remain" })}`;
		let unavailableCode = scenario === "restart";
		control.appRead = (source) => {
			if (source.includes("discover.search")) {
				if (scenario === "discoveryUnavailable")
					throw new Error("discovery unavailable");
				const tool = source.includes('"get_os_gadget"')
					? "get_os_gadget"
					: "gadgets_get_code";
				return {
					tools:
						scenario === "missingTool"
							? []
							: [
									{
										tool,
										callable: `os.${tool}`,
										authorized: true,
										schemaFreshness: {
											sourceRef: `osWorkspaces/gadgets/${tool === "get_os_gadget" ? "get" : "getCode"}`,
										},
									},
								],
				};
			}
			expect(source).toContain(
				JSON.stringify({
					workspaceId: app.workspaceId,
					gadgetId: app.gadgetId,
				}),
			);
			expect(source).not.toContain(`"revisionId":`);
			if (source.includes("os.get_os_gadget(")) {
				if (scenario === "appUnavailable") throw new Error("app unavailable");
				if (scenario === "malformedRead") return {};
				if (scenario === "denied")
					return {
						defined: true,
						status: 403,
						code: "FORBIDDEN",
						message: "denied",
					};
				return {
					gadget: {
						id: scenario === "app" ? other : app.gadgetId,
						workspaceId: scenario === "workspace" ? other : app.workspaceId,
						status: scenario === "archived" ? "archived" : "active",
						organizationId: "fictional-org",
						currentRevisionId:
							scenario === "currentPointer" ? other : app.revisionId,
					},
					currentRevision: {
						id: scenario === "revisionId" ? other : app.revisionId,
						gadgetId: scenario === "revisionApp" ? other : app.gadgetId,
						organizationId:
							scenario === "organization" ? "other-org" : "fictional-org",
						revision: scenario === "revision" ? 5 : app.revision,
						manifest: {
							entry:
								scenario === "entry" ? "tedix:app/work" : "tedix:runtime/v1",
						},
					},
				};
			}
			if (scenario === "codeUnavailable" || unavailableCode)
				throw new Error("code unavailable");
			return {
				code:
					scenario === "noCode"
						? null
						: {
								revisionId:
									scenario === "codeRevisionId" ? other : app.revisionId,
								revision: scenario === "codeRevision" ? 5 : app.revision,
								codeLength: 10,
								hasServer: true,
								hasClient: scenario !== "noClient",
							},
			};
		};
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		if (scenario === "restart") {
			expect(events.some((event) => event.verb === "settle")).toBe(false);
			const path = join(dir, `${items[0]!.id}-2.json`);
			const saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved.runtimeAppArtifact).toEqual(app);
			control.history.data = [
				{
					id: saved.attemptId,
					externalSessionKey: saved.session,
					outcome: null,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
				},
			];
			writeFileSync(path, JSON.stringify({ ...saved, recheckAt: 0 }));
			unavailableCode = false;
			const resumed = restart();
			await resumed.tick();
			await resumed.drain();
			expect(
				events.filter(
					(event) => event.verb === "start" && event.args[4] === "work",
				),
			).toHaveLength(1);
		}
		const settlement = events.find((event) => event.verb === "settle");
		const unavailable = [
			"ledgerUnavailable",
			"ledgerTruncated",
			"discoveryUnavailable",
			"appUnavailable",
			"codeUnavailable",
			"malformedRead",
			"denied",
			"missingTool",
		].includes(scenario);
		if (unavailable) {
			expect(settlement).toBeUndefined();
			const receipt = JSON.parse(
				readFileSync(join(dir, `${items[0]!.id}-2.json`), "utf8"),
			);
			expect(receipt.phase).toBe("settling");
			expect(receipt.pendingCommitProof).toBeDefined();
		} else {
			expect(settlement!.args[settlement!.args.indexOf("--outcome") + 1]).toBe(
				["installed", "git", "restart"].includes(scenario)
					? "succeeded"
					: scenario === "incompleteResult"
						? "rejected"
						: "failed",
			);
		}
		if (scenario === "installed") {
			expect(settlement!.args).not.toContain("--commit");
			expect(settlement!.input).toMatchObject({
				settlement: {
					mode: "runtime_app_revision",
					...app,
					evidenceId,
					evidenceUri: runtimeAppEvidenceUri(app),
				},
			});
			expect(briefs[0]).toContain("--evidence-kind runtime_app_revision");
			expect(events.find(requestsCompletion)?.env.TEDIX_AGENT_SESSION).toBe(
				settlement!.env.TEDIX_AGENT_SESSION,
			);
		}
		if (
			["git", "noContract", "invalidContract", "incompleteResult"].includes(
				scenario,
			)
		)
			expect(
				events.some(
					(event) => event.args[4] === "code" || event.verb === "evidence",
				),
			).toBe(false);
	});

	it("settles coding Work from completed skill revision evidence attributed to its Attempt", async () => {
		const { dispatcher, items, control, events, releases } = fixture();
		items.splice(1);
		items[0]!.workKind = "coding";
		items[0]!.metadata = {
			...items[0]!.metadata,
			artifactKind: "skill_revision",
			artifactSkillId: "66666666-6666-4666-8666-666666666666",
			artifactSkillRevision: 3,
		};
		const runId = "44444444-4444-4444-8444-444444444444";
		control.evidence.data = [
			{
				id: "55555555-5555-4555-8555-555555555555",
				attemptId: "fictional-attempt",
				kind: "skill_revision",
				uri: `skill://runs/${runId}`,
			},
		];
		control.skillRun = {
			runId,
			status: "completed",
			skillId: "66666666-6666-4666-8666-666666666666",
			skillRevision: 3,
			workItemId: null,
		};
		control.skill = {
			id: "66666666-6666-4666-8666-666666666666",
			lifecycleState: "active",
			tediId: null,
		};
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const settlement = events.find((event) => event.verb === "settle")!;
		expect(settlement.args[settlement.args.indexOf("--outcome") + 1]).toBe(
			"succeeded",
		);
		expect(settlement.args).not.toContain("--commit");
		expect(settlement.input).toMatchObject({
			settlement: {
				mode: "skill_revision",
				evidenceId: "55555555-5555-4555-8555-555555555555",
				evidenceUri: `skill://runs/${runId}`,
				skillId: "66666666-6666-4666-8666-666666666666",
				skillRevision: 3,
				skillRunId: runId,
			},
		});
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

	it("does not use a skill run linked to another Work Item", async () => {
		const { dispatcher, items, control, events, releases } = fixture();
		items.splice(1);
		items[0]!.workKind = "coding";
		items[0]!.metadata = {
			...items[0]!.metadata,
			artifactKind: "skill_revision",
			artifactSkillId: "66666666-6666-4666-8666-666666666666",
			artifactSkillRevision: 3,
		};
		const runId = "44444444-4444-4444-8444-444444444444";
		control.evidence.data = [
			{
				id: "55555555-5555-4555-8555-555555555555",
				attemptId: "fictional-attempt",
				kind: "skill_revision",
				uri: `skill://runs/${runId}`,
			},
		];
		control.skillRun = {
			runId,
			status: "completed",
			skillId: "66666666-6666-4666-8666-666666666666",
			skillRevision: 3,
			workItemId: item(2).id,
		};
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const settlement = events.find((event) => event.verb === "settle")!.args;
		expect(settlement[settlement.indexOf("--outcome") + 1]).toBe("failed");
	});

	it("does not settle from an ephemeral draft skill run", async () => {
		const { dispatcher, items, control, events, releases } = fixture();
		items.splice(1);
		items[0]!.workKind = "coding";
		items[0]!.metadata = {
			...items[0]!.metadata,
			artifactKind: "skill_revision",
			artifactSkillId: "66666666-6666-4666-8666-666666666666",
			artifactSkillRevision: 3,
		};
		const runId = "44444444-4444-4444-8444-444444444444";
		control.evidence.data = [
			{
				id: "55555555-5555-4555-8555-555555555555",
				attemptId: "fictional-attempt",
				kind: "skill_revision",
				uri: `skill://runs/${runId}`,
			},
		];
		control.skillRun = {
			runId,
			status: "completed",
			skillId: "66666666-6666-4666-8666-666666666666",
			skillRevision: 3,
			workItemId: null,
		};
		control.skill = {
			id: "66666666-6666-4666-8666-666666666666",
			lifecycleState: "draft",
			tediId: null,
		};
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const settlement = events.find((event) => event.verb === "settle")!.args;
		expect(settlement[settlement.indexOf("--outcome") + 1]).toBe("failed");
	});

	it("does not settle from a different active organization skill", async () => {
		const { dispatcher, items, control, events, releases } = fixture();
		items.splice(1);
		items[0]!.workKind = "coding";
		items[0]!.metadata = {
			...items[0]!.metadata,
			artifactKind: "skill_revision",
			artifactSkillId: "77777777-7777-4777-8777-777777777777",
			artifactSkillRevision: 3,
		};
		const runId = "44444444-4444-4444-8444-444444444444";
		control.evidence.data = [
			{
				id: "55555555-5555-4555-8555-555555555555",
				attemptId: "fictional-attempt",
				kind: "skill_revision",
				uri: `skill://runs/${runId}`,
			},
		];
		control.skillRun = {
			runId,
			status: "completed",
			skillId: "66666666-6666-4666-8666-666666666666",
			skillRevision: 3,
			workItemId: null,
		};
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const settlement = events.find((event) => event.verb === "settle")!.args;
		expect(settlement[settlement.indexOf("--outcome") + 1]).toBe("failed");
		expect(
			events.some(
				(event) => event.verb === "show" && event.args[6] !== options.rules,
			),
		).toBe(false);
	});

	it("rejects permanently missing skill-run evidence instead of retaining the Attempt", async () => {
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
				attemptId: "fictional-attempt",
				kind: "skill_revision",
				uri: "skill://runs/44444444-4444-4444-8444-444444444444",
			},
		];
		control.skillRunError = new CliReadError("run not found", "NOT_FOUND", 404);
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const settlement = events.find((event) => event.verb === "settle")!.args;
		expect(settlement[settlement.indexOf("--outcome") + 1]).toBe("failed");
	});

	it("keeps landed-commit validation for coding Work without a skill artifact declaration", async () => {
		const { dispatcher, items, control, events, releases } = fixture();
		items.splice(1);
		items[0]!.workKind = "coding";
		control.evidence.data = [
			{
				id: "55555555-5555-4555-8555-555555555555",
				attemptId: "fictional-attempt",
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
		expect(events.some((event) => event.verb === "evidence")).toBe(false);
	});

	it.each(["failed", "expired"])(
		"holds lost admission responses until canonical history retires the Attempt as %s",
		async (outcome) => {
			const { restart, deps, dir, items, events, control, releases } = fixture({
				refuse: true,
			});
			items.splice(1);
			control.startError = new Error("Tedix CLI read deadline elapsed");
			const cli = deps.cli!;
			deps.cli = async (args, env) => {
				if (args[4] === "work" && args[5] === "start")
					control.history.nextCursor = "older-page";
				return cli(args, env);
			};
			const dispatcher = restart();
			const path = join(dir, `${item().id}-2.json`);
			const retry = async () => {
				const saved = JSON.parse(readFileSync(path, "utf8"));
				saved.recheckAt = 0;
				writeFileSync(path, JSON.stringify(saved));
				await dispatcher.tick();
				await dispatcher.drain();
			};
			await dispatcher.tick();
			await dispatcher.drain();
			expect(JSON.parse(readFileSync(path, "utf8")).admissionState).toBe(
				"unknown",
			);
			control.startError = undefined;
			control.history.nextCursor = "older-page";
			await retry();
			control.history.nextCursor = null;
			control.history.data = [
				{
					id: "lost-attempt",
					outcome: null,
					expiresAt: "2020-01-01T00:00:00.000Z",
					metadata: { dispatchVersion: 2 },
				},
			];
			await retry();
			expect(events.filter((e) => e.verb === "start" && e.input)).toHaveLength(
				1,
			);
			expect(releases).toHaveLength(0);
			// Lease expiry alone is insufficient; the server must retire the Attempt.
			control.history.data[0]!.outcome = outcome;
			const saved = JSON.parse(readFileSync(path, "utf8"));
			control.history.data[0]!.externalSessionKey = saved.session;
			saved.recheckAt = 0;
			writeFileSync(path, JSON.stringify(saved));
			await dispatcher.tick();
			const recovered = JSON.parse(readFileSync(path, "utf8"));
			recovered.recheckAt = 0;
			writeFileSync(path, JSON.stringify(recovered));
			await dispatcher.tick();
			await until(() => releases.length === 1);
			releases[0]!();
			await dispatcher.drain();
			expect(events.filter((e) => e.verb === "start" && e.input)).toHaveLength(
				2,
			);
		},
	);
	it.each([true, false])(
		"discards legacy retry windows and checks admission with current readiness=%s",
		async (ready) => {
			const { dispatcher, dir, items, control, releases, events } = fixture();
			items.splice(1);
			const path = join(dir, `${item().id}-2.json`);
			writeFileSync(
				path,
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "deferred",
					outcome: "failed",
					admissionState: "rejected",
					admissionFailure:
						"The organization's tool policy could not be verified",
					held: true,
					identicalFailures: 3,
					retries: 3,
					retryAt: Date.now() + 30 * 60_000,
					retryDeadlineAt: Date.now() + 30 * 60_000,
				}),
			);
			control.readiness = {
				ready,
				reasons: ready
					? []
					: [{ detail: "approval_blocked: Missing approval risk:high" }],
			};
			await dispatcher.tick();
			if (ready) {
				await until(() => releases.length === 1);
				releases[0]!();
			}
			await dispatcher.drain();
			expect(events.filter((e) => e.verb === "start" && e.input)).toHaveLength(
				ready ? 1 : 0,
			);
			expect(JSON.parse(readFileSync(path, "utf8")).held).not.toBe(true);
		},
	);
	it.each([
		() => ({ admissionState: "unknown" }),
		() => ({
			attemptId: "retained-attempt",
			session: "codex:retained",
			executorKey: "retained",
		}),
	])(
		"preserves admission holds with a live or unknown fence: %j",
		async (createFence) => {
			const fence = createFence();
			const { dispatcher, dir, items, events, releases } = fixture();
			items.splice(1);
			writeFileSync(
				join(dir, `${item().id}-2.json`),
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "deferred",
					admissionState: "rejected",
					admissionFailure: "Earlier admission failed",
					held: true,
					retryDeadlineAt: Date.now() - 1,
					...fence,
				}),
			);
			await dispatcher.tick();
			await dispatcher.drain();
			expect(releases).toHaveLength(0);
			expect(events.filter((e) => e.verb === "start" && e.input)).toHaveLength(
				0,
			);
		},
	);
	it.each(["typed", "wrapped"])(
		"backs off %s start refusals even when readiness passes",
		async (kind) => {
			const f = fixture();
			f.items.splice(1);
			f.control.startError =
				kind === "typed"
					? new CliReadError(
							"NOT_ELIGIBLE: stale_specification",
							"CONFLICT",
							409,
						)
					: new Error(
							"Tedix CLI read failed (exit 2): CONFLICT: NOT_ELIGIBLE: stale_specification",
						);
			let now = Date.now();
			const clock = spyOn(Date, "now").mockImplementation(() => now);
			const path = join(f.dir, `${f.items[0]!.id}-${f.items[0]!.version}.json`);
			const read = () => JSON.parse(readFileSync(path, "utf8"));
			try {
				for (const minutes of [10, 20]) {
					const runner = f.restart();
					await runner.tick();
					await runner.drain();
					expect(read().admissionRetryAt).toBe(now + minutes * 60_000);
					expect(read().admissionState).toBe(
						kind === "typed" ? "rejected" : "not_sent",
					);
					f.events.length = 0;
					now += minutes * 60_000 - 1;
					const restarted = f.restart();
					await restarted.tick();
					await restarted.drain();
					expect(
						f.events.filter((event) => event.verb === "start" && event.input),
					).toHaveLength(0);
					now++;
				}
				expect(f.releases).toHaveLength(0);
			} finally {
				clock.mockRestore();
			}
		},
	);
	it("backs off admission refusals across restarts and resets on a Work version change", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.readiness = {
			ready: false,
			reasons: [
				"purpose",
				"approval",
				"dependencies",
				"budget",
				"capability",
			].map((gate) => ({ detail: `${gate}_blocked` })),
		};
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const read = () =>
			JSON.parse(
				readFileSync(
					join(f.dir, `${f.items[0]!.id}-${f.items[0]!.version}.json`),
					"utf8",
				),
			);
		const blockedLines = () =>
			readFileSync(join(f.dir, "dispatcher.log"), "utf8")
				.split("\n")
				.filter((line) =>
					/Admission not ready:|Complete Attempt history is unavailable/.test(
						line,
					),
				);
		try {
			for (const [index, minutes] of [10, 20, 40, 60, 60].entries()) {
				const runner = f.restart();
				await runner.tick();
				await runner.drain();
				expect(read().admissionRefusals).toBe(index + 1);
				expect(read().admissionRetryAt).toBe(now + minutes * 60_000);
				expect(blockedLines()).toHaveLength(index + 1);
				f.events.length = 0;
				now += minutes * 60_000 - 1;
				const restarted = f.restart();
				for (let pass = 0; pass < 3; pass++) {
					await restarted.tick();
					await restarted.drain();
				}
				expect(
					f.events.filter((event) =>
						["get", "attempts", "readiness"].includes(event.verb),
					),
				).toEqual([]);
				expect(blockedLines()).toHaveLength(index + 1);
				now++;
				f.control.history.nextCursor = "incomplete";
			}
			now--;
			expect(read().admissionRetryAt).toBeGreaterThan(now);
			f.items[0]!.version++;
			await f.dispatcher.tick();
			await f.dispatcher.drain();
			expect(read().admissionRefusals).toBe(1);
			expect(read().admissionRetryAt).toBe(now + 10 * 60_000);
			expect(blockedLines()).toHaveLength(6);
			expect(f.releases).toHaveLength(0);
		} finally {
			clock.mockRestore();
		}
	});
	it("allows a changed Work revision without waiting for the old revision's retry deadline", async () => {
		const { dispatcher, items, control, releases } = fixture({ refuse: true });
		items.splice(1);
		await dispatcher.tick();
		await dispatcher.drain();
		items[0]!.version++;
		control.startError = undefined;
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
	});
	it("skips native preparation across blocked dependency scans, then admits once when it clears", async () => {
		const f = fixture();
		f.items.splice(1);
		const provision = spyOn(f.deps, "provision");
		const dispatcher = f.restart();
		f.control.readiness = {
			ready: false,
			reasons: [{ detail: "Blocked by fictional dependency" }],
			gates: [
				{
					gate: "dependencies",
					evaluation: "failed",
					detail: "Blocked by fictional dependency",
				},
			],
		};
		const starts = () => f.events.filter((event) => event.verb === "start");
		const logs = () =>
			readFileSync(join(f.dir, "dispatcher.log"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
		for (let scan = 0; scan < 3; scan++) {
			await dispatcher.tick();
			await dispatcher.drain();
		}
		expect(provision).not.toHaveBeenCalled();
		expect(f.control.threadSessions).toEqual([]);
		expect(starts()).toEqual([]);
		expect(existsSync(join(f.dir, "runs", `${item(1).id}-2`))).toBe(false);
		expect(logs().filter((row) => row.event === "routed")).toHaveLength(0);
		expect(
			logs().filter((row) => row.reason === "Blocked by fictional dependency"),
		).toHaveLength(1);

		f.control.readiness = {
			ready: true,
			reasons: [],
			gates: [{ gate: "dependencies", evaluation: "passed" }],
		};
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		await dispatcher.tick();
		expect(provision).toHaveBeenCalledTimes(1);
		expect(f.control.threadSessions).toHaveLength(1);
		const admission = starts().filter((event) => event.input);
		expect(admission).toHaveLength(1);
		expect(logs().filter((row) => row.event === "routed")).toHaveLength(1);
		expect(admission[0]!.env).toMatchObject({
			TEDIX_AGENT_SESSION: expect.stringMatching(/^codex:/),
			TEDIX_EXTERNAL_AGENT: "local-acme",
		});
		expect(
			f.events.filter((event) => event.verb === "readiness").at(-1)!.env,
		).toMatchObject(admission[0]!.env);
		f.releases[0]!();
		await dispatcher.drain();
	});
	it("logs a route once across preparation retries and again when Work changes", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.provisionError = new Error("Temporary checkout failure");
		const dispatcher = f.restart();
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const routes = () =>
			readFileSync(join(f.dir, "dispatcher.log"), "utf8")
				.split("\n")
				.filter((line) => line.includes('"event":"routed"'));
		try {
			for (let retry = 0; retry < 2; retry++) {
				await dispatcher.tick();
				await dispatcher.drain();
				now += 60_001;
			}
			expect(routes()).toHaveLength(1);
			expect(
				f.events.filter((event) => event.verb === "readiness"),
			).toHaveLength(2);
			f.items[0]!.version++;
			f.control.provisionError = undefined;
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			expect(routes()).toHaveLength(2);
			f.releases[0]!();
			await dispatcher.drain();
		} finally {
			clock.mockRestore();
		}
	});
	it("stops before admission when the owner revises Work during preparation, then admits the new revision", async () => {
		const { dispatcher, dir, items, control, events, releases } = fixture();
		items.splice(1);
		let openGate!: () => void;
		control.preparationGate = {
			itemId: item(1).id,
			open: new Promise<void>((done) => {
				openGate = done;
			}),
		};
		const starts = () =>
			events.filter((e) => e.verb === "start" && e.args[4] === "work");
		await dispatcher.tick();
		await until(() =>
			events.some(
				(e) => e.verb === "runner-rules-skill" && e.input?.ifActiveRevision,
			),
		);
		await new Promise((done) => setTimeout(done, 10));
		// The owner edits the brief while the native thread is still starting.
		items[0]!.version = 3;
		await dispatcher.tick();
		expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
			"Already preparing or running here",
		);
		openGate();
		await dispatcher.drain();
		expect(starts()).toHaveLength(0);
		expect(events.filter((e) => e.verb === "settle")).toHaveLength(0);
		expect(
			JSON.parse(readFileSync(join(dir, `${item(1).id}-2.json`), "utf8")),
		).toMatchObject({ phase: "deferred", admissionState: "not_sent" });
		expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
			'"event":"superseded"',
		);
		control.preparationGate = undefined;
		await dispatcher.tick();
		await until(() => releases.length === 1);
		expect(starts()).toHaveLength(1);
		expect(starts()[0]!.input?.metadata).toMatchObject({ dispatchVersion: 3 });
		releases[0]!();
		await dispatcher.drain();
	});
	it.each(["re-read", "admission"])(
		"stops cleanly when Work moves to another tool during preparation (%s)",
		async (stage) => {
			const { dispatcher, dir, items, control, events } = fixture();
			items.splice(1);
			let openGate!: () => void;
			control.preparationGate = {
				itemId: item(1).id,
				open: new Promise<void>((done) => {
					openGate = done;
				}),
			};
			await dispatcher.tick();
			await until(() =>
				events.some(
					(e) => e.verb === "runner-rules-skill" && e.input?.ifActiveRevision,
				),
			);
			// Reassignment keeps the Work version.
			if (stage === "re-read") items[0]!.metadata = { executor: "claude-code" };
			else
				control.startError = new CliReadError(
					"Work is assigned to claude-code; the verified session reports codex",
					"CONFLICT",
				);
			openGate();
			await dispatcher.drain();
			expect(events.filter((e) => e.verb === "start" && e.input)).toHaveLength(
				stage === "re-read" ? 0 : 1,
			);
			expect(events.filter((e) => e.verb === "settle")).toHaveLength(0);
			expect(
				JSON.parse(readFileSync(join(dir, `${item(1).id}-2.json`), "utf8")),
			).toMatchObject({
				phase: "deferred",
				outcome: "cancelled",
				admissionState: stage === "re-read" ? "not_sent" : "rejected",
				note: expect.stringContaining("Work moved from codex to claude-code"),
			});
			expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
				'"event":"superseded"',
			);
		},
	);
	it("does not admit prepared Work after a refreshed pre-flight fails", async () => {
		const { restart, deps, dir, items, control, events, releases } = fixture();
		items.splice(1);
		let now = Date.now();
		let failure: string | undefined;
		deps.preflight = async () => failure;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const gate = Promise.withResolvers<void>();
		control.preparationGate = { itemId: item(1).id, open: gate.promise };
		const dispatcher = restart();
		const starts = () =>
			events.filter((e) => e.verb === "start" && e.args[4] === "work");
		try {
			await dispatcher.tick();
			await until(() => control.threadSessions.length === 1);
			now += 5 * 60_000;
			failure = "Codex network check failed";
			await dispatcher.tick();
			gate.resolve();
			await dispatcher.drain();
			expect(starts()).toHaveLength(0);
			const receipt = JSON.parse(
				readFileSync(join(dir, `${item(1).id}-2.json`), "utf8"),
			);
			expect(receipt).toMatchObject({
				phase: "deferred",
				admissionState: "not_sent",
			});

			now += 30_000;
			failure = undefined;
			await dispatcher.tick();
			await until(() => releases.length === 1);
			releases[0]!();
			await dispatcher.drain();
			expect(starts()).toHaveLength(1);
		} finally {
			gate.resolve();
			clock.mockRestore();
		}
	});
	it("hands Work back without admission when told to stop during preparation", async () => {
		const { dispatcher, dir, items, control, events } = fixture();
		items.splice(1);
		let openGate!: () => void;
		control.preparationGate = {
			itemId: item(1).id,
			open: new Promise<void>((done) => {
				openGate = done;
			}),
		};
		await dispatcher.tick();
		await until(() =>
			events.some(
				(e) => e.verb === "runner-rules-skill" && e.input?.ifActiveRevision,
			),
		);
		// The supervisor restarts while this runner is still preparing.
		dispatcher.stop();
		openGate();
		await dispatcher.drain();
		expect(
			events.filter((e) => e.verb === "start" && e.args[4] === "work"),
		).toHaveLength(0);
		const receipt = JSON.parse(
			readFileSync(join(dir, `${item(1).id}-2.json`), "utf8"),
		);
		expect(receipt).toMatchObject({
			phase: "deferred",
			admissionState: "not_sent",
		});
		expect(receipt.held).not.toBe(true);
		expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
			"told to stop while it prepared",
		);
	});
	it("cancels an admitted Attempt instead of launching it once the runner is stopping", async () => {
		const f = fixture();
		f.items.splice(1);
		const recall = f.deps.recall!;
		let runner!: ReturnType<typeof f.restart>;
		f.deps.recall = async (...args) => {
			// The stop lands after admission, while the brief is being built.
			runner.stop();
			return recall(...args);
		};
		runner = f.restart();
		await runner.tick();
		await runner.drain();
		expect(
			f.events.filter((e) => e.verb === "start" && e.args[4] === "work"),
		).toHaveLength(1);
		expect(f.releases).toHaveLength(0);
		const settle = f.events.filter((e) => e.verb === "settle");
		expect(settle).toHaveLength(1);
		expect(settle[0]!.args).toContain("cancelled");
	});
	it("cancels, not fails, an Attempt admitted on a revision that landed during start, then admits it", async () => {
		const { restart, deps, items, events, releases } = fixture();
		items.splice(1);
		const cli = deps.cli!;
		let raced = false;
		deps.cli = async (args, env) => {
			if (!raced && args[4] === "work" && args[5] === "start") {
				raced = true;
				items[0]!.version = 3;
			}
			return cli(args, env);
		};
		const dispatcher = restart();
		await dispatcher.tick();
		await dispatcher.drain();
		const settles = events.filter((e) => e.verb === "settle");
		expect(settles).toHaveLength(1);
		expect(settles[0]!.args).toContain("cancelled");
		expect(settles[0]!.input?.metadata).toMatchObject({ dispatchVersion: 2 });
		expect(releases).toHaveLength(0);
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
	});
	it("does nothing during dark wake", async () => {
		const { dispatcher, events } = fixture({ dark: true });
		await dispatcher.tick();
		expect(events).toHaveLength(0);
	});
	it("defers running heartbeat and settlement during dark wake, then resumes", async () => {
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		let leaseCheck!: () => Promise<void>;
		const timer = spyOn(globalThis, "setInterval").mockImplementation(((
			callback: () => Promise<void>,
			ms: number,
		) => {
			if (ms === 1000) leaseCheck = callback;
			return setTimeout(() => {}, 60_000);
		}) as typeof setInterval);
		const f = fixture();
		f.items.splice(1);
		const heartbeats = () =>
			f.events.filter((event) => event.verb === "heartbeat").length;
		try {
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.control.darkWake = true;
			now += 300_001;
			const reads = f.events.filter(
				(event) => event.verb === "attempts",
			).length;
			await leaseCheck();
			expect(
				f.events.filter((event) => event.verb === "attempts"),
			).toHaveLength(reads);
			await f.renewOnce();
			await new Promise((done) => setTimeout(done, 10));
			expect(heartbeats()).toBe(0);
			f.control.darkWake = false;
			f.control.heartbeatExpiry = true;
			await f.renewOnce();
			await until(() => heartbeats() === 1);
			f.control.darkWake = true;
			f.releases[0]!();
			await f.dispatcher.drain();
			expect(f.events.filter((event) => event.verb === "settle")).toHaveLength(
				0,
			);
			const path = join(f.dir, `${item().id}-2.json`);
			const retained = JSON.parse(readFileSync(path, "utf8"));
			expect(retained.phase).toBe("settling");
			f.control.history.data = [
				{
					id: retained.attemptId,
					externalSessionKey: retained.session,
					outcome: null,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
				},
			];
			f.control.darkWake = false;
			await f.dispatcher.tick();
			expect(f.events.filter((event) => event.verb === "settle")).toHaveLength(
				1,
			);
			expect(JSON.parse(readFileSync(path, "utf8")).phase).toBe("settled");
		} finally {
			f.control.darkWake = false;
			for (const release of f.releases) release();
			await f.dispatcher.drain();
			timer.mockRestore();
			clock.mockRestore();
		}
	});
	it("waits out the login's shared gateway cooldown instead of queuing reads into it", async () => {
		let now = 1_800_000_000_000;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const { dispatcher, events, control, releases, dir } = fixture();
		try {
			control.cooldownUntil = now + 59_000;
			await dispatcher.tick();
			expect(events).toHaveLength(0);
			expect(control.cooldownWorkspaces).toContain("acme");
			expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
				"Gateway rate limit for this login until",
			);
			// The loop wakes when the cooldown ends, not on a blind 30 s timer.
			expect(dispatcher.nextTickDelayMs()).toBeGreaterThanOrEqual(59_000);
			expect(dispatcher.nextTickDelayMs()).toBeLessThanOrEqual(64_000);
			now += 59_001;
			expect(dispatcher.nextTickDelayMs()).toBe(30_000);
			await dispatcher.tick();
			expect(events.some((event) => event.verb === "list")).toBe(true);
			await until(() => releases.length === 3);
		} finally {
			for (const release of releases) release();
			await dispatcher.drain();
			clock.mockRestore();
		}
	});
	it("gives a read queued behind the cooldown the rest of it plus a request budget", () => {
		expect(cooldownGraceMs(0, 1_000)).toBe(0);
		expect(cooldownGraceMs(1_000, 1_000)).toBe(0);
		expect(cooldownGraceMs(46_000, 1_000)).toBe(75_000);
	});
	it("sweeps proposals at most every five minutes", async () => {
		let now = 1_800_000_000_000;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		const { dispatcher, events, releases, items } = fixture({
			acceptProposed: true,
		});
		items.splice(0);
		const sweeps = () =>
			events.filter(
				(event) =>
					event.verb === "list" && event.input?.disposition === "proposed",
			).length;
		try {
			await dispatcher.tick();
			now += 30_000;
			await dispatcher.tick();
			expect(sweeps()).toBe(1);
			now += 5 * 60_000;
			await dispatcher.tick();
			expect(sweeps()).toBe(2);
		} finally {
			for (const release of releases) release();
			await dispatcher.drain();
			clock.mockRestore();
		}
	});
	it("retries a settling receipt after a read deadline and re-admits the same revision", async () => {
		const { restart, dir, events, releases, control, deps } = fixture();
		let historyUnavailable = true;
		const cli = deps.cli!;
		deps.cli = async (args, env) => {
			if (
				historyUnavailable &&
				args[5] === "attempts" &&
				args[6] === item(1).id
			)
				throw new Error("Tedix CLI read deadline elapsed");
			return cli(args, env);
		};
		const dispatcher = restart();
		// Another Work Item stays in preparation, as on a busy lane.
		let openGate!: () => void;
		control.preparationGate = {
			itemId: item(3).id,
			open: new Promise<void>((done) => {
				openGate = done;
			}),
		};
		const path = join(dir, `${item(1).id}-2.json`);
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item(1).id,
				version: 2,
				phase: "settling",
				admissionState: "admitted",
				attemptId: "expired-attempt",
				session: "codex:expired-session",
				executorKey: "codex-fictional",
				outcome: "expired",
				retryable: false,
				interrupted: true,
				note: "Error: Tedix CLI read deadline elapsed",

				runFailureCounted: true,
				runRetryAt: 0,
				settlementRetries: 1,
				recheckAt: 0,
				retryDeadlineAt: Date.now() + 30 * 60_000,
			}),
		);
		const admissions = () =>
			events.filter((e) => e.verb === "start" && e.args[6] === item(1).id);
		try {
			await withoutReadBackoff(() => dispatcher.tick());
			let saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved).toMatchObject({
				phase: "settling",
				settlementCheckFailures: 1,
			});
			expect(saved.recheckAt).toBeGreaterThan(Date.now());
			expect(admissions()).toHaveLength(0);

			historyUnavailable = false;
			control.history.data = [
				{
					id: "expired-attempt",
					externalSessionKey: "codex:expired-session",
					outcome: "expired",
					expiresAt: new Date(Date.now() - 60_000).toISOString(),
				},
			];
			saved.recheckAt = 0;
			writeFileSync(path, JSON.stringify(saved));
			await dispatcher.tick();
			expect(admissions()).toHaveLength(0);
			await dispatcher.tick();
			await until(() => admissions().length === 1);
			saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved.version).toBe(2);
			expect(saved.attemptId).toBe("fictional-attempt");
			expect(events.filter((e) => e.verb === "settle")).toHaveLength(0);
		} finally {
			openGate();
			await until(() => releases.length === 3);
			for (const release of releases) release();
			await dispatcher.drain();
		}
	});
	it.each([
		["proof", "500"],
		["settlement", "500"],
		["proof", "ECONNRESET"],
		["settlement", "ECONNRESET"],
	] as const)(
		"retries a %s %s then succeeds without another agent turn",
		async (stage, fault) => {
			const f = fixture();
			f.items.splice(1);
			f.items[0]!.workKind = "coding";
			f.control.commits = ["c".repeat(40)];
			const error =
				fault === "500"
					? new CliReadError(
							"Internal Server Error",
							"INTERNAL_SERVER_ERROR",
							500,
						)
					: new CliReadError("Connection reset", "ECONNRESET");
			if (stage === "proof") f.control.proofError = error;
			else f.control.settlementError = error;
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await f.dispatcher.drain();
			const path = join(f.dir, `${item().id}-2.json`);
			const retained = JSON.parse(readFileSync(path, "utf8"));
			expect(retained).toMatchObject({
				phase: "settling",
				outcome: "succeeded",
				settlementRetries: 1,
			});
			expect(retained.recheckAt).toBeGreaterThan(Date.now());
			f.control.history.data = [
				{
					id: retained.attemptId,
					externalSessionKey: retained.session,
					outcome: null,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
				},
			];
			const clock = spyOn(Date, "now").mockReturnValue(retained.recheckAt + 1);
			try {
				await f.dispatcher.tick();
				const again = JSON.parse(readFileSync(path, "utf8"));
				expect(again).toMatchObject({
					phase: "settling",
					outcome: "succeeded",
					settlementRetries: 2,
				});
				expect(again.recheckAt - Date.now()).toBe(120_000);
				f.control.proofError = undefined;
				f.control.settlementError = undefined;
				clock.mockReturnValue(again.recheckAt + 1);
				await f.dispatcher.tick();
				expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
					phase: "settled",
					outcome: "succeeded",
					commits: f.control.commits,
					attemptId: retained.attemptId,
				});
				expect(f.releases).toHaveLength(1);
				expect(
					f.events.filter((event) => event.verb === "settle").length,
				).toBeGreaterThan(0);
				expect(
					f.events
						.filter((event) => event.verb === "settle")
						.every(
							(event) =>
								event.args[event.args.indexOf("--outcome") + 1] === "succeeded",
						),
				).toBe(true);
			} finally {
				clock.mockRestore();
			}
		},
	);
	it("retains the exact fence, outcome and retry deadline when settlement fails", async () => {
		const { dispatcher, releases, dir } = fixture({ failSettle: true });
		await dispatcher.tick();
		await until(() => releases.length === 3);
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

it("installs worktree dependencies and rejects a changed frozen lockfile", async () => {
	const repo = mkdtempSync(join(tmpdir(), "lane-install-test-"));
	dirs.push(repo);
	mkdirSync(join(repo, "dependency"));
	writeFileSync(
		join(repo, "dependency/package.json"),
		JSON.stringify({ name: "fixture-dependency", version: "1.0.0" }),
	);
	const manifest = {
		name: "fixture",
		dependencies: { "fixture-dependency": "file:./dependency" },
	};
	writeFileSync(join(repo, "package.json"), JSON.stringify(manifest));
	expect(spawnSync("bun", ["install"], { cwd: repo }).status).toBe(0);
	rmSync(join(repo, "node_modules"), { recursive: true });
	await installLaneDependencies(repo);
	expect(
		existsSync(join(repo, "node_modules/fixture-dependency/package.json")),
	).toBe(true);
	writeFileSync(
		join(repo, "package.json"),
		JSON.stringify({ ...manifest, dependencies: {} }),
	);
	await expect(installLaneDependencies(repo)).rejects.toThrow();
});

it("launches owner-requested workspace coding runs without classifying their brief", () => {
	const work = {
		...item(),
		workKind: "coding" as const,
		sourceSessionKey: `workspace:${projectId}:${projectId}`,
	};
	for (const description of [
		"First run sleep 480 in the shell as one command, so the task owner has time to send a follow-up.",
		"Fix the send email handler, payment flow and credential rotation.",
		"Send an email to the customer, pay the invoice and rotate the API key.",
		"Complete MFA consent.",
	])
		expect(dispatchSkip({ ...work, description })).toBeUndefined();
	const reserved = {
		...work,
		metadata: { executor: "codex", needsOwner: true },
	};
	for (const other of [
		{ sourceSessionKey: null },
		{ sourceSessionKey: "home:os:chat-7" },
		{ workKind: "research" as const },
	])
		expect(dispatchSkip({ ...reserved, ...other })).toContain(
			"Needs the owner",
		);
	expect(dispatchSkip({ ...work, disposition: "proposed" })).toContain(
		"not accepted",
	);
	expect(dispatchSkip({ ...work, metadata: { executor: "devin" } })).toContain(
		"not assigned",
	);
	expect(dispatchSkip(work, [], "codex", true)).toContain("coordinator");
	expect(dispatchSkip({ ...work, startAt: "2999-01-01T00:00:00Z" })).toContain(
		"scheduled",
	);
	expect(dispatchSkip({ ...work, activeAttempt: {} })).toContain(
		"live Attempt",
	);
});

it("holds Work for its owner only on explicit fields, released by any-version owner note", () => {
	for (const description of [
		"Send an email to the customer, pay the invoice and rotate the API key.",
		"Complete the OAuth consent for the new connector.",
		"Delete the old rows from the production database.",
	])
		expect(dispatchSkip({ ...item(), description })).toBeUndefined();
	for (const fields of [
		{ workKind: "finance" as const },
		{ workKind: "outbound" as const },
		{ workKind: "legal" as const },
		{ riskLevel: "critical" as const },
		{ metadata: { executor: "codex", needsOwner: true } },
		{ metadata: { executor: "codex", needsOwner: "deletes customer data" } },
	])
		expect(dispatchSkip({ ...item(), ...fields })).toMatch(
			/^Needs the owner: /,
		);
	expect(
		dispatchSkip({ ...item(), riskLevel: "high" as const }),
	).toBeUndefined();
	const work = { ...item(), workKind: "outbound" as const };
	expect(dispatchSkip(work)).toBe(
		'Needs the owner: it is an outbound task, which contacts people outside the organization. The owner allows it with Allow on the request, or a comment that starts with "Delegation: codex".',
	);
	const note = {
		authorType: "user" as const,
		authorId: "fictional-owner",
		body: "Delegation: codex Send only the approved draft.",
	};
	expect(dispatchSkip(work, [note])).toBeUndefined();
	// A note naming an older version still stands after the task was edited.
	expect(
		dispatchSkip({ ...work, version: 3 }, [
			{ ...note, body: "Delegation: codex work-version=2 Send the draft." },
		]),
	).toBeUndefined();
	expect(
		dispatchSkip(work, [{ ...note, body: "Delegation: codexx go" }]),
	).toContain("Needs the owner");
	expect(
		dispatchSkip(work, [{ ...note, authorId: "another-owner" }]),
	).toContain("Needs the owner");
	for (const owner of [
		{ accountableOwnerType: null, accountableOwnerId: null },
		{
			accountableOwnerType: "tedi" as const,
			accountableOwnerId: "fictional-tedi",
		},
	])
		expect(dispatchSkip({ ...work, ...owner }, [note])).toContain(
			"no person as its accountable owner",
		);
	expect(dispatchSkip({ ...work, disposition: "proposed" }, [note])).toContain(
		"not accepted",
	);
});

it("skips Work that names a repository this runner is not checked out on", () => {
	const bound = {
		...item(),
		metadata: {
			executor: "codex",
			laneDispatch: { state: "ready", repository: "example/ops" },
		},
		dispatchState: "ready" as const,
	};
	expect(dispatchSkip(bound, [], "codex", false, "example/product")).toBe(
		"Work requires the example/ops repository",
	);
	expect(
		dispatchSkip(bound, [], "codex", false, "example/ops"),
	).toBeUndefined();
	// A runner with no GitHub origin fails closed rather than claiming it.
	expect(dispatchSkip(bound, [], "codex", false)).toContain("requires the");
	// Work that names no repository stays claimable anywhere.
	expect(
		dispatchSkip(item(), [], "codex", false, "example/product"),
	).toBeUndefined();
	expect(
		dispatchSkip(
			{ ...item(), metadata: { executor: "codex", laneDispatch: {} } },
			[],
			"codex",
			false,
			"example/product",
		),
	).toBeUndefined();
	// Repository-bound Work carries the same requirement in provenance.
	const provenanced = {
		...item(),
		provenance: { githubFullName: "example/ops" },
	};
	expect(dispatchSkip(provenanced, [], "codex", false, "example/product")).toBe(
		"Work requires the example/ops repository",
	);
	expect(
		dispatchSkip(provenanced, [], "codex", false, "example/ops"),
	).toBeUndefined();
	// An explicit plan pin wins over provenance.
	expect(
		dispatchSkip(
			{
				...provenanced,
				metadata: {
					executor: "codex",
					laneDispatch: { repository: "example/product" },
				},
			},
			[],
			"codex",
			false,
			"example/product",
		),
	).toBeUndefined();
});

it("asks the accountable owner once for a missing delegation and never adds it", async () => {
	const f = fixture();
	const [owned, ownerless] = [item(1), item(2)];
	f.items.splice(
		0,
		f.items.length,
		{ ...owned, workKind: "outbound" as const },
		{
			...ownerless,
			workKind: "outbound" as const,
			accountableOwnerType: "tedi",
			accountableOwnerId: "fictional-tedi",
		},
	);
	const requests = new Map<string, string>();
	const base = f.deps.cli!;
	f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
		if (args[5] !== "interaction-create") return base<T>(args, env);
		const input = args[args.indexOf("--input") + 1]!;
		f.events.push({ verb: args[5], args, env, input: JSON.parse(input) });
		// The API returns the open request with identical content and creator.
		if (!requests.has(input))
			requests.set(input, `request-${requests.size + 1}`);
		return { id: requests.get(input) } as T;
	};
	for (let pass = 0; pass < 2; pass++) await f.restart().tick();
	const asks = f.events.filter((e) => e.verb === "interaction-create");
	expect(asks).toHaveLength(1);
	expect(requests.size).toBe(1);
	expect(asks[0]!.input).toMatchObject({
		workItemId: owned.id,
		kind: "question",
		notificationReason: "blocked_approval",
		requestedFrom: { type: "user", id: "fictional-owner" },
		metadata: {
			source: "lane-dispatch-blocker",
			laneBlocker: {
				kind: "owner_delegation",
				executor: "codex",
				workVersion: 2,
			},
			decisionDeck: { kind: "approval", classId: "lane-delegation" },
		},
	});
	const input = asks[0]!.input as {
		subject: string;
		prompt: string;
		metadata: {
			decisionDeck: unknown;
			cardPresentation: unknown;
		};
	};
	// The card names the agent and the task, says what each answer does and
	// carries no jargon; Allow posts the delegation through a card effect.
	expect(input.subject).toBe("Allow Codex to proceed?");
	expect(input.prompt).toContain("contacts people outside the organization");
	expect(input.prompt).not.toMatch(
		/lane|work-version|Delegation:|sign-in|MFA/i,
	);
	const deck = DecisionEnvelopeSchema.parse(input.metadata.decisionDeck);
	expect(deck.options.map((option) => [option.label, option.intent])).toEqual([
		["Allow", "approve"],
		["No", "reject"],
		["Later", "later"],
	]);
	expect(deck.options[0]!.effect).toEqual({
		kind: "delegate_work",
		workItemId: owned.id,
		executor: "codex",
		workVersion: 2,
	});
	expect(deck.preview?.body).toBe(
		"Codex may do what this task describes, and nothing beyond it.",
	);
	expect(deck.reversibility).toBe("one_way");
	expect(
		DecisionCardPresentationSchema.safeParse(input.metadata.cardPresentation)
			.success,
	).toBe(true);
	expect(
		f.events.some((e) => ["start", "comment", "readiness"].includes(e.verb)),
	).toBe(false);
	expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
		"Request request-1",
	);
});

it("asks again only for a new Work version or recipient after restart", async () => {
	const f = fixture();
	f.items.splice(0, f.items.length, {
		...item(1),
		workKind: "outbound" as const,
	});
	const base = f.deps.cli!;
	let requests = 0;
	f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
		if (args[5] !== "interaction-create") return base<T>(args, env);
		requests++;
		return { id: `request-${requests}` } as T;
	};
	await f.restart().tick();
	// Neither a later tick nor a new process asks the same person again.
	await f.restart().tick();
	expect(requests).toBe(1);
	f.items[0]!.version++;
	await f.restart().tick();
	expect(requests).toBe(2);
	f.items[0]!.accountableOwnerId = "another-fictional-owner";
	await f.restart().tick();
	expect(requests).toBe(3);
	expect(f.events.some((e) => e.verb === "start")).toBe(false);
});

it("reads an item waiting on its owner once per window, not once per pass", async () => {
	const f = fixture();
	f.items.splice(0, f.items.length, {
		...item(1),
		workKind: "outbound" as const,
	});
	const base = f.deps.cli!;
	f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) =>
		args[5] === "interaction-create"
			? ({ id: "request-1" } as T)
			: base<T>(args, env);
	const reads = () => f.events.filter((e) => e.verb === "get").length;
	const dispatcher = f.restart();
	for (let pass = 0; pass < 3; pass++) await dispatcher.tick();
	expect(reads()).toBe(1);
	const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000);
	try {
		await dispatcher.tick();
		expect(reads()).toBe(2);
		// The owner's Delegation comment is seen on the next read after the window.
		f.control.comments.push({
			authorType: "user",
			authorId: "fictional-owner",
			body: "Delegation: codex work-version=2 Send only the fictional draft.",
			createdAt: new Date(Date.now()).toISOString(),
		});
		await dispatcher.tick();
		expect(reads()).toBe(2);
		clock.mockReturnValue(Date.now() + 5 * 60_000);
		await dispatcher.tick();
		expect(reads()).toBeGreaterThan(2);
		await until(() => f.releases.length === 1);
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			'"event":"admitted"',
		);
		f.releases[0]!();
		await dispatcher.drain();
	} finally {
		clock.mockRestore();
	}
});

it("spends a few gateway requests per pass on a lane of waiting items", async () => {
	// Ten minutes of 30-second passes over ten items that wait on their
	// owner. Before per-item reads were held, each pass read every item
	// (230 requests: 20 lists, 200 reads, 10 owner requests).
	const f = fixture();
	f.items.splice(
		0,
		f.items.length,
		...Array.from({ length: 10 }, (_, n) => ({
			...item(n + 1),
			workKind: "outbound" as const,
		})),
	);
	const base = f.deps.cli!;
	const requests: string[] = [];
	f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
		requests.push(args[5]!);
		return args[5] === "interaction-create"
			? ({ id: `request-${requests.length}` } as T)
			: base<T>(args, env);
	};
	const dispatcher = f.restart();
	const start = Date.now();
	const clock = spyOn(Date, "now").mockReturnValue(start);
	try {
		for (let pass = 0; pass < 20; pass++) {
			clock.mockReturnValue(start + pass * 30_000);
			await dispatcher.tick();
		}
	} finally {
		clock.mockRestore();
	}
	const count = (verb: string) => requests.filter((v) => v === verb).length;
	expect(count("runner-policy-get")).toBe(20);
	expect(count("list")).toBe(20);
	expect(count("get")).toBe(20);
	expect(count("interaction-create")).toBe(10);
	// The rules are declared in the first pass only: one read of the inherited
	// rules and one of the organization's skill, not one per pass.
	expect(count("runner-rules")).toBe(1);
	expect(count("runner-rules-skill")).toBe(1);
	expect(requests).toHaveLength(72);
});

it("admits ready Work behind 80 owner-held items in the first round and remembers the skips", async () => {
	const f = fixture();
	const held = Array.from({ length: 80 }, (_, n) => ({
		...item(n + 1),
		workKind: "outbound" as const,
	}));
	const ready = item(81);
	f.items.splice(0, f.items.length, ...held, ready);
	const base = f.deps.cli!;
	f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
		const result = await base<T>(args, env);
		if (args[5] !== "list") return result;
		const input = JSON.parse(args[args.indexOf("--input") + 1]!);
		return {
			data: f.items.slice(input.offset, input.offset + 40),
			pagination: { hasMore: input.offset + 40 < f.items.length },
		} as T;
	};
	const dispatcher = f.restart();
	await dispatcher.tick();
	await until(() => f.releases.length === 1);
	const starts = () =>
		f.events
			.filter((event) => event.verb === "start" && event.args[4] === "work")
			.map((event) => event.args[6]);
	const heldReads = () =>
		f.events
			.filter((event) => event.verb === "get" && event.args[6] !== ready.id)
			.map((event) => event.args[6]);
	expect(starts()).toEqual([ready.id]);
	expect(heldReads()).toEqual(held.map((row) => row.id));
	expect(
		f.events.filter((event) => event.verb === "interaction-create"),
	).toHaveLength(80);
	await dispatcher.tick();
	expect(starts()).toEqual([ready.id]);
	expect(heldReads()).toEqual(held.map((row) => row.id));
	expect(
		f.events.filter((event) => event.verb === "interaction-create"),
	).toHaveLength(80);
	f.releases[0]!();
	await dispatcher.drain();
});

it("reads a delegated item once while another reason keeps it waiting", async () => {
	const f = fixture();
	f.items.splice(0, f.items.length, {
		...item(1),
		workKind: "outbound" as const,
	});
	f.control.comments.push({
		authorType: "user",
		authorId: "fictional-owner",
		body: "Delegation: codex work-version=2 Send only the fictional draft.",
	});
	writeFileSync(
		join(f.dir, `${item(1).id}-2.json`),
		JSON.stringify({
			itemId: item(1).id,
			version: 2,
			phase: "deferred",
			outcome: "failed",
			admissionState: "rejected",
			note: "Stopped by fictional-owner",
			held: true,
			holdRecorded: true,
		}),
	);
	const dispatcher = f.restart();
	for (let pass = 0; pass < 3; pass++) await dispatcher.tick();
	await dispatcher.drain();
	expect(f.events.filter((e) => e.verb === "get")).toHaveLength(1);
	expect(f.events.some((e) => e.verb === "start")).toBe(false);
});

it("routes an ownerless delegation blocker to the signed-in lane operator", () => {
	const work = {
		...item(),
		accountableOwnerType: "tedi" as const,
		accountableOwnerId: "fictional-tedi",
	};
	const reason = dispatchSkip({ ...work, workKind: "outbound" as const });
	expect(reason).toContain("no person as its accountable owner");
	const request = laneDelegationRequest(
		{ ...work, workKind: "outbound" as const },
		reason!,
		"fictional-operator",
	);
	expect(request).toMatchObject({
		requestedFrom: { type: "user", id: "fictional-operator" },
		metadata: { laneBlocker: { kind: "accountable_owner" } },
	});
	expect(request?.subject).toContain("Choose an accountable owner");
	expect(
		laneDelegationRequest(
			{ ...work, workKind: "outbound" as const },
			reason!,
			undefined,
		),
	).toBeUndefined();
	expect(
		laneDelegationRequest(work, "Work has no project", "x"),
	).toBeUndefined();
});

it("takes no slot count and pins selectors without persisting inherited identity or credentials", () => {
	const args = ["--executor", "codex", "--rules", projectId];
	const env = { TEDIX_WORKSPACE: "acme", TEDIX_ORGANIZATION: "org_acme" };
	expect(() => parseServeOptions([...args, "--max", "3"], env)).toThrow(
		"Unknown serve option --max",
	);
	expect(parseServeOptions([...args, "--coordinated"], env).coordinated).toBe(
		true,
	);
	// No organization skill is assumed: the inherited runner rules are enough.
	expect(parseServeOptions(["--executor", "codex"], env).rules).toBeUndefined();
	expect(() =>
		parseServeOptions(
			[...args, "--organization", "org_acme", "--organization", "org_other"],
			env,
		),
	).toThrow("Conflicting");
	const duty = runnerDutyFromServeOptions(
		parseServeOptions([...args, "--repo", "/repo/a&b"], env),
	);
	expect(duty).toMatchObject({
		workspace: "acme",
		organization: "org_acme",
		executor: "codex",
		rules: projectId,
		repo: "/repo/a&b",
		enabled: true,
	});
	// A duty round-trips through the arguments the supervisor starts it with.
	const served = runnerServeArgs(duty);
	expect(served.slice(4, 6)).toEqual(["lane", "serve"]);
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
it("runs due heartbeats before queued normal calls without overlapping the current call", async () => {
	const queue = serialCalls();
	const events: string[] = [];
	let release!: () => void;
	const first = queue(async () => {
		events.push("current");
		await new Promise<void>((resolve) => {
			release = resolve;
		});
		events.push("finished");
	});
	await until(() => Boolean(release));
	const normal = queue(async () => {
		events.push("normal");
	});
	const heartbeat = queue(async () => {
		events.push("heartbeat");
	}, true);
	const nextHeartbeat = queue(async () => {
		events.push("next-heartbeat");
	}, true);
	expect(events).toEqual(["current"]);
	release();
	await Promise.all([first, normal, heartbeat, nextHeartbeat]);
	expect(events).toEqual([
		"current",
		"finished",
		"heartbeat",
		"next-heartbeat",
		"normal",
	]);
});

it("admits a queued read during a continuing stream of urgent renewals", async () => {
	const queue = serialCalls();
	const events: string[] = [];
	let release!: () => void;
	const current = queue(
		() =>
			new Promise<void>((resolve) => {
				release = resolve;
			}),
	);
	await until(() => Boolean(release));
	const read = queue(async () => {
		events.push("read");
	});
	const renewals: Promise<void>[] = [];
	const renew = () => {
		renewals.push(
			queue(async () => {
				events.push("renew");
				if (renewals.length < 12) renew();
			}, true),
		);
	};
	renew();
	release();
	await read;
	expect(events.slice(0, 4)).toEqual(["renew", "renew", "renew", "read"]);
	await until(() => events.length === 13);
	await Promise.all([current, ...renewals]);
});

it("serializes calls and releases the queue after an error", async () => {
	const queue = serialCalls();
	const events: string[] = [];
	const a = queue(async () => {
		events.push("a");
		throw new Error("failure");
	});
	const b = queue(async () => {
		events.push("b");
		return 1;
	});
	await expect(a).rejects.toThrow("failure");
	expect(await b).toBe(1);
	expect(events).toEqual(["a", "b"]);
});

it("keeps three calls in flight while a slow preparation is blocked", async () => {
	const queue = serialCalls(3);
	const releases: Array<() => void> = [];
	let active = 0;
	let peak = 0;
	const calls = Array.from({ length: 15 }, () =>
		queue(async () => {
			peak = Math.max(peak, ++active);
			await new Promise<void>((resolve) => releases.push(resolve));
			active--;
		}),
	);
	await until(() => releases.length === 3);
	expect(active).toBe(3);
	// Leave the first preparation blocked while the other slots drain.
	for (let i = 1; i < 15; i++) {
		await until(() => releases.length > i);
		releases[i]!();
	}
	expect(peak).toBe(3);
	releases[0]!();
	await Promise.all(calls);
	expect(active).toBe(0);
});

it("defers a future planned start and reuses only a canonically failed Work's retained tree", () => {
	expect(
		dispatchSkip({
			...item(),
			startAt: new Date(Date.now() + 60000).toISOString(),
		}),
	).toContain("scheduled");
	const dir = mkdtempSync(join(tmpdir(), "lane-resume-test-"));
	dirs.push(dir);
	const repo = join(dir, "runs", "old", "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	writeFileSync(join(repo, "unfinished.txt"), "Preserve this work");
	writeFileSync(
		join(dir, "old.json"),
		JSON.stringify({
			itemId: item().id,
			version: 1,
			phase: "settled",
			attemptId: "failed-attempt",
			repo,
		}),
	);
	expect(
		retainedLaneWorktree(dir, item().id, [
			{ id: "failed-attempt", outcome: "failed" },
		])?.repo,
	).toBe(repo);
	// A run that ended incomplete settles rejected; its retry keeps the tree.
	expect(
		retainedLaneWorktree(dir, item().id, [
			{ id: "failed-attempt", outcome: "rejected" },
		])?.repo,
	).toBe(repo);
	expect(
		retainedLaneWorktree(dir, item().id, [
			{ id: "failed-attempt", outcome: "succeeded" },
		]),
	).toBeUndefined();
	expect(
		retainedLaneWorktree(dir, item(2).id, [
			{ id: "failed-attempt", outcome: "failed" },
		]),
	).toBeUndefined();
	expect(readFileSync(join(repo, "unfinished.txt"), "utf8")).toBe(
		"Preserve this work",
	);
});

it("imports retained work into a clean checkout while an interrupted cherry-pick stays untouched", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-interrupted-test-"));
	dirs.push(dir);
	const git = (cwd: string, ...args: string[]) =>
		spawnSync(
			"git",
			["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
			{ cwd, encoding: "utf8" },
		);
	const source = join(dir, "source");
	mkdirSync(source);
	git(source, "init", "--quiet", "--initial-branch=main");
	writeFileSync(join(source, "file"), "base\n");
	git(source, "add", ".");
	git(source, "commit", "--quiet", "-m", "base");
	git(source, "update-ref", "refs/remotes/origin/main", "HEAD");
	git(source, "checkout", "--quiet", "-b", "lane");
	writeFileSync(join(source, "new-file"), "lane work\n");
	git(source, "add", ".");
	git(source, "commit", "--quiet", "-m", "lane work");
	const laneSha = git(source, "rev-parse", "HEAD").stdout.trim();
	git(source, "checkout", "--quiet", "main");
	git(source, "checkout", "--quiet", "-b", "conflict");
	writeFileSync(join(source, "file"), "conflict\n");
	git(source, "commit", "--quiet", "-am", "conflict");
	const conflictSha = git(source, "rev-parse", "HEAD").stdout.trim();
	git(source, "checkout", "--quiet", "main");
	writeFileSync(join(source, "file"), "main moved\n");
	git(source, "commit", "--quiet", "-am", "main moved");
	git(source, "update-ref", "refs/remotes/origin/main", "HEAD");
	const retained = join(dir, "retained");
	git(source, "worktree", "add", "--quiet", "--detach", retained);
	expect(await laneCheckoutInterrupted(retained)).toBe(false);
	const pointer = readFileSync(join(retained, ".git"), "utf8");
	expect(git(retained, "cherry-pick", conflictSha).status).not.toBe(0);
	expect(await laneCheckoutInterrupted(retained)).toBe(true);
	// The supported import: a clean checkout cherry-picks the recorded
	// commit; the retained checkout and its Git metadata stay untouched.
	const fresh = join(dir, "fresh");
	git(source, "worktree", "add", "--quiet", "--detach", fresh, "origin/main");
	expect(git(fresh, "cherry-pick", "--no-commit", laneSha).status).toBe(0);
	expect(readFileSync(join(fresh, "new-file"), "utf8")).toBe("lane work\n");
	expect(readFileSync(join(retained, ".git"), "utf8")).toBe(pointer);
	expect(await laneCheckoutInterrupted(retained)).toBe(true);
});

it("provisions a clean worktree when the retained checkout stopped inside an unfinished Git operation", async () => {
	const f = fixture();
	f.items.splice(1);
	const git = (cwd: string, ...args: string[]) =>
		spawnSync(
			"git",
			["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
			{ cwd, encoding: "utf8" },
		);
	const source = join(f.dir, "source-repo");
	mkdirSync(source);
	git(source, "init", "--quiet", "--initial-branch=main");
	writeFileSync(join(source, "file"), "base\n");
	git(source, "add", ".");
	git(source, "commit", "--quiet", "-m", "base");
	git(source, "update-ref", "refs/remotes/origin/main", "HEAD");
	git(source, "checkout", "--quiet", "-b", "side");
	writeFileSync(join(source, "file"), "side\n");
	git(source, "commit", "--quiet", "-am", "side change");
	const sideSha = git(source, "rev-parse", "HEAD").stdout.trim();
	git(source, "checkout", "--quiet", "main");
	writeFileSync(join(source, "file"), "main moved\n");
	git(source, "commit", "--quiet", "-am", "main moved");
	git(source, "update-ref", "refs/remotes/origin/main", "HEAD");
	const retained = join(f.dir, "runs", `${item().id}-1`, "repo");
	mkdirSync(dirname(retained), { recursive: true });
	git(source, "worktree", "add", "--quiet", "--detach", retained);
	const pointer = readFileSync(join(retained, ".git"), "utf8");
	expect(git(retained, "cherry-pick", sideSha).status).not.toBe(0);
	const retainedReceipt = join(f.dir, `${item().id}-1.json`);
	const nativeId = "33333333-3333-4333-8333-000000000099";
	writeFileSync(
		retainedReceipt,
		JSON.stringify({
			itemId: item().id,
			version: 1,
			phase: "deferred",
			outcome: "failed",
			admissionState: "admitted",
			attemptId: "wedged-attempt",
			laneResult: {
				...completedResult(),
				workVersion: 1,
				outcome: "incomplete",
				remaining: "Push refused by a pre-push check",
			},
			session: `codex:${nativeId}`,
			executorKey: "local-acme",
			repo: retained,
			unpushedCommits: [sideSha],
		}),
	);
	f.control.history.data = [
		{
			id: "wedged-attempt",
			externalSessionKey: `codex:${nativeId}`,
			outcome: "rejected",
			metadata: { dispatchVersion: 2 },
		},
	];
	const thread = f.deps.thread!;
	f.deps.thread = async (...args) => {
		const prepared = await thread(...args);
		const resume = args[3];
		return resume
			? { ...prepared, thread: { ...prepared.thread, id: resume } }
			: prepared;
	};
	const provision = spyOn(f.deps, "provision");
	const dispatcher = f.restart();
	await dispatcher.tick();
	await until(() => f.releases.length === 1);
	const saved = JSON.parse(
		readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"),
	);
	expect(provision).toHaveBeenCalledTimes(1);
	expect(saved.repo).toBe(join(f.dir, "runs", `${item().id}-2`, "repo"));
	expect(f.briefs.at(-1)).toContain("unfinished Git operation");
	expect(f.briefs.at(-1)).toContain(sideSha);
	expect(f.briefs.at(-1)).not.toContain(
		`Reuse the retained worktree ${retained}`,
	);
	expect(readFileSync(join(retained, ".git"), "utf8")).toBe(pointer);
	expect(await laneCheckoutInterrupted(retained)).toBe(true);
	f.releases[0]!();
	await dispatcher.drain();
});

it("tells a retained tree from before main's history was replaced apart", async () => {
	const dir = mkdtempSync(join(tmpdir(), "lane-replaced-history-test-"));
	dirs.push(dir);
	// A task folder is no checkout: nothing to compare, so it stays usable.
	expect(await sharesHistoryWithMain(dir)).toBe(true);
	const git = (...args: string[]) =>
		spawnSync(
			"git",
			["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
			{ cwd: dir, encoding: "utf8" },
		).stdout.trim();
	git("init", "--quiet");
	writeFileSync(join(dir, "unfinished.txt"), "Preserve this work");
	git("add", "unfinished.txt");
	git("commit", "--quiet", "-m", "old history");
	git("update-ref", "refs/remotes/origin/main", "HEAD");
	expect(await sharesHistoryWithMain(dir)).toBe(true);
	// The same tree as a new root commit: what a history rewrite leaves.
	git(
		"update-ref",
		"refs/remotes/origin/main",
		git("commit-tree", "HEAD^{tree}", "-m", "new history"),
	);
	expect(await sharesHistoryWithMain(dir)).toBe(false);
});

it("any-local accepts local assignments and excludes human and cloud tedi Work", () => {
	const parsed = parseServeOptions([
		"--executor",
		"any-local",
		"--workspace",
		"acme",
		"--organization",
		"org-acme",
	]);
	expect(parsed.executor).toBe("any-local");
	for (const executor of ["codex", "claude-code"])
		expect(
			dispatchSkip({ ...item(), metadata: { executor } }, [], "any-local"),
		).toBeUndefined();
	for (const executor of ["human", "tedi"])
		expect(
			dispatchSkip({ ...item(), metadata: { executor } }, [], "any-local"),
		).toContain("not assigned");
	for (const executor of ["any-local", "tedi"] as const) {
		const assigned = { ...item(), executorId: "tedi" };
		expect(
			dispatchSkip(
				{ ...assigned, executorType: "external_agent" },
				[],
				executor,
			),
		).toBeUndefined();
		expect(
			dispatchSkip({ ...assigned, executorType: "tedi" }, [], executor),
		).toContain("not assigned");
	}
	expect(
		dispatchSkip(
			{
				...item(),
				executorType: "human",
				executorId: "codex",
				metadata: {},
			},
			[],
			"any-local",
		),
	).toContain("not assigned");
});

it("any-local runs native Claude and Codex Attempts side by side", async () => {
	const { dispatcher, events, releases } = fixture({ executor: "any-local" });
	await dispatcher.tick();
	await until(() => releases.length === 3);
	const starts = events.filter((e) => e.verb === "start" && !e.input);
	expect(
		starts.map((e) => e.env.TEDIX_AGENT_SESSION?.split(":")[0]).sort(),
	).toEqual(["claude-code", "codex", "codex"]);
	await dispatcher.tick();
	expect(releases).toHaveLength(3);
	for (const done of releases) done();
	await dispatcher.drain();
	expect(events.filter((e) => e.verb === "settle")).toHaveLength(3);
});

it("any-local requests delegation for the assigned native executor", () => {
	const reserved = { ...item(), workKind: "outbound" as const };
	expect(dispatchSkip(reserved, [], "any-local")).toContain(
		'"Delegation: codex"',
	);
	const comment = {
		authorType: "user" as const,
		authorId: "fictional-owner",
		body: "Delegation: codex Summarize fictional fixtures only.",
	};
	expect(dispatchSkip(reserved, [comment], "any-local")).toBeUndefined();
	expect(
		dispatchSkip(
			reserved,
			[{ ...comment, body: comment.body.replace("codex", "any-local") }],
			"any-local",
		),
	).toContain("Needs the owner");
});

function gitFixture(withOrigin = false, autoCleanup = true) {
	const root = mkdtempSync(join(tmpdir(), "lane-git-test-"));
	if (autoCleanup) dirs.push(root);
	const repo = join(root, "source");
	mkdirSync(repo);
	const git = (args: string[], cwd = repo) => {
		const result = spawnSync("git", args, { cwd, encoding: "utf8" });
		if (result.status !== 0) throw new Error(result.stderr);
		return result.stdout.trim();
	};
	git(["init", "-b", "main"]);
	git(["config", "user.name", "Test"]);
	git(["config", "user.email", "test@example.com"]);
	git(["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "base"]);
	if (withOrigin) {
		const remote = join(root, "origin.git");
		git(["init", "--bare", remote]);
		git(["remote", "add", "origin", remote]);
		git(["push", "origin", "main"]);
	}
	return { root, repo, git };
}

it("counts landed commit changes independently of dirty checkout files", async () => {
	const { repo, git } = gitFixture();
	writeFileSync(join(repo, "one.txt"), "one\ntwo\n");
	git(["add", "."]);
	git(["-c", "commit.gpgsign=false", "commit", "-m", "landed"]);
	const sha = git(["rev-parse", "HEAD"]);
	writeFileSync(join(repo, "one.txt"), "uncommitted\n");
	expect(await laneCommitChanges(repo, [sha, sha])).toEqual({
		commitShas: [sha],
		filesChanged: 1,
		linesAdded: 2,
		linesDeleted: 0,
	});
});

it("requires product deployment ancestry for the checkout's own repository", async () => {
	const { root, repo, git } = gitFixture(true);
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

it("selects OS, CMS and transitive package consumers and skips docs health", async () => {
	const { repo, git } = gitFixture(true);
	const env = {
		TEDIX_LANE_VERIFY_HEALTH_URLS: undefined,
		TEDIX_OS_URL: "https://os.example.test",
		TEDIX_BUILDER_URL: "https://builder.example.test",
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
	const write = (path: string, content: string) => {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), content);
	};
	for (const [path, name, dependencies] of [
		["apps/os", "@fixture/os", { "@fixture/ui": "workspace:*" }],
		["apps/cms", "@fixture/cms", {}],
		["packages/ui", "@fixture/ui", { "@fixture/core": "workspace:*" }],
		["packages/core", "@fixture/core", {}],
	] as const)
		write(`${path}/package.json`, JSON.stringify({ name, dependencies }));
	git(["add", "."]);
	git(["-c", "commit.gpgsign=false", "commit", "-m", "workspace manifests"]);
	for (const [path, hosts] of [
		["apps/os/src/view.ts", ["os.example.test"]],
		["apps/cms/src/builder.ts", ["builder.example.test", "tedix.dev"]],
		["packages/core/src/core.ts", ["os.example.test"]],
		["docs/public/guide.md", []],
	] as const) {
		write(path, path);
		git(["add", "."]);
		git(["-c", "commit.gpgsign=false", "commit", "-m", path]);
		const sha = git(["rev-parse", "HEAD"]);
		git(["push", "origin", "main"]);
		const urls: string[] = [];
		const deployments = await landedDeployments(
			repo,
			[sha],
			undefined,
			options.scope,
			async (url) => {
				urls.push(new URL(url).host);
				return Response.json({ deployedSha: sha });
			},
		);
		expect(urls).toEqual([...hosts]);
		expect(deployments).toHaveLength(hosts.length);
	}
});

const shipApiFixture = (target: string, main: string, ship: string) => {
	const calls: string[] = [];
	const api = async (path: string): Promise<unknown> => {
		calls.push(path);
		if (path === `repos/${target}/actions/workflows?per_page=100`)
			return {
				workflows: [
					{ id: 7, name: "Ship" },
					{ id: 8, name: "Ops boundary CI" },
				],
			};
		if (path === `repos/${target}/git/ref/heads/main`)
			return { object: { sha: main } };
		if (path === `repos/${target}/compare/${ship}...${main}`)
			return { status: "ahead" };
		if (path.startsWith(`repos/${target}/compare/`)) return { status: "ahead" };
		if (
			path ===
			`repos/${target}/actions/workflows/7/runs?branch=main&status=success&per_page=1`
		)
			return {
				workflow_runs: [
					{
						id: 99,
						name: "Ship",
						status: "completed",
						conclusion: "success",
						head_branch: "main",
						head_sha: ship,
					},
				],
			};
		throw new Error(`unexpected api path ${path}`);
	};
	return { calls, api };
};

it("verifies commits on a named sibling repository through its Ship run", async () => {
	const { repo, git } = gitFixture(true);
	git([
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--allow-empty",
		"-m",
		"ops fix",
	]);
	const landed = git(["rev-parse", "HEAD"]);
	git(["remote", "set-url", "origin", "https://github.com/tedix-hq/tedix.git"]);
	const main = "d".repeat(40);
	const ship = "e".repeat(40);
	const { api } = shipApiFixture("tedix-hq/tedix-cloud-ops", main, ship);
	await expect(
		landedDeployments(
			repo,
			[landed],
			"tedix-hq/tedix-cloud-ops",
			options.scope,
			async () => {
				throw new Error("health must not be read for a foreign repository");
			},
			api,
		),
	).resolves.toEqual([
		{
			url: "https://github.com/tedix-hq/tedix-cloud-ops/actions/runs/99",
			sha: ship,
		},
	]);
	await expect(
		landedDeployments(
			repo,
			[landed],
			"other-owner/tedix-cloud-ops",
			options.scope,
			async () => Response.json({}),
			api,
		),
	).rejects.toThrow("allowed GitHub owner");
});

it("proves ops deployment with Ship only when no product target is selected", async () => {
	const { root, repo, git } = gitFixture(true);
	git([
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--allow-empty",
		"-m",
		"ops fix",
	]);
	const landed = git(["rev-parse", "HEAD"]);
	git(["push", "origin", "main"]);
	// Fetch still uses the local bare remote while origin reports the ops GitHub name.
	git([
		"remote",
		"set-url",
		"origin",
		"https://github.com/tedix-hq/tedix-cloud-ops.git",
	]);
	git([
		"config",
		`url.${join(root, "origin.git")}.insteadOf`,
		"https://github.com/tedix-hq/tedix-cloud-ops.git",
	]);
	const main = "d".repeat(40);
	const ship = "e".repeat(40);
	const { api } = shipApiFixture("tedix-hq/tedix-cloud-ops", main, ship);
	const previous = process.env.TEDIX_LANE_VERIFY_HEALTH_URLS;
	fixtureCleanup.push(async () => {
		if (previous === undefined)
			delete process.env.TEDIX_LANE_VERIFY_HEALTH_URLS;
		else process.env.TEDIX_LANE_VERIFY_HEALTH_URLS = previous;
	});
	delete process.env.TEDIX_LANE_VERIFY_HEALTH_URLS;
	await expect(
		landedDeployments(
			repo,
			[landed],
			undefined,
			options.scope,
			async () => {
				throw new Error("ops proof must not read product health");
			},
			api,
		),
	).resolves.toEqual([
		{
			url: "https://github.com/tedix-hq/tedix-cloud-ops/actions/runs/99",
			sha: ship,
		},
	]);
});

const zipSingleEntry = (name: string, content: string): Uint8Array => {
	const nameBytes = Buffer.from(name, "utf8");
	const data = Buffer.from(content, "utf8");
	let crc = 0xffffffff;
	for (const byte of data) {
		crc ^= byte;
		for (let bit = 0; bit < 8; bit++)
			crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
	}
	crc = (crc ^ 0xffffffff) >>> 0;
	const local = Buffer.alloc(30 + nameBytes.length);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt32LE(crc, 14);
	local.writeUInt32LE(data.length, 18);
	local.writeUInt32LE(data.length, 22);
	local.writeUInt16LE(nameBytes.length, 26);
	nameBytes.copy(local, 30);
	const central = Buffer.alloc(46 + nameBytes.length);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt32LE(crc, 16);
	central.writeUInt32LE(data.length, 20);
	central.writeUInt32LE(data.length, 24);
	central.writeUInt16LE(nameBytes.length, 28);
	nameBytes.copy(central, 46);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(1, 8);
	eocd.writeUInt16LE(1, 10);
	eocd.writeUInt32LE(central.length, 12);
	eocd.writeUInt32LE(local.length + data.length, 16);
	return Buffer.concat([local, data, central, eocd]);
};

it("reconciles shared-package surfaces with certified Ship receipts and fails closed without one", async () => {
	const { root, repo, git } = gitFixture(true);
	const env = {
		TEDIX_LANE_VERIFY_HEALTH_URLS: undefined,
		TEDIX_API_URL: "https://api.example.test",
		TEDIX_OS_URL: "https://os.example.test",
		TEDIX_BUILDER_URL: "https://builder.example.test",
		TEDIX_LANE_SHIP_REPOSITORY: undefined,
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
	const write = (path: string, content: string) => {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), content);
	};
	for (const [path, name, dependencies] of [
		["apps/api", "@fixture/api", { "@fixture/db": "workspace:*" }],
		["apps/os", "@fixture/os", {}],
		["apps/cms", "@fixture/cms", { "@fixture/db": "workspace:*" }],
		["apps/mcp", "@fixture/mcp", {}],
		["packages/db", "@fixture/db", {}],
	] as const)
		write(`${path}/package.json`, JSON.stringify({ name, dependencies }));
	git(["add", "."]);
	git(["-c", "commit.gpgsign=false", "commit", "-m", "workspace manifests"]);
	const older = git(["rev-parse", "HEAD"]);
	write("packages/db/src/base.ts", "base");
	git(["add", "."]);
	git(["-c", "commit.gpgsign=false", "commit", "-m", "baseline"]);
	const base = git(["rev-parse", "HEAD"]);
	write("apps/api/src/retention.ts", "api-retention");
	write("packages/db/src/queries/retention.ts", "db-retention");
	git(["add", "."]);
	git(["-c", "commit.gpgsign=false", "commit", "-m", "api-only db query"]);
	const apiCommit = git(["rev-parse", "HEAD"]);
	write("apps/api/src/multi.ts", "api-multi");
	write("apps/os/src/multi.ts", "os-multi");
	write("packages/db/src/queries/shared.ts", "db-shared");
	git(["add", "."]);
	git(["-c", "commit.gpgsign=false", "commit", "-m", "multi-surface change"]);
	const multiCommit = git(["rev-parse", "HEAD"]);
	git(["push", "origin", "main"]);
	git(["remote", "set-url", "origin", "https://github.com/tedix-hq/tedix.git"]);
	git([
		"config",
		`url.${join(root, "origin.git")}.insteadOf`,
		"https://github.com/tedix-hq/tedix.git",
	]);

	const shipApi = (
		plan: unknown,
		opts: {
			expired?: boolean;
			missingArtifact?: boolean;
			throwOnRuns?: boolean;
		} = {},
	) => {
		const zip = plan
			? zipSingleEntry("lag.json", JSON.stringify(plan))
			: new Uint8Array();
		const api = async (path: string): Promise<unknown> => {
			if (path === "repos/tedix-hq/tedix/actions/workflows?per_page=100")
				return { workflows: [{ id: 1, name: "CI" }] };
			if (
				path === "repos/tedix-hq/tedix-cloud-ops/actions/workflows?per_page=100"
			)
				return { workflows: [{ id: 7, name: "Ship" }] };
			if (
				path ===
				"repos/tedix-hq/tedix-cloud-ops/actions/workflows/7/runs?branch=main&status=success&per_page=10"
			) {
				if (opts.throwOnRuns) throw new Error("gh api unavailable");
				return {
					workflow_runs: [
						{
							id: 501,
							name: "Ship",
							status: "completed",
							conclusion: "success",
							head_branch: "main",
							head_sha: "e".repeat(40),
						},
					],
				};
			}
			if (
				path ===
				"repos/tedix-hq/tedix-cloud-ops/actions/runs/501/artifacts?name=ship-plan&per_page=10"
			) {
				if (opts.missingArtifact) return { artifacts: [] };
				return {
					artifacts: [
						{
							id: 901,
							name: "ship-plan",
							expired: opts.expired ?? false,
							size_in_bytes: zip.length,
						},
					],
				};
			}
			throw new Error(`unexpected api path ${path}`);
		};
		const readBytes = async (path: string): Promise<Uint8Array> => {
			if (path === "repos/tedix-hq/tedix-cloud-ops/actions/artifacts/901/zip")
				return zip;
			throw new Error(`unexpected bytes path ${path}`);
		};
		return { api, readBytes };
	};

	const healthMap = (shas: Record<string, string>) => async (url: string) => {
		const host = new URL(url).host;
		return Response.json({ deployedSha: shas[host] });
	};

	// 1. API-only shared-package change proceeds when certified Ship receipt skips cms/cms-runtime.
	{
		const { api, readBytes } = shipApi({
			head: multiCommit,
			lags: [
				{
					surface: "api",
					deployedSha: base,
					commitsBehind: 1,
					unreadable: null,
					owed: [{ sha: apiCommit }],
				},
				{
					surface: "cms",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
				{
					surface: "cms-runtime",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
				{
					surface: "os",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
				{
					surface: "mcp",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
			],
		});
		await expect(
			landedDeployments(
				repo,
				[apiCommit],
				undefined,
				options.scope,
				healthMap({
					"api.example.test": multiCommit,
					"builder.example.test": base,
					"tedix.dev": base,
				}),
				api,
				readBytes,
			),
		).resolves.toEqual([
			{ url: "https://api.example.test/health", sha: multiCommit },
		]);
	}

	// 2. Actual multi-surface change still waits for every owed deployment (os),
	//    and proceeds once every owed surface is live (while still skipping cms).
	{
		const { api, readBytes } = shipApi({
			head: multiCommit,
			lags: [
				{
					surface: "api",
					deployedSha: base,
					commitsBehind: 1,
					unreadable: null,
					owed: [{ sha: multiCommit }],
				},
				{
					surface: "os",
					deployedSha: base,
					commitsBehind: 1,
					unreadable: null,
					owed: [{ sha: multiCommit }],
				},
				{
					surface: "cms",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
				{
					surface: "cms-runtime",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
				{
					surface: "mcp",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
			],
		});
		await expect(
			landedDeployments(
				repo,
				[multiCommit],
				undefined,
				options.scope,
				healthMap({
					"api.example.test": multiCommit,
					"os.example.test": base,
					"builder.example.test": base,
					"tedix.dev": base,
				}),
				api,
				readBytes,
			),
		).rejects.toThrow("https://os.example.test/health reports");

		await expect(
			landedDeployments(
				repo,
				[multiCommit],
				undefined,
				options.scope,
				healthMap({
					"api.example.test": multiCommit,
					"os.example.test": multiCommit,
					"builder.example.test": base,
					"tedix.dev": base,
				}),
				api,
				readBytes,
			),
		).resolves.toEqual([
			{ url: "https://api.example.test/health", sha: multiCommit },
			{ url: "https://os.example.test/health", sha: multiCommit },
		]);
	}

	// 3. Contract-forced surface or rolled-back live baseline is never exempted.
	{
		const { api, readBytes } = shipApi({
			head: multiCommit,
			lags: [
				{
					surface: "api",
					deployedSha: base,
					commitsBehind: 1,
					unreadable: null,
				},
				{
					surface: "cms",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					contractsBehind: ["d1-schema"],
				},
				{
					surface: "cms-runtime",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
			],
		});
		await expect(
			landedDeployments(
				repo,
				[apiCommit],
				undefined,
				options.scope,
				healthMap({
					"api.example.test": multiCommit,
					"builder.example.test": base,
					"tedix.dev": base,
				}),
				api,
				readBytes,
			),
		).rejects.toThrow("https://builder.example.test/health reports");

		const rollback = shipApi({
			head: multiCommit,
			lags: [
				{
					surface: "api",
					deployedSha: base,
					commitsBehind: 1,
					unreadable: null,
				},
				{
					surface: "cms",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
				{
					surface: "cms-runtime",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
			],
		});
		await expect(
			landedDeployments(
				repo,
				[apiCommit],
				undefined,
				options.scope,
				healthMap({
					"api.example.test": multiCommit,
					"builder.example.test": older,
					"tedix.dev": base,
				}),
				rollback.api,
				rollback.readBytes,
			),
		).rejects.toThrow("https://builder.example.test/health reports");
	}

	// 4. Missing, expired, stale, incomplete or unreadable Ship receipts stay inconclusive.
	for (const scenario of [
		shipApi(null, { missingArtifact: true }),
		shipApi({ head: multiCommit, lags: [] }, { expired: true }),
		shipApi(null, { throwOnRuns: true }),
		shipApi({
			head: base,
			lags: [
				{
					surface: "cms",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
				{
					surface: "cms-runtime",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
			],
		}),
		shipApi({
			head: multiCommit,
			lags: [
				{
					surface: "api",
					deployedSha: base,
					commitsBehind: 1,
					unreadable: null,
				},
			],
		}),
		shipApi({
			head: multiCommit,
			lags: [
				{
					surface: "cms",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: "surface did not report a deployed sha",
				},
				{
					surface: "cms-runtime",
					deployedSha: base,
					commitsBehind: 0,
					unreadable: null,
					owed: [],
				},
			],
		}),
	]) {
		await expect(
			landedDeployments(
				repo,
				[apiCommit],
				undefined,
				options.scope,
				healthMap({
					"api.example.test": multiCommit,
					"builder.example.test": base,
					"tedix.dev": base,
				}),
				scenario.api,
				scenario.readBytes,
			),
		).rejects.toThrow("https://builder.example.test/health reports");
	}
}, 20_000);

it("gates Worker-scoped changes on Worker health only, not on release manifests", async () => {
	const { root, repo, git } = gitFixture(true);
	const env = {
		TEDIX_LANE_VERIFY_HEALTH_URLS: undefined,
		TEDIX_API_URL: "https://api.example.test",
		TEDIX_OS_URL: "https://os.example.test",
		TEDIX_BUILDER_URL: "https://builder.example.test",
		TEDIX_LANE_SHIP_REPOSITORY: undefined,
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
	const write = (path: string, content: string) => {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), content);
	};
	for (const [path, name, dependencies] of [
		["apps/api", "@fixture/api", { "@fixture/db": "workspace:*" }],
		["apps/cms", "@fixture/cms", { "@fixture/db": "workspace:*" }],
		["packages/db", "@fixture/db", {}],
	] as const)
		write(`${path}/package.json`, JSON.stringify({ name, dependencies }));
	write(
		"apps/desktop/package.json",
		JSON.stringify({
			name: "@fixture/desktop",
			devDependencies: { "@fixture/db": "workspace:*" },
		}),
	);
	write(
		"packages/cli/package.json",
		JSON.stringify({
			name: "@fixture/cli",
			dependencies: { "@fixture/db": "workspace:*" },
		}),
	);
	git(["add", "."]);
	git(["-c", "commit.gpgsign=false", "commit", "-m", "workspace manifests"]);
	const base = git(["rev-parse", "HEAD"]);
	write("packages/db/src/shared.ts", "shared");
	git(["add", "."]);
	git(["-c", "commit.gpgsign=false", "commit", "-m", "shared db change"]);
	const shared = git(["rev-parse", "HEAD"]);
	write("apps/desktop/src/release.ts", "desktop change");
	git(["add", "."]);
	git(["-c", "commit.gpgsign=false", "commit", "-m", "desktop source change"]);
	const desktopCommit = git(["rev-parse", "HEAD"]);
	git(["push", "origin", "main"]);
	git(["remote", "set-url", "origin", "https://github.com/tedix-hq/tedix.git"]);
	git([
		"config",
		`url.${join(root, "origin.git")}.insteadOf`,
		"https://github.com/tedix-hq/tedix.git",
	]);
	const api = async (path: string): Promise<unknown> => {
		throw new Error(`unexpected api path ${path}`);
	};

	// The shared change deploys through Workers; the stale desktop and CLI
	// manifests are never owed or read.
	const reads: string[] = [];
	const health = async (url: string) => {
		reads.push(url);
		const host = new URL(url).host;
		if (host === "downloads.tedix.dev")
			return Response.json({ sourceSha: base });
		return Response.json({ deployedSha: shared });
	};
	await expect(
		landedDeployments(repo, [shared], undefined, options.scope, health, api),
	).resolves.toEqual([
		{ url: "https://api.example.test/health", sha: shared },
		{ url: "https://builder.example.test/health", sha: shared },
		{ url: "https://tedix.dev/health/", sha: shared },
	]);
	expect(reads.some((url) => url.includes("downloads.tedix.dev"))).toBe(false);

	// A change to the released app's own source still waits on its manifest.
	await expect(
		landedDeployments(
			repo,
			[desktopCommit],
			undefined,
			options.scope,
			health,
			api,
		),
	).rejects.toThrow("https://downloads.tedix.dev/desktop/latest.json reports");
}, 20_000);

it("renews ten runs during slow Git preparation, cleanup and proof inspection", async () => {
	const { root, repo, git } = gitFixture(true);
	const head = git(["rev-parse", "HEAD"]);
	const realGit = Bun.which("git")!;
	const bin = join(root, "bin");
	const marker = join(root, "slow-next");
	const entered = join(root, "git-entered");
	const released = join(root, "git-released");
	mkdirSync(bin);
	writeFileSync(
		join(bin, "git"),
		`#!/bin/sh
if [ -f '${marker}' ]; then
  rm '${marker}'
  touch '${entered}'
  polls=0
  while [ ! -f '${released}' ] && [ "$polls" -lt 250 ]; do
    sleep 0.02
    polls=$((polls + 1))
  done
  [ -f '${released}' ] || exit 124
fi
exec '${realGit}' "$@"
`,
		{ mode: 0o755 },
	);
	const f = fixture();
	f.items.splice(
		0,
		f.items.length,
		...Array.from({ length: 10 }, (_, i) => item(i + 1)),
	);
	f.control.heartbeatExpiry = true;
	f.deps.leaseTiming = {
		wait: (ms) =>
			new Promise((resolve) => setTimeout(resolve, Math.min(ms, 20))),
	};
	const interval = globalThis.setInterval;
	const intervals = spyOn(globalThis, "setInterval").mockImplementation(((
		callback: () => void,
		ms: number,
	) => interval(callback, ms === 60_000 ? 100 : ms)) as typeof setInterval);
	let releaseRead!: () => void;
	let releaseRenewal!: () => void;
	let readBlocked = false;
	let renewalBlocked = false;
	const cli = f.deps.cli!;
	f.deps.cli = async (args, ...rest) => {
		if (args[5] === "get" && args[6] === "blocked-read") {
			readBlocked = true;
			await new Promise<void>((resolve) => {
				releaseRead = resolve;
			});
		}
		if (args[5] === "heartbeat" && args[6] === item(1).id && !renewalBlocked) {
			renewalBlocked = true;
			await new Promise<void>((resolve) => {
				releaseRenewal = resolve;
			});
		}
		return cli(args, ...rest);
	};
	const dispatcher = f.restart();
	const previousPath = process.env.PATH;
	const renewingIds = new Set(f.items.slice(1).map((entry) => entry.id));
	let reading: Promise<unknown> | undefined;
	try {
		await dispatcher.tick();
		await until(() => f.releases.length === 10);
		reading = dispatcher["call"](["work", "get", "blocked-read"]);
		await until(() => readBlocked && renewalBlocked, 500);
		process.env.PATH = `${bin}:${previousPath}`;
		const destination = join(root, "checkout");
		const phases = [
			() => provisionLaneWorktree(repo, destination),
			() => cleanupLaneWorktree(repo, destination, () => false),
			() => mainLaneCommits(repo, [head]),
		];
		for (const phase of phases) {
			rmSync(entered, { force: true });
			rmSync(released, { force: true });
			writeFileSync(marker, "slow");
			let finished = false;
			const working = phase().finally(() => {
				finished = true;
			});
			void working.catch(() => {});
			try {
				await until(() => finished || existsSync(entered), 500);
				expect(finished).toBe(false);
				const offset = f.events.length;
				const renewed = () =>
					new Set(
						f.events
							.slice(offset)
							.filter((event) => event.verb === "heartbeat")
							.map((event) => event.args[6]),
					);
				await until(() => finished || renewed().size >= renewingIds.size, 500);
				expect(finished).toBe(false);
				expect(renewed()).toEqual(renewingIds);
			} finally {
				writeFileSync(released, "");
				await working;
			}
		}
		releaseRenewal();
		await until(() =>
			f.events.some(
				(event) => event.verb === "heartbeat" && event.args[6] === item(1).id,
			),
		);
		const log = readFileSync(join(f.dir, "dispatcher.log"), "utf8");
		expect(log).not.toContain('"event":"lease-check-delayed"');
		expect(log).not.toContain('"event":"lease-expired"');
		expect(log).not.toContain('"event":"heartbeat-failed"');
	} finally {
		process.env.PATH = previousPath;
		releaseRead?.();
		releaseRenewal?.();
		await reading;
		for (const release of f.releases) release();
		await dispatcher.drain();
		intervals.mockRestore();
	}
}, 30_000);

it.each([false, true])(
	"refreshes a stale source before cutting a run (retry=%s)",
	async (retry) => {
		const { root, repo, git } = gitFixture(true);
		const destination = join(root, "repo");
		if (retry) git(["worktree", "add", "--detach", destination]);
		const stale = git(["rev-parse", "HEAD"]);
		const publisher = join(root, "publisher");
		git(["clone", "--branch", "main", join(root, "origin.git"), publisher]);
		writeFileSync(join(publisher, "fresh.txt"), "latest main");
		git(["add", "fresh.txt"], publisher);
		git(
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.com",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-m",
				"advance main",
			],
			publisher,
		);
		git(["push", "origin", "main"], publisher);
		const current = git(["rev-parse", "HEAD"], publisher);
		expect(git(["rev-parse", "origin/main"])).toBe(stale);
		expect(await provisionLaneWorktree(repo, destination)).toBe(destination);
		expect(git(["rev-parse", "HEAD"], destination)).toBe(current);
		expect(git(["rev-parse", "HEAD"])).toBe(current);
		expect(readFileSync(join(destination, "fresh.txt"), "utf8")).toBe(
			"latest main",
		);
	},
	30_000,
);

it.each(["dirty", "unlanded"])(
	"bases runs on origin/main while preserving a %s source",
	async (state) => {
		const { root, repo, git } = gitFixture(true);
		const stale = git(["rev-parse", "HEAD"]);
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			"advance main",
		]);
		git(["push", "origin", "main"]);
		const current = git(["rev-parse", "origin/main"]);
		git(["checkout", "--detach", stale]);
		writeFileSync(join(repo, "retained.txt"), "source work");
		if (state === "unlanded") {
			git(["add", "retained.txt"]);
			git(["-c", "commit.gpgsign=false", "commit", "-m", "unlanded"]);
		}
		const sourceHead = git(["rev-parse", "HEAD"]);
		const destination = await provisionLaneWorktree(repo, join(root, "repo"));
		expect(git(["rev-parse", "HEAD"], destination)).toBe(current);
		expect(git(["rev-parse", "HEAD"])).toBe(sourceHead);
		expect(readFileSync(join(repo, "retained.txt"), "utf8")).toBe(
			"source work",
		);
		expect(existsSync(join(destination, "retained.txt"))).toBe(false);
	},
	30_000,
);

it("drops a locked registration whose folder a worker deleted, keeping other locks", async () => {
	const { root, repo, git } = gitFixture(true);
	const leaked = await provisionLaneWorktree(repo, join(root, "leaked"));
	rmSync(leaked, { recursive: true, force: true });
	const foreign = join(root, "foreign");
	git(["worktree", "add", "--detach", "--lock", "--reason", "mine", foreign]);
	rmSync(foreign, { recursive: true, force: true });
	await provisionLaneWorktree(repo, join(root, "next"));
	const listed = git(["worktree", "list", "--porcelain"]);
	expect(listed).not.toContain(leaked);
	expect(listed).toContain(foreign);
}, 30_000);

it("does not cut a stale run when origin cannot be fetched", async () => {
	const { root, repo, git } = gitFixture(true);
	git(["remote", "set-url", "origin", join(root, "missing.git")]);
	const destination = join(root, "repo");
	await expect(provisionLaneWorktree(repo, destination)).rejects.toThrow();
	expect(existsSync(destination)).toBe(false);
}, 30_000);

it("recovers a missing fetch delta base without disturbing a locked checkout", async () => {
	const { root, repo, git } = gitFixture(true);
	const base = randomBytes(64 * 1024);
	writeFileSync(join(repo, "data.bin"), base);
	git(["add", "data.bin"]);
	git(["-c", "commit.gpgsign=false", "commit", "-m", "add delta base"]);
	git(["push", "origin", "main"]);
	const blob = git(["rev-parse", "HEAD:data.bin"]);

	const peer = join(root, "active");
	git(["worktree", "add", "--lock", "-b", "private-work", peer]);
	git(
		["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "private"],
		peer,
	);
	writeFileSync(join(peer, "draft.txt"), "unsaved work");
	const peerHead = git(["rev-parse", "HEAD"], peer);
	const peerStatus = git(["status", "--porcelain"], peer);

	const publisher = join(root, "publisher");
	const remote = join(root, "origin.git");
	git(["clone", "--branch", "main", remote, publisher]);
	const updated = base.subarray(0, base.length - 16);
	writeFileSync(join(publisher, "data.bin"), updated);
	git(["add", "data.bin"], publisher);
	git(
		[
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-m",
			"update delta",
		],
		publisher,
	);
	git(["push", "origin", "main"], publisher);
	git(["repack", "-ad"], remote);
	git(["config", "fetch.unpackLimit", "1"]);
	rmSync(join(repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));

	const fetch = ["fetch", "origin", "refs/heads/main:refs/remotes/origin/main"];
	expect(() => git(fetch)).toThrow(/pack has 1 unresolved delta/);
	const destination = join(root, "repo");
	expect(await provisionLaneWorktree(repo, destination)).toBe(destination);
	expect(readFileSync(join(destination, "data.bin"))).toEqual(updated);
	git(["fsck", "--full"]);
	git(fetch);
	expect(git(["rev-parse", "private-work"])).toBe(peerHead);
	expect(git(["rev-parse", "HEAD"], peer)).toBe(peerHead);
	expect(git(["status", "--porcelain"], peer)).toBe(peerStatus);
	expect(readFileSync(join(peer, "draft.txt"), "utf8")).toBe("unsaved work");
	expect(git(["worktree", "list", "--porcelain"])).toContain(
		`branch refs/heads/private-work\nlocked`,
	);
}, 30_000);

it("keeps concurrent run metadata unique and stable through prune and peer cleanup", async () => {
	const { root, repo, git } = gitFixture(true);
	// Keep provisioning from advancing the shared source index in parallel.
	writeFileSync(join(repo, "source-work.txt"), "retained");
	const destinations = ["first", "second"].map((name) => {
		mkdirSync(join(root, name));
		return join(root, name, "repo");
	});
	const runs = await Promise.all(
		destinations.map((path) => provisionLaneWorktree(repo, path)),
	);
	const metadata = runs.map((path) =>
		git(["rev-parse", "--absolute-git-dir"], path),
	);
	expect(new Set(metadata).size).toBe(2);
	for (let i = 0; i < runs.length; i++) {
		expect(basename(metadata[i]!)).toMatch(/^lane-[0-9a-f-]{36}$/);
		expect(readFileSync(join(metadata[i]!, "gitdir"), "utf8").trim()).toBe(
			realpathSync(join(runs[i]!, ".git")),
		);
		writeFileSync(join(runs[i]!, "own.txt"), String(i));
		git(["add", "own.txt"], runs[i]);
	}
	git(["worktree", "prune", "--expire=now"]);
	for (let i = 0; i < runs.length; i++) {
		expect(git(["show", ":own.txt"], runs[i])).toBe(String(i));
		expect(git(["rev-parse", "--absolute-git-dir"], runs[i])).toBe(
			metadata[i]!,
		);
	}
	git(["reset", "--hard"], runs[0]);
	expect(await cleanupLaneWorktree(repo, runs[0]!, () => false)).toBe(true);
	await provisionLaneWorktree(repo, runs[0]!);
	expect(git(["rev-parse", "--absolute-git-dir"], runs[0])).not.toBe(
		metadata[0]!,
	);
	expect(git(["rev-parse", "--absolute-git-dir"], runs[1])).toBe(metadata[1]!);
	expect(git(["show", ":own.txt"], runs[1])).toBe("1");
}, 30_000);

function advanceOriginMain(
	root: string,
	git: (args: string[], cwd?: string) => string,
) {
	const publisher = join(root, "publisher");
	git(["clone", "--branch", "main", join(root, "origin.git"), publisher]);
	writeFileSync(join(publisher, "fresh.txt"), "latest main");
	git(["add", "fresh.txt"], publisher);
	git(
		[
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-m",
			"advance main",
		],
		publisher,
	);
	git(["push", "origin", "main"], publisher);
	return git(["rev-parse", "HEAD"], publisher);
}

it("serializes simultaneous source refreshes instead of racing index.lock", async () => {
	const { root, repo, git } = gitFixture(true);
	const current = advanceOriginMain(root, git);
	// Widen the index.lock window: an uncoordinated second merge always
	// overlaps this marker and then dies on the real index.lock.
	const merging = join(root, "merging");
	const overlap = join(root, "overlap");
	const bin = join(root, "bin");
	mkdirSync(bin);
	const realGit = Bun.which("git")!;
	writeFileSync(
		join(bin, "git"),
		`#!/bin/sh
case "$*" in
*"merge --ff-only"*)
  [ -f '${merging}' ] && touch '${overlap}'
  touch '${merging}'
  sleep 0.3
  '${realGit}' "$@"
  status=$?
  rm '${merging}'
  exit $status
  ;;
esac
exec '${realGit}' "$@"
`,
		{ mode: 0o755 },
	);
	const destinations = ["first", "second"].map((name) => {
		mkdirSync(join(root, name));
		return join(root, name, "repo");
	});
	const path = process.env.PATH;
	process.env.PATH = `${bin}:${path}`;
	try {
		const runs = await Promise.all(
			destinations.map((destination) =>
				provisionLaneWorktree(repo, destination),
			),
		);
		expect(runs).toEqual(destinations);
	} finally {
		process.env.PATH = path;
	}
	expect(existsSync(overlap)).toBe(false);
	for (const destination of destinations)
		expect(git(["rev-parse", "HEAD"], destination)).toBe(current);
	expect(git(["rev-parse", "HEAD"])).toBe(current);
}, 30_000);

it("reports another process's index.lock instead of removing it", async () => {
	const { root, repo, git } = gitFixture(true);
	advanceOriginMain(root, git);
	const lock = join(repo, ".git", "index.lock");
	writeFileSync(lock, "");
	const destination = join(root, "repo");
	await expect(provisionLaneWorktree(repo, destination)).rejects.toThrow(
		/index\.lock/i,
	);
	expect(existsSync(lock)).toBe(true);
	expect(existsSync(destination)).toBe(false);
	rmSync(lock);
	expect(await provisionLaneWorktree(repo, destination)).toBe(destination);
}, 30_000);

it.each(["slow", "failing"])(
	"clears a %s worktree add, says what happened and lets the next try succeed",
	async (mode) => {
		const { root, repo, git } = gitFixture(true);
		const destination = join(root, "repo");
		// Git runs this hook at the end of `worktree add`, after the checkout
		// exists and while its registration is still locked as initializing.
		const hook = join(repo, ".git", "hooks", "post-checkout");
		writeFileSync(
			hook,
			mode === "slow"
				? "#!/bin/sh\nsleep 3\n"
				: "#!/bin/sh\necho 'disk quota exceeded' >&2\nexit 1\n",
			{ mode: 0o755 },
		);
		let ticks = 0;
		const ticking = setInterval(() => ticks++, 20);
		const failure = await provisionLaneWorktree(
			repo,
			destination,
			mode === "slow" ? 1_000 : undefined,
		).catch((error: Error) => error);
		clearInterval(ticking);
		expect(String(failure)).toContain(
			mode === "slow"
				? "git worktree add failed: timed out after 1 s"
				: "git worktree add failed: disk quota exceeded",
		);
		// The runner's timers kept firing while Git worked.
		if (mode === "slow") expect(ticks).toBeGreaterThan(10);
		expect(existsSync(destination)).toBe(false);
		expect(git(["worktree", "list", "--porcelain"])).not.toContain(destination);
		rmSync(hook);
		expect(await provisionLaneWorktree(repo, destination)).toBe(destination);
		expect(readdirSync(root).some((name) => name.includes("orphan"))).toBe(
			false,
		);
	},
	30_000,
);

it("preserves an orphan destination and provisions the retry path", async () => {
	const { root, repo, git } = gitFixture(true);
	const destination = join(root, "repo");
	mkdirSync(destination);
	writeFileSync(join(destination, "retained.txt"), "unfinished work");
	await provisionLaneWorktree(repo, destination);
	expect(git(["rev-parse", "HEAD"], destination)).toBe(
		git(["rev-parse", "HEAD"]),
	);
	const orphan = readdirSync(root).find((name) =>
		name.startsWith("repo.orphan-"),
	)!;
	expect(readFileSync(join(root, orphan, "repo", "retained.txt"), "utf8")).toBe(
		"unfinished work",
	);
}, 30_000);

it("keeps a dirty registered worktree for inspection and provisions the retry beside it", async () => {
	const { root, repo, git } = gitFixture(true);
	const destination = join(root, "repo");
	git(["worktree", "add", "--detach", destination]);
	writeFileSync(join(destination, "retained.txt"), "unfinished work");
	const retry = await provisionLaneWorktree(repo, destination);
	expect(retry).toBe(`${destination}-2`);
	expect(git(["rev-parse", "HEAD"], retry)).toBe(git(["rev-parse", "HEAD"]));
	expect(readFileSync(join(destination, "retained.txt"), "utf8")).toBe(
		"unfinished work",
	);
	// Every later retry gets its own path; no checkout is reused while dirty.
	writeFileSync(join(retry, "second.txt"), "second attempt");
	expect(await provisionLaneWorktree(repo, destination)).toBe(
		`${destination}-3`,
	);
	expect(readFileSync(join(retry, "second.txt"), "utf8")).toBe(
		"second attempt",
	);
}, 30_000);

it("keeps a registered worktree holding unlanded commits and provisions beside it", async () => {
	const { root, repo, git } = gitFixture(true);
	const destination = join(root, "repo");
	git(["worktree", "add", "--detach", destination]);
	git(
		["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "local"],
		destination,
	);
	const local = git(["rev-parse", "HEAD"], destination);
	expect(await provisionLaneWorktree(repo, destination)).toBe(
		`${destination}-2`,
	);
	expect(git(["rev-parse", "HEAD"], destination)).toBe(local);
}, 30_000);

it("records and preserves an unpushed commit until origin/main contains it", async () => {
	const { root, repo, git } = gitFixture(true);
	const destination = await provisionLaneWorktree(repo, join(root, "repo"));
	git(
		[
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			"queued commit",
		],
		destination,
	);
	const sha = git(["rev-parse", "HEAD"], destination);
	expect(await unpushedLaneCommits(destination)).toEqual([sha]);
	expect(await cleanupLaneWorktree(repo, destination, () => false)).toBe(false);
	expect(git(["rev-parse", "HEAD"], destination)).toBe(sha);
	git(["push", "origin", "HEAD:main"], destination);
	expect(await unpushedLaneCommits(destination)).toEqual([]);
	expect(await cleanupLaneWorktree(repo, destination, () => false)).toBe(true);
}, 30_000);

it("replaces evicted checkouts, defers repeated preparation failures, and removes leftovers", async () => {
	const { root, repo, git } = gitFixture(true);
	git(["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "local"]);
	const leftover = join(repo, "leftover");
	mkdirSync(join(leftover, "node_modules"), { recursive: true });
	expect(await unpushedLaneCommits(leftover)).toEqual([]);

	const f = fixture({ executor: "devin" });
	f.items.splice(1);
	f.config.repo = repo;
	f.deps.hasRepository = (folder) => existsSync(join(folder, ".git"));
	f.deps.provision = provisionLaneWorktree;
	const oldRepo = join(f.dir, "runs", `${item().id}-1`, "repo");
	mkdirSync(join(oldRepo, "node_modules"), { recursive: true });
	writeFileSync(
		join(f.dir, `${item().id}-1.json`),
		JSON.stringify({
			itemId: item().id,
			version: 1,
			phase: "settled",
			outcome: "expired",
			attemptId: "evicted-attempt",
			repo: oldRepo,
			unpushedCommits: ["f".repeat(40)],
		}),
	);
	f.control.history.data = [{ id: "evicted-attempt", outcome: "expired" }];
	const installs: string[] = [];
	f.deps.installDependencies = async (folder) => {
		installs.push(folder);
		expect(existsSync(join(folder, ".git"))).toBe(true);
		throw new Error(
			"bun install --frozen-lockfile: dependency download failed",
		);
	};
	const path = join(f.dir, `${item().id}-2.json`);
	for (let count = 1; count <= 2; count++) {
		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved.phase).toBe("deferred");
		expect(saved.repo).not.toBe(oldRepo);
		expect(saved.unpushedCommits).toBeUndefined();
		expect(saved.preparationFailure.count).toBe(count);
		expect(saved.preparationFailure.retryAt - Date.now()).toBeGreaterThan(
			count * 60_000 - 5000,
		);
		await f.restart().tick();
		expect(installs).toHaveLength(count);
		saved.preparationFailure.retryAt = 0;
		writeFileSync(path, JSON.stringify(saved));
	}
	expect(f.events.some((event) => event.verb === "start")).toBe(false);
	expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
		'"run-folder-missing"',
	);

	const destination = await provisionLaneWorktree(
		repo,
		join(root, "evict", "repo"),
	);
	mkdirSync(join(destination, "node_modules", "leftover"), { recursive: true });
	const stale = new Date(Date.now() - 2 * 60 * 60_000);
	utimesSync(destination, stale, stale);
	expect(await cleanupLaneWorktree(repo, destination, () => false, true)).toBe(
		true,
	);
	expect(existsSync(destination)).toBe(false);
	// An interrupted eviction can also leave only generated dependencies.
	mkdirSync(join(destination, "node_modules"), { recursive: true });
	utimesSync(destination, stale, stale);
	expect(await cleanupLaneWorktree(repo, destination, () => false, true)).toBe(
		true,
	);
	expect(existsSync(destination)).toBe(false);
}, 30_000);

it.each([true, "terminal"] as const)(
	"evicts a checkout that still holds work, saving it under a ref first (%s)",
	async (evict) => {
		const { root, repo, git } = gitFixture(true);
		const run = join(root, "item-2");
		mkdirSync(run);
		const destination = await provisionLaneWorktree(repo, join(run, "repo"));
		git(
			[
				"-c",
				"commit.gpgsign=false",
				"commit",
				"--allow-empty",
				"-m",
				"rebased",
			],
			destination,
		);
		writeFileSync(join(destination, ".commit-msg.tmp"), "scratch");
		// Fresh work stays even under eviction: it may still be retried or pushed.
		expect(
			await cleanupLaneWorktree(repo, destination, () => false, true),
		).toBe(false);
		if (evict === true) utimesSync(destination, 1, 1);
		expect(await cleanupLaneWorktree(repo, destination, () => false)).toBe(
			false,
		);
		expect(
			await cleanupLaneWorktree(repo, destination, () => false, evict),
		).toBe(true);
		expect(existsSync(destination)).toBe(false);
		const saved = "refs/lane-evicted/item-2/repo";
		expect(git(["log", "--format=%s", "-2", saved])).toBe(
			"Evicted checkout snapshot\nrebased",
		);
		expect(git(["show", `${saved}:.commit-msg.tmp`])).toBe("scratch");
	},
	30_000,
);

it("evicts a stale checkout whose only changes are ignored files", async () => {
	const { root, repo, git } = gitFixture(true);
	const run = join(root, "item-4");
	mkdirSync(run);
	const destination = await provisionLaneWorktree(repo, join(run, "repo"));
	const common = resolve(
		destination,
		git(["rev-parse", "--git-common-dir"], destination),
	);
	mkdirSync(join(common, "info"), { recursive: true });
	writeFileSync(join(common, "info", "exclude"), "*.generated.json\n");
	writeFileSync(join(destination, "wrangler.local.generated.json"), "{}");
	utimesSync(destination, 1, 1);
	expect(await cleanupLaneWorktree(repo, destination, () => false, true)).toBe(
		true,
	);
	expect(existsSync(destination)).toBe(false);
}, 30_000);

it("deletes a stale folder Git no longer knows only under eviction", async () => {
	const { root, repo } = gitFixture(true);
	const destination = join(root, "repo");
	mkdirSync(destination);
	writeFileSync(join(destination, "README.md"), "leftover");
	utimesSync(destination, 1, 1);
	expect(await cleanupLaneWorktree(repo, destination, () => false)).toBe(false);
	expect(await cleanupLaneWorktree(repo, destination, () => false, true)).toBe(
		true,
	);
	expect(existsSync(destination)).toBe(false);
});

it("counts a checkout whose folder is already gone as removed and frees its path", async () => {
	const { root, repo, git } = gitFixture(true);
	const destination = await provisionLaneWorktree(repo, join(root, "repo"));
	rmSync(destination, { recursive: true });
	// The dispatcher's lock keeps the registration through `worktree prune`.
	git(["worktree", "prune"]);
	expect(git(["worktree", "list", "--porcelain"])).toContain(
		"locked Tedix dispatcher checkout",
	);
	const reasons: string[] = [];
	expect(
		await cleanupLaneWorktree(
			repo,
			destination,
			() => false,
			false,
			(reason) => reasons.push(reason),
		),
	).toBe(true);
	expect(reasons).toEqual([]);
	expect(git(["worktree", "list", "--porcelain"])).not.toContain("locked");
	// The next run gets the same path instead of a `repo-2` sibling.
	expect(await provisionLaneWorktree(repo, join(root, "repo"))).toBe(
		destination,
	);
}, 30_000);

it("saves the files of a checkout that lost its Git registration before deleting it", async () => {
	const { root, repo, git } = gitFixture(true);
	const run = join(root, "item-3");
	mkdirSync(run);
	const destination = await provisionLaneWorktree(repo, join(run, "repo"));
	writeFileSync(join(destination, "finished.txt"), "work");
	const registration = readFileSync(join(destination, ".git"), "utf8").match(
		/^gitdir: (.+)$/m,
	)![1]!;
	rmSync(registration, { recursive: true });
	utimesSync(destination, 1, 1);
	const reasons: string[] = [];
	expect(
		await cleanupLaneWorktree(
			repo,
			destination,
			() => false,
			false,
			(reason) => reasons.push(reason),
		),
	).toBe(false);
	// Git's wording for a lost registration differs between versions.
	expect(reasons[0]).toStartWith("git cannot read the checkout: fatal: ");
	expect(await cleanupLaneWorktree(repo, destination, () => false, true)).toBe(
		true,
	);
	expect(existsSync(destination)).toBe(false);
	const saved = "refs/lane-evicted/item-3/repo";
	expect(git(["show", `${saved}:finished.txt`])).toBe("work");
	expect(git(["log", "--format=%s", "-1", saved])).toBe(
		"Evicted checkout snapshot",
	);
	// The source checkout's own index and files are untouched.
	expect(git(["status", "--porcelain"])).toBe("");

	// A checkout that never finished holds nothing `origin/main` lacks.
	const halfMade = join(root, "item-4", "repo");
	mkdirSync(halfMade, { recursive: true });
	writeFileSync(join(halfMade, ".git"), `gitdir: ${registration}\n`);
	utimesSync(halfMade, 1, 1);
	expect(await cleanupLaneWorktree(repo, halfMade, () => false, true)).toBe(
		true,
	);
	expect(existsSync(halfMade)).toBe(false);
	expect(() => git(["rev-parse", "refs/lane-evicted/item-4/repo"])).toThrow();
}, 30_000);

it("reuses a clean registered worktree left by a failed admission at fresh origin/main", async () => {
	const { root, repo, git } = gitFixture(true);
	const destination = join(root, "repo");
	git(["worktree", "add", "--detach", destination]);
	git(["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "next"]);
	git(["push", "origin", "main"]);
	expect(await provisionLaneWorktree(repo, destination)).toBe(destination);
	expect(git(["rev-parse", "HEAD"], destination)).toBe(
		git(["rev-parse", "HEAD"]),
	);
	expect(existsSync(`${destination}-2`)).toBe(false);
}, 30_000);

it.each([false, true])(
	"keeps the checkout locked from provisioning until the dispatcher removes it (reused=%s)",
	async (reused) => {
		const { root, repo, git } = gitFixture(true);
		const destination = join(root, "repo");
		if (reused) await provisionLaneWorktree(repo, destination);
		expect(await provisionLaneWorktree(repo, destination)).toBe(destination);
		expect(git(["worktree", "list", "--porcelain"])).toContain(
			"locked Tedix dispatcher checkout",
		);
		// A lane worker following worktree-closeout cannot remove it before proof.
		expect(() => git(["worktree", "remove", destination])).toThrow(/locked/);
		expect(existsSync(destination)).toBe(true);
		expect(await cleanupLaneWorktree(repo, destination, () => false)).toBe(
			true,
		);
		expect(existsSync(destination)).toBe(false);
	},
	30_000,
);

it("keeps its own lock when dispatcher cleanup cannot remove the checkout", async () => {
	const { root, repo, git } = gitFixture(true);
	const destination = await provisionLaneWorktree(repo, join(root, "repo"));
	writeFileSync(join(destination, "unsaved.txt"), "work");
	expect(await cleanupLaneWorktree(repo, destination, () => false)).toBe(false);
	expect(git(["worktree", "list", "--porcelain"])).toContain(
		"locked Tedix dispatcher checkout",
	);
}, 30_000);

it("extracts and deduplicates final-message and local commits, accepting only origin/main ancestors", async () => {
	const { root, repo, git } = gitFixture();
	const base = git(["rev-parse", "HEAD"]);
	const remote = join(root, "origin.git");
	git(["init", "--bare", remote]);
	git(["remote", "add", "origin", remote]);
	git([
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--allow-empty",
		"-m",
		"landed",
	]);
	const landed = git(["rev-parse", "HEAD"]);
	git(["push", "origin", "main"]);
	git([
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--allow-empty",
		"-m",
		"unpublished",
	]);
	const unpublished = git(["rev-parse", "HEAD"]);
	expect(await landedLaneCommits(repo, base, "")).toEqual([landed]);
	expect(
		await landedLaneCommits(
			repo,
			base,
			`Result ${landed} ${unpublished} ${"f".repeat(40)}`,
		),
	).toEqual([landed]);
	// Guarded push can rebase/reset the lane, so its final message is also evidence input.
	git(["reset", "--hard", base]);
	expect(await landedLaneCommits(repo, base, `Result ${landed}`)).toEqual([
		landed,
	]);
	// A main commit that predates the lane's base is not this lane's result.
	expect(
		await landedLaneCommits(repo, landed, `Rebased onto ${landed}`),
	).toEqual([]);
	await expect(landedLaneCommits(repo, "f".repeat(40), "")).rejects.toThrow();
});

it("keeps foreign upstream commits out of two-Work rebase settlement and deployment proof", async () => {
	const { root, repo, git } = gitFixture(true);
	const base = git(["rev-parse", "HEAD"]);
	const commit = (path: string, work: string) => {
		mkdirSync(join(repo, path), { recursive: true });
		writeFileSync(join(repo, path, "source.ts"), path);
		git(["add", "."]);
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-m",
			`Fix ${path}\n\nWork-Item: ${work}\nAgent-Session: codex:test-session`,
		]);
		return git(["rev-parse", "HEAD"]);
	};
	git(["checkout", "-b", "own-work"]);
	commit("apps/api", item().id);
	git(["checkout", "main"]);
	const foreign = commit("apps/cms", item(2).id);
	git(["push", "origin", "main"]);
	git(["checkout", "own-work"]);
	git(["-c", "commit.gpgsign=false", "rebase", "main"]);
	const first = git(["rev-parse", "HEAD"]);
	const second = commit("apps/os", item().id);
	git(["push", "origin", "HEAD:main"]);
	const commits = await landedLaneCommits(
		repo,
		base,
		`${first} ${foreign}`,
		undefined,
		{
			workItemId: item().id,
		},
	);
	expect(new Set(commits)).toEqual(new Set([first, second]));

	const env = {
		TEDIX_CONFIG_DIR: join(root, "config"),
		TEDIX_API_URL: "https://api.example.test",
		TEDIX_OS_URL: "https://os.example.test",
		TEDIX_LANE_VERIFY_HEALTH_URLS: undefined,
	};
	const previous = Object.keys(env).map(
		(key) => [key, process.env[key]] as const,
	);
	fixtureCleanup.push(async () => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	const checked: string[] = [];
	const check = (apiSha: string, osSha: string) =>
		landedDeployments(repo, commits, undefined, options.scope, async (url) => {
			checked.push(url);
			if (url === "https://api.example.test/health")
				return Response.json({ deployedSha: apiSha });
			if (url === "https://os.example.test/health")
				return Response.json({ deployedSha: osSha });
			throw new Error(`Unrelated service checked: ${url}`);
		});
	await expect(check(first, second)).resolves.toHaveLength(2);
	expect(new Set(checked)).toEqual(
		new Set([
			"https://api.example.test/health",
			"https://os.example.test/health",
		]),
	);
	await expect(check(base, second)).rejects.toThrow(
		`does not prove deployment of ${first}`,
	);
	await expect(check(first, first)).rejects.toThrow(
		`does not prove deployment of ${second}`,
	);
}, 30_000);

it("rechecks reachability against origin/main and retains unknown proof on Git failure", async () => {
	const { root, repo, git } = gitFixture(true);
	const stale = join(root, "stale");
	git(["clone", join(root, "origin.git"), stale]);
	git([
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--allow-empty",
		"-m",
		"Landed",
	]);
	const landed = git(["rev-parse", "HEAD"]);
	git(["push", "origin", "main"]);
	expect(
		spawnSync("git", ["cat-file", "-e", landed], { cwd: stale }).status,
	).not.toBe(0);
	expect(await mainLaneCommits(stale, [landed])).toEqual([landed]);

	git([
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--allow-empty",
		"-m",
		"Unpushed",
	]);
	const unpushed = git(["rev-parse", "HEAD"]);
	expect(await mainLaneCommits(repo, [landed, unpushed])).toEqual([landed]);
	await expect(mainLaneCommits(repo, ["f".repeat(40)])).rejects.toThrow(
		"is missing from the product checkout after fetching origin/main",
	);
	git(["remote", "set-url", "origin", join(root, "unavailable.git")]);
	await expect(mainLaneCommits(repo, [landed])).rejects.toThrow(
		LaneCommitFetchError,
	);
});

it("finds only main Work commits beyond the Attempt base and excludes prose, duplicate trailers and unpushed commits", async () => {
	const { root, repo, git } = gitFixture(true);
	const stale = join(root, "stale");
	git(["clone", join(root, "origin.git"), stale]);
	const commit = (message: string) => {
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
	commit(`Mention Work-Item: ${item().id} in prose`);
	commit(`Duplicate\n\nWork-Item: ${item().id}\nWork-Item: ${item(2).id}`);
	const prior = commit(
		`Earlier fix\n\nWork-Item: ${item().id}\nAgent-Session: codex:older`,
	);
	git(["push", "origin", "main"]);
	const current = commit(
		`Current fix\n\nWork-Item: ${item().id}\nAgent-Session: codex:current`,
	);
	git(["push", "origin", "main"]);
	commit(`Unpushed\n\nWork-Item: ${item().id}`);
	expect(await mainWorkCommits(stale, item().id, prior)).toEqual([current]);
	expect(await mainWorkCommits(stale, item().id, current)).toEqual([]);
	expect(await mainWorkCommits(repo, item(3).id, prior)).toEqual([]);
	git(["remote", "set-url", "origin", join(root, "unavailable.git")]);
	await expect(mainWorkCommits(repo, item().id, prior)).rejects.toBeInstanceOf(
		LaneCommitFetchError,
	);
});

describe("existing commit custody", () => {
	let fixture: ReturnType<typeof gitFixture>;
	let first: string;
	let second: string;
	const tracked = "fix.txt";
	const commit = (subject: string) => {
		const { git } = fixture;
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			subject,
		]);
		return git(["rev-parse", "HEAD"]);
	};
	// Repository construction must not consume the custody-check deadline.
	beforeAll(() => {
		fixture = gitFixture(false, false);
		const { root, repo, git } = fixture;
		const remote = join(root, "origin.git");
		git(["init", "--bare", remote]);
		git(["remote", "add", "origin", remote]);
		writeFileSync(join(repo, tracked), "fixed");
		git(["add", tracked]);
		first = commit("earlier fix");
		second = commit("later fix");
		git(["push", "origin", "main"]);
	});
	afterAll(() => {
		if (fixture) rmSync(fixture.root, { recursive: true, force: true });
	});
	it("accepts cited existing commits only when each is on origin/main and the checkout holds no change of its own", async () => {
		const { root, repo, git } = fixture;
		expect(await existingLaneCommits(repo, [first, second])).toBeUndefined();
		expect(await existingLaneCommits(repo, [first, "f".repeat(40)])).toBe(
			"ffffffffffff is not on origin/main",
		);
		// Files the run only created, such as test output, are not a change.
		writeFileSync(join(repo, "test-output.log"), "passed");
		expect(await existingLaneCommits(repo, [first])).toBeUndefined();
		writeFileSync(join(repo, tracked), "changed by the run");
		expect(await existingLaneCommits(repo, [first])).toBe(
			"the checkout has uncommitted changes to tracked files",
		);
		git(["checkout", "--", tracked]);
		const unpushed = commit("not pushed");
		expect(await existingLaneCommits(repo, [first])).toBe(
			"the checkout has 1 commit that is not on origin/main",
		);
		// A commit that never reached main is no evidence, even when cited.
		expect(await existingLaneCommits(repo, [unpushed])).toBe(
			`${unpushed.slice(0, 12)} is not on origin/main`,
		);
		git(["reset", "--hard", second]);
		git(["remote", "set-url", "origin", join(root, "missing.git")]);
		await expect(existingLaneCommits(repo, [first])).rejects.toBeInstanceOf(
			LaneCommitFetchError,
		);
	});
});

describe("historical commit custody", () => {
	const session = "codex:original-session";
	const { root, repo, git } = gitFixture(true, false);
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	const commit = (trailers: string) => {
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			`Fix\n\n${trailers}`,
		]);
		return git(["rev-parse", "HEAD"]);
	};
	const sameWork = commit(`Work-Item: ${item().id}\nAgent-Session: ${session}`);
	const unrelated = commit(
		`Work-Item: ${item(2).id}\nAgent-Session: ${session}`,
	);
	const missing = commit(`Work-Item: ${item().id}`);
	const duplicate = commit(
		`Work-Item: ${item().id}\nWork-Item: ${item(2).id}\nAgent-Session: ${session}`,
	);
	git(["push", "origin", "main"]);
	const base = git(["rev-parse", "HEAD"]);
	const unlanded = commit(`Work-Item: ${item().id}\nAgent-Session: ${session}`);
	it("recovers cited same-Work history only with original session custody on origin/main", async () => {
		const verified: string[] = [];
		const recovery = {
			workItemId: item().id,
			verifySession: async (value: string) => {
				verified.push(value);
				return value === session;
			},
		};
		const fetched = { fetch: () => {}, sleep: async () => {} };
		const message = [sameWork, unrelated, missing, duplicate, unlanded].join(
			" ",
		);
		expect(await landedLaneCommits(repo, base, sameWork, fetched)).toEqual([]);
		expect(
			await landedLaneCommits(repo, base, message, fetched, recovery),
		).toEqual([sameWork]);
		expect(verified).toEqual([session]);
		git(["reset", "--hard", base]);
		expect(await landedLaneCommits(repo, base, "", fetched, recovery)).toEqual(
			[],
		);
		expect(
			await landedLaneCommits(repo, base, sameWork, fetched, {
				...recovery,
				verifySession: async () => false,
			}),
		).toEqual([]);
	});
});

it("finishes repository reads before awaiting recovered commit custody", async () => {
	const { repo, git } = gitFixture(true);
	const session = "codex:original-session";
	const commits = [1, 2].map(() => {
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			`Fix\n\nWork-Item: ${item().id}\nAgent-Session: ${session}`,
		]);
		return git(["rev-parse", "HEAD"]);
	});
	git(["push", "origin", "main"]);
	const base = git(["rev-parse", "HEAD"]);
	let removed = false;
	expect(
		await landedLaneCommits(
			repo,
			base,
			commits.join(" "),
			{
				fetch: () => {},
				sleep: async () => {},
			},
			{
				workItemId: item().id,
				verifySession: async () => {
					if (!removed) {
						removed = true;
						rmSync(repo, { recursive: true });
					}
					return true;
				},
			},
		),
	).toEqual(commits);
});

it.each([false, true])(
	"retries commit fetch with backoff, exhausted=%s",
	async (exhausted) => {
		const { repo, git } = gitFixture();
		const base = git(["rev-parse", "HEAD"]);
		const delays: number[] = [];
		let calls = 0;
		const proof = landedLaneCommits(repo, base, "b".repeat(40), {
			fetch: () => {
				if (++calls < 3 || exhausted) throw new Error("offline");
			},
			sleep: async (ms) => {
				delays.push(ms);
			},
		});
		if (exhausted)
			await expect(proof).rejects.toBeInstanceOf(LaneCommitFetchError);
		else expect(await proof).toEqual([]);
		expect(calls).toBe(3);
		expect(delays).toEqual([1000, 2000]);
	},
);

describe("retained run sweep", () => {
	const prepared = fixture({ autoCleanup: false });
	afterAll(async () => {
		await prepared.cleanup();
		rmSync(prepared.dir, { recursive: true, force: true });
	});
	const { dir, items, control } = prepared;
	items.splice(0);
	control.cleanupResult = false;
	for (let n = 10; n < 725; n++) {
		const old = item(n);
		const repo = join(dir, "runs", `${old.id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(
			join(dir, `${old.id}-2.json`),
			JSON.stringify({
				itemId: old.id,
				version: 2,
				phase: "settled",
				outcome: "failed",
				repo,
			}),
		);
	}
	it("queries ready work before sweeping every retained run checkout", async () => {
		const { dispatcher, dir, control } = prepared;
		await dispatcher.tick();
		await dispatcher.drain();
		// The startup sweep revisits every settled run in one pass instead of
		// reclaiming a single checkout per tick.
		expect(control.cleanups).toBe(715);
		expect(control.cleanupAfterPickup).toEqual(
			Array.from({ length: 715 }, () => true),
		);
		expect(dispatcher.nextTickDelayMs()).toBe(30_000);
		expect(
			existsSync(join(dir, "dispatcher.log")) &&
				readFileSync(join(dir, "dispatcher.log"), "utf8").includes(
					"worktree-retained",
				),
		).toBe(false);
	});
});

it("backs off retained cleanup and archives only removed run metadata", async () => {
	const { dispatcher, restart, dir, items, control } = fixture();
	items.splice(0);
	const repo = join(dir, "runs", "finished", "repo");
	mkdirSync(repo, { recursive: true });
	const path = join(dir, `${item().id}-2.json`);
	writeFileSync(
		path,
		JSON.stringify({
			itemId: item().id,
			version: 2,
			phase: "settled",
			outcome: "failed",
			repo,
		}),
	);
	control.cleanupResult = false;
	await dispatcher.tick();
	await dispatcher.tick();
	expect(control.cleanups).toBe(1);
	expect(existsSync(repo)).toBe(true);
	expect(existsSync(join(dir, "dispatcher.log"))).toBe(false);
	writeFileSync(join(dirname(repo), "last.txt"), "Result in OS");
	control.cleanupResult = true;
	control.cleanupRemoves = true;
	const recovering = restart();
	await recovering.tick();
	await recovering.drain();
	expect(existsSync(dirname(repo))).toBe(false);
	const archived = readdirSync(join(dir, "archive"));
	expect(archived).toHaveLength(1);
	expect(
		readFileSync(join(dir, "archive", archived[0]!, "last.txt"), "utf8"),
	).toBe("Result in OS");
});

it.each(["admitted", "unknown"])(
	"retries the same terminal failed Work with a foreign PID only when admission is %s",
	async (admissionState) => {
		const child = spawn(
			process.execPath,
			["-e", "setTimeout(() => {}, 30000)"],
			{ detached: true, stdio: "ignore" },
		);
		await once(child, "spawn");
		const f = fixture();
		f.items.splice(1);
		const repo = join(f.dir, "runs", `${item().id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(join(repo, "checkpoint.txt"), "retain failed work");
		f.control.provisionError = new Error(
			"Retained failed checkout must be reused",
		);
		writeFileSync(
			join(f.dir, `${item().id}-2.json`),
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "settled",
				outcome: "failed",
				admissionState,
				attemptId: "old-attempt",
				session: "codex:old-session",
				pid: child.pid,
				processIdentity: "old-process-identity",
				repo,
			}),
		);
		f.control.history.data = [
			{
				id: "old-attempt",
				externalSessionKey: "codex:old-session",
				outcome: "failed",
				metadata: { dispatchVersion: 2 },
			},
		];
		const signals = spyOn(process, "kill");
		try {
			await f.dispatcher.tick();
			if (admissionState === "admitted")
				await until(() => f.releases.length === 1);
			expect(f.releases).toHaveLength(admissionState === "admitted" ? 1 : 0);
			expect(readFileSync(join(repo, "checkpoint.txt"), "utf8")).toBe(
				"retain failed work",
			);
			expect(
				signals.mock.calls.filter(
					([pid, signal]) => Math.abs(pid) === child.pid && signal !== 0,
				),
			).toHaveLength(0);
		} finally {
			signals.mockRestore();
			for (const release of f.releases) release();
			await f.dispatcher.drain();
			const exited = once(child, "exit");
			process.kill(-child.pid!, "SIGTERM");
			await exited;
		}
	},
);

it.each(["succeeded", "failed"])(
	"only retries settled failures on the same revision: %s",
	async (outcome) => {
		const { dispatcher, dir, items, releases, events, control } = fixture();
		items.splice(1);
		writeFileSync(
			join(dir, `${item().id}-2.json`),
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "settled",
				outcome,
				attemptId: "old-attempt",
				recheckAt: 0,
			}),
		);
		control.history.data = [
			{ id: "old-attempt", outcome, metadata: { dispatchVersion: 2 } },
		];
		await dispatcher.tick();
		if (outcome === "failed") {
			await until(() => releases.length === 1);
			releases[0]!();
		}
		await dispatcher.drain();
		expect(events.filter((e) => e.verb === "start" && e.input)).toHaveLength(
			outcome === "failed" ? 1 : 0,
		);
	},
);

it.each([
	"dirty",
	"unlanded",
	"live",
	"locked",
	"ignored",
	"landed",
	"emptied",
])("cleanup protects work and uses origin/main: %s", async (state) => {
	const { root, repo, git } = gitFixture(true);
	if (state === "emptied") {
		writeFileSync(join(repo, "tracked.txt"), "committed");
		git(["add", "tracked.txt"]);
		git(["-c", "commit.gpgsign=false", "commit", "-m", "track a file"]);
		git(["push", "origin", "main"]);
	}
	const destination = join(root, "runs", "finished", "repo");
	git(["worktree", "add", "--detach", destination]);
	if (state === "emptied") rmSync(join(destination, "tracked.txt"));
	if (state === "dirty")
		writeFileSync(join(destination, "unfinished.txt"), "keep");
	if (state === "unlanded" || state === "landed") {
		git(
			[
				"-c",
				"commit.gpgsign=false",
				"commit",
				"--allow-empty",
				"-m",
				"run work",
			],
			destination,
		);
		if (state === "landed") {
			git(["push", "origin", "HEAD:main"], destination);
			git(["fetch", "origin", "main"]);
			expect(git(["rev-parse", "HEAD"])).not.toBe(
				git(["rev-parse", "HEAD"], destination),
			);
		}
	}
	if (state === "locked") git(["worktree", "lock", destination]);
	if (state === "ignored") {
		writeFileSync(join(destination, ".gitignore"), ".env\n");
		git(["add", ".gitignore"], destination);
		git(
			["-c", "commit.gpgsign=false", "commit", "-m", "ignore local settings"],
			destination,
		);
		git(["push", "origin", "HEAD:main"], destination);
		git(["fetch", "origin", "main"]);
		writeFileSync(join(destination, ".env"), "LOCAL_SETTING=keep");
	}
	const removed = state === "landed" || state === "emptied";
	expect(
		await cleanupLaneWorktree(repo, destination, () => state === "live"),
	).toBe(removed);
	expect(existsSync(destination)).toBe(!removed);
});

it("reclaims one run directory per pass that no receipt refers to", async () => {
	const { dispatcher, dir, items, control } = fixture();
	items.splice(0);
	const current = item(1);
	const orphan = join(dir, "runs", `${current.id}-1`);
	const kept = join(dir, "runs", `${current.id}-2`);
	const briefOnly = join(dir, "runs", `${item(2).id}-3`);
	mkdirSync(join(orphan, "repo"), { recursive: true });
	mkdirSync(join(kept, "repo"), { recursive: true });
	mkdirSync(briefOnly, { recursive: true });
	writeFileSync(join(briefOnly, "brief.txt"), "Done");
	// The current receipt resumes the newer checkout; its directory stays.
	writeFileSync(
		join(dir, `${current.id}-3.json`),
		JSON.stringify({
			itemId: current.id,
			version: 3,
			phase: "deferred",
			outcome: "failed",
			transportInterrupted: true,
			admissionState: "admitted",
			attemptId: "attempt",
			session: "codex:fictional",
			repo: join(kept, "repo"),
		}),
	);
	control.cleanupRemoves = true;
	// The first pass sweeps every orphaned run directory; the retained
	// receipt's checkout keeps its directory.
	for (let pass = 0; pass < 3; pass++) {
		await dispatcher.tick();
		await dispatcher.drain();
	}
	expect(control.cleanups).toBe(1);
	expect(existsSync(orphan)).toBe(false);
	expect(existsSync(briefOnly)).toBe(false);
	expect(existsSync(kept)).toBe(true);
	expect(readdirSync(join(dir, "archive"))).toHaveLength(2);
	const log = readFileSync(join(dir, "dispatcher.log"), "utf8");
	expect(log).toContain('"event":"run-archived"');
	expect(log).not.toContain(kept);
});

it("keeps a run directory whose checkout cleanup refuses", async () => {
	const { dispatcher, dir, items, control } = fixture();
	items.splice(0);
	const run = join(dir, "runs", `${item(1).id}-1`);
	mkdirSync(join(run, "repo"), { recursive: true });
	control.cleanupResult = false;
	await dispatcher.tick();
	await dispatcher.drain();
	await dispatcher.tick();
	await dispatcher.drain();
	expect(control.cleanups).toBe(1);
	expect(existsSync(join(run, "repo"))).toBe(true);
});

it("reports only repeated skips for accepted tasks assigned to the runner", async () => {
	const { dispatcher, dir, items } = fixture();
	writeDispatcherHealthSource(dir, options);
	const skipped = items[0]!;
	skipped.projectId = null;
	items[1]!.executorId = "devin";
	items[2]!.disposition = "proposed";
	const health = () =>
		JSON.parse(readFileSync(join(dir, "health-source.json"), "utf8")).skips;

	await dispatcher.tick();
	const firstPoll = health().observedAt;
	expect(health().entries).toEqual([]);
	await dispatcher.tick();
	expect(health().entries).toEqual([
		{ workItemId: skipped.id, reason: "Work has no project", since: firstPoll },
	]);

	skipped.projectId = item(1).projectId;
	skipped.activeAttempt = {
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
	};
	await dispatcher.tick();
	expect(health().entries).toEqual([]);
	await dispatcher.tick();
	expect(health().entries).toMatchObject([
		{ workItemId: skipped.id, reason: "Work already has a live Attempt" },
	]);
	items.splice(0);
	await dispatcher.tick();
	expect(health().entries).toEqual([]);
});

it.each(["memory"] as const)(
	"holds pass and requested admissions under low %s and records readiness",
	async (resource) => {
		const f = fixture();
		f.items.splice(1);
		let overloaded = true;
		f.deps.machineAdmission = machineAdmission({
			directory: join(f.dir, "machine-admission"),
			configRoot: f.dir,
			memory: () => ({
				availableBytes: (overloaded ? 4 : 32) * 1024 ** 3,
				pressure: "normal",
			}),
		});
		const reason =
			"Free RAM 4.0 GiB is below the 5.0 GiB floor; new runs are held";
		const dispatcher = f.restart();
		writeDispatcherHealthSource(f.dir, options);
		await dispatcher.tick();
		await dispatcher.tick();
		await dispatcher.startRequested(f.items[0]!.id);
		expect(f.events.some((event) => event.verb === "start")).toBe(false);
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			reason,
		);
		expect(
			JSON.parse(readFileSync(join(f.dir, "health-source.json"), "utf8")).skips
				.entries,
		).toMatchObject([
			{
				workItemId: f.items[0]!.id,
				reason,
			},
		]);
		overloaded = false;
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		expect(
			f.events.filter(
				(event) => event.verb === "start" && event.args[4] === "work",
			),
		).toHaveLength(1);
	},
);

it.each([
	["memory", "Free RAM 4.0 GiB is below the 5.0 GiB floor"],
	["disk", "150 GB of free disk space is required"],
] as const)(
	"rechecks %s after preparation before admission",
	async (resource, reason) => {
		const f = fixture();
		f.items.splice(1);
		let prepared = false;
		f.deps.machineAdmission = machineAdmission({
			directory: join(f.dir, "machine-admission"),
			configRoot: f.dir,
			memory: () => ({
				availableBytes:
					(prepared && resource === "memory" ? 4 : 32) * 1024 ** 3,
				pressure: "normal",
			}),
		});
		const install = f.deps.installDependencies!;
		f.deps.installDependencies = async (repo) => {
			await install(repo);
			prepared = true;
			if (resource === "disk") f.control.freeDiskBytes = 149_000_000_000;
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();
		expect(
			f.events.filter(
				(event) => event.verb === "start" && event.args[4] === "work",
			),
		).toHaveLength(0);
		expect(f.releases).toHaveLength(0);
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			reason,
		);
	},
);

it("caps pass admissions and prevents requested starts bypassing machine slots", async () => {
	const f = fixture();
	writeFileSync(
		join(f.dir, "machine-admission", "settings.json"),
		JSON.stringify({ maxRuns: 1 }),
	);
	await f.dispatcher.tick();
	await until(() => f.releases.length === 1);
	await f.dispatcher.startRequested(f.items[1]!.id);
	expect(
		f.events.filter(
			(event) => event.verb === "start" && event.args[4] === "work",
		),
	).toHaveLength(1);
	expect(f.deps.machineAdmission!.status()).toMatchObject({ count: 1, cap: 1 });
	f.releases[0]!();
	await f.dispatcher.drain();
	expect(f.deps.machineAdmission!.status().count).toBe(0);
	await f.dispatcher.startRequested(f.items[1]!.id);
	await until(() => f.releases.length === 2);
	f.releases[1]!();
	await f.dispatcher.drain();
	expect(
		f.events.filter(
			(event) => event.verb === "start" && event.args[4] === "work",
		),
	).toHaveLength(2);
});

it("holds new admissions on low disk and still reclaims checkouts", async () => {
	const { dispatcher, dir, items, events, control } = fixture();
	items.splice(1);
	writeDispatcherHealthSource(dir, options);
	const run = join(dir, "runs", `${item(9).id}-1`);
	mkdirSync(join(run, "repo"), { recursive: true });
	control.freeDiskBytes = 149_999_999_999;
	control.cleanupRemoves = true;
	await dispatcher.tick();
	await dispatcher.drain();
	expect(control.cleanups).toBe(1);
	expect(existsSync(run)).toBe(false);
	expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
		'"event":"disk-low"',
	);
	await dispatcher.tick();
	await dispatcher.startRequested(items[0]!.id);
	expect(
		JSON.parse(readFileSync(join(dir, "health-source.json"), "utf8")).skips
			.entries,
	).toMatchObject([
		{
			workItemId: items[0]!.id,
			reason: expect.stringContaining("150 GB of free disk space is required"),
		},
	]);
	expect(events.some((event) => event.verb === "start")).toBe(false);
	events.splice(0);
	control.freeDiskBytes = MIN_FREE_DISK_BYTES;
	items.splice(0);
	await dispatcher.tick();
	await dispatcher.drain();
	expect(events.filter((e) => e.verb === "list")).toHaveLength(1);
});

it("reclaims each settled run through an hour of pickup while an older checkout is still being removed", async () => {
	const { restart, dir, items, deps, releases } = fixture();
	items.splice(0);
	const startedAt = Date.now();
	const clock = spyOn(Date, "now").mockReturnValue(startedAt);
	const old = item(99);
	const repo = join(dir, "runs", `${old.id}-${old.version}`, "repo");
	mkdirSync(repo, { recursive: true });
	writeFileSync(
		join(dir, `${old.id}-2.json`),
		JSON.stringify({
			itemId: old.id,
			version: 2,
			phase: "settled",
			outcome: "succeeded",
			repo,
		}),
	);
	let finish!: (value: boolean) => void;
	const oldCleanup = new Promise<boolean>((resolve) => {
		finish = resolve;
	});
	const cleanup = spyOn(deps, "cleanup").mockImplementation(
		async (_source, destination) => {
			if (destination === repo) return oldCleanup;
			rmSync(destination, { recursive: true, force: true });
			return true;
		},
	);
	const dispatcher = restart();
	try {
		await dispatcher.tick();
		expect(cleanup).toHaveBeenCalledTimes(1);
		for (let minute = 10; minute <= 60; minute += 10) {
			clock.mockReturnValue(startedAt + minute * 60_000);
			const ready = item(minute);
			items.splice(0, items.length, ready);
			const run = join(dir, "runs", `${ready.id}-${ready.version}`);
			await dispatcher.tick();
			await until(() => releases.length === 1);
			expect(existsSync(run)).toBe(true);
			releases.shift()!();
			await until(() => !existsSync(run));
			expect(readdirSync(join(dir, "runs"))).toEqual([basename(dirname(repo))]);
		}
	} finally {
		finish(false);
		for (const release of releases) release();
		await dispatcher.drain();
		clock.mockRestore();
	}
});

it("holds an admission if preparing the checkout crosses the free disk floor", async () => {
	const { restart, dir, items, deps, control, events } = fixture();
	items.splice(1);
	const install = deps.installDependencies!;
	deps.installDependencies = async (repo) => {
		await install(repo);
		control.freeDiskBytes = MIN_FREE_DISK_BYTES - 1;
	};
	const dispatcher = restart();
	await dispatcher.tick();
	await dispatcher.drain();
	expect(
		events.some((event) => event.verb === "start" && event.args[4] === "work"),
	).toBe(false);
	expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
		`At least ${MIN_FREE_DISK_BYTES / 1e9} GB of free disk space is required`,
	);
});

it("detects a live process inside a landed worktree independently of its receipt", async () => {
	const { root, repo, git } = gitFixture(true);
	const destination = join(root, "runs", "old", "repo");
	git(["worktree", "add", "--detach", destination]);
	const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], {
		cwd: destination,
		detached: true,
		stdio: "ignore",
	});
	const ended = once(child, "exit");
	await once(child, "spawn");
	try {
		expect(await cleanupLaneWorktree(repo, destination)).toBe(false);
		expect(existsSync(destination)).toBe(true);
	} finally {
		if (child.exitCode === null && child.signalCode === null)
			child.kill("SIGTERM");
		await ended;
	}
});

it("keeps even an empty pending-proof marker fenced from retry and cleanup", async () => {
	const { dispatcher, dir, items, releases, control } = fixture();
	items.splice(1);
	const repo = join(dir, "runs", "pending", "repo");
	mkdirSync(repo, { recursive: true });
	writeFileSync(
		join(dir, `${item().id}-2.json`),
		JSON.stringify({
			itemId: item().id,
			version: 2,
			phase: "settled",
			outcome: "failed",
			pendingCommitProof: "",
			repo,
		}),
	);
	await dispatcher.tick();
	await dispatcher.drain();
	expect(releases).toHaveLength(0);
	expect(control.cleanups).toBe(0);
	expect(existsSync(repo)).toBe(true);
});

it("reclaims an expired run on startup without cap pressure while its result still waits", async () => {
	const { restart, dir, items, control, deps } = fixture();
	items.splice(0);
	const rows = ["expired", "failed"].map((outcome, n) => {
		const repo = join(dir, "runs", `${item(n + 1).id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(
			join(dir, `${item(n + 1).id}-2.json`),
			JSON.stringify({
				itemId: item(n + 1).id,
				version: 2,
				phase: "deferred",
				outcome,
				admissionState: "admitted",
				pendingCommitProof: "",
				repo,
			}),
		);
		return repo;
	});
	control.cleanupRemoves = true;
	let free = 200 * 1024 ** 3;
	deps.freeDiskBytes = () => free;
	const cleanup = deps.cleanup!;
	deps.cleanup = async (...args) => {
		const removed = await cleanup(...args);
		if (removed) free += 1024;
		return removed;
	};
	const dispatcher = restart();
	await dispatcher.tick();
	await dispatcher.drain();
	expect(rows.map((repo) => existsSync(repo))).toEqual([false, true]);
	expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
		"freed 1024 bytes",
	);
});

it("sweeps every settled run and keeps each Work item's latest receipt", async () => {
	const { dispatcher, dir, items, control } = fixture();
	items.splice(0);
	const rows = [item(1), item(2)].map((work) => {
		const repo = join(dir, "runs", `${work.id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		const path = join(dir, `${work.id}-2.json`);
		writeFileSync(
			path,
			JSON.stringify({
				itemId: work.id,
				version: 2,
				phase: "settled",
				outcome: "succeeded",
				repo,
			}),
		);
		return { repo, path };
	});
	control.cleanupRemoves = true;
	await dispatcher.tick();
	await dispatcher.drain();
	expect(control.cleanups).toBe(2);
	for (const row of rows) {
		expect(existsSync(row.repo)).toBe(false);
		expect(JSON.parse(readFileSync(row.path, "utf8")).phase).toBe("settled");
	}
	expect(readdirSync(join(dir, "archive"))).toHaveLength(2);
});

it("deletes the record of an expired run once its Work has a newer revision", async () => {
	const { dispatcher, dir, items } = fixture();
	items.splice(0);
	const rows = ["expired", "failed"].map((outcome, n) => {
		const work = item(n + 1);
		const record = (version: number, extra: object) =>
			writeFileSync(
				join(dir, `${work.id}-${version}.json`),
				JSON.stringify({ itemId: work.id, version, ...extra }),
			);
		record(1, { phase: "deferred", outcome, pendingCommitProof: "" });
		record(2, { phase: "settled", outcome: "succeeded" });
		return join(dir, `${work.id}-1.json`);
	});
	await dispatcher.tick();
	await dispatcher.drain();
	expect(rows.map((path) => existsSync(path))).toEqual([false, true]);
});

it.each([0, 3, 9])(
	"deletes only unprotected settled receipts from older Work revisions (cursor %i)",
	async (cursor) => {
		const { dispatcher, dir, items } = fixture();
		items.splice(0);
		const protectedRows = [
			{ pendingCommitProof: "" },
			// Keep reconciliation from consuming the protection this sweep tests.
			{ pendingObservation: {}, reportRetryAt: Number.MAX_SAFE_INTEGER },
			{ completionPending: true, completionRetryAt: Number.MAX_SAFE_INTEGER },
		];
		for (let n = 0; n <= protectedRows.length; n++) {
			const work = item(n + 1);
			for (const version of [1, 2])
				writeFileSync(
					join(dir, `${work.id}-${version}.json`),
					JSON.stringify({
						itemId: work.id,
						version,
						phase: "settled",
						outcome: "succeeded",
						...(version === 1 ? protectedRows[n - 1] : undefined),
					}),
				);
		}
		const runProtected = item(5);
		for (const version of [1, 2])
			writeFileSync(
				join(dir, `${runProtected.id}-${version}.json`),
				JSON.stringify({
					itemId: runProtected.id,
					version,
					phase: "settled",
					outcome: "succeeded",
				}),
			);
		mkdirSync(join(dir, "runs", `${runProtected.id}-1`, "repo"), {
			recursive: true,
		});

		dispatcher["reconciliationCursor"] = cursor;
		await dispatcher.tick();
		await dispatcher.drain();

		expect(existsSync(join(dir, `${item(1).id}-1.json`))).toBe(false);
		for (let n = 2; n <= 5; n++)
			expect(existsSync(join(dir, `${item(n).id}-1.json`))).toBe(true);
		for (let n = 1; n <= 5; n++)
			expect(existsSync(join(dir, `${item(n).id}-2.json`))).toBe(true);
		expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
			'"event":"receipts-pruned"',
		);
	},
);

it.each(["settled", "deferred"])(
	"saves Work-recorded unpushed commits in Git before %s cleanup",
	async (phase) => {
		const { repo: source, git } = gitFixture(true);
		const f = fixture({ capBytes: 1 });
		f.items.splice(0);
		f.control.runSize = 2;
		f.config.repo = source;
		delete f.deps.cleanup;
		const destination = join(f.dir, "runs", `${item().id}-2`, "repo");
		git(["worktree", "add", "--detach", destination]);
		git(
			[
				"-c",
				"commit.gpgsign=false",
				"commit",
				"--allow-empty",
				"-m",
				"queued work",
			],
			destination,
		);
		const sha = git(["rev-parse", "HEAD"], destination);
		const path = join(f.dir, `${item().id}-2.json`);
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase,
				outcome: phase === "settled" ? "succeeded" : "expired",
				repo: destination,
				unpushedCommits: [sha],
				unpushedCommented: JSON.stringify([destination, [sha]]),
			}),
		);
		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();
		expect(existsSync(destination)).toBe(false);
		expect(git(["rev-parse", `refs/lane-evicted/${item().id}-2/repo`])).toBe(
			sha,
		);
		expect(JSON.parse(readFileSync(path, "utf8")).repo).toBe(destination);
	},
);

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

it("evicts the oldest removable run checkouts until the retained cap holds", async () => {
	const { dispatcher, dir, items, control } = fixture({
		capBytes: 5 * 1024 ** 3,
	});
	items.splice(0);
	const gb = 1024 ** 3;
	// Checkouts kept for an interrupted run's retry survive the ordinary
	// sweep; only cap pressure can evict them.
	const runs = [item(1), item(2), item(3)].map((work, n) => {
		const run = join(dir, "runs", `${work.id}-2`);
		const repo = join(run, "repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(
			join(dir, `${work.id}-2.json`),
			JSON.stringify({
				itemId: work.id,
				version: 2,
				phase: "deferred",
				outcome: "failed",
				transportInterrupted: true,
				admissionState: "admitted",
				attemptId: `attempt-${n}`,
				session: "codex:interrupted",
				repo,
			}),
		);
		utimesSync(run, n + 1, n + 1);
		control.runSizes.set(run, 3 * gb);
		return run;
	});
	control.cleanupRemoves = true;
	await dispatcher.tick();
	await dispatcher.drain();
	// 9 GB over a 5 GB cap frees the two oldest run directories; the newest
	// retained checkout stays.
	expect(existsSync(runs[0]!)).toBe(false);
	expect(existsSync(runs[1]!)).toBe(false);
	expect(existsSync(runs[2]!)).toBe(true);
	const log = readFileSync(join(dir, "dispatcher.log"), "utf8");
	expect(log).toContain('"event":"checkout-cap"');
	expect(log).toContain('"event":"checkout-evicted"');
});

it("admits ready high-priority opencode Work in one pass despite a refused checkout cap", async () => {
	const f = fixture({ executor: "opencode", capBytes: 1 });
	const ready = { ...f.items[0]!, priority: "high" as const };
	// High priority Work is offered frontier choices only.
	f.dispatcher["policy"] = {
		...f.dispatcher["policy"],
		tools: {
			...f.dispatcher["policy"].tools,
			opencode: {
				strengths: "Coding",
				menu: [{ model: "deep-example", effort: "low", frontier: true }],
			},
		},
	};
	f.items.splice(0);
	const repo = join(f.dir, "runs", `${item(99).id}-2`, "repo");
	mkdirSync(repo, { recursive: true });
	writeFileSync(
		join(f.dir, `${item(99).id}-2.json`),
		JSON.stringify({
			itemId: item(99).id,
			version: 2,
			phase: "settled",
			outcome: "failed",
			repo,
		}),
	);
	f.control.runSize = 42 * 1024 ** 3;
	f.control.cleanupResult = false;
	await f.dispatcher.tick();
	await f.dispatcher.drain();
	expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
		'"event":"checkout-cap-held"',
	);
	f.items.push(ready);
	await f.dispatcher.tick();
	await until(() => f.releases.length === 1);
	expect(
		f.events.filter(
			(event) => event.verb === "start" && event.args[4] === "work",
		),
	).toHaveLength(1);
	expect(existsSync(repo)).toBe(true);
	f.releases[0]!();
	await f.dispatcher.drain();
});

it("removes stale recovery folders and says when the cap cannot be met", async () => {
	const { dispatcher, dir, items, control } = fixture({ capBytes: 1 });
	items.splice(0);
	const run = join(dir, "runs", `${item().id}-2`);
	const sibling = join(dir, "runs", `${item().id}-3`);
	const stale = join(run, "repo.orphan-old");
	const fresh = join(run, "repo.orphan-new");
	const siblingFresh = join(sibling, "repo.orphan-new");
	mkdirSync(join(stale, "repo"), { recursive: true });
	mkdirSync(join(fresh, "repo"), { recursive: true });
	mkdirSync(join(siblingFresh, "repo"), { recursive: true });
	utimesSync(stale, 1, 1);
	control.runSize = 2;
	control.cleanupResult = false;
	await dispatcher.tick();
	await dispatcher.drain();
	expect(existsSync(stale)).toBe(false);
	expect(existsSync(fresh)).toBe(true);
	const log = readFileSync(join(dir, "dispatcher.log"), "utf8");
	expect(log).toContain('"event":"recovery-removed"');
	expect(log).toContain('"event":"checkout-cap-held"');
	expect(log).toContain("2 removable run folders refused removal");
	expect(log.match(/"event":"checkout-held"/g)).toHaveLength(2);
	expect(log).toContain(`${item().id}-2: refused`);
	expect(log).toContain(`${item().id}-3: refused`);
	expect(log).toContain("refused: it still has a checkout inside");
});

it("archives a run whose checkout is gone and evicts an abandoned staging worktree without losing its commit", async () => {
	const { repo: source, git } = gitFixture(true);
	const f = fixture({ capBytes: 1 });
	f.items.splice(0);
	f.control.runSize = 2;
	f.config.repo = source;
	// This fixture has no worker; the live-child test exercises process detection.
	f.deps.cleanup = (source, destination, evict, refused) =>
		cleanupLaneWorktree(source, destination, () => false, evict, refused);
	// The checkout the receipt names was removed earlier; a recovery folder
	// kept the run folder then and is gone now. Only logs remain.
	const emptied = join(f.dir, "runs", `${item(1).id}-2`);
	mkdirSync(emptied, { recursive: true });
	writeFileSync(join(emptied, "brief.txt"), "brief");
	writeFileSync(
		join(f.dir, `${item(1).id}-2.json`),
		JSON.stringify({
			itemId: item(1).id,
			version: 2,
			phase: "settled",
			outcome: "succeeded",
			repo: join(emptied, "repo"),
		}),
	);
	// A retry moved to `repo-2`, which is gone; the first checkout still
	// holds a commit and a registration that was pruned.
	const run = join(f.dir, "runs", `${item(2).id}-2`);
	const stageName = "lane-d1a20b01-5862-4039-91d7-fd0d68f51e44";
	const sibling = join(run, stageName);
	git(["worktree", "add", "--detach", sibling]);
	git(
		["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "finished"],
		sibling,
	);
	const sha = git(["rev-parse", "HEAD"], sibling);
	const halfMade = join(run, "repo-3");
	mkdirSync(halfMade);
	writeFileSync(
		join(halfMade, ".git"),
		"gitdir: /nonexistent/worktrees/repo\n",
	);
	utimesSync(sibling, 1, 1);
	utimesSync(halfMade, 1, 1);
	writeFileSync(
		join(f.dir, `${item(2).id}-2.json`),
		JSON.stringify({
			itemId: item(2).id,
			version: 2,
			phase: "settled",
			outcome: "failed",
			repo: join(run, "repo-2"),
		}),
	);
	const dispatcher = f.restart();
	await dispatcher.tick();
	await dispatcher.drain();
	expect(existsSync(emptied)).toBe(false);
	expect(existsSync(run)).toBe(false);
	expect(
		git(["rev-parse", `refs/lane-evicted/${item(2).id}-2/${stageName}`]),
	).toBe(sha);
	const log = readFileSync(join(f.dir, "dispatcher.log"), "utf8");
	expect(log).not.toContain("git cannot read the checkout");
	expect(log).not.toContain('"event":"checkout-held"');
	expect(
		readdirSync(join(f.dir, "archive"))
			.map((name) => name.slice(0, 38))
			.sort(),
	).toEqual([`${item(1).id}-2`, `${item(2).id}-2`]);
}, 30_000);

it("measures a finished run once, across sweeps and a runner restart", async () => {
	const f = fixture();
	f.items.splice(0);
	const run = join(f.dir, "runs", `${item().id}-2`);
	const repo = join(run, "repo");
	mkdirSync(repo, { recursive: true });
	// A checkout kept for a retry stays through every sweep.
	writeFileSync(
		join(f.dir, `${item().id}-2.json`),
		JSON.stringify({
			itemId: item().id,
			version: 2,
			phase: "deferred",
			outcome: "expired",
			admissionState: "admitted",
			attemptId: "attempt",
			session: "codex:interrupted",
			repo,
		}),
	);
	let measured = 0;
	f.deps.directoryBytes = async () => {
		measured++;
		return 1;
	};
	const sweep = async (dispatcher: LaneDispatcher) => {
		await dispatcher.tick();
		await dispatcher.drain();
	};
	const first = f.restart();
	await sweep(first);
	expect(measured).toBe(1);
	const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
	try {
		await sweep(first);
		await sweep(f.restart());
		expect(measured).toBe(1);
		// A new entry in the run directory changes what it holds.
		mkdirSync(join(run, "repo-2"));
		await sweep(f.restart());
		expect(measured).toBe(2);
	} finally {
		clock.mockRestore();
	}
});

it("measures every run folder in a cap sweep against one shared clone set", async () => {
	const f = fixture();
	f.items.splice(0);
	for (const n of [1, 2, 3]) {
		const work = item(n);
		const run = join(f.dir, "runs", `${work.id}-2`);
		const repo = join(run, "repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(
			join(f.dir, `${work.id}-2.json`),
			JSON.stringify({
				itemId: work.id,
				version: 2,
				phase: "deferred",
				outcome: "expired",
				admissionState: "admitted",
				attemptId: `attempt-${n}`,
				session: "codex:interrupted",
				repo,
			}),
		);
	}
	const seenSets: Array<StorageBlocks | undefined> = [];
	f.deps.directoryBytes = async (_path, seen) => {
		seenSets.push(seen);
		return 0;
	};
	const dispatcher = f.restart();
	await dispatcher.tick();
	await dispatcher.drain();
	expect(seenSets).toHaveLength(3);
	expect(seenSets[0]).toBeInstanceOf(StorageBlocks);
	expect(seenSets[1]).toBe(seenSets[0]);
	expect(seenSets[2]).toBe(seenSets[0]);
});

it("retries a run folder it could not measure hourly, not on every sweep", async () => {
	const { restart, dir, items, deps } = fixture();
	items.splice(0);
	const repo = join(dir, "runs", `${item().id}-2`, "repo");
	mkdirSync(repo, { recursive: true });
	writeFileSync(
		join(dir, `${item().id}-2.json`),
		JSON.stringify({
			itemId: item().id,
			version: 2,
			phase: "deferred",
			outcome: "expired",
			admissionState: "admitted",
			attemptId: "attempt",
			session: "codex:interrupted",
			repo,
		}),
	);
	let measured = 0;
	deps.directoryBytes = async () => {
		measured++;
		throw new Error("Command failed: du -sk");
	};
	const dispatcher = restart();
	const start = Date.now();
	const clock = spyOn(Date, "now").mockReturnValue(start);
	try {
		const measuredAfter = async (minutes: number) => {
			clock.mockReturnValue(start + minutes * 60_000);
			await dispatcher.tick();
			await dispatcher.drain();
			return measured;
		};
		expect(await measuredAfter(0)).toBe(1);
		expect(await measuredAfter(11)).toBe(1);
		expect(await measuredAfter(61)).toBe(2);
	} finally {
		clock.mockRestore();
	}
	expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
		'"event":"run-size-deferred"',
	);
});

it("waits longer after each refused checkout cleanup", async () => {
	const { dispatcher, dir, items, control } = fixture();
	items.splice(0);
	mkdirSync(join(dir, "runs", `${item().id}-1`, "repo"), { recursive: true });
	control.cleanupResult = false;
	const start = Date.now();
	const clock = spyOn(Date, "now").mockReturnValue(start);
	try {
		const cleanupsAfter = async (minutes: number) => {
			clock.mockReturnValue(start + minutes * 60_000);
			await dispatcher.tick();
			await dispatcher.drain();
			return control.cleanups;
		};
		expect(await cleanupsAfter(0)).toBe(1);
		expect(await cleanupsAfter(11)).toBe(2);
		// The second refusal doubles the wait to twenty minutes.
		expect(await cleanupsAfter(22)).toBe(2);
		expect(await cleanupsAfter(33)).toBe(3);
	} finally {
		clock.mockRestore();
	}
});

it("removes the checkouts earlier retries left beside the receipt's own", async () => {
	const { dispatcher, dir, items, control } = fixture();
	items.splice(0);
	const run = join(dir, "runs", `${item().id}-2`);
	for (const name of ["repo", "repo-2", "repo-3"])
		mkdirSync(join(run, name), { recursive: true });
	writeFileSync(
		join(dir, `${item().id}-2.json`),
		JSON.stringify({
			itemId: item().id,
			version: 2,
			phase: "deferred",
			outcome: "failed",
			transportInterrupted: true,
			admissionState: "admitted",
			attemptId: "attempt",
			session: "codex:interrupted",
			repo: join(run, "repo-3"),
		}),
	);
	control.cleanupRemoves = true;
	await dispatcher.tick();
	await dispatcher.drain();
	expect(readdirSync(run)).toEqual(["repo-3"]);
});

it("keeps only the newest archived run folders", async () => {
	const { dispatcher, dir, items } = fixture();
	items.splice(0);
	for (let n = 0; n < ARCHIVED_RUNS_KEPT + 2; n++)
		mkdirSync(join(dir, "archive", `${item(n).id}-2-${1000 + n}`), {
			recursive: true,
		});
	await dispatcher.tick();
	await dispatcher.drain();
	const kept = readdirSync(join(dir, "archive"));
	expect(kept).toHaveLength(ARCHIVED_RUNS_KEPT);
	expect(kept).not.toContain(`${item(0).id}-2-1000`);
	expect(kept).not.toContain(`${item(1).id}-2-1001`);
});

it("parses a retained-checkout cap from the flag or environment", () => {
	const args = ["--executor", "codex", "--rules", projectId];
	const env = { TEDIX_WORKSPACE: "acme", TEDIX_ORGANIZATION: "org_acme" };
	expect(
		parseServeOptions([...args, "--checkout-cap-gb", "25"], env)
			.checkoutCapBytes,
	).toBe(25 * 1024 ** 3);
	expect(
		parseServeOptions([...args, "--checkout-cap-gb", "0.5"], env)
			.checkoutCapBytes,
	).toBe(Math.round(0.5 * 1024 ** 3));
	expect(
		parseServeOptions(args, {
			...env,
			TEDIX_LANE_CHECKOUT_CAP_GB: "2",
		}).checkoutCapBytes,
	).toBe(2 * 1024 ** 3);
	expect(
		parseServeOptions([...args, "--checkout-cap-gb", "3"], {
			...env,
			TEDIX_LANE_CHECKOUT_CAP_GB: "2",
		}).checkoutCapBytes,
	).toBe(3 * 1024 ** 3);
	for (const gb of ["0", "-1", "NaN", "lots"])
		expect(() =>
			parseServeOptions([...args, "--checkout-cap-gb", gb], env),
		).toThrow("positive number of GB");
	// The cap survives a service-install round trip.
	const duty = runnerDutyFromServeOptions(
		parseServeOptions([...args, "--checkout-cap-gb", "25"], env),
	);
	expect(duty.checkoutCapGb).toBe(25);
	expect(runnerServeArgs(duty)).toContain("--checkout-cap-gb");
	expect(runnerServeArgs(duty)).toContain("25");
});

it.each(["codex", "claude-code", "opencode"] as const)(
	"continues the %s thread under fresh server admission beyond two resumes",
	async (executor) => {
		const f = fixture({ executor });
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		const launch = spyOn(f.deps, "launch");
		const clock = spyOn(Date, "now");
		let now = Date.now();
		clock.mockImplementation(() => now);
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		f.control.cleanupRemoves = true;
		f.control.telemetryOutcome = "failed";
		f.control.exitCode = 1;
		f.control.declareCompleted = false;
		const path = join(f.dir, `${item().id}-2.json`);
		let session: string | undefined;
		try {
			for (const [index, message] of [
				"stream disconnected before completion",
				"socket hang up",
				"connection reset by peer",
				"broken pipe",
			].entries()) {
				if (index === 1 && executor !== "codex") {
					f.control.startError =
						executor === "claude-code"
							? new Error("Admission response lost")
							: new CliReadError(
									"Admission refused: resource capacity",
									"CONFLICT",
								);
					const retry = f.restart();
					await retry.tick();
					await retry.drain();
					const pending = JSON.parse(readFileSync(path, "utf8"));
					expect(pending.session).toBe(session!);
					expect(pending.attemptId).toBeUndefined();
					expect(pending.retainedAttemptId).toBe("fictional-attempt-1");
					expect(pending.nativeResumeCount ?? 0).toBe(0);
					expect(launch).toHaveBeenCalledTimes(1);
					f.control.startError = undefined;
					now++;
					if (executor === "claude-code") {
						expect(pending.admissionState).toBe("not_sent");
						expect(pending.attemptId).toBeUndefined();
					}
				}
				f.control.finalMessage = message;
				const dispatcher = f.restart();
				await dispatcher.tick();
				await until(() => f.releases.length === index + 1);
				const active = JSON.parse(readFileSync(path, "utf8"));
				session ??= active.session;
				const nativeId = session!.slice(executor.length + 1);
				expect(active.session).toBe(session!);
				expect(active.attemptId).toBe(`fictional-attempt-${index + 1}`);
				expect(active.nativeResumeCount ?? 0).toBe(index);
				if (index) {
					expect(f.control.threadSessions.at(-1)).toBe(nativeId);
					const [, launched] = launch.mock.calls[index]!;
					// Built-in agents resume through their adapter, not CLI arguments.
					expect(launched?.sessionKey).toBe(nativeId);
				}
				f.releases[index]!();
				await dispatcher.drain();
				const saved = JSON.parse(readFileSync(path, "utf8"));
				expect(saved).toMatchObject({
					phase: "deferred",
					outcome: "failed",
				});
				expect(existsSync(saved.repo)).toBe(true);
				now++;
				f.control.history.data.unshift({
					id: saved.attemptId,
					externalSessionKey: saved.session,
					outcome: "failed",
					expiresAt: new Date(now - 1).toISOString(),
					metadata: { dispatchVersion: 2 },
				});
			}
			expect(launch).toHaveBeenCalledTimes(4);
			expect(f.events.filter(isWorkNote)).toHaveLength(0);
		} finally {
			clock.mockRestore();
		}
	},
);

it("does not charge settlement retries as additional execution failures", async () => {
	const f = fixture({ failSettle: true });
	f.items.splice(1);
	f.control.exitCode = 1;
	f.control.telemetryOutcome = "failed";
	await f.dispatcher.tick();
	await until(() => f.releases.length === 1);
	f.releases[0]!();
	await f.dispatcher.drain();
	const path = join(f.dir, `${item().id}-2.json`);
	const saved = JSON.parse(readFileSync(path, "utf8"));
	f.control.history.data = [
		{
			id: saved.attemptId,
			externalSessionKey: saved.session,
			outcome: null,
			expiresAt: new Date(Date.now() + 300000).toISOString(),
		},
	];
	saved.recheckAt = 0;
	writeFileSync(path, JSON.stringify(saved));
	await f.restart().tick();
	const retained = JSON.parse(readFileSync(path, "utf8"));
	expect(retained).toMatchObject({
		phase: "settling",
		settlementRetries: 2,
	});
	expect(f.releases).toHaveLength(1);
});

describe("structured dispatcher outcomes", () => {
	const interactionId = "55555555-5555-4555-8555-555555555555";
	const orgId = "66666666-6666-4666-8666-666666666666";
	const common = () => ({
		workItemId: item().id,
		workVersion: 2,
		contractVersion: 1,
		outcomeText: item().acceptanceContract!.doneLooksLike,
	});
	const waiting = () => ({
		...common(),
		outcome: "waiting_on_user",
		interactionId,
		requestVersion: 1,
		orgId,
		userId: "fictional-owner",
	});
	const existing = () => ({
		...common(),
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
		return saved;
	}
	it.each([
		"proven",
		"dirty",
		"foreignSession",
		"noEvidence",
		"incomplete",
		"ledgerUnavailable",
		"unconfigured",
	])("honors a configured local-only branch delivery: %s", async (state) => {
		const f = fixture();
		f.items.splice(1);
		f.items[0]!.workKind = "coding";
		const branch = "prepare/fictional-gap3";
		const git = (repo: string, args: string[]) => {
			const result = spawnSync(
				"git",
				[
					"-C",
					repo,
					"-c",
					"user.name=Test",
					"-c",
					"user.email=test@example.com",
					"-c",
					"commit.gpgsign=false",
					...args,
				],
				{ encoding: "utf8" },
			);
			if (result.status !== 0) throw new Error(result.stderr);
			return result.stdout.trim();
		};
		const source = gitFixture();
		const base = source.git(["rev-parse", "HEAD"]);
		if (state !== "unconfigured")
			f.items[0]!.metadata = {
				...f.items[0]!.metadata,
				artifactKind: "local_branch",
				artifactLocalBranch: { branch, baseCommit: base },
			};
		f.deps.provision = (_source, destination) => {
			source.git(["clone", source.repo, destination]);
			git(destination, ["remote", "remove", "origin"]);
			return destination;
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		const saved = liveFence(f);
		Object.assign(f.control.history.data[0]!, {
			workItemId: item().id,
			admissionId: "fictional-admission",
			startedAt: new Date(Date.now() - 60_000).toISOString(),
		});
		const repo: string = saved.repo;
		git(repo, ["checkout", "-b", branch]);
		writeFileSync(join(repo, "change.txt"), "local change");
		git(repo, ["add", "change.txt"]);
		git(repo, [
			"commit",
			"-m",
			`Change\n\nWork-Item: ${item().id}\nAgent-Session: ${state === "foreignSession" ? "codex:foreign" : saved.session}`,
		]);
		const sha = git(repo, ["rev-parse", "HEAD"]);
		if (state === "dirty") writeFileSync(join(repo, "change.txt"), "edited");
		const evidenceId = "55555555-5555-4555-8555-555555555555";
		if (state !== "noEvidence")
			f.control.evidence.data = [
				{
					id: evidenceId,
					attemptId: saved.attemptId,
					kind: "test_report",
					uri: "artifact://fictional-test-report",
					disposition: "pending",
				},
			];
		if (state === "ledgerUnavailable")
			f.control.evidenceError = new Error("gateway unavailable");
		const result = {
			...completedResult(),
			commitSha: sha,
			...(state === "incomplete"
				? { outcome: "incomplete", remaining: "Tests remain" }
				: {}),
		};
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(result)}`;
		f.releases[0]!();
		await dispatcher.drain();
		const settled = f.events.filter((e) => e.verb === "settle");
		const receipt = JSON.parse(
			readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"),
		);
		if (state === "ledgerUnavailable") {
			expect(settled).toHaveLength(0);
			expect(receipt.phase).toBe("settling");
			expect(receipt.pendingCommitProof).toBeDefined();
			return;
		}
		expect(settled).toHaveLength(1);
		expect(settled[0]!.args[settled[0]!.args.indexOf("--outcome") + 1]).toBe(
			state === "proven"
				? "succeeded"
				: state === "incomplete"
					? "rejected"
					: "failed",
		);
		expect(settled[0]!.args).not.toContain("--commit");
		const metadata = settled[0]!.input?.metadata as Record<string, unknown>;
		expect(metadata.recoveredCommits).toBeUndefined();
		if (state === "proven") {
			expect(settled[0]!.input?.settlement).toEqual({
				mode: "local_branch",
				branch,
				baseCommit: base,
				commitSha: sha,
				commitShas: [sha],
				evidenceId,
				evidenceUri: "artifact://fictional-test-report",
			});
			expect(f.briefs[0]).toContain(
				`local branch ${branch} based on ${base}; do not push it`,
			);
			expect(f.events.filter(requestsCompletion)).toHaveLength(1);
			// Nothing was pushed: the commit exists only on the retained branch.
			expect(git(repo, ["rev-parse", `refs/heads/${branch}`])).toBe(sha);
			expect(git(repo, ["remote"])).toBe("");
		} else {
			expect(metadata.settlement).toBeUndefined();
			expect(f.events.some(requestsCompletion)).toBe(false);
			expect(receipt.note).toContain(
				state === "unconfigured"
					? "No landed commit SHA on origin/main"
					: state === "incomplete"
						? "Accepted outcome incomplete"
						: "Local branch delivery is not proven",
			);
		}
	});
	describe("recovered proof lifetime", () => {
		const { root, repo, git } = gitFixture(true, false);
		afterAll(() => rmSync(root, { recursive: true, force: true }));
		const originalSession = "codex:original-session";
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			`Fix\n\nWork-Item: ${item().id}\nAgent-Session: ${originalSession}`,
		]);
		const sha = git(["rev-parse", "HEAD"]);
		git(["push", "origin", "main"]);
		const committedAt = Date.parse(git(["show", "-s", "--format=%cI", sha]));
		it.each([
			"recovered",
			"laterSessionAttempt",
			"originalVersion",
			"originalSucceeded",
			"originalCancelled",
			"interactiveOriginal",
			"work",
			"version",
			"contract",
			"text",
			"attempt",
			"session",
			"expired",
			"dispatchVersion",
			"originalWork",
			"originalAdmission",
			"outsideInterval",
			"missing",
			"ambiguous",
			"peer",
			"paginated",
			"truncated",
			"offline",
		])(
			"retains historical commit proof and original custody across restart: %s",
			async (state) => {
				const f = fixture();
				f.items.splice(1);
				f.items[0]!.workKind = "coding";
				const result = { ...completedResult(), commitSha: sha };
				f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(result)}`;
				f.deps.baseCommit = () => sha;
				let offline = true;
				f.deps.landedCommits = (_repo, base, message, deps, recovery) => {
					if (offline) throw new LaneCommitFetchError("offline");
					return landedLaneCommits(repo, base, message, deps, recovery);
				};
				const dispatcher = f.restart();
				await dispatcher.tick();
				await until(() => f.releases.length === 1);
				const saved = liveFence(f);
				Object.assign(f.control.history.data[0]!, { workItemId: item().id });
				const original = {
					id: "original-attempt",
					workItemId: item().id,
					externalSessionKey: originalSession,
					outcome: "expired" as string | null,
					admissionId: "original-admission",
					startedAt: new Date(committedAt - 60000).toISOString(),
					expiresAt: new Date(Date.now() + 60000).toISOString(),
					finishedAt: new Date(Date.now() + 60000).toISOString(),
					metadata: { dispatchVersion: 2 },
				};
				f.control.history.data.push(original);
				f.releases[0]!();
				await dispatcher.drain();
				const path = join(f.dir, `${item().id}-2.json`);
				const pending = JSON.parse(readFileSync(path, "utf8"));
				expect(pending.pendingCommitProof).toContain(sha);
				offline = false;
				const current = f.control.history.data[0]!;
				if (state === "work") f.items[0]!.id = item(2).id;
				if (state === "version") f.items[0]!.version++;
				if (state === "contract") f.items[0]!.acceptanceContract!.version++;
				if (state === "text")
					f.items[0]!.acceptanceContract!.doneLooksLike = "Changed outcome";
				if (state === "attempt") current.id = "different-attempt";
				if (state === "session") current.externalSessionKey = "codex:foreign";
				if (state === "expired")
					current.expiresAt = new Date(Date.now() - 1).toISOString();
				if (state === "dispatchVersion")
					current.metadata = { dispatchVersion: 1 };
				// An earlier dispatch of the same Work, an Attempt that already
				// settled succeeded with the commit, or an interactive session with no
				// dispatch metadata all vouch for the commit they landed.
				if (state === "originalVersion") original.metadata.dispatchVersion = 1;
				if (state === "originalSucceeded") original.outcome = "succeeded";
				if (state === "originalCancelled") original.outcome = "cancelled";
				if (state === "interactiveOriginal") {
					original.outcome = "succeeded";
					(original as { metadata?: unknown }).metadata = undefined;
				}
				if (state === "originalWork") original.workItemId = item(2).id;
				if (state === "originalAdmission") original.admissionId = "";
				if (state === "outsideInterval")
					original.startedAt = original.finishedAt;
				if (state === "laterSessionAttempt")
					f.control.history.data.push({
						...original,
						id: "later-attempt",
						startedAt: original.finishedAt,
					});
				if (state === "missing") f.control.history.data.pop();
				if (state === "ambiguous")
					f.control.history.data.push({ ...original, id: "duplicate-attempt" });
				if (state === "peer") original.outcome = null;
				if (state === "paginated")
					f.control.history.data.splice(
						1,
						0,
						...Array.from({ length: 123 }, (_, i) => ({
							...original,
							id: `prior-attempt-${i}`,
							externalSessionKey: `codex:prior-session-${i}`,
						})),
					);
				if (state === "truncated") f.control.history.nextCursor = "more";
				if (state === "offline") offline = true;
				pending.recheckAt = 0;
				writeFileSync(path, JSON.stringify(pending));
				try {
					await f.restart().tick();
				} catch (error) {
					if (state !== "attempt" && state !== "session") throw error;
				}
				await f.dispatcher.drain();
				const settled = f.events.filter((e) => e.verb === "settle");
				expect(settled).toHaveLength(
					[
						"recovered",
						"laterSessionAttempt",
						"originalVersion",
						"originalSucceeded",
						"originalCancelled",
						"interactiveOriginal",
						"paginated",
						"originalWork",
						"originalAdmission",
						"outsideInterval",
						"missing",
						"ambiguous",
						"peer",
						// Same revision, different contract: settle with the refusal.
						"contract",
						"text",
					].includes(state)
						? 1
						: 0,
				);
				const vouched = [
					"recovered",
					"laterSessionAttempt",
					"originalVersion",
					"originalSucceeded",
					"originalCancelled",
					"interactiveOriginal",
					"paginated",
				].includes(state);
				if (vouched) {
					expect(settled[0]!.input?.settlement).toEqual({
						mode: "commit",
						commitShas: [sha],
					});
					expect(settled[0]!.input?.metadata).toMatchObject({
						laneResult: result,
						recoveredCommits: [
							{
								commitSha: sha,
								attemptId: original.id,
								session: originalSession,
							},
						],
					});
					expect(settled[0]!.env.TEDIX_AGENT_SESSION).toBe(saved.session);
					expect(
						settled[0]!.args[settled[0]!.args.indexOf("--outcome") + 1],
					).toBe("succeeded");
					expect(f.events.filter(requestsCompletion)).toHaveLength(1);
					await f.restart().tick();
					await f.dispatcher.drain();
					expect(f.events.filter((e) => e.verb === "settle")).toHaveLength(1);
					expect(
						f.events.filter((e) => e.verb === "start" && e.args[4] === "work"),
					).toHaveLength(1);
				} else {
					expect(settled.some((e) => e.args.includes("succeeded"))).toBe(false);
					if (state === "contract" || state === "text") {
						const args = settled[0]!.args;
						expect(args[args.indexOf("--outcome") + 1]).toBe("failed");
						expect(args[args.indexOf("--note") + 1]).toContain(
							"Work contract does not match the recorded revision",
						);
					} else if (settled.length === 1) {
						const log = readFileSync(join(f.dir, "dispatcher.log"), "utf8");
						expect(log).toContain('"event":"custody-rejected"');
						if (state === "peer")
							expect(log).toContain(
								"the original Attempt has not reached a terminal outcome",
							);
					}
				}
				expect(f.releases).toHaveLength(1);
				expect(JSON.stringify(original)).not.toContain(sha);
			},
		);
	});
	it("rejects a retired final-question declaration without completing or opening another ask", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.commits = [];
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...common(), outcome: "question", question: "Which table?" })}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		liveFence(f);
		f.releases[0]!();
		await until(() => f.releases.length === 2);
		f.releases[1]!();
		await f.dispatcher.drain();
		expect(f.events.filter(requestsCompletion)).toHaveLength(0);
		expect(f.events.some((event) => event.verb === "interaction-create")).toBe(
			false,
		);
		expect(
			f.control.stepCalls.some((call) =>
				call.steps.some((step) => step.kind === "question"),
			),
		).toBe(false);
		expect(f.events.find((event) => event.verb === "settle")?.args).toContain(
			"failed",
		);
	});

	it("settles a Claude Code human wait when the Work title is the accepted outcome", async () => {
		const f = fixture({ executor: "claude-code" });
		f.items.splice(1);
		const work = f.items[0]!;
		Object.assign(work, {
			workKind: "coding",
			orgId,
			acceptanceContract: { version: 1 },
		});
		const result = { ...waiting(), outcomeText: work.title };
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(result)}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		liveFence(f);
		f.releases[0]!();
		await f.dispatcher.drain();

		const settlements = f.events.filter((event) => event.verb === "settle");
		expect(settlements).toHaveLength(1);
		expect(settlements[0]!.args).toContain("waiting_on_user");
		expect(settlements[0]!.input?.metadata).toMatchObject({
			laneResult: result,
		});
		expect(f.events.some(requestsCompletion)).toBe(false);
		expect(
			JSON.parse(
				readFileSync(join(f.dir, `${work.id}-${work.version}.json`), "utf8"),
			),
		).toMatchObject({ phase: "settled", outcome: "waiting_on_user" });
	});

	it("retains one human request across ticks and restart, then releases it on a Work edit while fresh Work advances", async () => {
		const f = fixture();
		f.items.splice(1);
		Object.assign(f.items[0]!, { workKind: "coding", orgId });
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(waiting())}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		liveFence(f);
		f.releases[0]!();
		await f.dispatcher.drain();
		const path = join(f.dir, `${item().id}-2.json`);
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
			phase: "settled",
			outcome: "waiting_on_user",
			laneResult: waiting(),
		});
		expect(f.events.filter(requestsCompletion)).toHaveLength(0);
		expect(
			f.events.filter((e) => e.verb === "settle")[0]!.input?.metadata,
		).toMatchObject({ laneResult: waiting() });
		const cli = f.deps.cli!;
		f.deps.cli = async <T>(
			args: string[],
			env: NodeJS.ProcessEnv,
		): Promise<T> => {
			if (args[5] === "interaction-get")
				throw new CliReadError("Owner only", "FORBIDDEN");
			return cli<T>(args, env);
		};
		f.items[0]!.version = 3;
		f.items.push(item(2));
		f.control.history.data = [];
		f.control.finalMessage = "Fresh result recorded";
		f.control.commits = ["b".repeat(40)];
		const restarted = f.restart();
		await restarted.tick();
		await until(() => f.releases.length === 3);
		f.releases[1]!();
		f.releases[2]!();
		await restarted.drain();
		await restarted.tick();
		await restarted.drain();
		// The old revision's wait released without an Interaction read: the
		// revised Work is admitted and checked on its own.
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
			phase: "deferred",
			waitReleasedAt: expect.any(Number),
		});
		expect(
			f.events.filter(
				(e) =>
					e.verb === "start" && e.args[4] === "work" && e.args[6] === item().id,
			),
		).toHaveLength(2);
		expect(
			f.events.some((e) => requestsCompletion(e) && e.args[6] === item(2).id),
		).toBe(true);
		expect(
			f.events.some((e) =>
				["interaction-create", "interaction-respond"].includes(e.verb),
			),
		).toBe(false);
	});
	it.each(["cancelled", "expired"] as const)(
		"re-checks the Work when the waited request is %s without a response",
		async (state) => {
			const f = fixture();
			f.items.splice(1);
			Object.assign(f.items[0]!, { workKind: "coding", orgId });
			f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(waiting())}`;
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			liveFence(f);
			f.releases[0]!();
			await f.dispatcher.drain();
			f.control.history.data[0]!.outcome = "cancelled";
			f.control.history.data[0]!.metadata = {
				dispatchVersion: 2,
				laneResult: waiting(),
			};
			const at = "2026-10-31T12:00:00.000Z";
			const cli = f.deps.cli!;
			f.deps.cli = async <T>(
				args: string[],
				env: NodeJS.ProcessEnv,
			): Promise<T> => {
				if (args[5] !== "interaction-get") return cli<T>(args, env);
				return {
					request: {
						id: interactionId,
						orgId,
						workItemId: item().id,
						caseId: null,
						projectId: null,
						kind: "question",
						subject: "Confirm controls",
						prompt: "Confirm controls",
						requestedFromType: "user",
						requestedFromId: "fictional-owner",
						creatorType: "user",
						creatorId: "requester",
						creatorSessionId: null,
						state: state === "expired" ? "open" : state,
						requestedAt: at,
						dueAt: null,
						expiresAt: state === "expired" ? at : null,
						resolvedAt: state === "cancelled" ? at : null,
						version: 2,
						metadata: {},
					},
					effectiveState: state,
					canRespond: false,
					canCancel: false,
					responses: { data: [], hasMore: false, nextCursor: null },
				} as T;
			};
			f.control.finalMessage = "The closed request was re-checked.";
			f.control.commits = ["b".repeat(40)];
			const restarted = f.restart();
			await restarted.tick();
			await until(() => f.releases.length === 2);
			f.releases[1]!();
			await restarted.drain();
			expect(
				f.events.filter(
					(e) =>
						e.verb === "start" &&
						e.args[4] === "work" &&
						e.args[6] === item().id,
				),
			).toHaveLength(2);
			expect(f.events.filter(requestsCompletion)).toHaveLength(1);
			await restarted.tick();
			await restarted.drain();
			expect(f.releases).toHaveLength(2);
		},
	);
	it.each(["cancelled", "open"] as const)(
		"checks the question of a wait whose lease expired (request %s)",
		async (state) => {
			const f = fixture();
			f.items.splice(1);
			Object.assign(f.items[0]!, { workKind: "coding", orgId });
			f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(waiting())}`;
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			liveFence(f);
			f.releases[0]!();
			await f.dispatcher.drain();
			// The lease elapsed while the run waited: the receipt keeps the wait
			// but is deferred and expired rather than settled and cancelled.
			const path = join(f.dir, `${item().id}-2.json`);
			const receipt = JSON.parse(readFileSync(path, "utf8"));
			writeFileSync(
				path,
				JSON.stringify({ ...receipt, phase: "deferred", outcome: "expired" }),
			);
			f.control.history.data[0]!.outcome = "expired";
			f.control.history.data[0]!.metadata = {
				dispatchVersion: 2,
				laneResult: waiting(),
			};
			const at = "2026-10-31T12:00:00.000Z";
			const cli = f.deps.cli!;
			f.deps.cli = async <T>(
				args: string[],
				env: NodeJS.ProcessEnv,
			): Promise<T> => {
				if (args[5] !== "interaction-get") return cli<T>(args, env);
				return {
					request: {
						id: interactionId,
						orgId,
						workItemId: item().id,
						caseId: null,
						projectId: null,
						kind: "question",
						subject: "Confirm controls",
						prompt: "Confirm controls",
						requestedFromType: "user",
						requestedFromId: "fictional-owner",
						creatorType: "user",
						creatorId: "requester",
						creatorSessionId: null,
						state,
						requestedAt: at,
						dueAt: null,
						expiresAt: null,
						resolvedAt: state === "cancelled" ? at : null,
						version: 2,
						metadata: {},
					},
					effectiveState: state,
					canRespond: false,
					canCancel: false,
					responses: { data: [], hasMore: false, nextCursor: null },
				} as T;
			};
			f.control.finalMessage = "The closed request was re-checked.";
			f.control.commits = ["b".repeat(40)];
			const restarted = f.restart();
			await restarted.tick();
			if (state === "open") {
				await restarted.drain();
				expect(f.releases).toHaveLength(1);
				expect(
					JSON.parse(readFileSync(path, "utf8")).waitReleasedAt,
				).toBeUndefined();
				return;
			}
			await until(() => f.releases.length === 2);
			f.releases[1]!();
			await restarted.drain();
			expect(
				f.events.filter(
					(e) =>
						e.verb === "start" &&
						e.args[4] === "work" &&
						e.args[6] === item().id,
				),
			).toHaveLength(2);
		},
	);
	it("re-dispatches a wait whose request is on another Work Item instead of holding it forever", async () => {
		const f = fixture();
		f.items.splice(1);
		Object.assign(f.items[0]!, { workKind: "coding", orgId });
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(waiting())}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		liveFence(f);
		f.releases[0]!();
		await f.dispatcher.drain();
		f.control.history.data[0]!.outcome = "cancelled";
		f.control.history.data[0]!.metadata = {
			dispatchVersion: 2,
			laneResult: waiting(),
		};
		const cli = f.deps.cli!;
		let detailReads = 0;
		f.deps.cli = async <T>(
			args: string[],
			env: NodeJS.ProcessEnv,
		): Promise<T> => {
			if (args[5] === "interaction-get") detailReads++;
			if (args[5] !== "wait") return cli<T>(args, env);
			// Like the server: a request raised on another Work Item is not
			// visible to this item's wait.
			return {
				reason: "timeout",
				changes: [],
				cursor: {
					workItemId: args[6],
					event: 0,
					message: 0,
					response: 0,
					interaction: null,
				},
			} as T;
		};
		f.control.finalMessage = "The item was dispatched again.";
		f.control.commits = ["b".repeat(40)];
		const restarted = f.restart();
		await restarted.tick();
		await until(() => f.releases.length === 2);
		f.releases[1]!();
		await restarted.drain();
		expect(detailReads).toBe(0);
		expect(
			f.events.filter(
				(e) =>
					e.verb === "start" && e.args[4] === "work" && e.args[6] === item().id,
			),
		).toHaveLength(2);
	});
	it("keeps holding while the waited request remains open", async () => {
		const f = fixture();
		f.items.splice(1);
		Object.assign(f.items[0]!, { workKind: "coding", orgId });
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(waiting())}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		liveFence(f);
		f.releases[0]!();
		await f.dispatcher.drain();
		f.control.history.data[0]!.outcome = "cancelled";
		f.control.history.data[0]!.metadata = {
			dispatchVersion: 2,
			laneResult: waiting(),
		};
		const at = "2026-10-31T12:00:00.000Z";
		const cli = f.deps.cli!;
		let detailReads = 0;
		f.deps.cli = async <T>(
			args: string[],
			env: NodeJS.ProcessEnv,
		): Promise<T> => {
			if (args[5] !== "interaction-get") return cli<T>(args, env);
			detailReads++;
			return {
				request: {
					id: interactionId,
					orgId,
					workItemId: item().id,
					caseId: null,
					projectId: null,
					kind: "question",
					subject: "Confirm controls",
					prompt: "Confirm controls",
					requestedFromType: "user",
					requestedFromId: "fictional-owner",
					creatorType: "user",
					creatorId: "requester",
					creatorSessionId: null,
					state: "open",
					requestedAt: at,
					dueAt: null,
					expiresAt: null,
					resolvedAt: null,
					version: 2,
					metadata: {},
				},
				effectiveState: "open",
				canRespond: false,
				canCancel: false,
				responses: { data: [], hasMore: false, nextCursor: null },
			} as T;
		};
		const restarted = f.restart();
		await restarted.tick();
		await restarted.drain();
		expect(f.releases).toHaveLength(1);
		expect(
			f.events.filter(
				(e) =>
					e.verb === "start" && e.args[4] === "work" && e.args[6] === item().id,
			),
		).toHaveLength(1);
		expect(
			JSON.parse(readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"))
				.waitReleasedAt,
		).toBeUndefined();
		const initialReads = detailReads;
		const nextCli = f.deps.cli!;
		let finishWait!: (value: unknown) => void;
		let waitInput!: { cursor: unknown };
		let waitCalls = 0;
		f.deps.cli = async <T>(
			args: string[],
			env: NodeJS.ProcessEnv,
		): Promise<T> => {
			if (args[5] !== "wait") return nextCli<T>(args, env);
			waitCalls++;
			waitInput = JSON.parse(args[args.indexOf("--input") + 1]!);
			return await new Promise<T>((resolve) => {
				finishWait = resolve as (value: unknown) => void;
			});
		};
		const watching = f.restart();
		await watching.tick();
		await watching.tick();
		await watching.tick();
		expect(waitCalls).toBe(1);
		expect(detailReads).toBe(initialReads);
		finishWait({ reason: "timeout", changes: [], cursor: waitInput.cursor });
		await Promise.resolve();
		await watching.tick();
		expect(detailReads).toBe(initialReads);
	});
	it("consumes a resolving human response once, then uses fresh admission on the same Work revision", async () => {
		const f = fixture();
		f.items.splice(1);
		Object.assign(f.items[0]!, { workKind: "coding", orgId });
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(waiting())}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		liveFence(f);
		f.releases[0]!();
		await f.dispatcher.drain();
		f.control.history.data[0]!.outcome = "cancelled";
		f.control.history.data[0]!.metadata = {
			dispatchVersion: 2,
			laneResult: waiting(),
		};
		const at = "2026-10-31T12:00:00.000Z";
		const responseId = "77777777-7777-4777-8777-777777777777";
		const cli = f.deps.cli!;
		f.deps.cli = async <T>(
			args: string[],
			env: NodeJS.ProcessEnv,
		): Promise<T> => {
			if (args[5] !== "interaction-get") return cli<T>(args, env);
			return {
				request: {
					id: interactionId,
					orgId,
					workItemId: item().id,
					caseId: null,
					projectId: null,
					kind: "question",
					subject: "Confirm controls",
					prompt: "Confirm controls",
					requestedFromType: "user",
					requestedFromId: "fictional-owner",
					creatorType: "user",
					creatorId: "requester",
					creatorSessionId: null,
					state: "resolved",
					requestedAt: at,
					dueAt: null,
					expiresAt: null,
					resolvedAt: at,
					version: 2,
					metadata: {},
				},
				effectiveState: "resolved",
				canRespond: false,
				canCancel: false,
				responses: {
					data: [
						{
							id: responseId,
							requestId: interactionId,
							responseKind: "answer",
							body: "Controls confirmed",
							artifactRef: null,
							artifactVersion: null,
							artifactDigest: null,
							resolvesRequest: true,
							respondedByType: "user",
							respondedById: "fictional-owner",
							respondedBySessionId: null,
							respondedAt: at,
							metadata: {},
						},
					],
					hasMore: false,
					nextCursor: null,
				},
			} as T;
		};
		f.control.finalMessage = "Fresh verification and follow-up change";
		f.control.commits = ["b".repeat(40)];
		const resumed = f.restart();
		await resumed.tick();
		await until(() => f.releases.length === 2);
		f.releases[1]!();
		await resumed.drain();
		await resumed.tick();
		await resumed.drain();
		const starts = f.events.filter(
			(e) => e.verb === "start" && e.args[4] === "work",
		);
		expect(starts).toHaveLength(2);
		expect(starts[1]!.env.TEDIX_AGENT_SESSION).not.toBe(
			starts[0]!.env.TEDIX_AGENT_SESSION,
		);
		expect(f.events.filter(requestsCompletion)).toHaveLength(1);
		expect(f.releases).toHaveLength(2);
	});
	it("settles failed and names the field when the live contract differs at the same revision", async () => {
		const f = fixture();
		f.items.splice(1);
		const deferred = {
			...common(),
			outcome: "deferred",
			reason: "Waiting on production access",
			until: new Date(Date.now() + 3_600_000).toISOString(),
		};
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(deferred)}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		liveFence(f);
		f.items[0]!.acceptanceContract = {
			...f.items[0]!.acceptanceContract!,
			doneLooksLike: "A different outcome at the same Work version",
		};
		f.releases[0]!();
		await f.dispatcher.drain();
		const settles = f.events.filter((e) => e.verb === "settle");
		expect(settles).toHaveLength(1);
		const args = settles[0]!.args;
		expect(args[args.indexOf("--outcome") + 1]).toBe("failed");
		expect(args[args.indexOf("--note") + 1]).toContain(
			"Work contract does not match the recorded revision (outcomeText live",
		);
		expect(settles[0]!.input?.metadata).not.toHaveProperty("laneResult");
		expect(
			JSON.parse(readFileSync(join(f.dir, `${item().id}-2.json`), "utf8")),
		).toMatchObject({
			phase: "deferred",
			outcome: "failed",
			failure: { step: "settlement_refused" },
		});
	});
	it.each(["timer", "answer", "approval"])(
		"re-admits deferred Work after %s with fresh admission",
		async (wake) => {
			const f = fixture();
			f.items.splice(1);
			const recheckAt = new Date(Date.now() + 3_600_000).toISOString();
			const deferred = () => ({
				...common(),
				outcome: "deferred",
				reason: "Waiting on production access",
				until: recheckAt,
			});
			f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(deferred())}`;
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			liveFence(f);
			f.releases[0]!();
			await f.dispatcher.drain();
			const settle = f.events.find((e) => e.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				"cancelled",
			);
			expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
				"Deferred: Waiting on production access",
			);
			expect(settle.input?.metadata).toMatchObject({ laneResult: deferred() });
			expect(f.events.filter(requestsCompletion)).toHaveLength(0);
			const path = join(f.dir, `${item().id}-2.json`);
			const saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved).toMatchObject({
				phase: "deferred",
				outcome: "cancelled",
				laneResult: deferred(),
			});
			expect(saved.recheckAt).toBe(Date.parse(recheckAt));
			expect(saved.held).toBeUndefined();
			// The wait parks until shared readiness permits a new run.
			f.control.readiness = {
				ready: false,
				reasons: [{ detail: "Deferred wait" }],
			};
			await f.restart().tick();
			expect(f.releases).toHaveLength(1);
			if (wake === "timer") {
				saved.recheckAt = 0;
				writeFileSync(path, JSON.stringify(saved));
			} else {
				f.items[0]!.metadata = {
					...f.items[0]!.metadata,
					decisionContinuation: {
						kind: wake,
						requestId: "66666666-6666-4666-8666-666666666666",
						responseId: "77777777-7777-4777-8777-777777777777",
						at: new Date().toISOString(),
					},
				};
			}
			f.control.history.data[0]!.outcome = "cancelled";
			f.control.history.data[0]!.metadata = {
				dispatchVersion: 2,
				laneResult: deferred(),
			};
			f.control.readiness = { ready: true, reasons: [] };
			f.control.finalMessage = "Access granted; result recorded.";
			const restarted = f.restart();
			await restarted.tick();
			await until(() => f.releases.length === 2);
			f.releases[1]!();
			await restarted.drain();
			expect(
				f.events.filter((e) => e.verb === "start" && e.args[4] === "work"),
			).toHaveLength(2);
			expect(f.events.filter(requestsCompletion)).toHaveLength(1);
		},
	);
	it.each(["undated", "until"])(
		"preserves the first deferral's %s wait across a restart midway through it",
		async (wait) => {
			const f = fixture();
			f.items.splice(1);
			const deferred = {
				...common(),
				outcome: "deferred",
				reason: "Waiting on publication",
				...(wait === "until"
					? { until: new Date(Date.now() + 7_200_000).toISOString() }
					: {}),
			};
			f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(deferred)}`;
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			liveFence(f);
			f.releases[0]!();
			await f.dispatcher.drain();
			const path = join(f.dir, `${item().id}-2.json`);
			const saved = JSON.parse(readFileSync(path, "utf8"));
			if (deferred.until)
				expect(saved.recheckAt).toBe(Date.parse(deferred.until));
			else expect(saved.recheckAt).toBeUndefined();
			f.control.history.data[0]!.outcome = "cancelled";
			f.control.history.data[0]!.metadata = {
				dispatchVersion: 2,
				laneResult: deferred,
			};
			if (!deferred.until)
				f.control.readiness = {
					ready: false,
					reasons: [{ code: "not_before", detail: "Waiting on publication" }],
				};
			const now = spyOn(Date, "now").mockReturnValue(
				(saved.recheckAt ?? Date.now() + 86_400_000) - 1_800_000,
			);
			try {
				for (let pass = 0; pass < 2; pass++) await f.restart().tick();
				expect(f.releases).toHaveLength(1);
				expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
					laneResult: deferred,
				});
				if (deferred.until) now.mockReturnValue(saved.recheckAt + 1);
				else {
					f.control.readiness = { ready: true, reasons: [] };
				}
				f.control.finalMessage = "Publication completed; result recorded.";
				const restarted = f.restart();
				await restarted.tick();
				now.mockRestore();
				await until(() => f.releases.length === 2);
				f.releases[1]!();
				await restarted.drain();
			} finally {
				now.mockRestore();
			}
			expect(
				f.events.filter((e) => e.verb === "start" && e.args[4] === "work"),
			).toHaveLength(2);
		},
	);
	it("releases a saved wait only when canonical readiness clears its deferral gate", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({
			...common(),
			outcome: "deferred",
			reason: "Waiting on publication",
		})}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		liveFence(f);
		f.releases[0]!();
		await f.dispatcher.drain();
		const path = join(f.dir, `${item().id}-2.json`);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		f.control.history.data[0]!.outcome = "cancelled";
		f.control.history.data[0]!.metadata = {
			dispatchVersion: 2,
			laneResult: saved.laneResult,
		};
		f.control.readiness = {
			ready: false,
			reasons: [{ detail: "Deferred: Waiting on publication" }],
			gates: [{ gate: "not_before", evaluation: "failed" }],
		};
		await f.restart().tick();
		expect(f.releases).toHaveLength(1);
		expect(JSON.parse(readFileSync(path, "utf8")).recheckAt).toBe(
			saved.recheckAt,
		);
		// A dependency or approval change clears the durable gate even though
		// this runner's saved one-hour timer has not elapsed.
		f.control.readiness = {
			ready: true,
			reasons: [],
			gates: [{ gate: "not_before", evaluation: "passed" }],
		};
		const restarted = f.restart();
		await restarted.tick();
		await until(() => f.releases.length === 2);
		f.control.finalMessage = "Publication completed; result recorded.";
		f.releases[1]!();
		await restarted.drain();
	});
	it.each([
		{
			detail: "Deferred 2 times for the same reason: Waiting on publication",
			code: undefined,
		},
		{
			detail:
				"Waiting after two deferrals. Waiting on publication. Update the Work when the blocker clears.",
			code: "not_before",
		},
	])(
		"wakes a shared deferral before its retry deadline ($detail)",
		async ({ detail, code }) => {
			const f = fixture();
			f.items.splice(1);
			f.control.readiness = {
				ready: false,
				reasons: [{ detail, ...(code ? { code } : {}) }],
			};
			await f.dispatcher.tick();
			await f.dispatcher.drain();
			const path = join(f.dir, `${item().id}-2.json`);
			const saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved.sharedDeferral).toBe(true);
			expect(saved.admissionRetryAt).toBeGreaterThan(Date.now());
			if (code) {
				// A receipt written by the old CLI saved the reason but missed the hold.
				writeFileSync(
					path,
					JSON.stringify({ ...saved, sharedDeferral: false }),
				);
			}
			const blocked = f.restart();
			await blocked.tick();
			const reads = () =>
				f.events.filter((event) => event.verb === "readiness").length;
			const before = reads();
			await blocked.tick();
			expect(reads()).toBe(before);
			expect(f.releases).toHaveLength(0);
			f.control.readiness = { ready: true, reasons: [] };
			const restarted = f.restart();
			await restarted.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await restarted.drain();
			expect(
				f.events.filter((e) => e.verb === "start" && e.args[4] === "work"),
			).toHaveLength(1);
		},
	);
	it("starts the next candidate when a write for one item fails, and holds only that item", async () => {
		const f = fixture();
		f.items.splice(2);
		const [failing, next] = f.items as [DispatchItem, DispatchItem];
		const dispatcher = f.restart();
		const choices: string[] = [];
		const routing = dispatcher as unknown as {
			chooseTool: (item: DispatchItem) => Promise<unknown>;
		};
		const choose = routing.chooseTool.bind(dispatcher);
		routing.chooseTool = async (item, ...rest: unknown[]) => {
			choices.push(item.id);
			if (item.id === failing.id)
				throw new Error(
					"Tedix CLI read failed (exit 2): CLI Work write client bug at body",
				);
			return (choose as (...args: unknown[]) => Promise<unknown>)(
				item,
				...rest,
			);
		};
		try {
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			expect(
				f.events
					.filter((event) => event.verb === "start" && event.args[4] === "work")
					.map((event) => event.args[6]),
			).toEqual([next.id]);
			expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
				"item-check-failed",
			);
			await dispatcher.tick();
			expect(choices.filter((id) => id === failing.id)).toHaveLength(1);
		} finally {
			for (const release of f.releases) release();
			await dispatcher.drain();
		}
	});
	it.each([
		{ wait: "shared deferral", missingSession: true },
		{ wait: "approval wait", missingSession: true },
		{ wait: "shared deferral", missingSession: false },
	])(
		"admits the next candidate after a failed $wait read (missing session: $missingSession)",
		async ({ wait, missingSession }) => {
			const f = fixture();
			f.items.splice(2);
			const [retained, next] = f.items as [DispatchItem, DispatchItem];
			const session = "t3:fictional-missing-retained-session";
			const executorKey = "session:fictional-retained";
			const path = join(f.dir, `${retained.id}-${retained.version}.json`);
			const receipt = JSON.stringify({
				itemId: retained.id,
				version: retained.version,
				phase: "deferred",
				...(wait === "approval wait"
					? {
							outcome: "cancelled",
							approvalWait: {
								id: "77777777-7777-4777-8777-777777777777",
								expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
							},
						}
					: { sharedDeferral: true }),
				session,
				executorKey,
			});
			writeFileSync(path, receipt);
			const cli = f.deps.cli!;
			let rechecks = 0;
			f.deps.cli = async (args, ...rest) => {
				if (args[5] === "readiness" && args[6] === retained.id) {
					expect(rest[0]?.TEDIX_AGENT_SESSION).toBe(session);
					expect(rest[0]?.TEDIX_EXTERNAL_AGENT).toBe(executorKey);
					rechecks++;
					const message = missingSession
						? `Agent-Session "${session}" has not been started.`
						: "Readiness unavailable for this Work Item";
					throw new Error(
						`Tedix CLI read failed (exit 1): ${JSON.stringify({ message, reason: "WORK_ERROR" })}`,
					);
				}
				return cli(args, ...rest);
			};
			const dispatcher = f.restart();
			try {
				await dispatcher.tick();
				await until(() => f.releases.length === 1);
				expect(rechecks).toBe(1);
				expect(
					f.events
						.filter(
							(event) => event.verb === "start" && event.args[4] === "work",
						)
						.map((event) => event.args[6]),
				).toEqual([next.id]);
				expect(readFileSync(path, "utf8")).toBe(receipt);
				expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
					"retained-readiness-deferred",
				);
			} finally {
				for (const release of f.releases) release();
				await dispatcher.drain();
			}
		},
	);

	it("records a deferred run's not-before date as the Work's start date, once, and starts nothing earlier", async () => {
		const f = fixture();
		f.items.splice(1);
		const notBefore = new Date(Date.now() + 3 * 86_400_000).toISOString();
		const deferred = () => ({
			...common(),
			outcome: "deferred",
			reason: "The measurement needs three days of production data",
			notBefore,
		});
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(deferred())}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		liveFence(f);
		f.releases[0]!();
		await f.dispatcher.drain();
		f.control.history.data[0]!.outcome = "cancelled";
		f.control.history.data[0]!.metadata = {
			dispatchVersion: 2,
			laneResult: deferred(),
		};
		const path = join(f.dir, `${item().id}-2.json`);
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
			phase: "deferred",
			outcome: "cancelled",
			recheckAt: Date.parse(notBefore),
		});
		for (let pass = 0; pass < 3; pass++) await f.restart().tick();
		const records = f.events.filter((e) => e.verb === "edit");
		expect(records).toHaveLength(1);
		expect(records[0]!.input).toEqual({
			expectedWorkItemVersion: 2,
			startAt: notBefore,
		});
		expect(f.items[0]).toMatchObject({ version: 3, startAt: notBefore });
		const comments = f.events.filter(
			(e) => e.verb === "comment" && e.args.join(" ").includes(notBefore),
		);
		expect(comments).toHaveLength(1);
		expect(comments[0]!.args.join(" ")).toContain(
			"The measurement needs three days of production data",
		);
		expect(JSON.parse(readFileSync(path, "utf8")).notBeforeRecorded).toBe(true);
		// The new Work version stays listed in this fake, and is still not started.
		expect(f.releases).toHaveLength(1);
		expect(
			f.events.filter((e) => e.verb === "start" && e.args[4] === "work"),
		).toHaveLength(1);
		expect(f.events.some((e) => e.verb === "interaction-create")).toBe(false);
	});
	it.each([
		["NOT_ELIGIBLE: Approval was already used", false],
		[
			"External-agent session exchange failed (502): Worker exceeded memory limit",
			true,
		],
	] as const)(
		"reports shared faults but keeps isolated task skips out of runner health: %s",
		async (reason, shared) => {
			const f = fixture({ coordinated: true });
			for (let n = 4; n <= 14; n++) f.items.push(item(n));
			if (shared) f.control.provisionError = new Error(reason);
			else f.control.startError = new CliReadError(reason, "CONFLICT", 409);
			writeDispatcherHealthSource(f.dir, f.config);
			for (let pass = 0; pass < 5; pass++) {
				await f.dispatcher.tick();
				await f.dispatcher.drain();
			}
			const problem = dispatcherAdmissionProblem(f.dir, process.pid);
			if (shared) expect(problem).toContain("Worker exceeded memory limit");
			else expect(problem ?? null).toBeNull();
			const source = JSON.parse(
				readFileSync(join(f.dir, "health-source.json"), "utf8"),
			);
			expect(
				source.skips.entries.some((entry: { reason: string }) =>
					entry.reason.includes(reason),
				),
			).toBe(true);
			expect(source.idle.noCoordinator).toBe(13);
		},
	);
	it("defers not_before items before preparation without starving ready work or reporting false runner health errors", async () => {
		const f = fixture();
		f.items.push(item(4));
		const deferredItems = f.items.slice(0, 3);
		const readyItem = f.items[3]!;
		const deferredIds = new Set(deferredItems.map((row) => row.id));
		const recheckAt = new Date(Date.now() + 24 * 3_600_000).toISOString();
		const detail = `Failed 6 times in a row on this task version. Recheck at ${recheckAt}; revising the task wakes it sooner.`;
		const provision = spyOn(f.deps, "provision");
		const cli = f.deps.cli!;
		f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			if (args[5] === "readiness") {
				const blocked = deferredIds.has(args[6]!);
				f.control.readiness = blocked
					? {
							ready: false,
							reasons: [{ code: "not_before", detail }],
							gates: [{ gate: "not_before", evaluation: "failed", detail }],
						}
					: {
							ready: true,
							reasons: [],
							gates: [{ gate: "not_before", evaluation: "passed" }],
						};
			}
			const result = await cli<T>(args, env);
			// Simulate pagination drift: deferredItems[2] repeats at the start of page 2.
			if (args[5] === "list") {
				const input = JSON.parse(args[args.indexOf("--input") + 1]!);
				const page =
					input.offset === 0
						? f.items.slice(0, 3)
						: [f.items[2]!, ...f.items.slice(3)];
				return {
					data: page,
					pagination: { hasMore: input.offset === 0 && f.items.length > 3 },
				} as T;
			}
			return result;
		};
		writeDispatcherHealthSource(f.dir, f.config);
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		expect(provision).toHaveBeenCalledTimes(1);
		expect(f.control.threadSessions).toHaveLength(1);
		expect(
			f.events
				.filter((e) => e.verb === "start" && e.args[4] === "work")
				.map((e) => e.args[6]),
		).toEqual([readyItem.id]);
		// Each not_before item was checked once despite page overlap.
		for (const row of deferredItems) {
			expect(
				f.events.filter((e) => e.verb === "readiness" && e.args[6] === row.id),
			).toHaveLength(1);
			expect(
				JSON.parse(
					readFileSync(join(f.dir, `${row.id}-${row.version}.json`), "utf8"),
				),
			).toMatchObject({
				phase: "deferred",
				notBeforeDeferred: true,
				admissionRetryAt: Date.parse(recheckAt),
			});
		}
		liveFence(f);
		f.releases[0]!();
		await dispatcher.drain();

		// Remove the ready item and also seed a legacy-format not_before receipt
		// from before this upgrade; 3+ idle passes must not report runner errors.
		f.items.splice(3, 1);
		const legacyPath = join(
			f.dir,
			`${deferredItems[0]!.id}-${deferredItems[0]!.version}.json`,
		);
		const legacy = JSON.parse(readFileSync(legacyPath, "utf8"));
		delete legacy.notBeforeDeferred;
		legacy.note = `Error: Admission not ready: ${JSON.stringify([{ code: "not_before", detail }])}`;
		writeFileSync(legacyPath, JSON.stringify(legacy));
		f.events.length = 0;
		for (let pass = 0; pass < 4; pass++) {
			await dispatcher.tick();
			await dispatcher.drain();
		}
		expect(f.events.filter((e) => e.verb === "readiness")).toHaveLength(0);
		expect(dispatcherAdmissionProblem(f.dir, process.pid)).toBeNull();
		const configRoot = join(f.dir, "health-check");
		const laneDir = join(configRoot, "dispatchers", "opencode-lane");
		mkdirSync(laneDir, { recursive: true });
		writeFileSync(
			join(laneDir, "health-source.json"),
			readFileSync(join(f.dir, "health-source.json")),
		);
		writeFileSync(
			join(laneDir, "dispatcher.log"),
			readFileSync(join(f.dir, "dispatcher.log")),
		);
		const reports = collectDispatcherHealth({ TEDIX_CONFIG_DIR: configRoot });
		expect(reports).toHaveLength(1);
		expect(reports[0]?.topReason).toBeNull();

		// Revising a deferred item wakes it immediately once readiness clears.
		deferredIds.delete(deferredItems[1]!.id);
		deferredItems[1]!.version++;
		await dispatcher.tick();
		await until(() => f.releases.length === 2);
		expect(
			f.events
				.filter((e) => e.verb === "start" && e.args[4] === "work")
				.map((e) => e.args[6]),
		).toEqual([deferredItems[1]!.id]);
		f.releases[1]!();
		await dispatcher.drain();
	});
	it("retries a second deferral on schedule despite the first deferral's cancelled Attempt", async () => {
		const f = fixture();
		f.items.splice(1);
		const deferred = () => ({
			...common(),
			outcome: "deferred",
			reason: "Waiting on production access",
		});
		// An earlier dispatch of this revision already deferred once.
		const first = {
			id: "first-deferral",
			externalSessionKey: "codex:first-deferral",
			outcome: "cancelled",
			metadata: { dispatchVersion: 2, laneResult: deferred() },
		};
		f.control.history.data = [first];
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(deferred())}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		const live = liveFence(f);
		f.releases[0]!();
		await f.dispatcher.drain();
		const path = join(f.dir, `${item().id}-2.json`);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved).toMatchObject({ phase: "deferred", outcome: "cancelled" });
		expect(saved.held).toBeUndefined();
		saved.recheckAt = 0;
		writeFileSync(path, JSON.stringify(saved));
		f.control.history.data = [
			first,
			{
				id: live.attemptId,
				externalSessionKey: live.session,
				outcome: "cancelled",
				metadata: { dispatchVersion: 2, laneResult: deferred() },
			},
		];
		f.control.finalMessage = "Access granted; result recorded.";
		const restarted = f.restart();
		await restarted.tick();
		await until(() => f.releases.length === 2);
		f.releases[1]!();
		await restarted.drain();
		expect(
			f.events.filter((e) => e.verb === "start" && e.args[4] === "work"),
		).toHaveLength(2);
		expect(JSON.parse(readFileSync(path, "utf8")).held).toBeUndefined();
	});
	it.each([
		"eligible",
		"rejected",
		"held",
		"pending-proof",
		"verdict",
		"foreign",
		"live",
		"unreadable",
		"scheduled",
	])(
		"reconciles a settled retryable receipt without bypassing %s state",
		async (state) => {
			const f = fixture();
			f.items.splice(1);
			const eligible = state === "eligible" || state === "rejected";
			const session = "codex:retained-deferral";
			const path = join(f.dir, `${item().id}-2.json`);
			writeFileSync(
				path,
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "settled",
					outcome: state === "rejected" ? "rejected" : "cancelled",
					admissionState: "admitted",
					attemptId: "old-deferral",
					session,
					executorKey: "local-acme",
					...(state === "scheduled" ? { recheckAt: Date.now() + 300_000 } : {}),
					...(state === "held" ? { held: true } : {}),
					...(state === "pending-proof"
						? { pendingCommitProof: "retained" }
						: {}),
				}),
			);
			f.control.history.data = [
				{
					id: "old-deferral",
					externalSessionKey: state === "foreign" ? "codex:other" : session,
					outcome: state === "rejected" ? "rejected" : "cancelled",
					metadata: {
						dispatchVersion: 2,
						...(state === "verdict"
							? {}
							: { laneResult: { outcome: "deferred" } }),
					},
				},
			];
			if (state === "unreadable")
				f.control.historyError = new Error("Attempt ledger unavailable");
			if (state === "live")
				f.control.history.data.unshift({
					id: "live-attempt",
					outcome: null,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
				});
			await f.dispatcher.tick();
			if (eligible) {
				await until(() => f.releases.length === 1);
				f.releases[0]!();
			}
			await f.dispatcher.drain();
			expect(
				f.events.filter((e) => e.verb === "start" && e.args[4] === "work"),
			).toHaveLength(eligible ? 1 : 0);
			if (eligible)
				expect(JSON.parse(readFileSync(path, "utf8")).attemptId).not.toBe(
					"old-deferral",
				);
		},
	);
	it("retries a run the stopping runner cancelled before its agent turn", async () => {
		const f = fixture();
		f.items.splice(1);
		const recall = f.deps.recall!;
		let runner!: ReturnType<typeof f.restart>;
		f.deps.recall = async (...args) => {
			runner.stop();
			return recall(...args);
		};
		runner = f.restart();
		await runner.tick();
		await runner.drain();
		const settle = f.events.find((e) => e.verb === "settle")!;
		expect(settle.args).toContain("cancelled");
		expect(settle.input?.metadata).toMatchObject({ agentTurnStarted: false });
		expect(f.releases).toHaveLength(0);
		const path = join(f.dir, `${item().id}-2.json`);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved).toMatchObject({ phase: "deferred", outcome: "cancelled" });
		saved.recheckAt = 0;
		writeFileSync(path, JSON.stringify(saved));
		// A different runner's stop-cancel of this revision is no verdict either.
		f.control.history.data = [
			{
				id: "other-runner-stop",
				externalSessionKey: "codex:other-runner",
				outcome: "cancelled",
				metadata: { dispatchVersion: 2, agentTurnStarted: false },
			},
			{
				id: saved.attemptId,
				externalSessionKey: saved.session,
				outcome: "cancelled",
				metadata: settle.input!.metadata,
			},
		];
		f.deps.recall = recall;
		const next = f.restart();
		await next.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await next.drain();
		expect(
			f.events.filter((e) => e.verb === "start" && e.args[4] === "work"),
		).toHaveLength(2);
	});
	it("still holds a revision that a person or the agent cancelled", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.history.data = [
			{
				id: "cancelled-verdict",
				externalSessionKey: "codex:another-session",
				outcome: "cancelled",
				metadata: { dispatchVersion: 2 },
			},
		];
		await f.dispatcher.tick();
		await f.dispatcher.drain();
		const saved = JSON.parse(
			readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"),
		);
		expect(saved.held).toBe(true);
		expect(saved.note).toContain(
			"Attempt cancelled-verdict already recorded a cancelled result",
		);
		expect(
			f.events.some((e) => e.verb === "start" && e.args[4] === "work"),
		).toBe(false);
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
		expect(f.briefs[0]).toContain(
			"Reserve outcome=already_satisfied for approved CI recovery only",
		);
		expect(f.briefs[0]).toContain(
			"outcome=completed with existingCommits and Attempt verification evidence (when deployed and verified) or outcome=landed_unverified with existingCommits and unverified",
		);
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
	it.each(["verified", "unavailable", "stale-session", "stale-version"])(
		"fences preexisting completion: %s",
		async (mode) => {
			const f = fixture();
			f.items.splice(1);
			f.items[0]!.workKind = "coding";
			f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify(existing())}`;
			f.deps.verifyExisting = async () => {
				if (mode === "unavailable")
					throw new LaneOutcomeReadError("Provider unavailable");
				return {
					mode: "verified_existing",
					ciApprovalId: existing().ciApprovalId,
					commitSha: "b".repeat(40),
					runId: 123,
					runAttempt: 1,
					runCommitSha: "c".repeat(40),
					evidenceUri: "https://github.com/example/project/actions/runs/123",
					rootCause: "Fixture parity mismatch",
				};
			};
			const dispatcher = f.restart();
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			liveFence(f);
			if (mode === "stale-session")
				f.control.history.data[0]!.externalSessionKey = "codex:foreign";
			if (mode === "stale-version") f.items[0] = { ...f.items[0]!, version: 3 };
			f.releases[0]!();
			await dispatcher.drain();
			const settlements = f.events.filter((e) => e.verb === "settle");
			if (mode === "verified") {
				expect(settlements).toHaveLength(1);
				expect(settlements[0]!.args).not.toContain("--commit");
				expect(
					f.events.find((e) => e.verb === "approval-audit-list")?.input,
				).toEqual({ proposalId: existing().ciApprovalId, limit: 1 });
				expect(settlements[0]!.input).toMatchObject({
					settlement: {
						mode: "verified_existing",
						commitSha: "b".repeat(40),
						ciApprovalId: existing().ciApprovalId,
					},
				});
				expect(settlements[0]?.input?.complete).toEqual({
					expectedWorkItemVersion: 2,
				});
				expect(f.events.filter(requestsCompletion)).toHaveLength(1);
			} else {
				expect(settlements).toHaveLength(0);
				expect(
					JSON.parse(readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"))
						.pendingCommitProof,
				).toBeDefined();
			}
			expect(f.releases).toHaveLength(1);
		},
	);
});

it("publishes only canonical completed Work, never a cancelled succeeded receipt", async () => {
	const f = fixture();
	writeDispatcherHealthSource(f.dir, options);
	const receipt = {
		itemId: item(1).id,
		version: 2,
		phase: "settled" as const,
		outcome: "succeeded",
		attemptId: "retained-attempt",
		session: "fixture:retained-session",
		executorKey: "fixture-agent",
		completionPending: true,
		laneResult: completedResult(item(1)),
	};
	Object.assign(f.items[0]!, { disposition: "cancelled", completedAt: null });
	await f.dispatcher["complete"]({ ...receipt }, true);
	expect(
		JSON.parse(readFileSync(join(f.dir, "health-source.json"), "utf8"))
			.lastCompleted,
	).toBeUndefined();
	const at = "2026-11-01T10:00:00.000Z";
	Object.assign(f.items[0]!, { disposition: "completed", completedAt: at });
	await f.dispatcher["complete"]({ ...receipt }, true);
	expect(
		JSON.parse(readFileSync(join(f.dir, "health-source.json"), "utf8"))
			.lastCompleted,
	).toEqual({ id: item(1).id, completedAt: at });
});

it("asks again after a lost request reply without holding the Work twice, and drops a hold the Work outgrew", async () => {
	const f = fixture();
	f.items.splice(2);
	const held = (n: number) => ({
		itemId: item(n).id,
		version: 2,
		phase: "deferred",
		held: true,
		note: "Stopped by fictional-owner",
	});
	const paths = [1, 2].map((n) => join(f.dir, `${item(n).id}-2.json`));
	writeFileSync(paths[0]!, JSON.stringify(held(1)));
	writeFileSync(paths[1]!, JSON.stringify(held(2)));
	// The second Work was revised after its receipt was written.
	f.items[1]!.version = 3;
	f.items[1]!.startAt = new Date(Date.now() + 60_000).toISOString();
	let lost = 0;
	const base = f.deps.cli!;
	f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
		if (args[5] === "interaction-create" && !lost++)
			throw new Error("Gateway timeout");
		return base<T>(args, env);
	};
	const first = f.restart();
	await first.tick();
	expect(JSON.parse(readFileSync(paths[0]!, "utf8")).holdRecorded).toBe(
		undefined,
	);
	expect(JSON.parse(readFileSync(paths[1]!, "utf8")).holdRecorded).toBe(true);
	// Inside the recheck window the same runner does not read again.
	const reads = f.events.length;
	await first.tick();
	expect(f.events.slice(reads).filter((e) => e.verb !== "list")).toEqual([]);
	for (let pass = 0; pass < 2; pass++) await f.restart().tick();
	expect(JSON.parse(readFileSync(paths[0]!, "utf8")).holdRecorded).toBe(true);
	const holds = f.events.filter((e) => e.verb === "edit");
	expect(holds.map((e) => e.args[6])).toEqual([item(1).id]);
	const requests = f.events.filter((e) => e.verb === "interaction-create");
	expect(requests).toHaveLength(1);
	expect(requests[0]!.input).toMatchObject({
		workItemId: item(1).id,
		metadata: { laneBlocker: { workVersion: 3 } },
	});
	expect(f.releases).toHaveLength(0);
});

it("records a pre-agent failure distinctly and retries without feeding the hold", async () => {
	const f = fixture();
	f.items.splice(1);
	const launch = f.deps.launch!;
	f.deps.launch = () =>
		Promise.reject(new Error("spawn ENOENT: the lane checkout is missing"));
	const dispatcher = f.restart();
	await dispatcher.tick();
	await dispatcher.drain();
	f.deps.launch = launch;
	const settle = f.events.find((e) => e.verb === "settle")!;
	expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("failed");
	expect(settle.input?.metadata).toMatchObject({ agentTurnStarted: false });
	const path = join(f.dir, `${item().id}-2.json`);
	const saved = JSON.parse(readFileSync(path, "utf8"));
	expect(saved.outcome).toBe("failed");
	expect(saved.identicalFailures).toBeUndefined();
	expect(saved.held).not.toBe(true);
	// A dispatcher fault retries instead of holding the revision for a human.
	saved.recheckAt = 0;
	writeFileSync(path, JSON.stringify(saved));
	const resumed = f.restart();
	await resumed.tick();
	await until(() => f.releases.length === 1);
	f.releases[0]!();
	await resumed.drain();
	expect(f.events.filter((e) => e.verb === "start" && e.input)).toHaveLength(2);
});

it("does not count manual or older revision failures against automatic execution", async () => {
	const f = fixture();
	f.items.splice(1);
	f.control.history.data = [
		...Array.from({ length: 4 }, (_, n) => ({
			id: `manual-${n}`,
			outcome: "failed",
		})),
		...Array.from({ length: 4 }, (_, n) => ({
			id: `old-${n}`,
			outcome: "failed",
			metadata: { dispatchVersion: 1 },
		})),
		{ id: "current", outcome: "failed", metadata: { dispatchVersion: 2 } },
	];
	await f.dispatcher.tick();
	await until(() => f.releases.length === 1);
	f.releases[0]!();
	await f.dispatcher.drain();
	expect(f.events.filter((e) => e.verb === "start" && e.input)).toHaveLength(1);
});

it("keeps a slow but progressing pass from looking hung to the supervisor", async () => {
	const f = fixture();
	writeDispatcherHealthSource(f.dir, options);
	const seen: number[] = [];
	const cli = f.deps.cli!;
	f.deps.cli = async (args, ...rest) => {
		const due = dispatcherNextCheckAt(f.dir, process.pid);
		if (due !== undefined) seen.push(due - Date.now());
		return cli(args, ...rest);
	};
	const dispatcher = f.restart();
	const before = dispatcherNextCheckAt(f.dir, process.pid);
	await dispatcher.tick();
	expect(before).toBeUndefined();
	// From the start of the pass, and so before its first call has returned,
	// the due time sits about one read ceiling ahead instead of at the process
	// start; a first call slower than the supervisor's grace no longer looks
	// like a hung startup.
	expect(seen.length).toBeGreaterThan(0);
	expect(Math.min(...seen)).toBeGreaterThan(4 * 60_000);
	expect(Math.max(...seen)).toBeLessThanOrEqual(5 * 60_000);
});

it("retries claim preflight deadlines inside one logged budget before admission", async () => {
	const f = fixture();
	f.items.splice(1);
	const cli = f.deps.cli!;
	const launch = f.deps.launch!;
	const launched = Promise.withResolvers<void>();
	f.deps.launch = (...args) => {
		const running = launch(...args);
		launched.resolve();
		return running;
	};
	let readiness = 0;
	const timeouts: number[] = [];
	f.deps.cli = async (args, ...rest) => {
		// Exercise identity-bound admission, after dependency preflight.
		if (
			args[5] === "readiness" &&
			rest[0]?.TEDIX_EXTERNAL_AGENT === "local-acme"
		) {
			timeouts.push(rest[3]!);
			if (++readiness === 1) throw new Error("Tedix CLI read deadline elapsed");
		}
		return cli(args, ...rest);
	};
	const dispatcher = f.restart();
	try {
		await dispatcher.tick();
		await launched.promise;
		expect(f.releases).toHaveLength(1);
		expect(readiness).toBe(2);
		expect(timeouts).toEqual([20_000, 40_000]);
		expect(
			f.events.filter((row) => row.verb === "start" && row.input),
		).toHaveLength(1);
		const reads = readFileSync(join(f.dir, "dispatcher.log"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((row) => row.event === "read-budget")
			.map((row) => JSON.parse(row.reason))
			.filter((row) => row.operation === "work.readiness");
		// The dependency preflight has its own successful read budget.
		const admissionBudget = reads.find(
			(row) => row.event === "read-retry",
		)?.budgetId;
		const logs = reads.filter((row) => row.budgetId === admissionBudget);
		expect(new Set(logs.map((row) => row.budgetId)).size).toBe(1);
		// One run in flight: the budget grows only with this runner's live runs.
		expect(logs[0].budgetMs).toBe(60_000);
		expect(logs.map((row) => row.event)).toEqual([
			"read-budget",
			"read-retry",
			"read-succeeded",
		]);
	} finally {
		for (const release of f.releases) release();
		await dispatcher.drain();
	}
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
	const starts = (
		events: Array<{ verb: string; input?: Record<string, unknown> }>,
	) => events.filter((event) => event.verb === "start" && event.input);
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
	const heldReceipt = (extra: Record<string, unknown> = {}) => ({
		itemId: item().id,
		version: 2,
		phase: "deferred",
		outcome: "failed",
		admissionState: "admitted",
		held: true,
		identicalFailures: 3,
		admissionFailure:
			"Canonical history has a live Attempt; admission remains held",
		admissionFailureSignature: "legacy-signature",
		retries: 3,
		recheckAt: Date.now() - 1,
		retryDeadlineAt: Date.now() - 1,
		...extra,
	});

	it("releases a retained admission hold once the blocking Attempt's lease elapsed", async () => {
		const { dispatcher, dir, items, control, releases, events } = fixture();
		items.splice(1);
		control.history = {
			data: [
				attempt({
					expiresAt: new Date(Date.now() - 60_000).toISOString(),
				}),
			],
			nextCursor: null,
		};
		writeFileSync(receiptPath(dir), JSON.stringify(heldReceipt()));
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		expect(starts(events)).toHaveLength(1);
		expect(receipt(dir).held).not.toBe(true);
	});
	it("keeps the admission hold while the blocking Attempt's lease is live", async () => {
		const { dispatcher, dir, items, control, releases, events } = fixture();
		items.splice(1);
		control.history = { data: [attempt()], nextCursor: null };
		writeFileSync(receiptPath(dir), JSON.stringify(heldReceipt()));
		await dispatcher.tick();
		await dispatcher.drain();
		expect(starts(events)).toHaveLength(0);
		expect(releases).toHaveLength(0);
		expect(logText(dir)).toContain("Canonical history has a live Attempt");
	});
	it("dispatches a new Work revision without waiting on the old revision's hold", async () => {
		const { dispatcher, dir, items, releases, events } = fixture();
		items.splice(1);
		items[0]!.version = 3;
		writeFileSync(receiptPath(dir), JSON.stringify(heldReceipt()));
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		expect(starts(events)).toHaveLength(1);
	});

	it("releases an orphan whose Attempt is absent from the complete ledger and admits again", async () => {
		const { dispatcher, deps, dir, items, control, releases, events } =
			fixture();
		items.splice(1);
		const path = receiptPath(dir);
		const reservation = deps.machineAdmission!.reserve(path);
		expect(reservation.token).toBeDefined();
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "running",
				machineReservation: reservation.token,
				attemptId: "ghost-attempt",
				session: "codex:ghost",
				executorKey: "key",
				admissionState: "admitted",
			}),
		);
		control.history = { data: [], nextCursor: null };
		await dispatcher.tick();
		await dispatcher.drain();
		expect(receipt(dir)).toMatchObject({
			phase: "deferred",
			outcome: "expired",
		});
		expect(logText(dir)).toContain('"orphan-released"');
		// The same revision is dispatchable once the run-failure backoff elapses.
		const saved = receipt(dir);
		saved.recheckAt = 0;
		writeFileSync(path, JSON.stringify(saved));
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		expect(starts(events)).toHaveLength(1);
	});
	it("releases an orphan whose Attempt ended under another session", async () => {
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
		control.history = {
			data: [attempt({ outcome: "failed" })],
			nextCursor: null,
		};
		await dispatcher.tick();
		await dispatcher.drain();
		expect(receipt(dir)).toMatchObject({
			phase: "deferred",
			outcome: "failed",
		});
		expect(logText(dir)).toContain('"orphan-released"');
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

	it.each(["completed", "cancelled"] as const)(
		"stops settlement retries once the Work is %s",
		async (disposition) => {
			const { dispatcher, dir, items, control, events } = fixture();
			items.splice(1);
			items[0]!.disposition = disposition;
			writeFileSync(
				receiptPath(dir),
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "failed",
					outcome: "succeeded",
					attemptId: "99999999-9999-4999-8999-999999999999",
					session: "codex:mine",
					executorKey: "key",
					admissionState: "admitted",
					settlementRetries: 2,
					recheckAt: 0,
				}),
			);
			control.history = {
				data: [attempt({ outcome: "failed" })],
				nextCursor: null,
			};
			await dispatcher.tick();
			await dispatcher.drain();
			expect(receipt(dir).phase).toBe("settled");
			expect(logText(dir)).toContain('"settlement-stopped"');
			expect(events.filter((event) => event.verb === "settle")).toHaveLength(0);
		},
	);
	it("adopts the canonical Attempt outcome instead of retrying a contradicting settlement", async () => {
		const { dispatcher, dir, items, control, releases, events } = fixture();
		items.splice(1);
		const path = receiptPath(dir);
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "failed",
				outcome: "succeeded",
				attemptId: "99999999-9999-4999-8999-999999999999",
				session: "codex:other-session",
				executorKey: "key",
				admissionState: "admitted",
				recheckAt: 0,
			}),
		);
		control.history = {
			data: [
				attempt({
					outcome: "failed",
					expiresAt: new Date(Date.now() - 60_000).toISOString(),
				}),
			],
			nextCursor: null,
		};
		await dispatcher.tick();
		await dispatcher.drain();
		expect(receipt(dir)).toMatchObject({
			phase: "deferred",
			outcome: "failed",
		});
		expect(logText(dir)).toContain('"settlement-reconciled"');
		const saved = receipt(dir);
		saved.recheckAt = 0;
		writeFileSync(path, JSON.stringify(saved));
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		expect(starts(events)).toHaveLength(1);
	});
	it("settles a failed Attempt via the dispatcher repository when its run checkout disappeared", async () => {
		const root = mkdtempSync(join(tmpdir(), "tedix-missing-checkout-"));
		const origin = join(root, "origin.git");
		const repo = join(root, "repo");
		const git = (args: string[], cwd = repo) => {
			const result = spawnSync("git", args, { cwd, encoding: "utf8" });
			if (result.status !== 0)
				throw new Error(result.stderr || `git ${args.join(" ")} failed`);
			return result.stdout.trim();
		};
		try {
			git(["init", "--bare", origin], root);
			git(["init", "-b", "main", repo], root);
			git(["config", "user.name", "Test"]);
			git(["config", "user.email", "test@example.com"]);
			git(["remote", "add", "origin", origin]);
			writeFileSync(join(repo, "README.md"), "base\n");
			git(["add", "README.md"]);
			git(["commit", "-m", "Base commit"]);
			const baseCommit = git(["rev-parse", "HEAD"]);
			git(["push", "origin", "main"]);

			const f = fixture();
			f.items.splice(1);
			f.config.repo = repo;
			f.deps.workCommits = (targetRepo, workId, base) =>
				mainWorkCommits(targetRepo, workId, base);
			const dispatcher = f.restart();
			const missingCheckout = join(f.dir, "runs", `${item().id}-2`, "repo");
			const note = `Not continued after the runner restarted: its checkout ${missingCheckout} is gone. This Attempt ends and the Work starts again with a clean retry`;
			writeFileSync(
				receiptPath(f.dir),
				JSON.stringify({
					itemId: item().id,
					version: 2,
					phase: "settling",
					outcome: "failed",
					attemptId: "7c474293-712c-41ca-b3ac-a2b3ec2abd9b",
					session: "opencode:ses_missing_checkout",
					executorKey: "opencode-local-test",
					admissionState: "admitted",
					repo: missingCheckout,
					baseCommit,
					failure: {
						category: "runner_error",
						step: "preparation",
						source: "runner",
					},
					note,
					recheckAt: 0,
				}),
			);
			f.control.history = {
				data: [
					attempt({
						id: "7c474293-712c-41ca-b3ac-a2b3ec2abd9b",
						externalSessionKey: "opencode:ses_missing_checkout",
						outcome: null,
						expiresAt: new Date(Date.now() + 300_000).toISOString(),
					}),
				],
				nextCursor: null,
			};

			await dispatcher.tick();
			await dispatcher.drain();

			const settles = f.events.filter((event) => event.verb === "settle");
			expect(settles).toHaveLength(1);
			expect(settles[0]!.env.TEDIX_AGENT_SESSION).toBe(
				"opencode:ses_missing_checkout",
			);
			expect(settles[0]!.args[settles[0]!.args.indexOf("--outcome") + 1]).toBe(
				"failed",
			);
			expect(settles[0]!.input?.complete).toBeUndefined();
			expect(f.events.some(requestsCompletion)).toBe(false);
			expect(receipt(f.dir)).toMatchObject({
				phase: "deferred",
				outcome: "failed",
				settlementRetries: 1,
				note,
				failure: {
					category: "runner_error",
					step: "preparation",
					source: "runner",
				},
			});
			expect(logText(f.dir)).not.toContain('"settlement-proof-deferred"');
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
	it("keeps renewing past six failed settlements without disturbing another active Attempt", async () => {
		const f = fixture();
		f.items.splice(2);
		const activeItem = f.items[1]!;
		f.deps.workCommits = async () => {
			throw new LaneCommitFetchError("missing repository");
		};
		const baseCli = f.deps.cli!;
		f.deps.cli = async (args, ...rest) => {
			if (args[5] === "attempts" && args[6] === activeItem.id)
				return { data: [], nextCursor: null } as never;
			return (await baseCli(args, ...rest)) as never;
		};
		const dispatcher = f.restart();
		const path = receiptPath(f.dir);
		const missingCheckout = join(f.dir, "runs", `${item().id}-2`, "repo");
		const note = `Not continued after the runner restarted: its checkout ${missingCheckout} is gone.`;
		writeFileSync(
			path,
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "settling",
				outcome: "failed",
				attemptId: "7c474293-712c-41ca-b3ac-a2b3ec2abd9b",
				session: "opencode:ses_stuck",
				executorKey: "opencode-local-test",
				admissionState: "admitted",
				repo: missingCheckout,
				baseCommit: "a".repeat(40),
				failure: {
					category: "runner_error",
					step: "preparation",
					source: "runner",
				},
				note,
				settlementRetries: 6,
				recheckAt: 0,
			}),
		);
		const expiresAt = new Date(Date.now() + 180_000).toISOString();
		f.control.history = {
			data: [
				attempt({
					id: "7c474293-712c-41ca-b3ac-a2b3ec2abd9b",
					externalSessionKey: "opencode:ses_stuck",
					outcome: null,
					expiresAt,
				}),
			],
			nextCursor: null,
		};

		// Start the second Work item so an active Attempt is running concurrently.
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		expect(
			f.events
				.filter((event) => event.verb === "start" && event.args[4] === "work")
				.map((event) => event.args[6]),
		).toEqual([activeItem.id]);

		// The unavailable proof source leaves the result and lease live.
		expect(
			f.events.filter(
				(event) => event.verb === "heartbeat" && event.args[6] === item().id,
			),
		).toHaveLength(1);
		const paused = receipt(f.dir);
		expect(paused).toMatchObject({
			phase: "settling",
			outcome: "failed",
			settlementRetries: 7,
			note,
			attemptId: "7c474293-712c-41ca-b3ac-a2b3ec2abd9b",
		});
		expect(paused.recheckAt).toBeLessThan(Date.parse(expiresAt));

		// Once the canonical lease elapses, fenced recovery reconciles the receipt
		// to expired/deferred without fabricating completion or disturbing the live Attempt.
		f.control.history = {
			data: [
				attempt({
					id: "7c474293-712c-41ca-b3ac-a2b3ec2abd9b",
					externalSessionKey: "opencode:ses_stuck",
					outcome: null,
					expiresAt: new Date(Date.now() - 5_000).toISOString(),
				}),
			],
			nextCursor: null,
		};
		paused.recheckAt = 0;
		writeFileSync(path, JSON.stringify(paused));
		await dispatcher.tick();
		expect(receipt(f.dir)).toMatchObject({
			phase: "deferred",
			outcome: "expired",
			note,
			attemptId: "7c474293-712c-41ca-b3ac-a2b3ec2abd9b",
		});
		expect(receipt(f.dir).recheckAt).toBeUndefined();
		expect(logText(f.dir)).toContain('"settlement-expired"');
		expect(
			f.events.filter(
				(event) => event.verb === "settle" && event.args[6] === item().id,
			),
		).toHaveLength(0);
		expect(f.events.some(requestsCompletion)).toBe(false);

		// Active Attempt on the second Work item is still live and completes normally.
		expect(
			f.events.filter(
				(event) => event.verb === "settle" && event.args[6] === activeItem.id,
			),
		).toHaveLength(0);
		f.releases[0]!();
		await dispatcher.drain();
		expect(
			f.events.filter(
				(event) => event.verb === "settle" && event.args[6] === activeItem.id,
			),
		).toHaveLength(1);
	});
	it("logs one line and provisions fresh when the retained run folder is gone", async () => {
		const { dispatcher, dir, items, control, releases, events } = fixture();
		items.splice(1);
		writeFileSync(
			receiptPath(dir),
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "deferred",
				outcome: "expired",
				attemptId: "gone-attempt",
				session: "codex:gone",
				executorKey: "key",
				admissionState: "admitted",
				repo: join(dir, "runs", `${item().id}-2`, "repo"),
				recheckAt: 0,
			}),
		);
		control.history = {
			data: [
				attempt({
					id: "gone-attempt",
					outcome: "expired",
					externalSessionKey: "codex:gone",
					expiresAt: new Date(Date.now() - 60_000).toISOString(),
				}),
			],
			nextCursor: null,
		};
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		expect(logText(dir)).toContain('"run-folder-missing"');
		expect(starts(events)).toHaveLength(1);
	});
	it("starts a fresh session when the retained session is archived", async () => {
		const { dispatcher, dir, items, control, releases, events } = fixture();
		items.splice(1);
		const repo = join(dir, "runs", `${item().id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		writeFileSync(
			receiptPath(dir),
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "deferred",
				outcome: "expired",
				attemptId: "arch-attempt",
				session: "codex:archived-session",
				executorKey: "key",
				admissionState: "admitted",
				repo,
				recheckAt: 0,
			}),
		);
		control.history = {
			data: [
				attempt({
					id: "arch-attempt",
					outcome: "expired",
					externalSessionKey: "codex:archived-session",
					expiresAt: new Date(Date.now() - 60_000).toISOString(),
				}),
			],
			nextCursor: null,
		};
		control.resumeError = new Error(
			"session archived-session is archived. Run `codex unarchive archived-session` to restore it.",
		);
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		expect(control.threadSessions[0]).toBe("archived-session");
		expect(logText(dir)).toContain('"session-replaced"');
		expect(starts(events)).toHaveLength(1);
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
	const sentSteps = (f: ReturnType<typeof fixture>) =>
		// A retried step keeps its number, so the server stores it once.
		[
			...new Map(
				f.control.stepCalls
					.flatMap((call) => call.steps)
					.map((step) => [step.seq, step]),
			).values(),
		];

	it("applies a follow-up after the turn in progress and settles the last turn's result", async () => {
		const f = fixture();
		f.items.splice(1);
		const sessions: string[] = [];
		f.control.duringTurn = (turn) => {
			sessions.push(turn.sessionKey);
			turn.step("message", `Turn ${turn.number} is reading the guide.`);
			f.control.finalMessage = `Result of turn ${turn.number}.`;
		};
		f.control.stepReplies = [[fromOwner("message-1", "Also cover pricing.")]];
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await until(() => f.releases.length === 2);
		f.releases[1]!();
		await f.dispatcher.drain();
		expect(f.briefs).toHaveLength(2);
		expect(sessions[1]).toBe(sessions[0]!);
		expect(f.briefs[1]).toContain(
			"From user fictional-owner:\nAlso cover pricing.",
		);
		expect(f.briefs[1]).toContain(
			"only the JSON object required by --output-schema",
		);
		expect(f.briefs[1]).not.toContain("Standing rules");
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("succeeded");
		const note = settle.args[settle.args.indexOf("--note") + 1]!;
		expect(note).toContain("Result of turn 2.");
		expect(note).not.toContain("Result of turn 1.");
		const steps = sentSteps(f);
		const launchContext = f.briefs[0]?.match(
			/Runner launch context for this Attempt: (\{[^\n]+\})\./,
		)?.[1];
		const launch = JSON.parse(launchContext ?? "{}");
		expect(launch).toEqual({
			machineName: expect.any(String),
			harness: "codex",
			harnessVersion: "1.2.3",
		});
		expect(steps.map((step) => step.seq)).toEqual(steps.map((_, n) => n));
		expect(steps.map((step) => [step.kind, step.text])).toEqual([
			[
				"started",
				`Started codex 1.2.3 on ${launch.machineName} with model test-model`,
			],
			["message", "Turn 1 is reading the guide."],
			["follow_up", "Also cover pricing."],
			["message", "Turn 2 is reading the guide."],
			["finished", "Agent run ended: succeeded"],
		]);
		expect(f.control.stepCalls.flatMap((call) => call.applied)).toEqual([
			"message-1",
		]);
		expect(
			f.control.stepCalls.every(
				(call) => call.attemptId === "fictional-attempt",
			),
		).toBe(true);
		expect(
			JSON.parse(readFileSync(join(f.dir, `${item().id}-2.json`), "utf8"))
				.stepSeq,
		).toBe(5);
		// The second launch of the Attempt writes beside the first, not over it.
		expect(f.control.turnFiles).toEqual(twoTurnFiles);
	});

	// A second turn of one Attempt: the next output and result file names.
	const twoTurnFiles = [
		{ output: "stdout-0.log", result: "fictional-attempt-last.txt" },
		{ output: "stdout-1.log", result: "fictional-attempt-last-1.txt" },
	];

	it("gives a resumed Attempt new file names and keeps the files an earlier runner left", async () => {
		const f = fixture();
		f.items.splice(1);
		const run = join(f.dir, "runs", `${item().id}-2`);
		const stale = join(run, "fictional-attempt-last.txt");
		f.deps.provision = (_source, destination) => {
			mkdirSync(join(run, "fictional-attempt"), { recursive: true });
			mkdirSync(destination, { recursive: true });
			writeFileSync(join(run, "fictional-attempt", "stdout-0.log"), "old 0");
			writeFileSync(join(run, "fictional-attempt", "stderr-0.log"), "old e0");
			writeFileSync(join(run, "fictional-attempt", "stdout-3.log"), "old 3");
			writeFileSync(stale, "an earlier turn's result");
			return destination;
		};
		let kept: string[] = [];
		f.control.duringTurn = () => {
			kept = [
				readFileSync(join(run, "fictional-attempt", "stdout-0.log"), "utf8"),
				readFileSync(join(run, "fictional-attempt", "stderr-0.log"), "utf8"),
				readFileSync(join(run, "fictional-attempt", "stdout-3.log"), "utf8"),
				readFileSync(stale, "utf8"),
			];
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		expect(f.control.turnFiles).toEqual([
			{ output: "stdout-4.log", result: "fictional-attempt-last-1.txt" },
		]);
		expect(kept).toEqual([
			"old 0",
			"old e0",
			"old 3",
			"an earlier turn's result",
		]);
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("succeeded");
	});

	it("settles the first turn's result when a follow-up turn cannot start", async () => {
		const f = fixture();
		f.items.splice(1);
		let output: string | undefined;
		f.control.duringTurn = (turn) => {
			f.control.finalMessage = `Result of turn ${turn.number}.`;
			// Nothing more can be created in the Attempt's output folder.
			output = join(
				dirname(turn.args[turn.args.indexOf("--brief") + 1]!),
				"fictional-attempt",
			);
			chmodSync(output, 0o500);
		};
		f.control.stepReplies = [[fromOwner("message-1", "Also cover pricing.")]];
		try {
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await f.dispatcher.drain();
		} finally {
			// The finished run was moved to the archive with its folders.
			for (const run of [
				dirname(output!),
				...readdirSync(join(f.dir, "archive")).map((name) =>
					join(f.dir, "archive", name),
				),
			])
				if (existsSync(join(run, "fictional-attempt")))
					chmodSync(join(run, "fictional-attempt"), 0o700);
		}
		expect(f.briefs).toHaveLength(2);
		expect(f.control.turnFiles).toEqual(twoTurnFiles.slice(0, 1));
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("succeeded");
		expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
			"Result of turn 1.",
		);
		const steps = sentSteps(f).map((step) => [step.kind, step.text]);
		expect(steps.map(([kind]) => kind)).toEqual([
			"started",
			"follow_up",
			"error",
			"finished",
		]);
		expect(steps[2]![1]).toMatch(
			/^Follow-up not applied: its turn could not start \(Error: EACCES.*\); the run ends with the earlier turn's result$/,
		);
		expect(steps[3]![1]).toBe("Agent run ended: succeeded");
		// The message stays unapplied, so a later run still receives it.
		expect(f.control.stepCalls.flatMap((call) => call.applied)).toEqual([]);
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toMatch(
			/"event":"follow-up-not-started".*message-1: Error: EACCES/,
		);
	});

	it("keeps a run going when a send fails and sends the same steps again", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.stepReplies = [new Error("Gateway unavailable")];
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		expect(f.control.stepCalls.map((call) => call.steps.length)).toEqual([
			1, 1, 1,
		]);
		expect(
			f.control.stepCalls.slice(0, 2).map((call) => call.steps[0]!.seq),
		).toEqual([0, 0]);
		expect(sentSteps(f).map((step) => step.seq)).toEqual([0, 1]);
		expect(f.events.find((event) => event.verb === "settle")!.args).toContain(
			"succeeded",
		);
	});

	it("retries a failed turn-end read before applying the follow-up and settling", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.stepReplies = [
			new Error("Native call deadline elapsed"),
			[fromOwner("message-1", "Also cover pricing.")],
		];
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await until(() => f.releases.length === 2);
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		f.releases[1]!();
		await f.dispatcher.drain();
		expect(f.briefs[1]).toContain("Also cover pricing.");
		expect(f.control.stepCalls.flatMap((call) => call.applied)).toContain(
			"message-1",
		);
		expect(f.events.find((event) => event.verb === "settle")!.args).toContain(
			"succeeded",
		);
	});

	it("cannot settle succeeded when all turn-end reads fail", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		f.deps.turnEndRetryMs = () => 0;
		const dispatcher = f.restart();
		// 1 initial turn-end round + 4 bounded recovery rounds, 3 tries each.
		f.control.stepReplies = Array.from(
			{ length: 15 },
			() => new Error("Native call deadline elapsed"),
		);
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		f.control.history.data = [
			{
				id: "fictional-attempt-1",
				externalSessionKey: "codex:33333333-3333-4333-8333-000000000001",
				runtimeState: "running",
				outcome: null,
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			},
		];
		for (let retry = 0; retry < 4; retry++) {
			await dispatcher.tick();
			await dispatcher.drain();
		}
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args).toContain("failed");
		expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
			"Could not read follow-ups at turn end after three tries: Error: Native call deadline elapsed",
		);
		expect(
			f.events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			),
		).toHaveLength(1);
	});

	it("replays a finished native turn after restart at the subscription accounting save", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.terminateNative = true;
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		f.config.routingConfig = join(f.dir, "routing.json");
		writeFileSync(
			f.config.routingConfig,
			JSON.stringify({
				...testRoutingPolicy,
				attemptPricing: {
					codex: {
						basis: "subscription_share",
						monthlyPriceUsd: 144,
						windowMinutes: 300,
					},
				},
			}),
		);
		const first = f.restart();
		const internal = first as unknown as {
			save: (path: string, receipt: Record<string, unknown>) => void;
		};
		const save = internal.save.bind(first);
		let accountingReceipt: string | undefined;
		internal.save = (path, receipt) => {
			save(path, receipt);
			if (
				!accountingReceipt &&
				receipt.phase === "running" &&
				"subscriptionShareUsd" in receipt
			)
				accountingReceipt = readFileSync(path, "utf8");
		};
		await first.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await first.drain();
		// Capture the actual accounting save, not just the earlier terminal hook.
		expect(accountingReceipt).toBeDefined();
		const atTerminal = JSON.parse(accountingReceipt!);
		expect(atTerminal.nativeAgentTurn).toMatchObject({
			marker: "marker-1",
			terminal: { event: { status: "completed" } },
		});
		expect(atTerminal.pendingTurnEnd).toBeUndefined();
		expect(atTerminal.outcome).toBeUndefined();
		// Restart from precisely that saved boundary with the Attempt still live.
		const path = join(f.dir, `${item().id}-2.json`);
		writeFileSync(path, accountingReceipt!);
		mkdirSync(atTerminal.repo, { recursive: true });
		f.control.history.data = [
			{
				id: atTerminal.attemptId,
				externalSessionKey: atTerminal.session,
				outcome: null,
				expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
				orgId: "99999999-9999-4999-8999-999999999999",
				executorId: atTerminal.executorKey,
				metadata: { dispatchVersion: 2 },
			},
		];
		const thread = f.deps.thread!;
		f.deps.thread = async (...args) => {
			const prepared = await thread(...args);
			const resume = args[3];
			return resume
				? { ...prepared, thread: { ...prepared.thread, id: resume } }
				: prepared;
		};
		const settles = f.events.filter((event) => event.verb === "settle").length;
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 2);
		f.releases[1]!();
		await dispatcher.drain();
		// The restart replayed the stored result; no turn was started or recovered.
		expect(f.control.nativeTerminal).toEqual([undefined, "marker-1"]);
		expect(f.control.nativePending).toEqual([undefined, undefined]);
		expect(
			f.events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			),
		).toHaveLength(1);
		const settle = f.events.filter((event) => event.verb === "settle");
		expect(settle).toHaveLength(settles + 1);
		expect(settle.at(-1)!.args).toContain("succeeded");
		expect(
			JSON.parse(readFileSync(path, "utf8")).nativeAgentTurn,
		).toBeUndefined();
	});

	it("recovers Devin turn-end follow-up reads under the original Attempt without losing the completed result", async () => {
		const f = fixture({ executor: "devin" });
		f.items.splice(1);
		f.items[0]!.metadata = { executor: "devin" };
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		f.deps.turnEndRetryMs = () => 0;
		const dispatcher = f.restart();
		f.control.stepReplies = [
			new Error("MCP tool error: Error: Internal Server Error"),
			new Error("MCP tool error: Error: Internal Server Error"),
			new Error("MCP tool error: Error: Internal Server Error"),
			[],
		];
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		// Preserves the admitted Attempt instead of settling failed on the transport error.
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		expect(f.releases).toHaveLength(1);
		// Transport recovers on the next tick: original Attempt settles succeeded with no second launch.
		await dispatcher.tick();
		await dispatcher.drain();
		expect(f.releases).toHaveLength(1);
		expect(
			f.events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			),
		).toHaveLength(1);
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args).toContain("succeeded");
	});

	it.each([
		["valid", "succeeded", undefined],
		["missing", "failed", "missing a TEDIX_LANE_RESULT declaration"],
		["unreadable", "failed", "Invalid JSON in TEDIX_LANE_RESULT line"],
	])(
		"settles a tedi reply after a deferred follow-up read (%s declaration)",
		async (kind, outcome, diagnosis) => {
			const probe = spyOn(executorProbe, "probeTediLane").mockReturnValue({
				available: true,
			});
			const f = fixture({ executor: "tedi" });
			const configDir = process.env.TEDIX_CONFIG_DIR;
			try {
				process.env.TEDIX_CONFIG_DIR = f.dir;
				f.config.tedi = "example-tedi";
				f.items.splice(1);
				const work = f.items[0]!;
				work.executorType = "external_agent";
				work.metadata = { executor: "tedi" };
				const declaration = {
					...completedResult(work),
					evidenceRefs: ["current-result"],
				};
				const prose = "The tedi reply. ".repeat(2_000);
				f.control.uniqueAttempts = true;
				f.control.declareCompleted = false;
				f.control.finalMessage = boundLaneResultMessage(
					kind === "valid"
						? `TEDIX_LANE_RESULT ${JSON.stringify(declaration)}\n${prose}`
						: kind === "unreadable"
							? `${prose}\nTEDIX_LANE_RESULT {`
							: prose,
				);
				f.deps.provision = (_source, destination) => {
					mkdirSync(destination, { recursive: true });
					return destination;
				};
				f.deps.turnEndRetryMs = () => 0;
				f.control.stepReplies = [
					new Error("MCP tool error: Error: Internal Server Error"),
					new Error("MCP tool error: Error: Internal Server Error"),
					new Error("MCP tool error: Error: Internal Server Error"),
					[],
				];
				const dispatcher = f.restart();
				await dispatcher.tick();
				await until(() => f.releases.length === 1);
				const saved = JSON.parse(
					readFileSync(join(f.dir, `${work.id}-${work.version}.json`), "utf8"),
				);
				f.control.history.data = [
					{
						id: saved.attemptId,
						externalSessionKey: saved.session,
						outcome: null,
						expiresAt: new Date(Date.now() + 300_000).toISOString(),
						metadata: { dispatchVersion: work.version },
					},
				];
				f.releases[0]!();
				await dispatcher.drain();
				expect(f.events.some((event) => event.verb === "settle")).toBe(false);

				await dispatcher.tick();
				if (kind === "unreadable") {
					await until(() => f.releases.length === 2);
					f.releases[1]!();
				}
				await dispatcher.drain();
				expect(f.releases).toHaveLength(kind === "unreadable" ? 2 : 1);
				const settle = f.events.find((event) => event.verb === "settle")!;
				expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(outcome);
				if (diagnosis) {
					expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
						diagnosis,
					);
					expect(f.events.some(requestsCompletion)).toBe(false);
				} else {
					expect(settle.input?.metadata).toMatchObject({
						laneResult: declaration,
					});
				}
			} finally {
				probe.mockRestore();
				if (configDir === undefined) delete process.env.TEDIX_CONFIG_DIR;
				else process.env.TEDIX_CONFIG_DIR = configDir;
			}
		},
	);

	it("recovers Devin turn-end follow-up reads and honors an unread stop without declaring success", async () => {
		const f = fixture({ executor: "devin" });
		f.items.splice(1);
		f.items[0]!.metadata = { executor: "devin" };
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		f.deps.turnEndRetryMs = () => 0;
		const dispatcher = f.restart();
		f.control.stepReplies = [
			new Error("MCP tool error: Error: Internal Server Error"),
			new Error("MCP tool error: Error: Internal Server Error"),
			new Error("MCP tool error: Error: Internal Server Error"),
			[fromOwner("stop-1", "Stop now.", "stop")],
		];
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		await dispatcher.tick();
		await dispatcher.drain();
		expect(f.releases).toHaveLength(1);
		expect(
			f.events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			),
		).toHaveLength(1);
		expect(f.control.stepCalls.flatMap((call) => call.applied)).toContain(
			"stop-1",
		);
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args).toContain("cancelled");
		expect(settle.args).not.toContain("succeeded");
	});

	it("recovers a turn-end follow-up read and applies unread follow-ups under the original Attempt", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		f.control.checkpointNative = true;
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		f.deps.turnEndRetryMs = () => 0;
		const dispatcher = f.restart();
		f.control.stepReplies = [
			new Error("MCP tool error: Error: Internal Server Error"),
			new Error("MCP tool error: Error: Internal Server Error"),
			new Error("MCP tool error: Error: Internal Server Error"),
			[fromOwner("message-1", "Also cover pricing.")],
		];
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		f.control.history.data = [
			{
				id: "fictional-attempt-1",
				externalSessionKey: "codex:33333333-3333-4333-8333-000000000001",
				runtimeState: "running",
				outcome: null,
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			},
		];
		await dispatcher.tick();
		await until(() => f.releases.length === 2);
		f.releases[1]!();
		await dispatcher.drain();
		expect(
			f.events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			),
		).toHaveLength(1);
		expect(f.briefs[1]).toContain("Also cover pricing.");
		// The finished turn's marker must not replace the follow-up's brief.
		expect(f.control.nativePending).toEqual([undefined, undefined]);
		expect(f.control.stepCalls.flatMap((call) => call.applied)).toContain(
			"message-1",
		);
		expect(f.events.find((event) => event.verb === "settle")!.args).toContain(
			"succeeded",
		);
	});

	it("does not declare success if the original Attempt expired before turn-end recovery", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		f.deps.turnEndRetryMs = () => 0;
		const dispatcher = f.restart();
		f.control.stepReplies = [
			new Error("MCP tool error: Error: Internal Server Error"),
			new Error("MCP tool error: Error: Internal Server Error"),
			new Error("MCP tool error: Error: Internal Server Error"),
		];
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		// Server expires the Attempt before the recovery tick runs.
		f.control.history.data = [
			{
				id: "fictional-attempt-1",
				externalSessionKey: "codex:33333333-3333-4333-8333-000000000001",
				runtimeState: "expired",
				outcome: "expired",
				expiresAt: new Date(Date.now() - 60_000).toISOString(),
			},
		];
		f.items.splice(0);
		await dispatcher.tick();
		await dispatcher.drain();
		expect(
			f.events.some(
				(event) => event.verb === "settle" && event.args.includes("succeeded"),
			),
		).toBe(false);
	});

	it("takes at most five follow-up turns in one Attempt", async () => {
		const f = fixture();
		f.items.splice(1);
		// Every send at the end of a turn brings one more follow-up.
		f.control.duringTurn = (turn) => {
			f.control.stepReplies = [
				[fromOwner(`message-${turn.number}`, `Refine part ${turn.number}.`)],
			];
		};
		await f.dispatcher.tick();
		for (let turn = 1; turn <= 6; turn++) {
			await until(() => f.releases.length === turn);
			f.releases[turn - 1]!();
		}
		await f.dispatcher.drain();
		expect(f.briefs).toHaveLength(6);
		expect(f.control.stepCalls.flatMap((call) => call.applied)).toEqual([
			"message-1",
			"message-2",
			"message-3",
			"message-4",
			"message-5",
		]);
		expect(sentSteps(f).map((step) => step.text)).toContain(
			"Follow-up not applied: this run already took 5 follow-ups",
		);
	});

	it("reports a follow-up as applied only once its turn has started", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.stepReplies = [[fromOwner("message-1", "Also cover pricing.")]];
		const launch = f.deps.launch!;
		const appliedBeforeSpawn: string[][] = [];
		f.deps.launch = (args, deps) =>
			launch(args, {
				...deps,
				onSpawn: (pid) => {
					appliedBeforeSpawn.push(
						f.control.stepCalls.flatMap((call) => call.applied),
					);
					deps?.onSpawn?.(pid);
				},
			} as typeof deps);
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await until(() => f.releases.length === 2);
		await until(() =>
			f.control.stepCalls.some((call) => call.applied.includes("message-1")),
		);
		f.releases[1]!();
		await dispatcher.drain();
		expect(appliedBeforeSpawn).toEqual([[], []]);
	});

	it("applies an unapplied follow-up after a restart resumes the run", async () => {
		await using f = fixture({ autoCleanup: false });
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		const clock = spyOn(Date, "now");
		let now = Date.now();
		clock.mockImplementation(() => now);
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		f.control.cleanupRemoves = true;
		const message = fromOwner("message-1", "Also cover pricing.");
		const createStepSender = f.deps.createStepSender!;
		let applied = false;
		f.deps.createStepSender = (...args) => {
			const send = createStepSender(...args);
			return async (receipt, steps, appliedIds) => {
				await send(receipt, steps, appliedIds);
				applied ||= appliedIds.includes(message.id);
				// The server returns the message on every read until it is acknowledged.
				return { accepted: steps.length, pending: applied ? [] : [message] };
			};
		};
		const path = join(f.dir, `${item().id}-2.json`);
		try {
			// The first run receives the follow-up, then loses its connection
			// before it can start the follow-up turn.
			f.control.telemetryOutcome = "failed";
			f.control.exitCode = 1;
			f.control.declareCompleted = false;
			f.control.finalMessage = "stream disconnected before completion";
			const first = f.restart();
			await first.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await first.drain();
			const saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved).toMatchObject({ phase: "deferred", outcome: "failed" });
			expect(saved.runMessages).toBeUndefined();
			expect(f.briefs).toHaveLength(1);
			expect(f.control.stepCalls.flatMap((call) => call.applied)).toEqual([]);
			now++;
			f.control.history.data.unshift({
				id: saved.attemptId,
				externalSessionKey: saved.session,
				outcome: "failed",
				expiresAt: new Date(now - 1).toISOString(),
				metadata: { dispatchVersion: 2 },
			});
			// A new runner process resumes the thread under a fresh Attempt. It
			// remembers nothing; the server returns the unapplied follow-up.
			f.control.telemetryOutcome = "succeeded";
			f.control.exitCode = 0;
			f.control.declareCompleted = true;
			f.control.finalMessage = "Result recorded in OS.";
			f.control.stepCalls.length = 0;
			const second = f.restart();
			await second.tick();
			await until(() => f.releases.length === 2);
			expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
				session: saved.session,
				attemptId: "fictional-attempt-2",
				nativeResumeCount: 1,
			});
			f.releases[1]!();
			await until(() => f.releases.length === 3);
			f.releases[2]!();
			await second.drain();
			expect(f.briefs).toHaveLength(3);
			expect(f.briefs[2]).toContain(
				"From user fictional-owner:\nAlso cover pricing.",
			);
			expect(
				f.control.stepCalls
					.filter((call) => call.applied.length)
					.map((call) => [call.attemptId, call.applied]),
			).toEqual([["fictional-attempt-2", ["message-1"]]]);
		} finally {
			clock.mockRestore();
		}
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
		expect(sentSteps(f).map((step) => [step.kind, step.text])).toContainEqual([
			"error",
			"Follow-up not applied: it needs the owner's own message",
		]);
		expect(f.events.find((event) => event.verb === "settle")!.args).toContain(
			"succeeded",
		);
	});

	const flushNow = () => {
		let sendNow!: () => void;
		const timer = spyOn(globalThis, "setInterval").mockImplementation(((
			callback: () => void,
			ms: number,
		) => {
			if (ms === 5000) sendNow = callback;
			return setTimeout(() => {}, 60_000);
		}) as typeof setInterval);
		return { send: () => sendNow(), restore: () => timer.mockRestore() };
	};

	it("parks an approval ask, releases its Attempt and slot, then resumes the same Work and checkout", async () => {
		const flush = flushNow();
		const f = fixture();
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		const approvalWait = {
			id: "77777777-7777-4777-8777-777777777777",
			expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
		};
		let pending = true;
		f.deps.createStepSender = () => async (_receipt, steps) => ({
			accepted: steps.length,
			pending: [],
			...(pending ? { approvalWait } : {}),
		});
		const dispatcher = f.restart();
		const kill = spyOn(process, "kill").mockImplementation((_pid, signal) => {
			if (signal === 0)
				throw Object.assign(new Error("Gone"), { code: "ESRCH" });
			f.control.exitCode = 1;
			f.control.telemetryOutcome = "stopped";
			f.releases[0]!();
			return true;
		});
		try {
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			const path = join(f.dir, `${item().id}-2.json`);
			const before = JSON.parse(readFileSync(path, "utf8"));
			mkdirSync(before.repo, { recursive: true });
			writeFileSync(join(before.repo, "unfinished.txt"), "Keep this change");
			f.control.history.data = [
				{
					id: before.attemptId,
					externalSessionKey: before.session,
					outcome: null,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
					metadata: { dispatchVersion: 2 },
				},
			];
			flush.send();
			await dispatcher.drain();
			expect(kill).toHaveBeenCalledWith(-2_000_000_000, "SIGTERM");
			const settled = f.events.find((event) => event.verb === "settle")!;
			expect(settled.args[settled.args.indexOf("--outcome") + 1]).toBe(
				"cancelled",
			);
			expect(settled.input?.metadata).toMatchObject({
				approvalWait,
				laneResult: { outcome: "deferred" },
			});
			expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
				phase: "deferred",
				outcome: "cancelled",
				approvalWait,
			});
			expect(await dispatcher.drain(20)).toBe(true);
			expect(f.control.cleanups).toBe(0);
			f.control.history.data[0]!.outcome = "cancelled";
			f.control.history.data[0]!.metadata = settled.input?.metadata;
			await dispatcher.tick();
			expect(f.releases).toHaveLength(1);

			pending = false;
			f.control.exitCode = 0;
			f.control.telemetryOutcome = "succeeded";
			f.items[0]!.metadata = {
				...f.items[0]!.metadata,
				decisionContinuation: {
					kind: "approval",
					requestId: approvalWait.id,
					responseId: approvalWait.id,
				},
			};
			const restarted = f.restart();
			await restarted.tick();
			await until(() => f.releases.length === 2);
			const resumed = JSON.parse(readFileSync(path, "utf8"));
			expect(resumed).toMatchObject({
				repo: before.repo,
				session: before.session,
			});
			expect(resumed.attemptId).not.toBe(before.attemptId);
			expect(readFileSync(join(resumed.repo, "unfinished.txt"), "utf8")).toBe(
				"Keep this change",
			);
			// The resumed run reads the approved call's result, not a new ask.
			expect(f.briefs[1]).toContain(
				`get_provenance({ approvalRequestId: "${approvalWait.id}" })`,
			);
			f.releases[1]!();
			await restarted.drain();
			expect(f.events.filter(requestsCompletion)).toHaveLength(1);
		} finally {
			kill.mockRestore();
			flush.restore();
		}
	});

	it("logs a live-steered follow-up and applies it without another turn", async () => {
		const flush = flushNow();
		const f = fixture();
		f.items.splice(1);
		const child = spawn(process.execPath, ["-e", ""]);
		const thread = f.deps.thread!;
		const steered: string[] = [];
		f.deps.thread = async (...args) => ({
			...(await thread(...args)),
			agent: {
				structuredResult: true,
				approvals: true,
				close: async () => {
					child.kill();
				},
				steer: async (text) => {
					steered.push(text);
					return true;
				},
				confirmStallSafe: async () => false,
				interrupt: async () => {},
				turn: async () => {
					throw new Error("Use the simulated launcher");
				},
			},
		});
		const dispatcher = f.restart();
		try {
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.control.stepReplies = [
				[fromOwner("message-live", "Also check pricing.")],
			];
			flush.send();
			await until(() =>
				f.control.stepCalls.some((call) =>
					call.applied.includes("message-live"),
				),
			);
			expect(steered).toHaveLength(1);
			expect(steered[0]).toContain("Also check pricing.");
			expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toMatch(
				/"event":"follow-up-steered".*message-live/,
			);
			f.releases[0]!();
			await dispatcher.drain();
			expect(f.briefs).toHaveLength(1);
		} finally {
			flush.restore();
			child.kill();
		}
	});

	it("stops the turn in progress for an urgent follow-up and applies it on the same session", async () => {
		const flush = flushNow();
		const kill = spyOn(process, "kill").mockReturnValue(true);
		const f = fixture();
		f.items.splice(1);
		f.control.spawnPid = 999999;
		const sessions: string[] = [];
		f.control.duringTurn = (turn) => {
			sessions.push(turn.sessionKey);
			// Only the first turn is cut short; the next one ends by itself.
			f.control.exitCode = turn.number === 1 ? 1 : 0;
			f.control.finalMessage = `Result of turn ${turn.number}.`;
		};
		try {
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.control.stepReplies = [
				[
					{
						...fromOwner("message-1", "Use the other branch."),
						interrupt: true,
					},
				],
			];
			flush.send();
			await until(() =>
				kill.mock.calls.some(
					([pid, signal]) => pid === -999999 && signal === "SIGINT",
				),
			);
			// The agent ends its turn early, with no result.
			f.releases[0]!();
			await until(() => f.releases.length === 2);
			f.releases[1]!();
			await f.dispatcher.drain();
			expect(kill.mock.calls.map(([, signal]) => signal)).not.toContain(
				"SIGTERM",
			);
			expect(sessions[1]).toBe(sessions[0]!);
			expect(f.briefs[1]).toContain("Your previous turn was stopped");
			expect(f.briefs[1]).toContain(
				"From user fictional-owner:\nUse the other branch.",
			);
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				"succeeded",
			);
			const note = settle.args[settle.args.indexOf("--note") + 1]!;
			expect(note).toContain("Result of turn 2.");
			expect(note).not.toContain("Result of turn 1.");
			expect(sentSteps(f).map((step) => [step.kind, step.text])).toEqual([
				["started", expect.any(String)],
				["follow_up", "Use the other branch."],
				[
					"stopped",
					"The turn was stopped to apply a follow-up; the run goes on",
				],
				["finished", "Agent run ended: succeeded"],
			]);
			expect(f.control.stepCalls.flatMap((call) => call.applied)).toEqual([
				"message-1",
			]);
			expect(f.control.turnFiles).toEqual(twoTurnFiles);
		} finally {
			flush.restore();
			kill.mockRestore();
		}
	});

	it("holds an ended question run until an authorized task revision records the answer", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		f.control.duringTurn = (turn) => {
			const { outcome: _outcome, ...fence } = completedResult(f.items[0]!);
			f.control.finalMessage =
				turn.number === 1
					? `TEDIX_LANE_RESULT ${JSON.stringify({
							...fence,
							outcome: "deferred",
							reason: "Waiting for an answer",
						})}`
					: "Used subscriptions.";
		};
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		liveFence(f);
		f.releases[0]!();
		await f.dispatcher.drain();

		const settled = f.events.find((event) => event.verb === "settle")!;
		expect(settled.args[settled.args.indexOf("--outcome") + 1]).toBe(
			"cancelled",
		);
		// Recover a receipt from before asks moved to canonical Interactions.
		const question = {
			seq: 1,
			at: 1,
			kind: "question",
			text: "Which table holds the plan?",
		};
		f.control.history.data[0]!.outcome = "cancelled";
		f.control.history.data[0]!.metadata = {
			dispatchVersion: f.items[0]!.version,
			runQuestion: question,
		};
		// Even after the usual deferral timer, only an answer can wake this run.
		const path = join(f.dir, `${item().id}-2.json`);
		const waiting = JSON.parse(readFileSync(path, "utf8"));
		waiting.recheckAt = 0;
		waiting.runQuestion = question;
		writeFileSync(path, JSON.stringify(waiting));
		const restarted = f.restart();
		await restarted.tick();
		expect(
			f.events.filter(
				(event) => event.verb === "start" && event.args[4] === "work",
			),
		).toHaveLength(1);

		// A Work comment or timer cannot answer this legacy run. An authorized
		// specification update records the answer and advances the task version.
		f.items[0]!.version++;
		f.items[0]!.description += "\nAnswer: use subscriptions.";
		await restarted.tick();
		await until(() => f.releases.length === 2);
		f.releases[1]!();
		await restarted.drain();

		expect(f.briefs).toHaveLength(2);
		expect(f.briefs[1]).toContain("Answer: use subscriptions.");
		expect(
			f.events.filter(
				(event) => event.verb === "start" && event.args[4] === "work",
			),
		).toHaveLength(2);
		expect(
			f.events.filter((event) => event.verb === "settle").at(-1)?.args,
		).toContain("succeeded");
	});

	const liveFence = (f: ReturnType<typeof fixture>) => {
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
	};

	it("leaves the turn running when its agent has no clean stop, and applies the follow-up after it", async () => {
		const flush = flushNow();
		const kill = spyOn(process, "kill").mockReturnValue(true);
		const f = fixture({ executor: "opencode" });
		f.items.splice(1);
		f.control.spawnPid = 999999;
		try {
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.control.stepReplies = [
				[
					{
						...fromOwner("message-1", "Use the other branch."),
						interrupt: true,
					},
				],
			];
			flush.send();
			await until(() =>
				f.control.stepCalls.some((call) =>
					call.steps.some((step) => step.kind === "error"),
				),
			);
			// Signal 0 is only a liveness probe.
			expect(kill.mock.calls.filter(([, signal]) => signal)).toEqual([]);
			f.releases[0]!();
			await until(() => f.releases.length === 2);
			f.releases[1]!();
			await f.dispatcher.drain();
			expect(f.briefs[1]).not.toContain("Your previous turn was stopped");
			expect(f.briefs[1]).toContain("Use the other branch.");
			expect(
				sentSteps(f)
					.filter((step) => step.kind === "error")
					.map((step) => step.text),
			).toEqual([
				"This agent's turn cannot be stopped midway; the follow-up is applied when the turn ends",
			]);
		} finally {
			flush.restore();
			kill.mockRestore();
		}
	});

	it("stops the agent on request, settles cancelled and does not start that version again", async () => {
		let sendNow!: () => void;
		const timer = spyOn(globalThis, "setInterval").mockImplementation(((
			callback: () => void,
			ms: number,
		) => {
			if (ms === 5000) sendNow = callback;
			return setTimeout(() => {}, 60_000);
		}) as typeof setInterval);
		const kill = spyOn(process, "kill").mockReturnValue(true);
		const f = fixture();
		f.items.splice(1);
		f.control.spawnPid = 999999;
		try {
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.control.stepReplies = [[fromOwner("message-1", "", "stop")]];
			sendNow();
			await until(() =>
				kill.mock.calls.some(
					([pid, signal]) => pid === -999999 && signal === "SIGTERM",
				),
			);
			f.control.exitCode = 143;
			f.control.telemetryOutcome = "stopped";
			f.releases[0]!();
			await f.dispatcher.drain();
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(
				"cancelled",
			);
			expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
				"Stopped by a person",
			);
			expect(settle.args[settle.args.indexOf("--note") + 1]).not.toContain(
				"fictional-owner",
			);
			const path = join(f.dir, `${item().id}-2.json`);
			const receipt = JSON.parse(readFileSync(path, "utf8"));
			expect(receipt).toMatchObject({
				phase: "settled",
				outcome: "cancelled",
				held: true,
				note: "Stopped by a person",
			});
			expect(receipt.interrupted).toBeUndefined();
			expect(sentSteps(f).map((step) => [step.kind, step.text])).toEqual([
				["started", expect.any(String)],
				["stopped", "Stopped by a person"],
				["finished", "Agent run ended: cancelled"],
			]);
			// The stop is acknowledged after the agent ended, not when it arrived.
			expect(
				f.control.stepCalls.map((call) => call.applied).filter((a) => a.length),
			).toEqual([["message-1"]]);
			expect(f.control.stepCalls.at(-1)!.applied).toEqual(["message-1"]);
			await f.dispatcher.tick();
			await f.dispatcher.drain();
			expect(f.briefs).toHaveLength(1);
			expect(f.events.filter((event) => event.verb === "settle")).toHaveLength(
				1,
			);
		} finally {
			timer.mockRestore();
			kill.mockRestore();
		}
	});

	it("reports native Codex quota movement alongside the local token-share estimate", async () => {
		await using f = fixture({ autoCleanup: false });
		f.items.splice(1);
		const observedAt = Date.now() - 1_000;
		const resetAt = observedAt + 3_600_000;
		const windows = [
			{ name: "5-hour", usedPercent: 20, resetAt, durationMinutes: 300 },
		];
		f.deps.budgets = () => ({
			codex: {
				source: "native",
				readingSource: "app-server",
				observedAt,
				windows,
			},
		});
		let afterAt: number | undefined;
		f.deps.readBudgets = async () => ({
			codex: {
				source: "native",
				readingSource: "app-server",
				observedAt: afterAt ?? observedAt,
				windows: afterAt ? [{ ...windows[0]!, usedPercent: 21 }] : windows,
			},
		});
		f.config.routingConfig = join(f.dir, "routing.json");
		writeFileSync(
			f.config.routingConfig,
			JSON.stringify({
				...testRoutingPolicy,
				attemptPricing: {
					codex: {
						basis: "subscription_share",
						monthlyPriceUsd: 144,
						windowMinutes: 300,
					},
				},
			}),
		);
		const sessions = join(f.dir, "sessions", "2026", "11", "30");
		mkdirSync(sessions, { recursive: true });
		const oldHome = process.env.CODEX_HOME;
		process.env.CODEX_HOME = f.dir;
		let dispatcher: LaneDispatcher;
		try {
			dispatcher = f.restart();
		} finally {
			if (oldHome === undefined) delete process.env.CODEX_HOME;
			else process.env.CODEX_HOME = oldHome;
		}
		f.control.duringTurn = () => {
			const now = Date.now();
			afterAt = now;
			writeFileSync(
				join(sessions, "attempt.jsonl"),
				JSON.stringify({
					timestamp: new Date(now).toISOString(),
					type: "event_msg",
					payload: {
						type: "token_count",
						info: {
							total_token_usage: { input_tokens: 100, output_tokens: 30 },
						},
						rate_limits: {
							primary: {
								used_percent: 20,
								window_minutes: 300,
								resets_at: Math.floor(now / 1000) + 3600,
							},
						},
					},
				}),
			);
		};
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		const metadata = f.events.find((event) => event.verb === "settle")?.input
			?.metadata;
		expect(metadata).toMatchObject({
			runnerCostBasis: "subscription_share",
			runnerCostMicros: 210_000,
			runnerPlanUsageAtStart: { source: "app-server", observedAt, windows },
			runnerSubscription: {
				before: 20,
				after: 21,
				beforeAt: observedAt,
				afterAt,
				resetAt,
			},
		});
	});

	it("runs to its result against a server that has no step tool", async () => {
		const f = fixture();
		f.items.splice(1);
		f.deps.observe = async () => ({
			session: { telemetry: { estimatedCostUsd: 0.275 } },
			changed: true,
		});
		// The real launcher sends its final observation before it returns.
		const launch = f.deps.launch!;
		f.deps.launch = async (args, deps) => {
			const code = await launch(args, deps);
			await deps?.report?.({ state: "done" }, options.scope);
			return code;
		};
		// Dependencies are read when a dispatcher starts.
		const dispatcher = f.restart();
		f.control.stepReplies = [
			new RunStepsUnavailableError(
				"Native Work callable work.append_work_attempt_steps is absent or ambiguous",
			),
		];
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		expect(f.control.stepCalls).toHaveLength(1);
		const log = readFileSync(join(f.dir, "dispatcher.log"), "utf8");
		expect(log.match(/"event":"run-steps-unavailable"/g)).toHaveLength(1);
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("succeeded");
		expect(settle.input?.metadata).toMatchObject({
			runnerCostMicros: 275_000,
			runnerTelemetry: {
				model: "test-model",
				tools: { read_file: 3, edit_file: 1 },
				usage: { input: 100, cached: 40, output: 30, reasoning: 10 },
			},
		});
	});
});

it("reads the newest server choice only for the admitted Work revision", () => {
	const comments = [
		{
			body: 'Runner choice: {"workVersion":2,"confidence":0.6}',
			createdAt: "2026-11-01",
		},
		{
			body: 'Runner choice: {"workVersion":3,"confidence":0.9}',
			createdAt: "2026-11-03",
		},
		{ body: "Runner choice: invalid", createdAt: "2026-11-04" },
		{
			body: 'Runner choice: {"workVersion":2,"confidence":0.7}',
			createdAt: "2026-11-02",
		},
	];
	expect(runnerChoice(comments, 2)).toEqual({
		workVersion: 2,
		confidence: 0.7,
	});
	expect(runnerChoice(comments, 1)).toBeNull();
});

it("does not settle a Work write client bug as a run or review failure", async () => {
	const f = fixture();
	f.items.splice(1);
	f.deps.launch = async (_args, deps) => {
		deps!.onFailure!(
			new CliReadError(
				"CLI Work write client bug at options.0.label",
				"WORK_WRITE_CLIENT_BUG",
			),
			"work_delivery",
		);
		return 1;
	};
	const dispatcher = f.restart();
	await dispatcher.tick();
	await dispatcher.drain();
	expect(f.events.some((event) => event.verb === "settle")).toBe(false);
	const receipt = JSON.parse(
		readFileSync(join(f.dir, `${item().id}-${item().version}.json`), "utf8"),
	);
	expect(receipt.phase).toBe("admitted");
	expect(receipt.outcome).toBeUndefined();
	expect(receipt.failure).toBeUndefined();
});

it("a tedi-started run that ends its turn on a question stays live for the answer", () => {
	const asked =
		"Question: Which file should I count lines in: README.md or AGENTS.md?";
	const base = { tediStarted: true, askedQuestionStep: false };
	expect(turnAwaitsAnswer({ ...base, finalMessage: asked })).toBe(true);
	expect(
		turnAwaitsAnswer({ ...base, askedQuestionStep: true, finalMessage: "" }),
	).toBe(true);
	expect(
		turnAwaitsAnswer({
			...base,
			finalMessage: `${asked}\nTEDIX_LANE_RESULT {}`,
		}),
	).toBe(false);
	expect(
		turnAwaitsAnswer({ ...base, tediStarted: false, finalMessage: asked }),
	).toBe(false);
});
