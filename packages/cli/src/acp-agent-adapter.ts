import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type {
	AgentAdapter,
	AgentOpenSession,
	AgentSession,
	AgentSessionSnapshot,
	AgentTurnTelemetry,
} from "./agent-adapter";
import { AgentEvents } from "./agent-runtime";
import { agentFailure } from "./agent-failure";
import { AgentUnavailable } from "./agent-unavailable";
import { laneChildEnv } from "./lane-child-env";
import { acpProcess, type AcpConnection } from "./acp-process";
import { kernelProcessTable } from "./process-facts";
import {
	readAcpModelState,
	mergeAcpModelState,
	findMatchingFamilyOption,
} from "./acp-model";

export interface AcpAgentRow {
	command: string;
	args: string[];
	env?: Record<string, string | undefined>;
	signIn: string;
	/** Advertised auth method ids that reuse the CLI's own sign-in; the first offered is sent. */
	authMethods?: string[];
	/**
	 * A mode id, or extra launch args and whether permission requests are
	 * answered with the agent's allow-once option. Without a mode id the
	 * session keeps the agent's default mode.
	 */
	permissionModes: Record<
		string,
		string | { modeId?: string; args?: string[]; approve?: boolean }
	>;
	model: { fallbackMethod: "session/set_model" };
	cancelGraceMs: number;
	/** Only the agent's child processes count as turn activity, not the agent's own CPU. */
	childLiveness?: boolean;
}

/** True only when the provider's own record proves the active turn has no open work. */
type AcpTurn = {
	sessionId: string;
	cwd: string;
	marker: string;
};

export type AcpStallProof = (turn: AcpTurn) => Promise<boolean>;
export type AcpReadUsage = (
	turn: AcpTurn,
) => Promise<AgentTurnTelemetry["usageSamples"]>;

interface Opened {
	connection: AcpConnection;
	snapshot: AgentSessionSnapshot;
	events: AgentEvents;
	active: boolean;
	finishing?: boolean;
	interrupted: boolean;
	seen: Set<string>;
	/** Markers whose turn this process ran. */
	reported: Set<string>;
	approve: boolean;
	tools: Map<
		string,
		{
			name: string;
			status: "open" | "closed";
			kind?: string;
			input?: Record<string, unknown>;
		}
	>;
	info: Record<string, unknown>;
	capabilities?: Record<string, unknown>;
	metadata: Record<string, unknown>;
	cancelTimer?: ReturnType<typeof setTimeout>;
	onTerminal?: () => void;
	/** The agent runs under a shell that keeps the session id in the group leader's argv. */
	wrapped: boolean;
	agentPid?: number;
}

/** When each setup step of one process started and ended, for timeout reports. */
interface SetupClock {
	started: number;
	steps: { name: string; ms: number }[];
	current?: { name: string; at: number };
	connection?: AcpConnection;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

function setupClock(): SetupClock {
	return { started: Date.now(), steps: [] };
}

async function step<T>(clock: SetupClock, name: string, run: Promise<T>) {
	clock.current = { name, at: Date.now() };
	const value = await run;
	clock.steps.push({ name, ms: Date.now() - clock.current.at });
	clock.current = undefined;
	return value;
}

/** For example "after 120.0 s: start and initialize 41.2 s, session/resume 78.8 s with no reply". */
function setupTimeline(clock: SetupClock) {
	const now = Date.now();
	const steps = clock.steps.map(({ name, ms }) => `${name} ${seconds(ms)}`);
	if (clock.current)
		steps.push(
			`${clock.current.name} ${seconds(now - clock.current.at)} with no reply`,
		);
	return `after ${seconds(now - clock.started)}: ${steps.join(", ") || "process start"}`;
}

function record(value: unknown): Record<string, unknown> {
	return isRecord(value) ? value : {};
}

class AcpSetupTimeout extends AgentUnavailable {}

function initialize(connection: AcpConnection) {
	return connection.call("initialize", {
		protocolVersion: 1,
		clientCapabilities: {},
		clientInfo: { name: "tedix", version: "1" },
	});
}

export class AcpAgentAdapter implements AgentAdapter {
	private opening = new Map<string, Promise<Opened>>();
	private clocks = new Map<string, SetupClock>();
	private sessions = new Set<Opened>();
	private stopping?: Promise<void>;
	constructor(
		readonly row: AcpAgentRow,
		private config: {
			env?: NodeJS.ProcessEnv;
			setupTimeoutMs?: number;
			connect?: (cwd: string, env: NodeJS.ProcessEnv) => AcpConnection;
			stallProof?: AcpStallProof;
			readUsage?: AcpReadUsage;
		} = {},
	) {}

	capabilities() {
		return {
			resume: "reload" as const,
			interrupt: true,
			steering: false,
			longLivedProcess: true,
			pushesStatus: true,
			terminalStatusQuality: "strong" as const,
			approvals: true,
		};
	}
	async probe() {
		const cwd = process.cwd();
		const connection = this.connect(cwd, this.row.args);
		try {
			await this.deadline(initialize(connection), () => "ACP probe timed out");
			return { installed: true, signedIn: null, models: null, quota: null };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT")
				return { installed: false, signedIn: null, models: null, quota: null };
			throw error;
		} finally {
			await connection.stop();
		}
	}

	private deadline<T>(
		promise: Promise<T>,
		message: () => string = () =>
			"ACP setup timed out; allocation remains unconfirmed and is not repeated",
	) {
		let timer: ReturnType<typeof setTimeout>;
		return Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new AcpSetupTimeout(message())),
					this.config.setupTimeoutMs ?? 30_000,
				);
			}),
		]).finally(() => clearTimeout(timer));
	}

	private clock(key: string) {
		const clock = setupClock();
		this.clocks.set(key, clock);
		return clock;
	}

	/** How far the latest setup got, for a caller that keeps its own deadline. */
	setupTimeline() {
		const clock = [...this.clocks.values()].at(-1);
		return clock && setupTimeline(clock);
	}

	async openSession(input: AgentOpenSession): Promise<AgentSession> {
		if (this.stopping) throw new Error("ACP adapter is closed");
		const key = input.resume?.sessionId ?? input.setupId ?? randomUUID();
		let opening = this.opening.get(key);
		if (!opening) {
			opening = input.resume
				? this.reopen(key, input)
				: this.open(input, this.clock(key));
			this.opening.set(key, opening);
		}
		// A reopen keeps its own deadlines. A new session's timeout leaves the
		// same allocation in flight. Never repeat session/new.
		const opened = await (input.resume
			? opening
			: this.deadline(
					opening,
					() =>
						`ACP setup timed out ${setupTimeline(this.clocks.get(key)!)}; allocation remains unconfirmed and is not repeated`,
				));
		if (
			opened.snapshot.cwd !== input.cwd ||
			!isDeepStrictEqual(opened.snapshot.settings, input.settings) ||
			(input.model !== undefined && opened.snapshot.model !== input.model)
		)
			throw new Error(
				"ACP setup identity cannot change workspace, model or settings",
			);
		this.opening.set(opened.snapshot.sessionId, opening);
		return this.observe(opened);
	}

	/**
	 * Reopening an existing session allocates nothing, so a process that is
	 * still starting when the budget ends is stopped and replaced once.
	 */
	private async reopen(key: string, input: AgentOpenSession): Promise<Opened> {
		const timelines: string[] = [];
		for (;;) {
			const clock = this.clock(key);
			const opening = this.open(input, clock);
			try {
				return await this.deadline(opening);
			} catch (error) {
				if (!(error instanceof AcpSetupTimeout)) throw error;
				timelines.push(setupTimeline(clock));
				void opening.then(
					(opened) => {
						this.sessions.delete(opened);
						return opened.connection.stop();
					},
					() => {},
				);
				await clock.connection?.stop();
				if (timelines.length > 1)
					throw new AgentUnavailable(
						`ACP session reopen timed out twice, first ${timelines[0]}; then ${timelines[1]}`,
					);
			}
		}
	}

	private connect(cwd: string, args: string[], sessionId?: string) {
		const env = { ...(this.config.env ?? laneChildEnv()), ...this.row.env };
		for (const key of Object.keys(env))
			if (env[key] === undefined) delete env[key];
		return (
			this.config.connect?.(cwd, env) ??
			acpProcess(
				this.row.command,
				args,
				cwd,
				env,
				this.row.cancelGraceMs,
				sessionId,
			)
		);
	}

	private async open(
		input: AgentOpenSession,
		clock: SetupClock,
	): Promise<Opened> {
		const permission = input.settings.permissionMode;
		const mapping =
			typeof permission === "string"
				? this.row.permissionModes[permission]
				: undefined;
		const args = [
			...this.row.args,
			...(typeof mapping === "object" ? (mapping.args ?? []) : []),
		];
		const connection = this.connect(input.cwd, args, input.resume?.sessionId);
		clock.connection = connection;
		const opened: Opened = {
			connection,
			snapshot: {
				version: 1,
				sessionId: input.resume?.sessionId ?? "",
				cwd: input.cwd,
				model: input.model,
				settings: { ...input.settings },
				...(input.resume?.pending
					? { pending: { ...input.resume.pending } }
					: {}),
			},
			events: new AgentEvents(),
			active: false,
			interrupted: false,
			seen: new Set(),
			reported: new Set(),
			approve: typeof mapping === "object" && mapping.approve === true,
			wrapped: !this.config.connect && !!input.resume,
			tools: new Map(),
			info: {},
			metadata: {},
		};
		this.sessions.add(opened);
		connection.onNotification = (method, params) => {
			if (method !== "session/update") return;
			if (
				opened.snapshot.sessionId &&
				params.sessionId !== opened.snapshot.sessionId
			) {
				if (opened.active)
					void this.finish(
						opened,
						undefined,
						new Error("ACP update belongs to a different native session"),
					);
				return;
			}
			this.update(opened, record(params.update));
		};
		connection.onRequest = async (method, params) => {
			const id = randomUUID();
			const turnId = opened.snapshot.pending?.turnId ?? "setup";
			opened.events.push({ type: "request", turnId, id, status: "pending" });
			try {
				if (method === "session/request_permission") {
					const allow =
						opened.approve && Array.isArray(params.options)
							? params.options.find(
									(option) => isRecord(option) && option.kind === "allow_once",
								)
							: undefined;
					return isRecord(allow) && typeof allow.optionId === "string"
						? { outcome: { outcome: "selected", optionId: allow.optionId } }
						: { outcome: { outcome: "cancelled" } };
				}
				throw new Error(`Unsupported ACP client method: ${method}`);
			} finally {
				opened.events.push({ type: "request", turnId, id, status: "resolved" });
			}
		};
		connection.onExit = (error) => {
			void this.finish(opened, undefined, error);
		};
		try {
			const initialized = await step(
				clock,
				"start and initialize",
				initialize(connection),
			);
			opened.info = record(initialized.agentInfo);
			const capabilities = record(initialized.agentCapabilities);
			opened.capabilities = capabilities;
			const offered = Array.isArray(initialized.authMethods)
				? initialized.authMethods
						.map((method) => record(method).id)
						.filter((id): id is string => typeof id === "string")
				: [];
			const authMethod = this.row.authMethods?.find((id) =>
				offered.includes(id),
			);
			if (authMethod)
				await step(
					clock,
					"authenticate",
					connection.call("authenticate", { methodId: authMethod }),
				);
			const sessionCapabilities = record(capabilities.sessionCapabilities);
			let method = "session/new";
			if (input.resume) {
				// Only a load replays the prompt that proves a pending turn was delivered.
				if (input.resume.pending && capabilities.loadSession === true)
					method = "session/load";
				else if (sessionCapabilities.resume) method = "session/resume";
				else if (capabilities.loadSession === true) method = "session/load";
				else if (input.resume.pending)
					throw new Error(
						"ACP cannot recover the pending session; brief was not sent again",
					);
			}
			const persisted =
				record(capabilities._meta)["cognition.ai/persistOnCreate"] === true;
			const metadata = await step(
				clock,
				method,
				connection.call(method, {
					cwd: input.cwd,
					mcpServers: [],
					...(method !== "session/new"
						? { sessionId: input.resume!.sessionId }
						: {}),
					...(persisted
						? { _meta: { "cognition.ai/persistOnCreate": true } }
						: {}),
				}),
			);
			const id =
				metadata.sessionId ??
				(method !== "session/new" ? input.resume!.sessionId : undefined);
			if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id))
				throw new Error("ACP did not return a valid session id");
			if (method !== "session/new" && id !== input.resume!.sessionId)
				throw new Error("ACP resumed a different session");
			opened.snapshot.sessionId = id;
			opened.metadata = { ...metadata, ...opened.metadata };
			let model = readAcpModelState(opened.metadata);
			if (input.model && model.resolved !== input.model) {
				const target = findMatchingFamilyOption(input.model, model.available);
				const select = async (configId: string, value: string) => {
					const result = await step(
						clock,
						`set ${configId}`,
						connection
							.call("session/set_config_option", {
								sessionId: id,
								configId,
								value,
							})
							.catch((error) => {
								throw new Error(
									`ACP refused requested model ${input.model}; observed ${model.resolved ?? "none"}; available: ${model.available.join(", ")}; ${String(error)}`,
								);
							}),
					);
					model = mergeAcpModelState(model, readAcpModelState(result));
					opened.metadata = { ...opened.metadata, ...result };
				};
				if (model.configId) {
					const value = target?.modelOption ?? input.model;
					if (model.current !== value) await select(model.configId, value);
					if (
						target?.thoughtLevel &&
						model.thoughtLevelConfigId &&
						model.thoughtLevel !== target.thoughtLevel
					)
						await select(model.thoughtLevelConfigId, target.thoughtLevel);
					if (
						target?.speed &&
						model.speedConfigId &&
						model.speed !== target.speed
					)
						await select(model.speedConfigId, target.speed);
					if (model.resolved !== input.model)
						throw new Error(
							`ACP refused requested model ${input.model}; observed ${model.resolved ?? "none"}`,
						);
				} else {
					await step(
						clock,
						this.row.model.fallbackMethod,
						connection.call(this.row.model.fallbackMethod, {
							sessionId: id,
							modelId: input.model,
						}),
					);
				}
			}
			opened.snapshot.model = input.model ?? model.resolved;
			const effort = input.settings.effort;
			if (typeof effort === "string" && effort !== "model-default") {
				const entries = opened.metadata.configOptions;
				const option = Array.isArray(entries)
					? entries.find(
							(entry) => isRecord(entry) && entry.category === "thought_level",
						)
					: undefined;
				if (!isRecord(option) || typeof option.id !== "string")
					throw new Error(
						"ACP agent does not offer a thinking-level config option",
					);
				if (option.currentValue !== effort)
					await step(
						clock,
						`set ${option.id}`,
						connection.call("session/set_config_option", {
							sessionId: id,
							configId: option.id,
							value: effort,
						}),
					);
			}
			if (typeof permission === "string") {
				if (!mapping)
					throw new Error(`Unsupported ACP permission mode: ${permission}`);
				const modeId = typeof mapping === "object" ? mapping.modeId : mapping;
				if (modeId) {
					const modes = record(opened.metadata.modes).availableModes;
					if (
						Array.isArray(modes) &&
						!modes.some((mode) => isRecord(mode) && mode.id === modeId)
					)
						throw new Error(
							`ACP agent does not offer permission mode ${modeId}`,
						);
					await step(
						clock,
						"session/set_mode",
						connection.call("session/set_mode", { sessionId: id, modeId }),
					);
				}
			}
			opened.events.push({ type: "session_status", status: "ready" });
			return opened;
		} catch (error) {
			await connection.stop();
			this.sessions.delete(opened);
			if (agentFailure(error, "setup").kind === "auth")
				throw new Error(
					`${agentFailure(error, "setup").message}. ${this.row.signIn}`,
				);
			throw error;
		}
	}

	private update(opened: Opened, update: Record<string, unknown>) {
		const content = record(update.content);
		const type = update.sessionUpdate;
		if (type === "config_option_update" && Array.isArray(update.configOptions))
			opened.metadata.configOptions = update.configOptions;
		if (
			type === "user_message_chunk" &&
			content.type === "text" &&
			typeof content.text === "string"
		) {
			for (const match of content.text.matchAll(
				/<!-- tedix-turn:([a-zA-Z0-9_-]+) -->/g,
			))
				opened.seen.add(Buffer.from(match[1]!, "base64url").toString("utf8"));
		}
		// Loaded history may contain partial answers and tool calls from earlier turns.
		const turnId = opened.snapshot.pending?.turnId;
		if (!opened.active || !turnId) return;
		if (
			type === "agent_message_chunk" &&
			content.type === "text" &&
			typeof content.text === "string"
		) {
			opened.events.push({
				type: "message",
				turnId,
				role: "assistant",
				text: content.text,
			});
			return;
		}
		if (type === "tool_call" || type === "tool_call_update") {
			if (typeof update.toolCallId !== "string") return;
			const previous = opened.tools.get(update.toolCallId);
			const tool = {
				kind: typeof update.kind === "string" ? update.kind : previous?.kind,
				input: isRecord(update.rawInput) ? update.rawInput : previous?.input,
				name:
					typeof update.title === "string"
						? update.title
						: (previous?.name ?? "tool"),
				status:
					update.status === undefined
						? (previous?.status ?? "open")
						: update.status === "completed" || update.status === "failed"
							? "closed"
							: "open",
			} as const;
			opened.tools.set(update.toolCallId, tool);
			opened.events.push({
				type: "tool",
				turnId,
				id: update.toolCallId,
				...tool,
			});
			return;
		}
		if (
			opened.active &&
			type === "agent_thought_chunk" &&
			typeof content.text === "string"
		)
			opened.events.push({ type: "activity", turnId });
	}

	private async finish(
		opened: Opened,
		result?: Record<string, unknown>,
		error?: unknown,
	) {
		if (!opened.active || opened.finishing) return;
		opened.finishing = true;
		clearTimeout(opened.cancelTimer);
		opened.cancelTimer = undefined;
		const { marker } = opened.snapshot.pending!;
		const turnId = opened.snapshot.pending!.turnId!;
		// A failed prompt can still have completed billable steps in its native
		// session. Read the marked turn before publishing any terminal event.
		const samples = await this.config
			.readUsage?.({
				sessionId: opened.snapshot.sessionId,
				cwd: opened.snapshot.cwd,
				marker,
			})
			.catch(() => undefined);
		opened.active = false;
		opened.finishing = false;
		if (result) opened.seen.add(marker);
		opened.reported.add(marker);
		const usage = record(result?.usage);
		for (const sample of samples ?? [])
			opened.events.push({
				type: "usage",
				turnId,
				inputTokens: sample.input,
				outputTokens: sample.output,
				cachedInputTokens: sample.cached,
				reasoningTokens: sample.reasoning,
				cacheWriteTokens: sample.cacheWrite,
				model: sample.model,
			});
		if (
			!samples?.length &&
			typeof usage.inputTokens === "number" &&
			typeof usage.outputTokens === "number"
		)
			opened.events.push({
				type: "usage",
				turnId,
				inputTokens: usage.inputTokens,
				outputTokens: usage.outputTokens,
				...(typeof usage.cachedInputTokens === "number"
					? { cachedInputTokens: usage.cachedInputTokens }
					: {}),
			});
		if (error && !opened.interrupted)
			opened.events.push({
				type: "turn_terminal",
				turnId,
				status: "failed",
				failure: agentFailure(error, "turn"),
			});
		else if (result?.stopReason === "cancelled" || opened.interrupted)
			opened.events.push({
				type: "turn_terminal",
				turnId,
				status: "interrupted",
			});
		else if (result?.stopReason === "end_turn")
			opened.events.push({
				type: "turn_terminal",
				turnId,
				status: "completed",
			});
		else
			opened.events.push({
				type: "turn_terminal",
				turnId,
				status: "failed",
				failure: agentFailure(
					new Error(
						`ACP stopped: ${result?.stopReason ?? "missing stop reason"}`,
					),
					"turn",
				),
			});
		opened.events.push({ type: "session_status", status: "ready" });
		opened.onTerminal?.();
		opened.onTerminal = undefined;
	}

	private cancel(opened: Opened) {
		if (!opened.active || opened.interrupted) return;
		opened.interrupted = true;
		opened.connection.notify("session/cancel", {
			sessionId: opened.snapshot.sessionId,
		});
		opened.cancelTimer = setTimeout(() => {
			void opened.connection
				.stop()
				.then(() =>
					this.finish(
						opened,
						undefined,
						new Error("ACP cancellation grace expired"),
					),
				);
		}, this.row.cancelGraceMs);
	}

	private observe(opened: Opened): AgentSession {
		return {
			events: opened.events,
			...(opened.connection.child && {
				turnProcessId: () => this.turnProcessId(opened),
			}),
			startTurn: async (turn) => {
				if (opened.active)
					throw new Error("ACP does not support steering an active turn");
				const turnId = randomUUID();
				opened.snapshot.pending = {
					marker: turn.marker,
					turnId,
					...(turn.replayed && { replayed: true }),
				};
				opened.active = true;
				opened.interrupted = false;
				opened.tools.clear();
				opened.events.push({
					type: "turn_started",
					marker: turn.marker,
					turnId,
				});
				opened.events.push({ type: "session_status", status: "running" });
				void opened.connection
					.call("session/prompt", {
						sessionId: opened.snapshot.sessionId,
						prompt: [
							{
								type: "text",
								text: `${turn.text}\n<!-- tedix-turn:${Buffer.from(turn.marker).toString("base64url")} -->`,
							},
						],
					})
					.then(
						(result) => {
							if (opened.snapshot.pending?.turnId === turnId)
								return this.finish(opened, result);
						},
						(error) => {
							if (opened.snapshot.pending?.turnId === turnId)
								return this.finish(opened, undefined, error);
						},
					);
			},
			interrupt: async () => {
				this.cancel(opened);
			},
			...(this.config.stallProof && {
				confirmStallSafe: async () =>
					opened.active &&
					(await this.config.stallProof!({
						sessionId: opened.snapshot.sessionId,
						cwd: opened.snapshot.cwd,
						marker: opened.snapshot.pending!.marker,
					})),
			}),
			recover: async (marker, _turnId, replayed) => {
				const pending = opened.snapshot.pending;
				if (pending?.marker !== marker) return "unknown";
				if (opened.active) return "delivered";
				if (!opened.seen.has(marker)) return "unknown";
				if (opened.reported.has(marker)) return "delivered";
				// Loading history confirms delivery, but ACP does not replay the prompt response.
				return pending.replayed || replayed ? "unknown" : "resend";
			},
			snapshot: () => structuredClone(opened.snapshot),
			close: async () => {
				opened.events.end();
				opened.events = new AgentEvents();
			},
		};
	}

	private turnProcessId(opened: Opened) {
		const pid = opened.connection.child?.pid;
		if (!pid || !this.row.childLiveness || !opened.wrapped) return pid;
		// Activity is measured below this pid, so name the agent rather than its shell.
		return (opened.agentPid ??= kernelProcessTable()?.find(
			(row) => row.ppid === pid,
		)?.pid);
	}

	metadata(session: AgentSession) {
		const opened = [...this.sessions].find(
			(opened) => opened.snapshot.sessionId === session.snapshot().sessionId,
		);
		if (!opened) throw new Error("ACP session is unavailable");
		return {
			info: opened.info,
			capabilities: opened.capabilities,
			session: opened.metadata,
			child: opened.connection.child,
		};
	}
	shutdown() {
		return (this.stopping ??= Promise.all(
			[...this.sessions].map(async (opened) => {
				if (opened.active)
					await new Promise<void>((resolve) => {
						opened.onTerminal = resolve;
						this.cancel(opened);
					});
				await opened.connection.stop();
				opened.events.end();
			}),
		).then(() => {
			this.sessions.clear();
			this.opening.clear();
			this.clocks.clear();
		}));
	}
}
