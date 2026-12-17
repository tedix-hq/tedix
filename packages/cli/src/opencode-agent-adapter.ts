import { isRecord } from "@tedix/api-contract/utils/is-record";
import { LaneTelemetryInputSchema } from "@tedix/api-contract/schemas/work-agent-sessions";
import type { AgentAdapter, AgentTurnTelemetry } from "./agent-adapter";
import { agentProcess } from "./agent-process";
import { acpLaneAdapter, type AcpLaneAdapterOptions } from "./acp-lane-adapter";
import { laneChildEnv } from "./lane-child-env";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { openCodeLaneEnv } from "./opencode-lane-env";

const MODEL = /^[^/\s]+\/[^\s]+$/;
const opencodeSessionId = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

export type OpenCodeStallState = "clean" | "settled" | "unknown";

/** Part types that never hold open work once their message is finished. */
const STEP_PARTS = new Set(["text", "reasoning", "step-start", "step-finish"]);

/**
 * OpenCode 1 marks a finished assistant message with `time.completed` and a
 * `finish` reason, and closes every `step-start` with a `step-finish`. A held
 * or interrupted model stream has neither. The newest message must also have
 * ended the turn: `tool-calls` means OpenCode was about to run another step.
 */
function openCode1MessageFinished(
	info: Record<string, unknown>,
	parts: unknown[],
	newest: boolean,
): boolean {
	if (
		!isRecord(info.time) ||
		typeof info.time.completed !== "number" ||
		typeof info.finish !== "string" ||
		info.error !== undefined ||
		(newest && info.finish === "tool-calls")
	)
		return false;
	let open = 0;
	for (const part of parts) {
		if (!isRecord(part)) return false;
		if (part.type === "step-start") open++;
		else if (part.type === "step-finish" && --open < 0) return false;
	}
	return open === 0;
}

/**
 * Reads an OpenCode session export to prove the turn that carries this marker
 * has no open work: "clean" used no tool, "settled" finished every tool. Any
 * other part, a tool that is not completed or errored, or an OpenCode 1
 * assistant message that has not finished leaves it "unknown".
 * OpenCode 1 exports `{ info: { role }, parts }`; OpenCode 2 `{ type, content }`.
 */
export function openCodeExportStallState(
	value: unknown,
	sessionKey: string,
	marker: string,
): OpenCodeStallState {
	if (
		!isRecord(value) ||
		!isRecord(value.info) ||
		value.info.id !== sessionKey ||
		!Array.isArray(value.messages)
	)
		return "unknown";
	const tag = `<!-- tedix-turn:${Buffer.from(marker).toString("base64url")} -->`;
	let usedTool = false;
	let answered = false;
	for (let index = value.messages.length - 1; index >= 0; index--) {
		const message = value.messages[index];
		if (!isRecord(message)) return "unknown";
		const role = isRecord(message.info) ? message.info.role : message.type;
		const parts = message.parts ?? message.content;
		if (!Array.isArray(parts)) return "unknown";
		if (role === "user")
			return answered &&
				parts.some(
					(part) =>
						isRecord(part) &&
						part.type === "text" &&
						typeof part.text === "string" &&
						part.text.includes(tag),
				)
				? usedTool
					? "settled"
					: "clean"
				: "unknown";
		if (role !== "assistant") return "unknown";
		if (
			isRecord(message.info) &&
			!openCode1MessageFinished(message.info, parts, !answered)
		)
			return "unknown";
		answered = true;
		for (const part of parts) {
			if (!isRecord(part)) return "unknown";
			if (STEP_PARTS.has(String(part.type))) continue;
			if (
				part.type !== "tool" ||
				!isRecord(part.state) ||
				!["completed", "error"].includes(String(part.state.status))
			)
				return "unknown";
			usedTool = true;
		}
	}
	return "unknown";
}

// OpenCode 2 has `session export`; OpenCode 1 has only the top-level `export`.
// The background service reads the shared database, so a session kept in a
// run's own database is exported by a private server.
const exportCommands = (sessionId: string, database: string | undefined) => [
	...(database ? [["session", "export", sessionId, "--standalone"]] : []),
	["session", "export", sessionId],
	["export", sessionId, "--pure"],
];

async function exportSession(
	executable: string,
	turn: { sessionId: string; cwd: string },
	database: string | undefined,
): Promise<unknown> {
	for (const args of exportCommands(turn.sessionId, database)) {
		const result = await agentProcess(executable, args, {
			env: {
				...laneChildEnv(),
				...(database && { OPENCODE_DB: database }),
				OPENCODE_DISABLE_AUTOUPDATE: "true",
			},
			cwd: turn.cwd,
			timeoutMs: 10_000,
			maxOutputBytes: 16 * 1024 * 1024,
		});
		if (result.error || result.status !== 0) continue;
		try {
			return JSON.parse(result.stdout);
		} catch {
			continue;
		}
	}
}

export async function readRetainedOpenCodeUsage(
	cwd: string,
	sessionId: string,
	markers: readonly string[],
) {
	if (!opencodeSessionId.test(sessionId)) return;
	const path = join(dirname(cwd), "opencode", "opencode.db");
	const value = await exportSession(
		"opencode",
		{ cwd, sessionId },
		existsSync(path) ? path : undefined,
	);
	return openCodeRetainedUsage(value, sessionId, markers);
}

export function openCodeRetainedUsage(
	value: unknown,
	sessionId: string,
	markers: readonly string[],
) {
	if (!isRecord(value) || !Array.isArray(value.messages)) return;
	// Each explicit prompt ends its predecessor. Skip parts from unrelated turns.
	const messages = value.messages;
	const samples: NonNullable<AgentTurnTelemetry["usageSamples"]> = [];
	const remaining = new Set(markers);
	for (let end = messages.length, i = end - 1; i >= 0; i--) {
		const message = messages[i];
		if (!isRecord(message)) continue;
		const role = isRecord(message.info) ? message.info.role : message.type;
		if (role !== "user") continue;
		const window = { ...value, messages: messages.slice(i, end) };
		end = i;
		for (const marker of remaining) {
			const usage = openCodeExportUsage(window, sessionId, marker);
			if (!usage?.length) continue;
			samples.push(...usage);
			remaining.delete(marker);
			break;
		}
	}
	return samples;
}

export function openCodeExportUsage(
	value: unknown,
	sessionId: string,
	marker: string,
): AgentTurnTelemetry["usageSamples"] {
	if (
		!isRecord(value) ||
		!isRecord(value.info) ||
		value.info.id !== sessionId ||
		!Array.isArray(value.messages)
	)
		return;
	const tag = `<!-- tedix-turn:${Buffer.from(marker).toString("base64url")} -->`;
	const samples: NonNullable<AgentTurnTelemetry["usageSamples"]> = [];
	for (const message of [...value.messages].reverse()) {
		if (!isRecord(message)) return;
		const legacy = isRecord(message.info) ? message.info : undefined;
		const parts = legacy ? (message.parts ?? message.content) : [];
		if (!Array.isArray(parts)) return;
		const role = legacy ? legacy.role : message.type;
		if (role === "user")
			return (
				legacy
					? parts.some(
							(part) =>
								isRecord(part) &&
								part.type === "text" &&
								typeof part.text === "string" &&
								part.text.includes(tag),
						)
					: typeof message.text === "string" && message.text.includes(tag)
			)
				? samples.length
					? samples.reverse()
					: undefined
				: undefined;
		// OpenCode 2 interleaves synthetic, system and idle entries with the
		// turn's assistant messages; only the user prompt ends the turn.
		if (!legacy && role !== "assistant") continue;
		if (role !== "assistant") return;
		// OpenCode 1 stores usage on step-finish parts. OpenCode 2 stores it
		// on each assistant message, including messages that only call tools.
		const steps = legacy
			? parts
					.filter(isRecord)
					.filter((part) => part.type === "step-finish")
					.reverse()
			: [message];
		const model = legacy
			? legacy.modelID
			: isRecord(message.model)
				? message.model.id
				: undefined;
		for (const step of steps) {
			const tokens = step.tokens;
			if (
				!isRecord(tokens) ||
				typeof tokens.input !== "number" ||
				typeof tokens.output !== "number"
			)
				continue;
			const cache = isRecord(tokens.cache) ? tokens.cache : {};
			const cached = typeof cache.read === "number" ? cache.read : 0;
			const cacheWrite = typeof cache.write === "number" ? cache.write : 0;
			const reasoning =
				typeof tokens.reasoning === "number" ? tokens.reasoning : 0;
			const sample = LaneTelemetryInputSchema.shape.usageSamples
				.unwrap()
				.element.safeParse({
					model,
					input: tokens.input + cached + cacheWrite,
					output: tokens.output + reasoning,
					cached,
					cacheWrite,
					reasoning,
				});
			if (!sample.success) continue;
			samples.push(sample.data);
			if (samples.length === 10_000) return samples.reverse();
		}
	}
}

export interface OpenCodeAdapterOptions extends Omit<
	AcpLaneAdapterOptions,
	"stallProof"
> {
	executable?: string;
	/** The persisted-session proof behind a stall stop, for the caller's recovery choice. */
	onStallCheck?: (state: OpenCodeStallState) => void;
	inspectStall?: (input: {
		executable: string;
		sessionKey: string;
		marker: string;
	}) => Promise<OpenCodeStallState>;
}

/** OpenCode runs `opencode acp` behind the shared ACP lane adapter. */
export function openCodeAdapter(
	options: OpenCodeAdapterOptions = {},
): AgentAdapter & { shutdown(): Promise<void> } {
	const executable = options.executable ?? "opencode";
	// The runner's per-run database; every process of the lane must use it.
	const database = options.env?.OPENCODE_DB;
	const withDatabase = (env: NodeJS.ProcessEnv | undefined) =>
		database ? { ...env, OPENCODE_DB: database } : env;
	return acpLaneAdapter(
		{
			label: "OpenCode",
			row: {
				command: executable,
				args: ["acp"],
				env: { OPENCODE_DISABLE_AUTOUPDATE: "true" },
				signIn: "Run `opencode auth login` to connect a provider",
				permissionModes: { auto: { approve: true }, reject: {} },
				model: { fallbackMethod: "session/set_model" },
				cancelGraceMs: 5000,
				childLiveness: true,
			},
			env: () => withDatabase(openCodeLaneEnv())!,
			// The variant in the provider/model route sets OpenCode's effort.
			settings: (settings) => ({
				permissionMode:
					typeof settings.mode === "string" ? settings.mode : "auto",
			}),
			validate(open) {
				if (!open.model || !MODEL.test(open.model) || open.model.includes("#"))
					throw new Error(
						"OpenCode requires an explicit provider/model from the runner routing configuration",
					);
				if (open.resume && !opencodeSessionId.test(open.resume.sessionId))
					throw new Error("Invalid OpenCode native session");
			},
			describe(model) {
				const slash = model!.indexOf("/");
				return {
					model: model!.slice(slash + 1),
					modelProvider: model!.slice(0, slash),
				};
			},
		},
		{
			...options,
			turnEnv: () => withDatabase(options.turnEnv?.()),
			async readUsage(turn) {
				return openCodeExportUsage(
					await exportSession(executable, turn, database),
					turn.sessionId,
					turn.marker,
				);
			},
			async stallProof(turn) {
				const proof = options.inspectStall
					? await options.inspectStall({
							executable,
							sessionKey: turn.sessionId,
							marker: turn.marker,
						})
					: openCodeExportStallState(
							await exportSession(executable, turn, database),
							turn.sessionId,
							turn.marker,
						);
				options.onStallCheck?.(proof);
				return proof !== "unknown";
			},
		},
	);
}
