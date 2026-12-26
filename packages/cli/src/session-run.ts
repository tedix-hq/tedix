import {
	ConfiguredLocalExecutorSchema,
	LocalExecutorSchema,
} from "@tedix/api-contract/schemas/local-executor";
import {
	effortSchema,
	permissionSchema,
	executionSettings,
} from "@tedix/api-contract/schemas/runner-routing";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { agentTraits } from "./agent-traits";
import { executionFlags } from "./lane-execution-settings";
import { laneAgentExecutable } from "./lane-agent";
import { AcpLaneSession } from "./acp-lane-session";
import { AgentStallMonitor } from "./agent-runtime";
import { turnProcessBusy } from "./process-facts";
import { acpAgentRow } from "./acp-agents";
import {
	hasUsageLimits,
	laneLimitReason,
	runLimitsSchema,
} from "./lane-limits";
import { laneTranscriptReader } from "./lane-telemetry";
import { boundLaneResultMessage } from "./lane-result-parse";
import { hostedAgentAdapters } from "./t3";
import { openCodeProviderFailureNote } from "./lane-routing";
import {
	createDevinExchange,
	deliverDevinTurn,
	devinDeclaredSuccess,
	devinDeclaredExchange,
} from "./lane-run-devin";
import { runHostedLane } from "./lane-run-hosted";
import { createLaneLimitUsage } from "./lane-run-limits";
import { prepareNativeLane } from "./lane-run-native";
import {
	createAcpEventReceiver,
	createNativeActivityObserver,
	createNativeStreamState,
	createStepLogReader,
	observeNativeNotification,
	receiveNativeStdout,
	type NativeLaneName,
} from "./lane-run-native-activity";
import { createLaneCredentialRenewer } from "./lane-run-native-env";
import {
	createLaneTranscriptLocator,
	readNativeTurnTelemetry,
} from "./lane-run-native-transcript";
import {
	createLaneObservation,
	createUsageSampler,
	finishLaneUsage,
	importLaneObservation,
	reportLaneObservation,
	reportSavedLaneObservation,
} from "./lane-run-observations";
import { createLaneRunHeartbeat } from "./session-run-heartbeat";
import { createSessionChild } from "./session-run-child";
import { prepareSessionEnvironment } from "./session-run-env";
import { readSessionOptions, type SessionRunDeps } from "./session-run-options";
import { createSessionSignals } from "./session-run-signals";
import { sessionRunUsage } from "./session-run-usage";

/** Lane credentials live at least two minutes, so a missed renewal still overlaps. */
const LANE_CREDENTIAL_RENEW_MS = 60_000;
async function runSessionProcessWithReporter(
	args: string[],
	deps: SessionRunDeps = {},
): Promise<number> {
	const sendReport = deps.report ?? reportLaneObservation;
	const { command, options, scope, apply, target } = readSessionOptions(
		args,
		deps.childScope,
	);
	if (args[0] === "report")
		return reportSavedLaneObservation(options, scope, sendReport);
	const requestedExecutor = options.get("--executor");
	const executor =
		requestedExecutor === "skill"
			? "skill"
			: LocalExecutorSchema.parse(requestedExecutor);
	const transcriptReader = laneTranscriptReader(executor);
	const configured = ConfiguredLocalExecutorSchema.safeParse(executor).success;
	if (
		configured &&
		(!deps.admitted ||
			!deps.configured ||
			!deps.sessionKey ||
			deps.agentIdentity?.session !== `${executor}:${deps.sessionKey}` ||
			!deps.agentIdentity.principal)
	)
		throw new Error(
			"Configured tools require their own admitted runner session",
		);
	const adapter = hostedAgentAdapters.get(executor);
	if (adapter)
		return runHostedLane(
			executor,
			adapter,
			args,
			command,
			options,
			deps,
			sendReport,
			scope,
		);
	if (configured && options.has("--permission"))
		throw new Error(
			"Configured executors do not support runner permission settings",
		);
	const settings = configured
		? {
				effort: options.has("--reasoning")
					? effortSchema.parse(options.get("--reasoning"))
					: undefined,
				permission: undefined,
			}
		: executionSettings(executor, {
				effort: options.has("--reasoning")
					? effortSchema.parse(options.get("--reasoning"))
					: undefined,
				permission: options.has("--permission")
					? permissionSchema.parse(JSON.parse(options.get("--permission")!))
					: undefined,
			});
	const traits = agentTraits(executor);
	const acpRow = acpAgentRow(executor);
	// A native agent always runs behind its adapter; `--` may name only the executable.
	// Validate the caller's override before runner-generated flags join `command`.
	if (laneAgentExecutable(executor) && command.length > 1)
		throw new Error(`The ${executor} lane takes only an executable after --`);
	const flagInsertIndex = traits.flagInsertIndex;
	if (command.length && flagInsertIndex !== undefined)
		command.splice(flagInsertIndex, 0, ...executionFlags(executor, settings));

	const projectId = options.get("--project");
	if (!projectId) throw new Error("--project is required");
	const limits = runLimitsSchema.parse(deps.limits ?? {});
	const usageLimits = hasUsageLimits(limits);
	if (usageLimits && !traits.usageLimits)
		throw new Error(
			`Turn, token and cost limits require an agent with native usage; ${executor} supports timeoutSec`,
		);
	const limitState = deps.limitState ?? {
		startedAt: Date.now(),
		turns: 0,
		tokens: 0,
	};
	const { nativeAgent, nativeThread, standaloneAgent } =
		await prepareNativeLane(
			args,
			command,
			options,
			deps,
			executor,
			target,
			traits,
			settings,
			acpRow,
		);
	const nativeName = executor as NativeLaneName;
	const sessionKey = deps.sessionKey ?? nativeThread?.thread.id ?? randomUUID();
	const startedAt = new Date().toISOString();
	const {
		telemetry: initialTelemetry,
		label,
		observationInput,
		report,
	} = createLaneObservation({
		executor,
		options,
		deps,
		traits,
		nativeThread,
		settings,
		startedAt,
		projectId,
		scope,
		sendReport,
	});
	let telemetry = initialTelemetry;
	if (args[0] === "import")
		return importLaneObservation(
			options,
			transcriptReader,
			telemetry,
			apply,
			report,
		);
	if ((!command.length && !nativeAgent && !acpRow) || !options.has("--brief"))
		throw new Error(sessionRunUsage);
	LaneTelemetryInputSchema.parse(telemetry);
	// An admitted Attempt already records the running Work. Optional telemetry
	// must not delay its child; heartbeats and the final report carry it later.
	if (!deps.admitted) await report(sessionKey, telemetry);
	const acpState = acpRow ? deps.acp : undefined;
	const {
		dir,
		outputDirectory,
		receipt,
		stepLogPath,
		bridge,
		laneAgent,
		otlpServer,
		otlpBefore,
		env,
	} = await prepareSessionEnvironment({
		acpState,
		configured,
		deps,
		executor,
		label,
		options,
		scope,
		sessionKey,
		settings,
		target,
		telemetry,
		traits,
	});
	const stream = createNativeStreamState();
	let devinStderr = "";
	let antigravityResult = false;
	const exchangeDevinTurn = createDevinExchange(dir, deps);
	let openCodeCanRetry = false;
	let providerStalled = false;
	let providerFailure: string | undefined;
	const observeNativeActivity = createNativeActivityObserver(deps);
	const claudeJson = !!nativeAgent && traits.claudeStream;
	const renewLaneAgent = createLaneCredentialRenewer(deps, laneAgent);
	const heartbeat = createLaneRunHeartbeat(deps, report, sessionKey);
	const findTranscript = createLaneTranscriptLocator(
		options,
		transcriptReader,
		env,
		deps.cwd,
	);
	const updateLimitUsage = await createLaneLimitUsage(
		deps,
		traits,
		usageLimits,
		limitState,
		transcriptReader,
		findTranscript,
		() => stream.nativeId,
	);
	const acp =
		acpState?.session ??
		(acpRow
			? new AcpLaneSession(
					{
						...acpRow,
						command: command[0] ?? acpRow.command,
					},
					{
						cwd: deps.cwd ?? process.cwd(),
						env,
						sessionId: sessionKey,
						model: telemetry.model ?? undefined,
						permissionMode: settings.permission?.mode,
						effort: settings.effort,
					},
				)
			: undefined);
	if (acpState) acpState.session = acp;
	let exitCode = 1,
		signal: NodeJS.Signals | null = null;
	for (let turn = 0; turn < (bridge ? 2 : 1); turn++) {
		limitState.reason = laneLimitReason(limits, limitState);
		if (limitState.reason) break;
		if (bridge) telemetry.finalMessage = "";
		if (laneAgent) await renewLaneAgent();
		const credentialTimer =
			laneAgent || deps.configured
				? setInterval(() => void renewLaneAgent(), LANE_CREDENTIAL_RENEW_MS)
				: undefined;
		const detached = !!deps.detachedChild || Object.keys(limits).length > 0;
		const exec = createSessionChild({
			command,
			configured,
			deps,
			env,
			detached,
			outputDirectory:
				deps.detachedChild && !acp && !nativeAgent
					? outputDirectory
					: undefined,
			pipeStdout:
				claudeJson ||
				traits.streamsStepJson ||
				traits.plainTextStdout ||
				configured,
			briefPath: acpRow ? undefined : options.get("--brief"),
			receiveStdout,
			receiveStderr,
		});
		const stdoutDecoder = new StringDecoder("utf8");
		let nativePid: number | undefined;
		let turnClosed = false;
		let stallKillTimer: ReturnType<typeof setTimeout> | undefined;
		let limitKillTimer: ReturnType<typeof setTimeout> | undefined;
		let limitRead: Promise<void> | undefined;
		const initialTurns = limitState.turns;
		const initialTokens = limitState.tokens;
		const initialCachedTokens = limitState.cachedTokens ?? 0;
		let turnTokens = 0;
		let turnCachedTokens = 0;
		function receiveStderr(chunk: Buffer) {
			process.stderr.write(chunk);
			devinStderr = (devinStderr + chunk.toString()).slice(-24000);
		}
		function receiveStdout(chunk: Buffer) {
			receiveNativeStdout({
				chunk,
				stream,
				deps,
				traits,
				nativeName,
				env,
				configured,
				claudeJson,
				telemetry,
				stdoutDecoder,
				stall,
				stopChild: () => exec.child?.kill("SIGTERM"),
			});
		}
		const sampleTimer = createUsageSampler(
			deps,
			otlpServer,
			otlpBefore,
			!acp,
			transcriptReader,
			findTranscript,
			() => ({
				telemetry,
				claudeResultUsage: stream.claudeResultUsage,
				codexStreamUsage: stream.codexStreamUsage,
				codexStreamSamples: stream.codexStreamSamples,
				nativeId: stream.nativeId,
			}),
			() => !turnClosed && !stream.identityMismatch,
		);
		const timer = heartbeat.start(() => telemetry);
		const { forward, terminate, listen, close } = createSessionSignals({
			nativeAgent,
			getNativePid: () => nativePid,
			acp,
			getChild: () => exec.child,
			detached,
		});
		const checkLimit = () => {
			if (turnClosed || limitState.reason) return;
			limitState.reason = laneLimitReason(limits, limitState);
			deps.onLimitState?.(limitState);
			if (!limitState.reason) return;
			process.stderr.write(`${limitState.reason}\n`);
			terminate();
			limitKillTimer = setTimeout(() => forward("SIGKILL"), 5000);
		};
		const limitsTimer = Object.keys(limits).length
			? setInterval(
					() => {
						checkLimit();
						if (!usageLimits || limitRead || turnClosed || limitState.reason)
							return;
						limitRead = updateLimitUsage()
							.then(() => {
								checkLimit();
							})
							.catch(() => {
								// A transcript can be between writes; keep the wall clock running.
							})
							.finally(() => {
								limitRead = undefined;
							});
					},
					Math.min(1000, Math.max(10, (limits.timeoutSec ?? 2) * 500)),
				)
			: undefined;
		const { drainStepLog, emittedMessage } = createStepLogReader(
			stepLogPath,
			deps,
			traits,
			nativeName,
			stream,
			() => stall,
		);
		const stepLogTimer = stepLogPath
			? setInterval(drainStepLog, 500)
			: undefined;
		const reportStall = {
			warnAfterMs: deps.providerStallMs,
			onWarning: () => observeNativeActivity("provider_stall_warning"),
			onProgress: () => observeNativeActivity("provider_progress"),
			onStall: () => {
				providerStalled = true;
				observeNativeActivity(
					openCodeCanRetry ? "provider_stalled" : "provider_stall_stopped",
				);
				stallKillTimer = setTimeout(() => forward("SIGKILL"), 5000);
			},
		};
		const childBusy = turnProcessBusy(() => exec.child?.pid);
		const stall = new AgentStallMonitor({
			...reportStall,
			busy: () =>
				turnClosed || stream.identityMismatch ? undefined : childBusy(),
			// A local remote-turn wrapper cannot cancel the remote turn.
			onStall: traits.remoteTurn
				? undefined
				: () => {
						reportStall.onStall();
						terminate();
					},
		});
		if (deps.forwardSignals !== false) listen();
		const receiveAcpEvent = createAcpEventReceiver(
			deps,
			stream,
			stepLogPath,
			() => telemetry,
			observeNativeActivity,
			(tokens, cachedTokens) => {
				turnTokens += tokens;
				turnCachedTokens += cachedTokens;
				limitState.tokens = initialTokens + turnTokens;
				limitState.cachedTokens = initialCachedTokens + turnCachedTokens;
				limitState.turns = initialTurns + 1;
				checkLimit();
			},
		);
		try {
			const canStart = deps.canStart ?? (() => true);
			const replayed = deps.nativeAgent?.terminal;
			if (nativeAgent && replayed) {
				stream.nativeId = sessionKey;
				deps.nativeAgent?.onTurnStarted();
			}
			if (nativeAgent && (replayed || canStart())) {
				const nativeTurn =
					replayed ??
					(await nativeAgent.turn({
						text: readFileSync(options.get("--brief")!, "utf8"),
						outputSchema: deps.nativeAgent?.outputSchema,
						pending: deps.nativeAgent?.pending,
						canContinue: canStart,
						checkpoint: (snapshot) => deps.nativeAgent?.checkpoint(snapshot),
						onStarted: () => {
							stream.nativeId = sessionKey;
							deps.nativeAgent?.onTurnStarted();
						},
						hooks: {
							env,
							stall: reportStall,
							onSpawn: (pid) => {
								nativePid = pid;
								deps.onSpawn?.(pid, true);
							},
							onLine: (line) => receiveStdout(Buffer.from(line + "\n")),
							...(traits.streamsAdapterEvents && { onEvent: receiveAcpEvent }),
							onStderr: receiveStderr,
							stateDirectory: outputDirectory,
							onRequest: deps.nativeAgent?.onProviderRequest,
							onStallCheck: (state) => {
								openCodeCanRetry =
									state === "clean" &&
									stream.nativeToolActions === 0 &&
									!stream.openCodeHadApproval;
							},
							onNotification: (method, params) =>
								observeNativeNotification(
									method,
									params,
									deps,
									env,
									nativeName,
									telemetry,
									stream,
								),
						},
					}));
				deps.nativeAgent?.onTerminal?.(nativeTurn);
				// Replayed output lines are gone; the stored final message stands in.
				if (replayed && !nativeAgent.structuredResult && nativeTurn.message)
					telemetry.finalMessage = boundLaneResultMessage(
						nativeTurn.message,
						true,
					);
				exitCode = nativeTurn.event.status === "completed" ? 0 : 1;
				if (exitCode === 0 && nativeAgent.structuredResult) {
					if (!nativeTurn.message) exitCode = 1;
					else {
						telemetry.finalMessage = nativeTurn.message.slice(-24000);
						if (deps.nativeAgent?.outputPath)
							writeFileSync(deps.nativeAgent.outputPath, nativeTurn.message, {
								mode: 0o600,
							});
						else console.log(nativeTurn.message);
					}
				}
				if (nativeTurn.event.status === "failed") {
					stream.streamFailureMessage = nativeTurn.event.failure.message;
					if (traits.providerFailureDiagnostics)
						providerFailure =
							openCodeProviderFailureNote(stream.streamFailureMessage) ??
							providerFailure;
					deps.onFailure?.(new Error(stream.streamFailureMessage), "execution");
				}
			} else if (acp && canStart()) {
				const result = await acp.turn(
					readFileSync(
						traits.sandboxedWorkBridge
							? join(dir, "devin-brief.txt")
							: options.get("--brief")!,
						"utf8",
					),
					receiveAcpEvent,
					{
						onSpawn: (pid) => deps.onSpawn?.(pid),
						stall: reportStall,
						onStderr: receiveStderr,
						canStart,
						bindSession: async (id) => {
							if (id !== sessionKey) {
								if (deps.admitted && !deps.bindAcpSession)
									throw new Error(
										"ACP fallback requires a dispatcher session binding",
									);
								if (traits.sandboxedWorkBridge) {
									const { devinSessionIds } =
										await import("./devin-lane-thread");
									if (
										!(
											await devinSessionIds(
												deps.cwd ?? process.cwd(),
												command[0]!,
											)
										).includes(id)
									)
										throw new Error(
											"Devin ACP session is not persisted in this worktree",
										);
								}
							}
							if (!canStart())
								throw new Error("ACP turn is no longer admitted");
							deps.bindAcpSession?.(id);
							if (usageLimits && id !== sessionKey)
								limitState.transcriptBaseline = { turns: 0, tokens: 0 };
							stream.nativeId = id;
						},
					},
				);
				telemetry.shas = [
					...new Set(telemetry.finalMessage.match(/\b[a-f0-9]{40}\b/g) ?? []),
				].slice(0, 100);
				antigravityResult = true;
				exitCode = result.status === "completed" ? 0 : 1;
				if (result.status === "failed") {
					stream.streamError = true;
					stream.streamFailureMessage = result.failure.message;
					deps.onFailure?.(new Error(stream.streamFailureMessage), "execution");
				}
			} else if (!nativeAgent && canStart()) {
				[exitCode, signal] = await exec.launch(() => stall.start());
			}
		} catch (error) {
			deps.onFailure?.(error, "execution");
			exitCode = 1;
			signal = null;
			telemetry.finalMessage = String(error);
			// Otherwise a child that never ran leaves no trace in the runner log.
			process.stderr.write(`Lane child did not run: ${String(error)}\n`);
		} finally {
			turnClosed = true;
			clearInterval(timer);
			clearInterval(sampleTimer);
			if (credentialTimer) clearInterval(credentialTimer);
			if (stepLogTimer) clearInterval(stepLogTimer);
			drainStepLog();
			stall.close();
			if (stallKillTimer) clearTimeout(stallKillTimer);
			if (limitsTimer) clearInterval(limitsTimer);
			if (limitKillTimer) clearTimeout(limitKillTimer);
			await limitRead;
			if (limitState.reason) {
				forward("SIGKILL");
			}
			await standaloneAgent?.agent.close();
			exec.output?.stdout.close();
			if (traits.plainTextStdout || configured)
				telemetry.finalMessage += stdoutDecoder.end();
			exec.output?.stderr.close();
			close();
		}
		if (
			stream.identityMismatch ||
			(traits.requiresAcpResult && !antigravityResult) ||
			stream.streamError ||
			// A tool call refused in headless mode fails a turn that then reports
			// nothing; one that still declares success keeps its result, which
			// delivery and settlement check (on 22 Nov a landed commit was lost).
			(traits.sandboxedWorkBridge &&
				devinStderr.includes(
					"rejected a tool call that requires confirmation",
				) &&
				!devinDeclaredSuccess(telemetry.finalMessage)) ||
			(deps.sessionKey &&
				(claudeJson || traits.strictSessionId) &&
				stream.nativeId !== deps.sessionKey)
		)
			exitCode = 1;
		if (exitCode !== 0 && !telemetry.finalMessage)
			telemetry.finalMessage =
				traits.requiresAcpResult &&
				/please sign in|unauthenticated|authentication required/i.test(
					devinStderr,
				)
					? "Antigravity needs sign-in (provider.auth); open Antigravity to connect your account"
					: devinStderr.slice(-24000);
		if (providerStalled) {
			exitCode = 1;
			telemetry.finalMessage = openCodeCanRetry
				? "OpenCode provider stream made no progress before any tool action or approval request; the dispatcher stopped this turn for safe fresh recovery."
				: "The dispatcher stopped the turn after a stall warning and a second period without agent or child-process activity.";
		}
		const checked = await readNativeTurnTelemetry({
			telemetry,
			exitCode,
			deps,
			traits,
			nativeName,
			turnEmittedMessage: emittedMessage(),
			command,
			nativeId: stream.nativeId,
			sessionKey,
			useTranscript: !acp,
			findTranscript,
			claudeJson,
			transcriptReader,
			options,
			receipt,
		});
		({ telemetry, exitCode } = checked);
		const { turnChecksFailed } = checked;
		await heartbeat.pending();
		await updateLimitUsage().catch((error) => {
			if (usageLimits) {
				deps.onFailure?.(error, "result_validation");
				exitCode = 1;
				telemetry.finalMessage = `Attempt usage could not be checked: ${String(error)}`;
			}
		});
		limitState.reason = laneLimitReason(limits, limitState);
		deps.onLimitState?.(limitState);
		if (limitState.reason) break;
		// Devin can exit non-zero after printing its result envelopes; a
		// reported result is still delivered. The transcript and session checks
		// above stay fatal: they prove the turns ran in the admitted session.
		if (
			traits.sandboxedWorkBridge &&
			!bridge &&
			!signal &&
			options.has("--work-item") &&
			(exitCode === 0 ||
				(!turnChecksFailed && devinDeclaredExchange(telemetry.finalMessage)))
		) {
			exitCode = await deliverDevinTurn(deps, telemetry, exitCode);
		}

		if (
			bridge &&
			!signal &&
			!turnChecksFailed &&
			(exitCode === 0 || devinDeclaredExchange(telemetry.finalMessage))
		) {
			const exchange = await exchangeDevinTurn(
				bridge,
				turn,
				telemetry,
				exitCode,
			);
			exitCode = exchange.exitCode;
			if (exchange.interrupted) break;
		}
		if (exitCode !== 0 || signal) break;
	}
	if (!acpState) await acp?.close();
	if (stream.streamFailureMessage && (stream.streamError || exitCode !== 0))
		telemetry.finalMessage = stream.streamFailureMessage;
	else if (exitCode !== 0 && devinStderr)
		telemetry.finalMessage = `${telemetry.finalMessage}\n${devinStderr}`;
	if (limitState.reason) {
		exitCode = 1;
		signal = null;
		telemetry.finalMessage = limitState.reason;
		deps.onLimitState?.(limitState);
	}
	if (providerFailure) {
		exitCode = 1;
		signal = null;
		telemetry.finalMessage = `${providerFailure}: the model provider rejected the request. The dispatcher pauses this executor and keeps the Attempt for recovery once the provider route is restored; the Work's failure count is unchanged. ${stream.streamFailureMessage?.slice(-8000) ?? ""}`;
	}
	telemetry = {
		...telemetry,
		finalMessage: boundLaneResultMessage(telemetry.finalMessage, true),
		finishedAt: new Date().toISOString(),
		heartbeatAt: new Date().toISOString(),
		outcome: stream.identityMismatch
			? "failed"
			: signal
				? "stopped"
				: exitCode === 0
					? "succeeded"
					: "failed",
	};
	await finishLaneUsage(
		telemetry,
		otlpServer,
		otlpBefore,
		acpState,
		configured,
		deps,
		stream.claudeResultUsage,
		stream.codexStreamUsage,
		stream.codexStreamSamples,
	);
	deps.onTelemetry?.(telemetry);
	writeFileSync(
		receipt,
		JSON.stringify(observationInput(sessionKey, telemetry)),
		{
			mode: 0o600,
		},
	);
	try {
		await report(sessionKey, telemetry);
	} catch (error) {
		process.stderr.write(
			`Lane settlement failed; retryable observation saved at ${receipt}: ${String(error)}\n`,
		);
		return exitCode || 1;
	}
	if (!acpState) rmSync(dir, { recursive: true, force: true });
	return exitCode;
}

export async function runSessionProcess(
	args: string[],
	deps: Parameters<typeof runSessionProcessWithReporter>[1] = {},
): Promise<number> {
	const reporter = deps.report
		? undefined
		: (await import("./lane-reporter")).createLaneReporter();
	try {
		return await runSessionProcessWithReporter(args, {
			...deps,
			report: deps.report ?? reporter!.report,
		});
	} finally {
		await reporter?.close();
	}
}
