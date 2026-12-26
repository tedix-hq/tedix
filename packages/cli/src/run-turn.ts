import { agentDirectory } from "./agent-traits";
import { rememberUsageTurn } from "./runner-usage-recovery";
import { contextCostMonitor } from "./run-context-cost";
import type { OwnKeyCredential } from "./own-key-credential";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { WorkItemComment } from "@tedix/api-contract/schemas/work-item-comments";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { CodexLaneResultJsonSchema } from "./lane-result-normalize";
import { AgentStopUnconfirmedError } from "./lane-session";
import { createDevinWorkBridge } from "./devin-work-bridge";
import { parseCodexProviderApprovalRequest } from "./lane-codex-approval-request";
import { CliReadError } from "./hooks/cli-json-read";
import { runnerFailure } from "./lane-receipt-schema";
import type { WorkAttempt } from "./lane-receipts";
import { runSessionTurn } from "./runner-session";
import { laneTestSignInEnv } from "./lane-test-signin";
import type { runSettlementHost } from "./runner-run-hosts";
import type { PreparedRunState } from "./runner-run";
import type { SteerRunResult } from "./run-steering";

/** The own-key credential the API issued for an Attempt, checked before use. */
function ownKeyCredential(
	value: unknown,
	vendor: OwnKeyCredential["vendor"],
): OwnKeyCredential {
	const field = (name: string) => {
		const text = isRecord(value) ? value[name] : undefined;
		if (typeof text !== "string" || !text)
			throw new Error(`The own-key credential has no ${name}`);
		return text;
	};
	if (field("vendor") !== vendor)
		throw new Error(`The own-key credential is not for ${vendor}`);
	if (vendor !== "aws-bedrock")
		return {
			vendor,
			model: field("model"),
			baseUrl: field("baseUrl"),
			apiKey: field("apiKey"),
		};
	return {
		vendor: "aws-bedrock",
		region: field("region"),
		accessKeyId: field("accessKeyId"),
		secretAccessKey: field("secretAccessKey"),
		sessionToken: field("sessionToken"),
	};
}

export async function bindRunOwnKey(
	runner: ReturnType<typeof runSettlementHost>,
	laneState: PreparedRunState,
	input: SteerRunResult,
) {
	const { executorTraits, item, ownKey, receipt } = input;
	if (!ownKey) return;
	const credential = ownKeyCredential(
		await runner.call<unknown>(
			[
				"work",
				"provider-credential",
				item.id,
				"--input",
				JSON.stringify({
					attemptId: receipt.attemptId,
					provider: ownKey.providerId,
					...("transport" in ownKey ? { transport: ownKey.transport } : {}),
				}),
			],
			receipt.session,
			receipt.executorKey,
		),
		ownKey.vendor,
	);
	if (credential.vendor !== "aws-bedrock" && credential.model !== ownKey.model)
		throw new Error(
			"The own-key credential does not match the Attempt's model",
		);
	if (laneState.ownKeyRelay && credential.vendor !== "aws-bedrock")
		laneState.ownKeyRelay.bind(credential);
	else return executorTraits.ownKeys!.env(credential);
}

export function createRunTurn(
	runner: ReturnType<typeof runSettlementHost>,
	laneState: PreparedRunState,
	input: SteerRunResult,
	ownKeyEnv: NodeJS.ProcessEnv | undefined,
	canStartTurn: () => boolean,
	lastFile: () => string,
) {
	const {
		adopt,
		adopted,
		agentIdentity,
		attemptAgentStore,
		childScope,
		definition,
		executor,
		executorTraits,
		fence,
		hosted,
		item,
		machineName,
		onTurnStarted,
		outputDirectory,
		ownKey,
		path,
		pendingTurnEnd,
		receipt,
		renewAttemptCredential,
		repo,
		run,
		sampleRunner,
		selection,
		started,
		steps,
		stopAgent,
		syncLeaseCost,
		thread,
	} = input;
	const testSignInEnv = laneTestSignInEnv();
	const monitor =
		item.workKind === "coding"
			? contextCostMonitor(receipt.limits?.usdPerMillionTokens, (message) => {
					if (
						!canStartTurn() ||
						receipt.leaseRejected ||
						receipt.limitState?.reason
					)
						return;
					steps.add("message", message);
					runner.log("context-cost-warning", item.id, message);
					input.checkpointCommits();
				})
			: undefined;
	let resumeT3Turn = adopted?.t3Turn;
	let resumeNativeTurn = pendingTurnEnd ? undefined : adopted?.nativeAgentTurn;
	const launchTurn = (turnBrief: string) =>
		runSessionTurn(turnBrief, {
			receipt,
			item,
			selection,
			thread,
			definition,
			nativeAgent: !!laneState.nativeAgent,
			hosted: !!hosted,
			ownKey,
			repo,
			machineName,
			run,
			renewAttemptCredential,
			scope: runner.options.scope,
			ownerEnv: runner.ownerEnv,
			stopping: () => runner.stopping,
			save: () => runner.save(path, receipt),
			onNativeReturn: () => {
				resumeNativeTurn = undefined;
			},
			tediStatus: () => runner.offers.tediStatus(),
			leaseExpiry: () => laneState.leaseExpiry ?? 0,
			log: runner.log.bind(runner),
			launch: (args) =>
				runner.deps.launch(args, {
					sessionKey: thread.thread.id,
					usageSince: receipt.inheritedProviderSession
						? receipt.limitState?.startedAt
						: undefined,
					label: item.title,
					cwd: agentDirectory(executor, repo),
					childScope,
					detachedChild: true,
					detachedOutputDirectory: outputDirectory,
					forwardSignals: false,
					admitted: true,
					agentIdentity,
					...(ownKeyEnv ? { providerEnv: ownKeyEnv } : {}),
					...(testSignInEnv ? { testSignInEnv } : {}),
					...(definition
						? {
								configured: {
									storeDir: attemptAgentStore!,
									provider: definition.provider,
									renewCredential: renewAttemptCredential,
								},
							}
						: {}),
					limits: receipt.limits,
					limitState: receipt.limitState,
					onLimitState: (state) => {
						receipt.limitState = state;
						syncLeaseCost();
						runner.save(path, receipt);
					},
					canStart: canStartTurn,
					bindAcpSession: (id) => {
						if (
							!canStartTurn() ||
							!receipt.attemptId ||
							runner.releasedAttempts.has(receipt.attemptId)
						)
							throw new Error("ACP turn is no longer admitted");
						if (receipt.acpSessionId === id) return;
						if (receipt.acpSessionId)
							throw new Error(
								"ACP cannot replace a session already bound to this Attempt",
							);
						// The Attempt fence and credentials keep their registered external session key.
						runner.save(path, { ...receipt, acpSessionId: id });
						receipt.acpSessionId = id;
					},
					managedSession: thread.openSession
						? {
								open: thread.openSession,
								pending: resumeT3Turn && {
									marker: resumeT3Turn.marker,
									turnId: resumeT3Turn.runId,
								},
								resendAbsent: receipt.firstTurnPending,
								beforeSend: renewAttemptCredential,
								dnsRecoveryLease:
									item.workKind === "coding"
										? () =>
												receipt.leaseRejected ? 0 : (laneState.leaseExpiry ?? 0)
										: undefined,
								checkpoint: (turn) => {
									if (turn.turnId) delete receipt.firstTurnPending;
									receipt.t3Turn = {
										marker: turn.marker,
										runId: turn.turnId,
									};
									rememberUsageTurn(receipt, receipt.t3Turn);
									receipt.phase = "running";
									runner.save(path, receipt);
								},
								onTurnStarted: () => {
									resumeT3Turn = undefined;
									run.turnRunning = true;
									laneState.lease?.update({ spawned: true });
									onTurnStarted();
								},
								shouldStop: () =>
									!!(run.stop || receipt.approvalWait || receipt.interrupted),
							}
						: undefined,
					devinWorkBridge: executorTraits.sandboxedWorkBridge
						? createDevinWorkBridge(
								{
									orgId: started?.workItem.orgId ?? adopt!.orgId,
									workItemId: item.id,
									workVersion: item.version,
									attemptId: receipt.attemptId!,
									executorId: started?.attempt.executorId ?? adopt!.executorId,
									externalSessionKey: receipt.session!,
								},
								{
									read: async () => {
										const current = await runner.call<{
											workItem: WorkItem;
											comments: WorkItemComment[];
										}>(
											["work", "get", item.id, "--input", '{"detail":"full"}'],
											receipt.session,
											receipt.executorKey,
										);
										const latest = await runner.call<{
											data: WorkAttempt[];
										}>(
											["work", "attempts", item.id, "--input", '{"limit":1}'],
											receipt.session,
											receipt.executorKey,
										);
										return { ...current, attempt: latest.data?.[0] };
									},
									post: (note) =>
										runner.call(
											["work", "comment", item.id, "--body", note],
											receipt.session,
											receipt.executorKey,
										),
								},
							)
						: undefined,
					report: (input, scope) =>
						runner
							.queue(
								() =>
									runner.deps.observe(input, scope).then((observed) => {
										const costUsd =
											isRecord(observed) &&
											isRecord(observed.session) &&
											isRecord(observed.session.telemetry)
												? observed.session.telemetry.estimatedCostUsd
												: undefined;
										if (
											typeof costUsd === "number" &&
											Number.isFinite(costUsd) &&
											costUsd >= 0
										) {
											receipt.estimatedCostUsd = costUsd;
											syncLeaseCost();
											runner.save(path, receipt);
										}
										return observed;
									}),
								input.state !== "working",
							)
							.catch((error) => {
								if (input.state !== "working") {
									receipt.pendingObservation = input;
									receipt.reportRetryAt = Date.now() + 60_000;
									runner.save(path, receipt);
								}
								throw error;
							}),
					acp: laneState.acp,
					nativeAgent: laneState.nativeAgent
						? {
								agent: laneState.nativeAgent,
								outputSchema: laneState.nativeAgent.structuredResult
									? CodexLaneResultJsonSchema
									: undefined,
								outputPath: laneState.nativeAgent.structuredResult
									? lastFile()
									: undefined,
								pending: resumeNativeTurn?.terminal
									? undefined
									: resumeNativeTurn,
								terminal: resumeNativeTurn?.terminal,
								checkpoint: (snapshot) => {
									if (!snapshot.pending) return;
									if (executorTraits.providerFromModelPrefix)
										rememberUsageTurn(receipt, {
											marker: snapshot.pending.marker,
										});
									receipt.nativeAgentTurn = {
										...snapshot.pending,
										outputPath: lastFile(),
									};
									receipt.phase = "running";
									runner.save(path, receipt);
								},
								onTurnStarted,
								// The terminal record replaces the marker in one save:
								// a restart from here replays this result.
								onTerminal: (result) => {
									resumeNativeTurn = undefined;
									receipt.nativeAgentTurn = {
										marker: result.marker,
										turnId: result.event.turnId,
										outputPath: lastFile(),
										terminal: result,
									};
									runner.save(path, receipt);
								},
								onProviderRequest: laneState.providerRequests
									? (request) => {
											const parsed = parseCodexProviderApprovalRequest(
												request.method,
												request.params,
											);
											if (!parsed) return false;
											void laneState.providerRequests!.register({
												providerRequestId: String(request.id),
												method: request.method,
												summary: parsed.summary,
												respond: (decision) =>
													request.respond(parsed.toCodexResult(decision)),
												abort: (reason) => {
													request.respond(parsed.toCodexResult("decline"));
													runner.log(
														"provider-approval-closed",
														item.id,
														`${String(request.id)}: ${reason}`,
													);
												},
											});
											return true;
										}
									: undefined,
							}
						: undefined,
					onSpawn: (pid, awaitingTurn) => {
						if (receipt.pid !== pid || !receipt.processIdentity) {
							receipt.pid = pid;
							receipt.processIdentity = undefined;
							runner.captureIdentityLater(
								path,
								receipt,
								pid,
								agentDirectory(executor, repo),
							);
						}
						receipt.phase = "running";
						// Urgent Work may pause this run: its agent process can be
						// stopped and its session continued in this checkout.
						receipt.pausable =
							!laneState.acp.session &&
							!thread.openSession &&
							!executorTraits.skipsInterruptedWorkResume;
						laneState.lease?.update({ spawned: true });
						run.turnRunning = true;
						runner.save(path, receipt);
						if (!awaitingTurn) onTurnStarted();
						if (run.stop || receipt.approvalWait || receipt.leaseRejected)
							stopAgent();
					},
					onAgentStep: (step) => {
						if (step.kind === "question") run.askedQuestion = true;
						return steps.add(step.kind, step.text);
					},
					onFailure: (error, step) => {
						if (
							error instanceof CliReadError &&
							error.code === "WORK_WRITE_CLIENT_BUG"
						) {
							laneState.preflightPaused = true;
							runner.log("work-write-client-bug", item.id, error.message);
							return;
						}
						receipt.failure = runnerFailure(
							error,
							step,
							typeof receipt.routing?.configuredModel === "string"
								? receipt.routing.configuredModel
								: undefined,
						);
						runner.save(path, receipt);
					},
					onContextSamples: monitor,
					onRunnerSample: (sample) => {
						sampleRunner(sample);
						monitor?.(sample.usageSamples);
					},
					onTelemetry: (telemetry, failure) => {
						sampleRunner(telemetry);
						monitor?.(telemetry.usageSamples);
						receipt.telemetry = telemetry;
						receipt.transportInterrupted =
							failure?.kind === "transport_interrupted";
						if (
							failure?.kind === "provider_process_exited" ||
							failure?.kind === "session_store_unavailable"
						)
							receipt.failure = {
								category: failure.kind,
								step:
									failure.kind === "provider_process_exited"
										? "execution"
										: "agent_result",
								source: "runner",
								detail: failure.message,
							};
						else if (
							telemetry.outcome === "succeeded" &&
							receipt.failure?.category === "session_store_unavailable"
						)
							delete receipt.failure;
						runner.save(path, receipt);
					},
					onNativeActivity: (activity) => {
						receipt.nativeActivity = activity;
						if (activity.state === "provider_stall_warning") {
							runner.log(
								"provider-stall-warning",
								item.id,
								activity.observedAt,
							);
							void runner
								.call(
									[
										"work",
										"comment",
										item.id,
										"--body",
										`The ${executor} runner sees sustained silence and no open agent work. It will keep watching before it considers stopping this turn.`,
									],
									receipt.session,
									receipt.executorKey,
								)
								.catch((error) =>
									runner.log(
										"provider-stall-comment-failed",
										item.id,
										String(error),
									),
								);
						}
						if (activity.state === "provider_stalled")
							receipt.providerRecovery = {
								reason: "provider_stall",
								observedAt: activity.observedAt,
								safeToRetry: true,
							};
						runner.save(path, receipt);
					},
				}),
		});
	return async (turnBrief: string) => {
		try {
			return await launchTurn(turnBrief);
		} catch (error) {
			if (error instanceof AgentStopUnconfirmedError && receipt.t3Turn) {
				if (run.stop) receipt.held = true;
				else if (receipt.approvalWait)
					receipt.laneResult = {
						...fence,
						outcome: "deferred",
						reason: `Waiting for exact-call approval ${receipt.approvalWait.id}`,
					};
			}
			throw error;
		}
	};
}
