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
import { basename, dirname, join } from "node:path";
import { laneTurnOutputPaths } from "./lane-output";
import { machineAdmission } from "./lane-machine-admission";
import {
	LaneDispatcher,
	canPushRetainedLane,
	followUpRefusal,
	provisionLaneWorktree,
	refreshRetainedLaneWorktree,
	landedDeployments,
	parseServeOptions,
	runLaneServe,
	type DispatchItem,
	type ServeOptions,
} from "./lane-serve";
import {
	RUNNER_UPDATE_EXIT_CODE,
	type RunnerDuty,
	runnerDutyFromServeOptions,
	runnerKey,
	runnerServeArgs,
	writeRunnerDuty,
} from "./supervise-runners";
import { laneChildEnv } from "./lane-child-env";
import { dispatchRequestsDirectory } from "./lane-dispatch-wake";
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
		releaseTurnsImmediately: false,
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
		recoveryPush: undefined as
			| ((repo: string, env: NodeJS.ProcessEnv) => Promise<string | undefined>)
			| undefined,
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
		refreshRetainedCheckout: async () => undefined,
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
		canPushRetained: async () => !!control.recoveryPush,
		pushRetained: async (repo, env) => control.recoveryPush!(repo, env),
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
					workItem: {
						...items.find((row) => row.id === args[6]),
						...(executor === "devin" ? { orgId: devinOrgId } : {}),
					},
					comments: [
						...(devinComments.get(args[6]!) ?? []),
						...control.comments,
					],
				};
			else if (verb === "attempts-projection") {
				if (control.historyError) throw control.historyError;
				response = {
					pages: (input.workItemIds as string[]).map((id) => {
						const data = devinAttempts.has(id)
							? [devinAttempts.get(id)!]
							: control.history.data;
						return {
							workItemId: id,
							data: data.slice(0, 2),
							nextCursor:
								data.length > 2
									? { at: data[1]!.startedAt, id: data[1]!.id }
									: control.history.nextCursor,
						};
					}),
				};
			} else if (verb === "readiness-projection") {
				response = {
					data: (input.workItemIds as string[]).map((id) => ({
						workItem: items.find((row) => row.id === id),
						readiness: control.readiness,
					})),
				};
			} else if (verb === "attempts") {
				if (control.historyError) throw control.historyError;
				response = devinAttempts.has(args[6]!)
					? { data: [devinAttempts.get(args[6]!)], nextCursor: null }
					: control.history;
				if (
					(input.cursor || control.history.data.length > 100) &&
					!devinAttempts.has(args[6]!)
				) {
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
				if (cleaning || control.releaseTurnsImmediately) done();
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
it("runs a route on the organization's own Bedrock key with the Attempt's temporary credentials", async () => {
	const f = fixture({ executor: "opencode" });
	f.items.splice(1);
	const pin = "key/aws-bedrock/us.amazon.nova-micro-v1:0";
	f.items[0]!.metadata = {
		executor: "opencode",
		laneDispatch: { state: "ready", executor: "opencode", model: pin },
	};
	const policy = {
		...platformRunnerPolicy,
		providers: {
			...platformRunnerPolicy.providers,
			"key/aws-bedrock": {
				name: "Amazon Bedrock key",
				kind: "api_key" as const,
				enabled: true,
				billing: "Your own AWS account",
				apiKey: {
					vendor: "aws-bedrock" as const,
					region: "us-east-1",
					accountId: "123456789012",
					secretRef: "PROVIDER_AWS_BEDROCK_KEY",
				},
				efforts: [],
				models: { "us.amazon.nova-micro-v1:0": {} },
			},
		},
	};
	const credentialCalls: Array<{ input: unknown; env: NodeJS.ProcessEnv }> = [];
	const cli = f.deps.cli!;
	f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
		if (args[5] === "runner-policy-get")
			return {
				current: {
					revision: 3,
					updatedAt: "2026-12-10T00:00:00.000Z",
					updatedBy: "owner",
					policy,
				},
			} as T;
		if (args[5] === "provider-credential") {
			credentialCalls.push({
				input: JSON.parse(args[args.indexOf("--input") + 1]!),
				env,
			});
			return {
				provider: "key/aws-bedrock",
				vendor: "aws-bedrock",
				region: "us-east-1",
				accountId: "123456789012",
				accessKeyId: "ASIAEXAMPLE",
				secretAccessKey: "temporary-secret",
				sessionToken: "temporary-token",
				expiresAt: "2026-12-10T04:00:00.000Z",
			} as T;
		}
		return cli<T>(args, env);
	};
	const prepared: Array<string | undefined> = [];
	const setupEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
	const prepare = f.deps.thread!;
	f.deps.thread = async (repo, executor, model, ...rest) => {
		prepared.push(model);
		setupEnvs.push(rest[1]);
		return {
			...(await prepare(repo, executor, model, ...rest)),
			model: "us.amazon.nova-micro-v1:0",
			modelProvider: "amazon-bedrock",
		};
	};
	const turns: Array<{ model: string; env?: NodeJS.ProcessEnv }> = [];
	const launch = f.deps.launch!;
	f.deps.launch = async (args, deps) => {
		turns.push({
			model: args[args.indexOf("--model") + 1]!,
			env: deps?.providerEnv,
		});
		return launch(args, deps);
	};
	const dispatcher = f.restart();
	await dispatcher.tick();
	await until(() => f.releases.length === 1);
	f.releases[0]!();
	await dispatcher.drain();
	// OpenCode runs its own Bedrock provider; the session and Attempt name the key.
	expect(prepared).toEqual(["amazon-bedrock/us.amazon.nova-micro-v1:0"]);
	// Setup runs before the credential exists, yet must see Bedrock turned on:
	// on a Mac with no AWS profile OpenCode otherwise refuses the model.
	const setupBedrock = JSON.parse(setupEnvs[0]!.OPENCODE_CONFIG_CONTENT!)
		.providers["amazon-bedrock"].settings;
	expect(setupBedrock.region).toBe("us-east-1");
	expect(setupBedrock.credentials.accessKeyId).toBeTruthy();
	expect(JSON.stringify(setupBedrock)).not.toContain("temporary-secret");
	const agent = f.events.find(
		(event) => event.args[4] === "agent" && event.verb === "start",
	)!;
	expect(agent.args[agent.args.indexOf("--model-provider") + 1]).toBe(
		"key/aws-bedrock",
	);
	const start = f.events.find(
		(event) => event.args[4] === "work" && event.verb === "start",
	)!;
	expect(
		(start.input?.metadata as { routing: Record<string, unknown> }).routing,
	).toMatchObject({
		modelProvider: "key/aws-bedrock",
		model: "us.amazon.nova-micro-v1:0",
	});
	// The credential is asked for as the admitted session, after admission.
	expect(credentialCalls).toHaveLength(1);
	expect(credentialCalls[0]!.input).toEqual({
		attemptId: "fictional-attempt",
		provider: "key/aws-bedrock",
	});
	expect(credentialCalls[0]!.env.TEDIX_AGENT_SESSION).toMatch(/^opencode:/);
	expect(credentialCalls[0]!.env.TEDIX_EXTERNAL_AGENT).toBeTruthy();
	expect(turns[0]!.model).toBe("amazon-bedrock/us.amazon.nova-micro-v1:0");
	expect(
		JSON.parse(turns[0]!.env!.OPENCODE_CONFIG_CONTENT!).providers[
			"amazon-bedrock"
		].settings.credentials,
	).toEqual({
		accessKeyId: "ASIAEXAMPLE",
		secretAccessKey: "temporary-secret",
		sessionToken: "temporary-token",
		region: "us-east-1",
	});
	// Nothing the dispatcher writes holds the credential.
	const written = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
			entry.isDirectory()
				? written(join(dir, entry.name))
				: [readFileSync(join(dir, entry.name), "utf8")],
		);
	expect(written(f.dir).join("\n")).not.toContain("temporary-secret");
});

it("passes an Anthropic relay credential to Claude Code after admitting the pinned route", async () => {
	const executor = "claude-code";
	const f = fixture({ executor });
	f.items.splice(1);
	const model = "claude-sonnet-4-6";
	const provider = "key/anthropic";
	const pin = `${provider}/${model}`;
	f.items[0]!.metadata = {
		executor,
		laneDispatch: { state: "ready", executor, model: pin },
	};
	const policy = {
		...platformRunnerPolicy,
		providers: {
			...platformRunnerPolicy.providers,
			[provider]: {
				name: "Anthropic key",
				kind: "api_key",
				enabled: true,
				billing: "Your own Anthropic account",
				apiKey: { vendor: "anthropic", secretRef: "PROVIDER_ANTHROPIC_KEY" },
				efforts: [],
				models: { [model]: {} },
			},
		},
	};
	const requests: unknown[] = [];
	const cli = f.deps.cli!;
	f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
		if (args[5] === "runner-policy-get")
			return {
				current: {
					revision: 3,
					updatedAt: "2026-12-10T00:00:00.000Z",
					updatedBy: "owner",
					policy,
				},
			} as T;
		if (args[5] === "provider-credential") {
			expect(
				f.events.some(
					(event) => event.args[4] === "work" && event.verb === "start",
				),
			).toBe(true);
			requests.push(JSON.parse(args[args.indexOf("--input") + 1]!));
			return {
				vendor: "anthropic",
				model,
				apiKey: "fictional-relay-key",
				baseUrl: "https://relay.example.com/relay/v1",
			} as T;
		}
		return cli<T>(args, env);
	};
	const prepare = f.deps.thread!;
	f.deps.thread = async (repo, harness, requested, ...rest) => {
		expect(requested).toBe(model);
		expect(rest[1]?.ANTHROPIC_API_KEY).toBe("tedix-session-setup");
		return {
			...(await prepare(repo, harness, requested, ...rest)),
			model,
			modelProvider: "anthropic",
		};
	};
	const launch = f.deps.launch!;
	f.deps.launch = async (args, deps) => {
		expect(args[args.indexOf("--model") + 1]).toBe(model);
		expect(deps?.providerEnv).toMatchObject({
			ANTHROPIC_API_KEY: "fictional-relay-key",
			ANTHROPIC_BASE_URL: "https://relay.example.com/relay",
		});
		return launch(args, deps);
	};
	const dispatcher = f.restart();
	await dispatcher.tick();
	await until(() => f.releases.length === 1);
	f.releases[0]!();
	await dispatcher.drain();
	expect(requests).toEqual([{ attemptId: "fictional-attempt", provider }]);
	const start = f.events.find(
		(event) => event.args[4] === "work" && event.verb === "start",
	);
	expect(start?.input?.metadata).toMatchObject({
		routing: { model, modelProvider: provider },
	});
});

it.each([
	{
		provider: "gateway/acme",
		vendor: "gateway",
		model: "openai/gpt-6-mini",
		entry: {
			name: "Acme gateway",
			kind: "gateway" as const,
			gateway: {
				type: "openai-compatible" as const,
				baseUrl: "https://llm.example.com/v1",
				keySecretRef: "ACME_GATEWAY_KEY",
			},
		},
	},
	{
		provider: "key/google",
		vendor: "google",
		model: "gemini-3.8-flash",
		entry: {
			name: "Gemini API key",
			kind: "api_key" as const,
			apiKey: { vendor: "google" as const, secretRef: "PROVIDER_GOOGLE_KEY" },
		},
	},
])(
	"runs a route on $provider through Tedix's relay with the Attempt's key",
	async ({ provider, vendor, model, entry }) => {
		const f = fixture({ executor: "opencode" });
		f.items.splice(1);
		const pin = `${provider}/${model}`;
		f.items[0]!.metadata = {
			executor: "opencode",
			laneDispatch: { state: "ready", executor: "opencode", model: pin },
		};
		const policy = {
			...platformRunnerPolicy,
			providers: {
				...platformRunnerPolicy.providers,
				[provider]: {
					...entry,
					enabled: true,
					billing: "Your own",
					efforts: [],
					models: { [model]: {} },
				},
			},
		};
		const credentialInputs: unknown[] = [];
		const cli = f.deps.cli!;
		f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			if (args[5] === "runner-policy-get")
				return {
					current: {
						revision: 3,
						updatedAt: "2026-12-10T00:00:00.000Z",
						updatedBy: "owner",
						policy,
					},
				} as T;
			if (args[5] === "provider-credential") {
				credentialInputs.push(JSON.parse(args[args.indexOf("--input") + 1]!));
				return {
					provider,
					vendor,
					model,
					baseUrl: "https://api.example.com/work-attempts/gateway/v1",
					apiKey: "attempt-scoped-key",
					expiresAt: "2026-12-10T04:00:00.000Z",
				} as T;
			}
			return cli<T>(args, env);
		};
		const prepared: Array<{ model?: string; env?: NodeJS.ProcessEnv }> = [];
		const prepare = f.deps.thread!;
		f.deps.thread = async (repo, executor, requested, resume, env, ...rest) => {
			prepared.push({ model: requested, env });
			return {
				...(await prepare(repo, executor, requested, resume, env, ...rest)),
				model,
				modelProvider: "tedix-gateway",
			};
		};
		const turns: Array<{ model: string; env?: NodeJS.ProcessEnv }> = [];
		const launch = f.deps.launch!;
		f.deps.launch = async (args, deps) => {
			turns.push({
				model: args[args.indexOf("--model") + 1]!,
				env: deps?.providerEnv,
			});
			return launch(args, deps);
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		const config = (env?: NodeJS.ProcessEnv) =>
			JSON.parse(env!.OPENCODE_CONFIG_CONTENT!).providers["tedix-gateway"];
		// The session opens on the relayed model before any credential exists.
		expect(prepared[0]!.model).toBe(`tedix-gateway/${model}`);
		expect(Object.keys(config(prepared[0]!.env).models)).toEqual([model]);
		const start = f.events.find(
			(event) => event.args[4] === "work" && event.verb === "start",
		)!;
		expect(
			(start.input?.metadata as { routing: Record<string, unknown> }).routing,
		).toMatchObject({ modelProvider: provider, model });
		expect(credentialInputs).toEqual([
			{ attemptId: "fictional-attempt", provider },
		]);
		expect(turns[0]!.model).toBe(`tedix-gateway/${model}`);
		expect(config(turns[0]!.env).settings).toEqual({
			baseURL: "https://api.example.com/work-attempts/gateway/v1",
			apiKey: "attempt-scoped-key",
		});
	},
);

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
});

it("lets active Codex Work finish before restarting onto an updated CLI", async () => {
	await using f = fixture({ autoCleanup: false });
	f.items.splice(1);
	f.control.checkpointNative = true;
	const previous = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = f.dir;
	const duty = runnerDutyFromServeOptions(f.config);
	const directory = join(f.dir, "dispatchers", runnerKey(duty));
	const delay = spyOn(
		LaneDispatcher.prototype,
		"nextTickDelayMs",
	).mockReturnValue(5);
	const throughput = spyOn(
		LaneDispatcher.prototype,
		"reportThroughput",
	).mockImplementation(() => {});
	let updateChecks = 0;
	let exited = false;
	writeRunnerDuty(process.env, duty);
	const running = runLaneServe(
		[...runnerServeArgs(duty).slice(6), ...options.scope],
		() => {
			if (!f.releases.length) return;
			if (++updateChecks === 1) f.items.push(item(2));
			return "999.0.0";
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
		await until(() => updateChecks >= 2 || exited);
		expect(updateChecks).toBeGreaterThanOrEqual(2);
		expect(exited).toBe(false);
		const log = join(directory, "dispatcher.log");
		expect(readFileSync(log, "utf8")).toContain('"event":"cli-update-wait"');
		const request = join(dispatchRequestsDirectory(directory), item(2).id);
		writeFileSync(request, "");
		await until(() =>
			readFileSync(log, "utf8").includes('"event":"request-held"'),
		);
		expect(existsSync(request)).toBe(true);
		expect(starts()).toHaveLength(1);
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		f.releases[0]!();
		expect(await running).toBe(RUNNER_UPDATE_EXIT_CODE);
		expect(starts()).toHaveLength(1);
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("succeeded");
	} finally {
		await f.cleanup();
		await running;
		delay.mockRestore();
		throughput.mockRestore();
		if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previous;
	}
});

describe("dispatcher admission", () => {
	it("logs a skip at most once per Work revision per hour", async () => {
		const { dispatcher, dir, items, events, restart } = fixture();
		items.splice(2);
		const [unfiled, legal] = [items[0]!, items[1]!];
		unfiled.projectId = null;
		legal.workKind = "legal";
		legal.accountableOwnerId = null;
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		legal.startAt = new Date(now + 60_000).toISOString();
		const skips = () =>
			readFileSync(join(dir, "dispatcher.log"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
				.filter((row) => row.event === "skipped");
		try {
			await dispatcher.tick();
			expect(skips()).toEqual([
				expect.objectContaining({
					itemId: unfiled.id,
					workVersion: 2,
					reason: "Work has no project",
				}),
				expect.objectContaining({
					itemId: legal.id,
					workVersion: 2,
					reason: expect.stringContaining("Work is scheduled for"),
				}),
			]);

			now += 59 * 60_000;
			await dispatcher.tick(); // The legal item now waits for an owner.
			const restarted = restart();
			await restarted.tick();
			expect(skips()).toHaveLength(2);
			expect(events.filter((event) => event.verb === "get")).toHaveLength(0);

			unfiled.version++;
			unfiled.projectId = projectId;
			unfiled.workKind = "finance";
			unfiled.accountableOwnerId = null;
			await restarted.tick();
			expect(skips().at(-1)).toMatchObject({
				itemId: unfiled.id,
				workVersion: 3,
				reason: expect.stringContaining(
					"Needs the owner: it is a finance task",
				),
			});

			now += 60_000;
			await restarted.tick();
			expect(skips()).toHaveLength(4);
			expect(skips().at(-1)).toMatchObject({
				itemId: legal.id,
				workVersion: 2,
				reason: expect.stringContaining("Needs the owner: it is a legal task"),
			});
		} finally {
			clock.mockRestore();
		}
	});

	it("scales the call queue across 42 active runs and starts settlement ahead of reads", async () => {
		const f = fixture();
		const work = Array.from({ length: 42 }, (_, index) => item(index + 1));
		const reads = ["get", "attempts", "readiness"];
		const started: Array<{ verb: string; waitMs: number }> = [];
		let now = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		let wave = Promise.withResolvers<void>();
		f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			started.push({
				verb: args[5]!,
				waitMs: Date.now() - Number(env.TEDIX_DISPATCH_QUEUED_AT ?? now),
			});
			await wave.promise;
			return {} as T;
		};
		const dispatcher = f.restart();
		const running = dispatcher["running"];
		const call = (verb: string, id: string) =>
			dispatcher["call"](["work", verb, id]);
		try {
			for (const row of work) running.set(row.id, Promise.resolve());
			const calls = work.map((row, i) =>
				call(reads[i % reads.length]!, row.id),
			);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(started).toHaveLength(11);
			calls.push(call("settle", work[0]!.id), call("complete", work[1]!.id));

			// Model a burst whose gateway calls each occupy their slot for 400 ms.
			for (let batch = 0; batch < 4; batch++) {
				now += 400;
				const finished = wave;
				wave = Promise.withResolvers<void>();
				finished.resolve();
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			expect(started).toHaveLength(calls.length);
			await Promise.all(calls);
			expect(started.slice(11, 13).map(({ verb }) => verb)).toEqual([
				"settle",
				"complete",
			]);
			const waits = started
				.filter(({ verb }) => reads.includes(verb))
				.map(({ waitMs }) => waitMs)
				.sort((a, b) => a - b);
			expect(waits[Math.floor(waits.length / 2)]!).toBeLessThan(2_000);
		} finally {
			wave.resolve();
			running.clear();
			clock.mockRestore();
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
	it("shares poll projections and retains each fence when settlement fails", async () => {
		const { dispatcher, releases, dir, events } = fixture({ failSettle: true });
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

it("keeps a registered worktree holding unlanded commits and provisions beside it", async () => {
	const { root, repo, git } = gitFixture(true);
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

it("reuses and refreshes the same checkout after a failed Attempt", async () => {
	const { repo: source, git } = gitFixture(true);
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

describe("structured dispatcher outcomes", () => {
	const common = () => ({
		workItemId: item().id,
		workVersion: 2,
		contractVersion: 1,
		outcomeText: item().acceptanceContract!.doneLooksLike,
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
	it("keeps evidence links from a deferred result in the Attempt settlement", async () => {
		const evidenceRefs = ["tedix://example/evidence"];
		for (const evidence of [{ evidenceRefs }, { evidence: evidenceRefs[0] }]) {
			const f = fixture();
			f.items.splice(1);
			f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({
				...common(),
				outcome: "deferred",
				reason: "Measurement window",
				notBefore: "2099-01-01T00:00:00Z",
				...evidence,
			})}`;
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			liveFence(f);
			f.releases[0]!();
			await f.dispatcher.drain();
			const settle = f.events.find((event) => event.verb === "settle");
			expect(settle?.input).toMatchObject({
				metadata: { laneResult: { outcome: "deferred", evidenceRefs } },
			});
			expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).not.toContain(
				'"event":"lane-result-warning"',
			);
		}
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
			f.control.duringTurn = ({ sessionKey }) => {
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

describe("push recovery when the final result is missing", () => {
	it.each([
		{ message: "", lands: true },
		{ message: "Error: Codex app-server closed", lands: true },
		{ message: "Claude exited without a result", lands: false },
	])(
		"checks main after one push for '$message'",
		async ({ message, lands }) => {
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
			f.control.telemetryOutcome = "failed";
			f.control.exitCode = 1;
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
			f.control.recoveryPush = async (repo, env) => {
				expect(env.TEDIX_WORK_ID).toBe(work.id);
				expect(repo).toContain(work.id);
				pushes++;
				if (!lands) return refusal;
				f.control.commits = [rebased];
				f.control.unpushedCommits = [];
			};
			const dispatcher = f.restart();
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await dispatcher.drain();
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
		const { repo, git } = gitFixture(true);
		const workId = item().id;
		writeFileSync(join(repo, "bun.lock"), "");
		git(["add", "bun.lock"]);
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-m",
			"Work change",
			"-m",
			`Work-Item: ${workId}`,
		]);
		expect(await canPushRetainedLane(repo, workId)).toBe(true);
		writeFileSync(join(repo, "bun.lock"), "uncommitted");
		expect(await canPushRetainedLane(repo, workId)).toBe(false);
		git(["restore", "bun.lock"]);
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			"Unrelated change",
		]);
		expect(await canPushRetainedLane(repo, workId)).toBe(false);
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
	const sentSteps = (f: ReturnType<typeof fixture>) =>
		// A retried step keeps its number, so the server stores it once.
		[
			...new Map(
				f.control.stepCalls
					.flatMap((call) => call.steps)
					.map((step) => [step.seq, step]),
			).values(),
		];

	it("sends the original queued steps when a deferred turn-end read recovers", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		f.deps.turnEndRetryMs = () => 0;
		const dispatcher = f.restart();
		f.control.stepReplies = Array.from(
			{ length: 3 },
			() => new Error("Work native command deadline exceeded"),
		);
		await dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await dispatcher.drain();
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		const [original] = f.control.stepCalls;
		expect(original?.steps.length).toBeGreaterThan(0);
		const retryOffset = f.control.stepCalls.length;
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
		await dispatcher.drain();
		expect(f.control.stepCalls[retryOffset]).toEqual(original!);
		expect(f.events.find((event) => event.verb === "settle")?.args).toContain(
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
});
