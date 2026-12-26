import { tediSlugSchema } from "@tedix/api-contract/schemas/runner-routing";
import type { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import { MAX_TEDI_TURN_MINUTES } from "@tedix/api-contract/schemas/tedi-turn-time-limit";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { z } from "zod";
import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import { appendAttemptStepLog, setAttemptStepLog } from "./attempt-checkout";
import { resolveStoredLoginAuth } from "./auth-resolve";
import { resolveCodeResult } from "./code-result";
import { fileDiscoveryCache } from "./discovery-cache";
import { TedixHomeClient } from "./home-client";
import { boundLaneResultMessage } from "./lane-result-parse";
import type { LaneObservation } from "./lane-telemetry";
import { machineWriteUnavailable } from "./machine-tools-identity";
import { machineWorkspaceFolder } from "./lane-machine-workspace-lifecycle";
import { parseOptions } from "./options";
import {
	cliTargetError,
	resolveCliSelectors,
	resolveCliTarget,
} from "./organization-target";
import { createTediAgentAdapter } from "./tedi-agent-adapter";
import { AgentRuntime } from "./agent-runtime";
import { AgentUnavailable } from "./agent-unavailable";

const TURN_DEADLINE_MS = MAX_TEDI_TURN_MINUTES * 60_000;
const RUNTIME_EVENTS_INTERVAL_MS = 3_000;
const RUNTIME_EVENTS_CALLABLE =
	/^[A-Za-z_$][\w$]*\.list_cognitive_runtime_events$/;

/** Read the terminal boundary and its answer without loading the lane brief or tool history. */
export function tediTurnObservationCode(
	callable: string,
	conversationId: string,
	runId: string,
) {
	if (!RUNTIME_EVENTS_CALLABLE.test(callable))
		throw new Error("Invalid runtime events callable");
	const scope = {
		conversationId,
		runId,
		tediId: runId.split(":")[0],
		limit: 1,
	};
	return `async () => {
		const scope = ${codeModeLiteral(scope)};
		const read = async (kind, fields) => {
			const r = await ${callable}({ ...scope, kind, _fields: ["events.kind", "events.runId", "events.conversationId", ...fields] });
			if (!Array.isArray(r?.events)) throw new Error("Invalid Tedi event response for " + kind);
			const e = r.events[0];
			if (e && (e.kind !== kind || e.runId !== scope.runId || e.conversationId !== scope.conversationId)) throw new Error("Mismatched Tedi event");
			return e;
		};
		const [completed, failed, canceled] = await Promise.all([
			read("run.completed", ["events.usage"]), read("run.failed", ["events.payload.error"]), read("run.canceled", [])
		]);
		if (failed) return { runId: scope.runId, status: "failed", error: failed.payload?.error };
		if (canceled) return { runId: scope.runId, status: "canceled" };
		if (!completed) return null;
		const reply = await read("message.completed", ["events.payload.role", "events.payload.content", "events.payload.text"]);
		const text = reply?.payload?.content ?? reply?.payload?.text;
		if (reply?.payload?.role !== "assistant" || typeof text !== "string") throw new Error("Completed Tedi run has no assistant answer");
		return { runId: scope.runId, status: "completed", text, model: completed.usage?.model, provider: completed.usage?.provider, usage: completed.usage };
	}`;
}

/** A tedi run reports one total; a missing input or output stays unknown. */
function tediTurnUsage(value: unknown, model: string | null) {
	if (!isRecord(value)) return;
	const count = (key: string) => {
		const tokens = value[key];
		return typeof tokens === "number" &&
			Number.isSafeInteger(tokens) &&
			tokens >= 0
			? tokens
			: undefined;
	};
	const input = count("inputTokens");
	const output = count("outputTokens");
	if (input === undefined || output === undefined) return;
	const usage = {
		input,
		cached: Math.min(input, count("cacheReadTokens") ?? 0),
		output,
		reasoning: Math.min(output, count("reasoningTokens") ?? 0),
	};
	if (!model) return { usage };
	return {
		usage,
		usageSamples: [
			{
				model,
				granularity: "aggregate" as const,
				...usage,
				cacheWrite: Math.min(
					input - usage.cached,
					count("cacheWriteTokens") ?? 0,
				),
			},
		],
	};
}

/** Each tedi turn reports only itself, so a follow-up adds to the run so far. */
export function addTediTurnUsage<
	T extends Pick<LaneObservation, "executor" | "usage" | "usageSamples">,
>(earlier: T | undefined, latest: T | undefined): T | undefined {
	if (
		latest?.executor !== "tedi" ||
		!earlier ||
		earlier === latest ||
		!earlier.usage
	)
		return latest;
	const { usage } = latest;
	return {
		...latest,
		usage: usage
			? {
					input: earlier.usage.input + usage.input,
					cached: earlier.usage.cached + usage.cached,
					output: earlier.usage.output + usage.output,
					reasoning: earlier.usage.reasoning + usage.reasoning,
				}
			: earlier.usage,
		usageSamples: [
			...(earlier.usageSamples ?? []),
			...(latest.usageSamples ?? []),
		],
	};
}

/**
 * The lane receipt naming the model that served the turn, so the Attempt
 * records it instead of the tedi's name, and the tokens the turn used. Tedix
 * meters hosted tedi calls itself, so the server never prices these counts.
 */
export function tediTurnTelemetry(
	observed: unknown,
	turn: { startedAt: string; finishedAt: string; finalMessage: string },
): z.input<typeof LaneTelemetryInputSchema> | undefined {
	if (!isRecord(observed)) return;
	// A turn that several models served names none of them, but has a total.
	const model = typeof observed.model === "string" ? observed.model : null;
	const rateScope = process.env.TEDIX_LANE_RATE_SCOPE;
	const counted = tediTurnUsage(observed.usage, model);
	if (!model && !counted) return;
	return {
		...turn,
		executor: "tedi",
		model,
		provider: typeof observed.provider === "string" ? observed.provider : null,
		reasoningEffort: null,
		brief: "",
		heartbeatAt: turn.finishedAt,
		outcome: "succeeded",
		tools: {},
		usage: null,
		...counted,
		shas: [],
		workItems: [],
		corrections: [],
		source: "runtime",
		...(rateScope ? { rateScope } : {}),
	};
}

/**
 * Project one tedi cognitive runtime event to a compact, masked step record.
 * Never includes tool output or file contents.
 */
export function tediRuntimeEventToStepRecord(
	event: unknown,
): Record<string, unknown> | null {
	if (!isRecord(event) || typeof event.kind !== "string") return null;
	if (event.kind === "tool.started" && typeof event.name === "string") {
		return {
			type: "tool.started",
			name: event.name,
			...(typeof event.command === "string" ? { command: event.command } : {}),
			...(typeof event.path === "string" ? { path: event.path } : {}),
		};
	}
	if (
		event.kind === "workstation.exec.completed" ||
		event.kind === "workstation.exec.failed"
	) {
		return {
			type: event.kind,
			...(typeof event.command === "string" ? { command: event.command } : {}),
			...(typeof event.exitCode === "number"
				? { exitCode: event.exitCode }
				: {}),
			...(typeof event.error === "string" ? { error: event.error } : {}),
		};
	}
	if (event.kind === "tool.failed") {
		return {
			type: "tool.failed",
			...(typeof event.name === "string" ? { name: event.name } : {}),
			...(typeof event.error === "string" ? { error: event.error } : {}),
		};
	}
	if (
		event.kind === "message.completed" &&
		event.role !== "user" &&
		typeof event.text === "string" &&
		event.text.trim()
	) {
		return {
			type: "message.completed",
			text: event.text,
		};
	}
	if (event.kind === "run.failed") {
		return {
			type: "run.failed",
			...(typeof event.error === "string" ? { error: event.error } : {}),
		};
	}
	return null;
}

export function createRuntimeStepPoller(
	readPage: (
		before: string | undefined,
		signal: AbortSignal,
	) => Promise<unknown>,
	writeStep: (record: Record<string, unknown>) => void | Promise<void>,
	now = () => performance.now(),
) {
	const seenEventIds = new Set<string>();
	let nextPollAt = 0;
	return async (terminal: boolean) => {
		const startedAt = now();
		if (!terminal && startedAt < nextPollAt) return;
		nextPollAt = startedAt + RUNTIME_EVENTS_INTERVAL_MS;
		let before: string | undefined;
		const signal = AbortSignal.timeout(3_000);
		try {
			do {
				signal.throwIfAborted();
				const page = await readPage(before, signal);
				if (!isRecord(page) || !Array.isArray(page.events)) return;
				const ordered = page.events.filter(isRecord).sort((a, b) => {
					const seqA = typeof a.sequence === "number" ? a.sequence : 0;
					const seqB = typeof b.sequence === "number" ? b.sequence : 0;
					if (seqA !== seqB) return seqA - seqB;
					const timeA = typeof a.createdAt === "string" ? a.createdAt : "";
					const timeB = typeof b.createdAt === "string" ? b.createdAt : "";
					return timeA.localeCompare(timeB);
				});
				for (const item of ordered) {
					if (typeof item.id !== "string" || seenEventIds.has(item.id))
						continue;
					const record = tediRuntimeEventToStepRecord(item);
					if (record) await writeStep(record);
					seenEventIds.add(item.id);
				}
				const nextBefore = page.nextBefore;
				if (typeof nextBefore !== "string" || nextBefore === before) return;
				before = nextBefore;
				// Only the terminal flush walks older pages to fill gaps between polls.
			} while (terminal);
		} catch {
			/* Step polling is best-effort. */
		}
	};
}

export async function runTediLaneTurn(scope: string[], args: string[]) {
	const fields = ["--tedi", "--session", "--workspace", "--machine"];
	const optional = ["--request-id"];
	const values = new Map<string, string>();
	for (let i = 0; i < args.length; i += 2) {
		const field = args[i]!;
		const value = args[i + 1];
		if (
			(!fields.includes(field) && !optional.includes(field)) ||
			!value?.trim() ||
			values.has(field)
		)
			throw new Error(`Invalid tedi-turn option ${field}`);
		values.set(field, value);
	}
	if (fields.some((field) => !values.has(field)))
		throw new Error(
			"tedi-turn needs --tedi, --session, --workspace and --machine",
		);
	const slug = tediSlugSchema.parse(values.get("--tedi"));
	const sessionKey = values.get("--session")!;
	const brief = readFileSync(0, "utf8");
	const marker =
		values.get("--request-id") ??
		createHash("sha256")
			.update(JSON.stringify([sessionKey, brief]))
			.digest("hex");
	const text = [
		`Use only machine workspace ${JSON.stringify(values.get("--workspace"))} on machine ${JSON.stringify(values.get("--machine"))} for local work.`,
		"Use your own machine tools and pass the workspace ID on every file or command call. Do not open or close workspaces or use Code Mode for machine calls. Commit as the brief says.",
		"Keep the prose in your final reply under 1,500 characters and end it with the complete result line the brief asks for.",
		"",
		brief,
	].join("\n");
	const { options } = parseOptions([...scope, "code"]);
	const { workspace, organization } = resolveCliSelectors(options, {
		fallbackWorkspace: "",
	});
	if (!workspace || !organization)
		throw cliTargetError(
			"tedi-turn needs a workspace and an explicit organization.",
		);
	// A turn is not sent until the workspace it names answers: the machine
	// tools must be serving and the adopted checkout must still resolve.
	const configDir = process.env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
	const unserved = machineWriteUnavailable(process.env, {
		workspace,
		organization,
	});
	if (unserved)
		throw new Error(`The machine workspace is not serving: ${unserved}`);
	await machineWorkspaceFolder(configDir, values.get("--workspace")!);
	// Commands that need no approval run only while this log records them.
	if (process.env.TEDIX_LANE_STEP_LOG)
		await setAttemptStepLog(
			configDir,
			values.get("--workspace")!,
			process.env.TEDIX_LANE_STEP_LOG,
		);
	const { auth, loginError } = await resolveStoredLoginAuth(workspace, {
		consentPrompt: false,
	});
	if (!auth)
		throw new Error(loginError ?? "tedi-turn needs a stored workspace login");
	const url = options.urlExplicit ? options.url : (auth.mcpUrl ?? options.url);
	const target = resolveCliTarget({
		url,
		command: "code",
		workspace,
		organization,
	});
	const client = new TedixHomeClient({
		url,
		headers: { ...auth.headers, ...target.headers },
		oauthProvider: auth.oauthProvider,
		discoveryCache: fileDiscoveryCache(),
		timeoutMs: 30_000,
	});
	const signal = AbortSignal.timeout(TURN_DEADLINE_MS);
	const namespace = slug.replaceAll("-", "_");
	const run = async (method: string, source: string, callSignal = signal) => {
		const code = (source: string) =>
			client.callTool("code", { code: source }, { signal: callSignal });
		try {
			const result = await resolveCodeResult(code, await code(source));
			if (result.failures?.length) throw new Error(result.failures[0]!.error);
			if (result.truncated)
				throw new AgentUnavailable("Incomplete gateway response");
			return result.value;
		} catch (cause) {
			if (cause instanceof AgentUnavailable) throw cause;
			throw new Error(
				`${slug}.${method} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
				{ cause },
			);
		}
	};
	let session: Awaited<ReturnType<AgentRuntime["openSession"]>> | undefined;
	let runId: string | undefined;
	let observed: unknown;
	const startedAt = new Date().toISOString();
	try {
		const eventsCallable = await run(
			"discover_runtime_events",
			`async () => { const r = await discover.search({ query: "list_cognitive_runtime_events", limit: 3 }); return r.results.find(item => item.callable.endsWith(".list_cognitive_runtime_events") && item.authorized !== false)?.callable; }`,
		);
		if (
			typeof eventsCallable !== "string" ||
			!RUNTIME_EVENTS_CALLABLE.test(eventsCallable)
		)
			throw new Error(
				"Cannot observe tedi turns: list_cognitive_runtime_events is required",
			);
		const conversationId = buildTediConversationId({
			tediRef: slug,
			sessionKey,
		});
		const adapter = createTediAgentAdapter({
			sessionKey,
			deadline: signal,
			wait: (ms, signal) => sleep(ms, undefined, { signal }),
			readTurn: async (turnId, signal) =>
				(observed = await run(
					"read_turn",
					tediTurnObservationCode(eventsCallable, conversationId, turnId),
					signal,
				)),
			call: (method, input, callSignal) =>
				run(
					method,
					method === "messages_read"
						? `async () => { const r = await ${namespace}.read_messages(${codeModeLiteral(input)}); if (!r || r.__tedix_truncated || !Array.isArray(r.messages)) throw new Error("Tedi messages unavailable"); return { messages: r.messages.map(m => ({ role: m.role, runId: m.runId, status: m.status, error: m.error, text: m.role === "assistant" ? m.text : undefined })) }; }`
						: `async () => await ${namespace}.run_tedi_turn(${codeModeLiteral(input)})`,
					callSignal,
				),
		});
		const runtime = new AgentRuntime(adapter);
		session = await runtime.openSession({
			cwd: process.cwd(),
			model: slug,
			settings: {},
		});
		runtime.watchSession(session, {
			onWarning: () =>
				process.stderr.write(
					"The tedi turn has reported no progress for 15 minutes.\n",
				),
		});
		await runtime.startTurn(session, { text, marker }, async () => {});
		runId = session.snapshot().pending!.turnId!;
		const stepLogPath = process.env.TEDIX_LANE_STEP_LOG;
		const tediId = runId.includes(":") ? runId.split(":")[0] : undefined;
		const pollRuntimeSteps =
			stepLogPath && tediId
				? createRuntimeStepPoller(
						(before, stepSignal) =>
							run(
								"list_cognitive_runtime_events",
								`async () => {
									const r = await ${eventsCallable}(${codeModeLiteral({ tediId, runId, limit: 100, before })});
									const items = (r && (r.events || r.items)) || (Array.isArray(r) ? r : []);
									const events = items.map((e) => {
										if (!e || typeof e !== "object") return null;
										const p = e.payload && typeof e.payload === "object" ? e.payload : {};
										const a = p.arguments && typeof p.arguments === "object" ? p.arguments : {};
										return {
											id: e.id, kind: e.kind, sequence: e.sequence, createdAt: e.createdAt, name: p.name,
											command: typeof a.command === "string" ? a.command.slice(0, 600) : typeof p.command === "string" ? p.command.slice(0, 600) : undefined,
											path: typeof a.path === "string" ? a.path.slice(0, 500) : typeof a.file_path === "string" ? a.file_path.slice(0, 500) : typeof a.filePath === "string" ? a.filePath.slice(0, 500) : undefined,
											exitCode: typeof p.exitCode === "number" ? p.exitCode : undefined,
											error: typeof p.error === "string" ? p.error.slice(0, 500) : undefined,
											role: p.role,
											text: e.kind === "message.completed" && typeof (p.text ?? p.content) === "string" ? String(p.text ?? p.content).slice(0, 800) : undefined,
										};
									}).filter(Boolean);
									return { events, nextBefore: r?.nextBefore };
								}`,
								AbortSignal.any([signal, stepSignal]),
							),
						(record) =>
							appendAttemptStepLog(stepLogPath, JSON.stringify(record) + "\n"),
					)
				: undefined;
		let answer = "";
		for await (const event of session.events) {
			await pollRuntimeSteps?.(event.type === "turn_terminal");
			if (event.type === "message" && event.role === "assistant")
				answer = event.text;
			if (event.type === "turn_terminal") {
				if (event.status === "failed") throw new Error(event.failure.message);
				if (event.status !== "completed")
					throw new Error(`Tedi turn ${runId} was interrupted`);
				const finalMessage = boundLaneResultMessage(answer);
				const telemetry = tediTurnTelemetry(observed, {
					startedAt,
					finishedAt: new Date().toISOString(),
					finalMessage,
				});
				if (telemetry && process.env.TEDIX_LANE_TELEMETRY_PATH)
					writeFileSync(
						process.env.TEDIX_LANE_TELEMETRY_PATH,
						JSON.stringify(telemetry),
						{ mode: 0o600 },
					);
				process.stdout.write(finalMessage);
				return 0;
			}
		}
		throw new Error(`Tedi turn ${runId} ended without a terminal receipt`);
	} catch (error) {
		if (signal.aborted)
			throw new Error(
				`Timed out waiting for tedi ${slug}${runId ? ` turn ${runId}` : ""}`,
			);
		throw error;
	} finally {
		await session?.close();
		await client.close().catch(() => {});
	}
}
