import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import type { StringDecoder } from "node:string_decoder";
import { join } from "node:path";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type { NativeProviderActivity } from "@tedix/api-contract/schemas/dispatcher-health";
import type { executionSettings } from "@tedix/api-contract/schemas/runner-routing";
import type { AgentTraits } from "./agent-traits";
import type { AgentStallMonitor } from "./agent-runtime";
import type { acpAgentRow } from "./acp-agents";
import { createAntigravityLaneThread } from "./antigravity-lane-thread";
import { laneAgentExecutable, prepareLaneAgent } from "./lane-agent";
import { laneChildEnv } from "./lane-child-env";
import { openCodeLaneEnv } from "./opencode-lane-env";
import { recordExecutorUsageSignal } from "./lane-budget";
import { laneAgentSteps } from "./lane-steps";
import type { LaneObservation, laneTranscriptReader } from "./lane-telemetry";
import { toolUsageLabel, type prepareDevinLane } from "./lane-run-devin";
import type { AgentEvent } from "./agent-adapter";
import { stepText, type LaneStep } from "./lane-step-text";
import type { SessionRunDeps } from "./session-run-options";
import type { LoopbackOtlpServer } from "./otel-lane-telemetry";
import type { resolveCliSelectors } from "./organization-target";

export type NativeLaneName = Parameters<typeof laneAgentSteps>[0] &
	Parameters<typeof recordExecutorUsageSignal>[0];

type LaneTarget = ReturnType<typeof resolveCliSelectors>;
type LaneAgentCredential = Awaited<
	ReturnType<typeof prepareDevinLane>
>["laneAgent"];

export async function prepareNativeLane(
	args: string[],
	command: string[],
	options: Map<string, string>,
	deps: SessionRunDeps,
	executor: LaneObservation["executor"],
	target: LaneTarget,
	traits: AgentTraits,
	settings: ReturnType<typeof executionSettings>,
	acpRow: ReturnType<typeof acpAgentRow>,
) {
	if (traits.sandboxedWorkBridge) {
		const { assertDevinProjectHooks } = await import("./devin-lane-security");
		await assertDevinProjectHooks(deps.cwd ?? process.cwd());
	}
	const devinThreadModule = traits.sandboxedWorkBridge
		? await import("./devin-lane-thread")
		: undefined;
	const antigravityThread =
		traits.precreatesAcpThread && !deps.sessionKey
			? await createAntigravityLaneThread(
					deps.cwd ?? process.cwd(),
					options.get("--model"),
				)
			: undefined;
	const binary = laneAgentExecutable(executor);
	const adapterOnly = Boolean(binary);
	const standaloneAgent =
		args[0] === "run" &&
		options.has("--brief") &&
		binary &&
		!deps.nativeAgent &&
		adapterOnly
			? await prepareLaneAgent(
					executor,
					deps.cwd ?? process.cwd(),
					command[0] ?? binary,
					traits.stripModelVariant
						? options.get("--model")?.split("#")[0]
						: options.get("--model"),
					adapterOnly ? deps.sessionKey : undefined,
					{
						TEDIX_WORKSPACE: target.workspace || undefined,
						TEDIX_ORGANIZATION: target.organization,
					},
					settings,
					{
						inspectStall:
							deps.confirmProviderStallSafe &&
							(async (input) =>
								(await deps.confirmProviderStallSafe!(input))
									? "clean"
									: "unknown"),
					},
				)
			: undefined;
	const nativeAgent = deps.nativeAgent?.agent ?? standaloneAgent?.agent;
	const nativeThread =
		standaloneAgent ??
		antigravityThread ??
		(traits.sandboxedWorkBridge && !deps.sessionKey
			? await devinThreadModule!.createDevinLaneThread(
					deps.cwd ?? process.cwd(),
					command[0] ?? acpRow?.command ?? executor,
					options.get("--model"),
				)
			: undefined);
	return { nativeAgent, nativeThread, standaloneAgent };
}

export function nativeLaneEnv({
	deps,
	traits,
	target,
	configured,
	executor,
	sessionKey,
	dir,
	sandboxTemp,
	laneAgent,
	otlpServer,
	label,
	stepLogPath,
	receipt,
	rateScope,
}: {
	deps: SessionRunDeps;
	traits: AgentTraits;
	target: LaneTarget;
	configured: boolean;
	executor: string;
	sessionKey: string;
	dir: string;
	sandboxTemp: string;
	laneAgent: LaneAgentCredential;
	otlpServer: LoopbackOtlpServer | undefined;
	label: string;
	stepLogPath: string | undefined;
	receipt: string;
	rateScope: LaneObservation["rateScope"];
}) {
	return {
		...(traits.gatewayChildEnv ? openCodeLaneEnv() : laneChildEnv()),
		...(otlpServer ? otlpServer.env : {}),
		...(deps.admitted && deps.agentIdentity && !traits.sandboxedWorkBridge
			? {
					TEDIX_AGENT_SESSION: deps.agentIdentity.session,
					TEDIX_EXTERNAL_AGENT: deps.agentIdentity.principal,
				}
			: {}),
		...(configured
			? { TEDIX_LANE_AGENT_STORE: deps.configured!.storeDir }
			: {}),
		...(traits.sandboxedWorkBridge
			? {
					TEDIX_DEVIN_LANE_ROOT: deps.cwd ?? process.cwd(),
					TEDIX_DEVIN_HEADLESS: "1",
					TMPDIR: sandboxTemp,
					TMP: sandboxTemp,
					TEMP: sandboxTemp,
					BUN_INSTALL_CACHE_DIR: join(sandboxTemp, "bun-cache"),
					XDG_CACHE_HOME: join(sandboxTemp, "cache"),
					XDG_CONFIG_HOME: dir,
					GIT_CONFIG_GLOBAL: join(dir, "gitconfig"),
					GIT_CONFIG_NOSYSTEM: "1",
					TEDIX_AGENT_SESSION: `${executor}:${sessionKey}`,
					// The store alone is not enough: auth only reads it in external-agent mode.
					...(laneAgent
						? {
								TEDIX_LANE_AGENT_STORE: laneAgent.storeDir,
								TEDIX_EXTERNAL_AGENT: "1",
							}
						: {}),
				}
			: {}),
		TEDIX_WORKSPACE: target.workspace || undefined,
		TEDIX_ORGANIZATION: target.organization,
		TEDIX_LANE_ID: sessionKey,
		TEDIX_LANE_LABEL: label,
		...(traits.gatewayChildEnv ? { OPENCODE_DISABLE_AUTOUPDATE: "true" } : {}),
		...(stepLogPath ? { TEDIX_LANE_STEP_LOG: stepLogPath } : {}),
		TEDIX_LANE_TELEMETRY_PATH: receipt,
		TEDIX_LANE_RATE_SCOPE: rateScope ?? "",
		...(deps.admitted ? deps.providerEnv : undefined),
	};
}

export function createNativeActivityObserver(deps: SessionRunDeps) {
	return (state: NativeProviderActivity["state"], tool?: string) => {
		const activity: NativeProviderActivity = {
			state,
			observedAt: new Date().toISOString(),
			...(tool ? { tool: tool.slice(0, 100) } : {}),
		};
		deps.onNativeActivity?.(activity);
	};
}

export function createLaneCredentialRenewer(
	deps: SessionRunDeps,
	laneAgent: LaneAgentCredential,
) {
	return async () => {
		try {
			if (deps.configured) await deps.configured.renewCredential();
			else if (laneAgent)
				await (
					deps.writeLaneAgentCredential ??
					(await import("./external-agent-credentials"))
						.writeLaneExternalAgentCredential
				)(laneAgent);
		} catch (error) {
			process.stderr.write(`Lane Tedix credential: ${String(error)}\n`);
		}
	};
}

export function createLaneTranscriptLocator(
	options: Map<string, string>,
	transcriptReader: ReturnType<typeof laneTranscriptReader>,
	env: NodeJS.ProcessEnv,
	cwd: string | undefined,
) {
	return (key?: string) =>
		options.get("--transcript") ??
		(key && transcriptReader?.locate(key, env, cwd));
}

export function createNativeStreamState() {
	return {
		nativeId: undefined as string | undefined,
		identityMismatch: false,
		buffer: "",
		claudeResultUsage: null as LaneObservation["usage"],
		codexStreamUsage: null as LaneObservation["usage"],
		codexStreamSamples: [] as NonNullable<LaneObservation["usageSamples"]>,
		streamError: false,
		streamFailureMessage: "",
		emittedAntigravitySteps: new Set<string>(),
		stepLogOffset: 0,
		stepLogRemainder: "",
		nativeToolActions: 0,
		openCodeHadApproval: false,
		nativeToolCalls: new Set<string>(),
	};
}

type NativeStreamState = ReturnType<typeof createNativeStreamState>;

export function receiveNativeStdout({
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
	stopChild,
}: {
	chunk: Buffer;
	stream: NativeStreamState;
	deps: SessionRunDeps;
	traits: AgentTraits;
	nativeName: NativeLaneName;
	env: NodeJS.ProcessEnv;
	configured: boolean;
	claudeJson: boolean;
	telemetry: LaneObservation;
	stdoutDecoder: StringDecoder;
	stall: AgentStallMonitor;
	stopChild: () => void;
}) {
	process.stdout.write(chunk);
	if (traits.plainTextStdout || configured) {
		stall.progress();
		deps.onAgentEvent?.(Date.now());
		telemetry.finalMessage = (
			telemetry.finalMessage + stdoutDecoder.write(chunk)
		).slice(-24000);
		return;
	}
	stream.buffer += chunk.toString();
	const lines = stream.buffer.split("\n");
	stream.buffer = lines.pop()!.slice(-65536);
	for (const line of lines) {
		try {
			const event = JSON.parse(line);
			if (claudeJson && event.type === "result" && event.usage) {
				const usage = event.usage;
				const parsed = LaneTelemetryInputSchema.shape.usage.safeParse({
					input:
						usage.input_tokens +
						(usage.cache_read_input_tokens ?? 0) +
						(usage.cache_creation_input_tokens ?? 0),
					output: usage.output_tokens,
					cached: usage.cache_read_input_tokens ?? 0,
					reasoning: 0,
				});
				if (parsed.success) stream.claudeResultUsage = parsed.data;
			}
			if (claudeJson && event?.rate_limit_info)
				recordExecutorUsageSignal(nativeName, event.rate_limit_info, env);
			if (claudeJson && typeof event?.type === "string") {
				stall.progress();
				deps.onAgentEvent?.(Date.now());
			}
			if (claudeJson && (event.type === "assistant" || event.type === "user")) {
				const content = event.message?.content;
				if (Array.isArray(content)) {
					for (const part of content) {
						if (part?.type === "tool_use" && typeof part.id === "string")
							stall.setOpen(`tool:${part.id}`, true);
						if (
							part?.type === "tool_result" &&
							typeof part.tool_use_id === "string"
						)
							stall.setOpen(`tool:${part.tool_use_id}`, false);
					}
				}
			}
			if (
				claudeJson &&
				event.type === "system" &&
				typeof event.task_id === "string"
			) {
				if (event.subtype === "task_started")
					stall.setOpen(`subagent:${event.task_id}`, true);
				if (event.subtype === "task_notification")
					stall.setOpen(`subagent:${event.task_id}`, false);
			}
			if (claudeJson && event.type === "result") stall.close();
			if (deps.onAgentStep && (claudeJson || traits.streamsStepJson))
				try {
					let emitStep = true;
					if (
						traits.streamsStepJson &&
						event?.event === "step" &&
						event.step?.step_type === "tool" &&
						event.step?.step_index !== undefined
					) {
						const stepKey = `agy:${String(event.step.step_index)}`;
						if (stream.emittedAntigravitySteps.has(stepKey)) emitStep = false;
						else stream.emittedAntigravitySteps.add(stepKey);
					}
					if (emitStep) {
						for (const step of laneAgentSteps(nativeName, event))
							deps.onAgentStep(step);
					}
				} catch {
					/* The run's log never affects the run. */
				}
			if (
				event.type === "error" ||
				(claudeJson && event.type === "result" && event.is_error)
			) {
				stream.streamError ||=
					claudeJson && event.type === "result" && event.is_error === true;
				stream.streamFailureMessage = JSON.stringify(
					event.error ?? event,
				).slice(-24000);
			}

			if (claudeJson && event.type === "system" && event.subtype === "init") {
				stream.nativeId = event.session_id;
				if (deps.sessionKey && stream.nativeId !== deps.sessionKey) {
					stream.identityMismatch = true;
					stopChild();
				}
			}
		} catch {}
	}
}

export function createStepLogReader(
	stepLogPath: string | undefined,
	deps: SessionRunDeps,
	traits: AgentTraits,
	nativeName: NativeLaneName,
	stream: NativeStreamState,
	stall: () => AgentStallMonitor,
) {
	let turnEmittedMessage = false;
	function drainStepLog() {
		if (!stepLogPath || !deps.onAgentStep || !existsSync(stepLogPath)) return;
		try {
			const size = statSync(stepLogPath).size;
			if (size <= stream.stepLogOffset) return;
			const fd = openSync(stepLogPath, "r");
			let chunk = "";
			try {
				const bytes = Buffer.alloc(size - stream.stepLogOffset);
				const read = readSync(fd, bytes, 0, bytes.length, stream.stepLogOffset);
				stream.stepLogOffset += read;
				chunk = bytes.subarray(0, read).toString("utf8");
			} finally {
				closeSync(fd);
			}
			stream.stepLogRemainder += chunk;
			const lines = stream.stepLogRemainder.split("\n");
			stream.stepLogRemainder = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				try {
					const parsed = JSON.parse(line);
					if (traits.stepLogAdvancesStall) stall().progress();
					deps.onAgentEvent?.(Date.now());
					for (const step of laneAgentSteps(nativeName, parsed)) {
						if (step.kind === "message") turnEmittedMessage = true;
						deps.onAgentStep(step);
					}
				} catch {
					/* The run's log never affects the run. */
				}
			}
		} catch {
			/* The run's log never affects the run. */
		}
	}
	return { drainStepLog, emittedMessage: () => turnEmittedMessage };
}

export function observeNativeNotification(
	method: string,
	params: Record<string, unknown>,
	deps: SessionRunDeps,
	env: NodeJS.ProcessEnv,
	nativeName: NativeLaneName,
	telemetry: LaneObservation,
	stream: NativeStreamState,
) {
	deps.onAgentEvent?.(Date.now());
	if (method === "account/rateLimits/updated")
		recordExecutorUsageSignal(nativeName, params, env);
	if (method === "thread/tokenUsage/updated") {
		const tokenUsage = params.tokenUsage as
			| {
					total?: Record<string, unknown>;
					last?: Record<string, unknown>;
			  }
			| undefined;
		const total = tokenUsage?.total;
		const usage = LaneTelemetryInputSchema.shape.usage.safeParse({
			input: total?.inputTokens,
			cached: total?.cachedInputTokens ?? 0,
			output: total?.outputTokens,
			reasoning: total?.reasoningOutputTokens ?? 0,
		});
		if (usage.success && usage.data) {
			const last = tokenUsage?.last;
			const current = usage.data;
			const sample = LaneTelemetryInputSchema.shape.usageSamples
				.unwrap()
				.element.safeParse({
					model: telemetry.model,
					input: last?.inputTokens,
					cached: last?.cachedInputTokens ?? 0,
					output: last?.outputTokens,
					reasoning: last?.reasoningOutputTokens ?? 0,
					cacheWrite: last?.cacheWriteInputTokens ?? 0,
				});
			if (
				sample.success &&
				(["input", "output", "cached", "reasoning"] as const).every(
					(key) =>
						current[key] - (stream.codexStreamUsage?.[key] ?? 0) ===
						sample.data[key],
				) &&
				(sample.data.input || sample.data.output)
			)
				stream.codexStreamSamples.push(sample.data);
			stream.codexStreamUsage = usage.data;
		}
	}
	for (const step of laneAgentSteps(nativeName, {
		...params,
		type: method,
	}))
		deps.onAgentStep?.(step);
}

export async function readNativeTurnTelemetry({
	telemetry,
	exitCode,
	deps,
	traits,
	nativeName,
	turnEmittedMessage,
	command,
	nativeId,
	sessionKey,
	useTranscript,
	findTranscript,
	claudeJson,
	transcriptReader,
	options,
	receipt,
}: {
	telemetry: LaneObservation;
	exitCode: number;
	deps: SessionRunDeps;
	traits: AgentTraits;
	nativeName: NativeLaneName;
	turnEmittedMessage: boolean;
	command: string[];
	nativeId: string | undefined;
	sessionKey: string;
	useTranscript: boolean;
	findTranscript: (key?: string) => string | undefined;
	claudeJson: boolean;
	transcriptReader: ReturnType<typeof laneTranscriptReader>;
	options: Map<string, string>;
	receipt: string;
}) {
	let turnChecksFailed = false;
	try {
		if (
			traits.emitFinalMessageStep &&
			deps.onAgentStep &&
			!turnEmittedMessage &&
			telemetry.finalMessage
		) {
			try {
				for (const step of laneAgentSteps(nativeName, {
					type: "message",
					text: telemetry.finalMessage,
				}))
					deps.onAgentStep(step);
			} catch {
				/* The run's log never affects the run. */
			}
		}
		if (traits.sandboxedWorkBridge) {
			const { devinSessionIds } = await import("./devin-lane-thread");
			if (
				!(
					await devinSessionIds(deps.cwd ?? process.cwd(), command[0]!)
				).includes(nativeId ?? sessionKey)
			)
				throw new Error("Devin resumed session was not found in this worktree");
		}
		const path = useTranscript ? findTranscript(nativeId) : undefined;
		if (deps.sessionKey && claudeJson && !path) {
			exitCode = 1;
			telemetry.finalMessage =
				"Native Claude transcript is unavailable; result needs reconciliation";
		}
		if (path && transcriptReader) {
			const { parseLaneTranscript } = await import("./lane-telemetry");
			const parsed = await parseLaneTranscript(
				path,
				transcriptReader.harness,
				deps.usageSince,
			);
			if (deps.sessionKey && parsed.sessionKey !== deps.sessionKey) {
				exitCode = 1;
				throw new Error(
					"Native transcript identity differs from the admitted session",
				);
			}
			telemetry = {
				...parsed.telemetry,
				finalMessage: parsed.telemetry.finalMessage || telemetry.finalMessage,
				brief: telemetry.brief,
				source: "wrapper",
				rateScope: telemetry.rateScope,
				workItems: [
					...new Set([...telemetry.workItems, ...parsed.telemetry.workItems]),
				],
			};
		} else if (options.has("--telemetry"))
			telemetry = LaneTelemetryInputSchema.parse(
				JSON.parse(readFileSync(options.get("--telemetry")!, "utf8")),
			);
		else {
			try {
				telemetry = LaneTelemetryInputSchema.parse(
					JSON.parse(readFileSync(receipt, "utf8")),
				);
			} catch {}
		}
	} catch (error) {
		if (deps.sessionKey || traits.sandboxedWorkBridge) {
			deps.onFailure?.(error, "result_validation");
			exitCode = 1;
			turnChecksFailed = true;
		}
		process.stderr.write(`Lane transcript: ${String(error)}\n`);
	}
	return { telemetry, exitCode, turnChecksFailed };
}

export function createAcpEventReceiver(
	deps: SessionRunDeps,
	stream: NativeStreamState,
	stepLogPath: string | undefined,
	getTelemetry: () => LaneObservation,
	observeNativeActivity: ReturnType<typeof createNativeActivityObserver>,
	accountUsage: (tokens: number) => void,
) {
	const emitStep = (kind: LaneStep["kind"], value: unknown) => {
		const text = stepText(value);
		if (stepLogPath || !text) return;
		try {
			deps.onAgentStep?.({ kind, text });
		} catch {
			/* Logging must not stop the turn. */
		}
	};
	/** Telemetry from an ACP agent's adapter events. */
	return (event: AgentEvent) => {
		deps.onAgentEvent?.(Date.now());
		const telemetry = getTelemetry();
		if (event.type === "message") {
			process.stdout.write(event.text);
			telemetry.finalMessage = (telemetry.finalMessage + event.text).slice(
				-24000,
			);
			observeNativeActivity("provider_progress");
			emitStep("message", event.text);
		}
		if (event.type === "request") {
			if (event.status === "pending") stream.openCodeHadApproval = true;
			observeNativeActivity(
				event.status === "pending" ? "approval_wait" : "provider_progress",
			);
		}
		if (event.type === "tool") {
			if (event.status === "open" && !stream.nativeToolCalls.has(event.id)) {
				stream.nativeToolCalls.add(event.id);
				stream.nativeToolActions++;
				const toolLabel = toolUsageLabel(event.name, event.kind);
				telemetry.tools[toolLabel] = (telemetry.tools[toolLabel] ?? 0) + 1;
				const command = event.input?.command ?? event.input?.CommandLine;
				const path =
					event.input?.filePath ?? event.input?.file_path ?? event.input?.path;
				if (event.kind === "execute" && typeof command === "string")
					emitStep("command", command);
				else if (event.kind === "edit" && typeof path === "string")
					emitStep("file_change", path);
				else emitStep("tool", event.name);
			}
			observeNativeActivity(
				event.status === "open" ? "tool_running" : "provider_progress",
				event.name,
			);
		}
		if (event.type === "usage") {
			const usage = {
				input: event.inputTokens,
				output: event.outputTokens,
				cached: event.cachedInputTokens ?? 0,
				reasoning: event.reasoningTokens ?? 0,
			};
			telemetry.usage = {
				input: (telemetry.usage?.input ?? 0) + usage.input,
				output: (telemetry.usage?.output ?? 0) + usage.output,
				cached: (telemetry.usage?.cached ?? 0) + usage.cached,
				reasoning: (telemetry.usage?.reasoning ?? 0) + usage.reasoning,
			};
			accountUsage(usage.input + usage.output);
			const model = event.model ?? telemetry.model;
			if (model)
				telemetry.usageSamples = [
					...(telemetry.usageSamples ?? []),
					{ model, ...usage, cacheWrite: event.cacheWriteTokens ?? 0 },
				];
		}
	};
}
