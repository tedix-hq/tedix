import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AgentAdapter } from "./agent-adapter";
import { agentProcess } from "./agent-process";
import { acpLaneAdapter, type AcpLaneAdapterOptions } from "./acp-lane-adapter";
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
const exportCommands = (sessionId: string) => [
	["session", "export", sessionId],
	["export", sessionId, "--pure"],
];

async function exportStallState(
	executable: string,
	turn: { sessionId: string; cwd: string; marker: string },
): Promise<OpenCodeStallState> {
	for (const args of exportCommands(turn.sessionId)) {
		const result = await agentProcess(executable, args, {
			env: { ...openCodeLaneEnv(), OPENCODE_DISABLE_AUTOUPDATE: "true" },
			cwd: turn.cwd,
			timeoutMs: 10_000,
			maxOutputBytes: 16 * 1024 * 1024,
		});
		if (result.error || result.status !== 0) continue;
		try {
			return openCodeExportStallState(
				JSON.parse(result.stdout),
				turn.sessionId,
				turn.marker,
			);
		} catch {
			return "unknown";
		}
	}
	return "unknown";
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
			env: openCodeLaneEnv,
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
			async stallProof(turn) {
				const proof = options.inspectStall
					? await options.inspectStall({
							executable,
							sessionKey: turn.sessionId,
							marker: turn.marker,
						})
					: await exportStallState(executable, turn);
				options.onStallCheck?.(proof);
				return proof !== "unknown";
			},
		},
	);
}
