import type { WorkAttemptStepKind } from "@tedix/api-contract/schemas/work-attempt-steps";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { scrubText } from "@tedix/context-core/trace-safety";

/** One line of a run's log, as people watching the task see it. */
export interface LaneStep {
	kind: WorkAttemptStepKind;
	text: string;
	/** Only on a question: the short answers the agent offers. */
	choices?: string[];
}

/** What someone sent to a run in progress. */
export interface RunMessage {
	id: string;
	kind: "follow_up" | "stop";
	body: string;
	senderType: string;
	senderId: string;
	/** Send now may interrupt the active turn if it cannot be steered. */
	interrupt?: boolean;
	createdAt?: string;
}

export const STEP_TEXT_LIMIT = 500;
const COMMAND_LIMIT = 300;
const STEP_BATCH = 50;
const STEP_BUFFER = 500;
/** How often the runner calls `tick`, and a run with new steps sends them. */
export const RUN_STEP_FLUSH_MS = 5_000;
/**
 * How often a run with nothing to send asks for messages and repository
 * inspection claims. A viewer waits on that claim, so an idle agent must
 * still pick it up well inside the viewer's 30 s budget.
 */
export const RUN_STEP_POLL_MS = 15_000;
/**
 * The server allows one caller 30 step calls a minute across all its runs, so
 * the runs of one runner share 24: each sends at most once per this many
 * milliseconds times the number of runs.
 */
const RUN_STEP_SHARE_MS = 2_500;
const RUN_STEP_BACKOFF_MAX_MS = 60_000;
const RATE_LIMITED = /rate limit exceeded|too many requests|\b429\b/i;

/** Step text is masked for secret shapes and bounded; it is never reviewed. */
export function stepText(value: unknown, limit = STEP_TEXT_LIMIT): string {
	return typeof value === "string"
		? scrubText(value).trim().slice(0, limit)
		: "";
}

export type StepExecutor =
	| "codex"
	| "claude-code"
	| "opencode"
	| "devin"
	| "tedi"
	| "antigravity"
	| "cursor";

function errorMessageText(value: unknown): string {
	if (typeof value === "string") return stepText(value, COMMAND_LIMIT);
	if (!isRecord(value)) return "";
	if (typeof value.message === "string")
		return stepText(value.message, COMMAND_LIMIT);
	if (isRecord(value.data) && typeof value.data.message === "string")
		return stepText(value.data.message, COMMAND_LIMIT);
	if (typeof value.name === "string")
		return stepText(value.name, COMMAND_LIMIT);
	return "";
}

function fileTargetPath(input: Record<string, unknown> | undefined): string {
	if (!input) return "";
	return stepText(input.filePath ?? input.file_path ?? input.path);
}

/**
 * The steps one agent event stands for. Only what the agent said and which
 * command, tool or file it touched: never tool output or file contents.
 * Shapes this runner does not know produce no step.
 */
export function laneAgentSteps(
	executor: StepExecutor,
	event: unknown,
): LaneStep[] {
	if (!isRecord(event)) return [];
	const steps: LaneStep[] = [];
	const add = (kind: LaneStep["kind"], text: string) => {
		if (text) steps.push({ kind, text: text.slice(0, STEP_TEXT_LIMIT) });
	};
	if (executor === "codex") {
		if (event.type === "error") add("error", stepText(event.message));
		if (event.type === "turn.failed" && isRecord(event.error))
			add("error", stepText(event.error.message));
		if (
			event.type === "turn/completed" &&
			isRecord(event.turn) &&
			isRecord(event.turn.error)
		)
			add("error", stepText(event.turn.error.message));
		const item =
			event.type === "item.completed" || event.type === "item/completed"
				? event.item
				: undefined;
		if (!isRecord(item)) return steps;
		if (item.type === "agent_message" || item.type === "agentMessage")
			add("message", stepText(item.text));
		if (item.type === "command_execution" || item.type === "commandExecution") {
			const command = stepText(item.command, COMMAND_LIMIT);
			const exitCode = item.exit_code ?? item.exitCode;
			if (command)
				add(
					"command",
					typeof exitCode === "number"
						? `${command} (exit ${exitCode})`
						: command,
				);
		}
		if (
			(item.type === "file_change" || item.type === "fileChange") &&
			Array.isArray(item.changes)
		)
			add(
				"file_change",
				stepText(
					item.changes
						.flatMap((change) =>
							isRecord(change) && typeof change.path === "string"
								? [change.path]
								: [],
						)
						.join(", "),
				),
			);
		if (
			(item.type === "mcp_tool_call" || item.type === "mcpToolCall") &&
			typeof item.server === "string" &&
			typeof item.tool === "string"
		)
			add("tool", stepText(`${item.server}.${item.tool}`));
		if (item.type === "error") add("error", stepText(item.message));
		return steps;
	}
	if (executor === "claude-code") {
		if (
			event.type === "assistant" &&
			isRecord(event.message) &&
			Array.isArray(event.message.content)
		)
			for (const block of event.message.content) {
				if (!isRecord(block)) continue;
				if (block.type === "text") add("message", stepText(block.text));
				if (block.type === "tool_use" && typeof block.name === "string") {
					const command =
						block.name === "Bash" && isRecord(block.input)
							? stepText(block.input.command, COMMAND_LIMIT)
							: "";
					add("tool", stepText(command ? `Bash: ${command}` : block.name));
				}
			}
		if (event.type === "result" && event.is_error === true)
			add(
				"error",
				stepText(event.result, COMMAND_LIMIT) ||
					"The agent ended with an error",
			);
		return steps;
	}
	if (executor === "opencode") {
		if (event.type === "error")
			add(
				"error",
				errorMessageText(event.error ?? event.message) ||
					"The agent ended with an error",
			);
		const part = isRecord(event.part) ? event.part : undefined;
		if (event.type === "text" && part) add("message", stepText(part.text));
		if (event.type === "tool_use" && part && typeof part.tool === "string") {
			const tool = part.tool;
			const state = isRecord(part.state) ? part.state : undefined;
			const input = isRecord(state?.input) ? state.input : undefined;
			if (tool === "bash" || tool === "shell") {
				const command = stepText(input?.command, COMMAND_LIMIT);
				const exitCode =
					isRecord(state?.metadata) && typeof state.metadata.exit === "number"
						? state.metadata.exit
						: typeof state?.exitCode === "number"
							? state.exitCode
							: undefined;
				if (command)
					add(
						"command",
						typeof exitCode === "number"
							? `${command} (exit ${exitCode})`
							: command,
					);
				else add("tool", stepText(tool));
			} else if (
				tool === "edit" ||
				tool === "write" ||
				tool === "apply_patch" ||
				tool === "patch"
			) {
				const path = fileTargetPath(input);
				add(path ? "file_change" : "tool", path || stepText(tool));
			} else {
				const path =
					tool === "read" || tool === "glob" || tool === "grep"
						? fileTargetPath(input)
						: "";
				add("tool", stepText(path ? `${tool}: ${path}` : tool));
			}
			if (state?.status === "error" && typeof state.error === "string")
				add("error", stepText(state.error, COMMAND_LIMIT));
		}
		return steps;
	}
	if (executor === "devin") {
		const addDevinTool = (
			toolName: string,
			input: Record<string, unknown> | undefined,
		) => {
			if (toolName === "exec") {
				const command = stepText(input?.command, COMMAND_LIMIT);
				add(command ? "command" : "tool", command || "exec");
			} else if (toolName === "write" || toolName === "edit") {
				const path = fileTargetPath(input);
				add(path ? "file_change" : "tool", path || toolName);
			} else if (toolName === "read") {
				const path = fileTargetPath(input);
				add("tool", stepText(path ? `read: ${path}` : "read"));
			} else {
				add("tool", stepText(toolName));
			}
		};
		if (event.type === "tool_use" && typeof event.tool_name === "string") {
			addDevinTool(
				event.tool_name,
				isRecord(event.tool_input) ? event.tool_input : undefined,
			);
			if (typeof event.blocked === "string" && event.blocked.trim())
				add(
					"error",
					stepText(
						`Blocked ${event.tool_name}: ${event.blocked}`,
						COMMAND_LIMIT,
					),
				);
			return steps;
		}
		if (event.type === "message" || event.type === "assistant_message") {
			add("message", stepText(event.text));
			return steps;
		}
		if (event.type === "error") {
			add("error", errorMessageText(event.error ?? event.message));
			return steps;
		}
		if (event.source === "agent") {
			if (typeof event.message === "string")
				add("message", stepText(event.message));
			if (Array.isArray(event.tool_calls)) {
				for (const call of event.tool_calls) {
					if (!isRecord(call) || typeof call.function_name !== "string")
						continue;
					addDevinTool(
						call.function_name,
						isRecord(call.arguments) ? call.arguments : undefined,
					);
				}
			}
		}
		return steps;
	}
	if (executor === "tedi") {
		if (event.type === "tool.started" && typeof event.name === "string") {
			const name = event.name;
			const command = stepText(event.command, COMMAND_LIMIT);
			const path = stepText(event.path);
			if (
				(name === "exec" ||
					name === "machine_exec" ||
					name === "shell" ||
					name === "bash") &&
				command
			)
				add("command", command);
			else if (
				(name === "write_file" ||
					name === "edit_file" ||
					name === "write" ||
					name === "edit" ||
					name === "machine_write_file" ||
					name === "machine_edit_file") &&
				path
			)
				add("file_change", path);
			else add("tool", stepText(path ? `${name}: ${path}` : name));
			return steps;
		}
		if (
			event.type === "workstation.exec.completed" ||
			event.type === "workstation.exec.failed"
		) {
			const command = stepText(event.command, COMMAND_LIMIT);
			if (command)
				add(
					"command",
					typeof event.exitCode === "number"
						? `${command} (exit ${event.exitCode})`
						: command,
				);
			if (event.type === "workstation.exec.failed") {
				const err = errorMessageText(event.error);
				if (err) add("error", err);
			}
			return steps;
		}
		if (event.type === "tool.failed") {
			const name =
				typeof event.name === "string" && event.name.trim()
					? `${event.name.trim()}: `
					: "";
			const err =
				errorMessageText(event.error ?? event.message) || "Tool failed";
			add("error", stepText(`${name}${err}`, COMMAND_LIMIT));
			return steps;
		}
		if (event.type === "message.completed" || event.type === "message") {
			add("message", stepText(event.text));
			return steps;
		}
		if (event.type === "run.failed" || event.type === "error") {
			add(
				"error",
				errorMessageText(event.error ?? event.message) ||
					"The agent ended with an error",
			);
			return steps;
		}
	}
	if (executor === "antigravity") {
		if (event.event === "step" && isRecord(event.step)) {
			const body = event.step;
			if (body.step_type === "tool") {
				const info = isRecord(body.tool_info) ? body.tool_info : undefined;
				const toolName =
					typeof body.tool_name === "string"
						? body.tool_name
						: typeof info?.name === "string"
							? info.name
							: "";
				if (
					toolName === "run_command" ||
					toolName === "bash" ||
					toolName === "exec"
				) {
					const command = stepText(
						info?.command ?? info?.CommandLine,
						COMMAND_LIMIT,
					);
					add(command ? "command" : "tool", command || toolName);
				} else if (
					toolName === "write_file" ||
					toolName === "edit_file" ||
					toolName === "write" ||
					toolName === "edit"
				) {
					const path = fileTargetPath(info) || stepText(info?.Path);
					add(path ? "file_change" : "tool", path || toolName);
				} else if (toolName) {
					const path =
						toolName === "read_file" || toolName === "read"
							? fileTargetPath(info) || stepText(info?.Path)
							: "";
					add("tool", stepText(path ? `${toolName}: ${path}` : toolName));
				}
			}
			return steps;
		}
		if (event.event === "result" && isRecord(event.result)) {
			const body = event.result;
			if (body.status && body.status !== "SUCCESS") {
				add(
					"error",
					stepText(body.error, COMMAND_LIMIT) ||
						"The agent ended with an error",
				);
			} else if (typeof body.response === "string") {
				add("message", stepText(body.response));
			}
			return steps;
		}
		return steps;
	}
	if (executor === "cursor") {
		const addCursorTool = (
			toolName: string,
			input: Record<string, unknown> | undefined,
		) => {
			if (
				toolName === "bash" ||
				toolName === "shell" ||
				toolName === "run_terminal_cmd" ||
				toolName === "exec"
			) {
				const command = stepText(input?.command, COMMAND_LIMIT);
				add(command ? "command" : "tool", command || toolName);
			} else if (
				toolName === "edit" ||
				toolName === "write" ||
				toolName === "edit_file" ||
				toolName === "write_file"
			) {
				const path = fileTargetPath(input);
				add(path ? "file_change" : "tool", path || toolName);
			} else {
				const path =
					toolName === "read" || toolName === "read_file"
						? fileTargetPath(input)
						: "";
				add("tool", stepText(path ? `${toolName}: ${path}` : toolName));
			}
		};
		if (event.type === "assistant" || event.type === "message") {
			if (isRecord(event.message) && Array.isArray(event.message.content)) {
				for (const block of event.message.content) {
					if (!isRecord(block)) continue;
					if (block.type === "text") add("message", stepText(block.text));
					if (block.type === "tool_use" && typeof block.name === "string")
						addCursorTool(
							block.name,
							isRecord(block.input) ? block.input : undefined,
						);
				}
			} else if (typeof event.text === "string") {
				add("message", stepText(event.text));
			}
			return steps;
		}
		if (event.type === "tool_call" || event.type === "tool_use") {
			const part = isRecord(event.part) ? event.part : undefined;
			const tool =
				typeof event.name === "string"
					? event.name
					: typeof event.tool === "string"
						? event.tool
						: typeof event.tool_name === "string"
							? event.tool_name
							: typeof part?.tool === "string"
								? part.tool
								: "";
			const input = isRecord(event.input)
				? event.input
				: isRecord(event.arguments)
					? event.arguments
					: undefined;
			if (tool) addCursorTool(tool, input);
			return steps;
		}
		if (
			event.type === "error" ||
			(event.type === "result" && event.is_error === true)
		) {
			add(
				"error",
				errorMessageText(event.error ?? event.result ?? event.message) ||
					"The agent ended with an error",
			);
		}
		return steps;
	}
	return steps;
}

/** The server this runner talks to has no step tool; the run goes on without it. */
export class RunStepsUnavailableError extends Error {}

/** Turn-end follow-up reads failed after retrying; the caller must not treat unread messages as empty. */
export class TurnEndFollowUpReadError extends Error {
	readonly lastError?: string;
	constructor(lastError?: string) {
		super(
			lastError
				? `Could not read follow-ups at turn end after three tries: ${lastError}`
				: "Could not read follow-ups at turn end after three tries",
		);
		this.name = "TurnEndFollowUpReadError";
		this.lastError = lastError;
	}
}

export type SendRunSteps = (
	steps: Array<LaneStep & { seq: number; at: number }>,
	appliedMessageIds: string[],
) => Promise<unknown>;

/**
 * Buffers one run's steps and sends them in order. Each send also returns the
 * messages people sent to the run. The server returns a message again until
 * this run reports it applied, so each one is passed on once, by id. A failed
 * send keeps its steps and applied ids for retry. Timed sends never throw;
 * endTurn refuses to finish when it cannot check for follow-ups after retrying.
 */
export function createRunStepLog(options: {
	seq?: number;
	send: SendRunSteps;
	onSeq?: (seq: number) => void;
	onMessage: (message: RunMessage) => void;
	log: (event: string, detail: string) => void;
	/** How many runs this runner has under way; they share one call budget. */
	runs?: () => number;
	now?: () => number;
}) {
	const now = options.now ?? Date.now;
	let seq = options.seq ?? 0;
	let buffer: Array<LaneStep & { seq: number; at: number }> = [];
	let applied: string[] = [];
	let unavailable = false;
	let failing = false;
	let lastError: string | undefined;
	let sentAt = Number.NEGATIVE_INFINITY;
	// After a rate-limit refusal: the wait before the next timed send, and
	// the time before which a send that is refused again is not logged.
	let backoffMs = 0;
	let quietUntil = Number.NEGATIVE_INFINITY;
	let inFlight: Promise<boolean> | undefined;
	const seen = new Set<string>();
	const sendOnce = async (): Promise<boolean> => {
		const steps = buffer.slice(0, STEP_BATCH);
		const ids = [...applied];
		let result: unknown;
		sentAt = now();
		try {
			result = await options.send(steps, ids);
		} catch (error) {
			const errorDetail = String(error).slice(0, 400);
			lastError = errorDetail;
			if (error instanceof RunStepsUnavailableError) {
				unavailable = true;
				buffer = [];
				applied = [];
				options.log(
					"run-steps-unavailable",
					`This run goes on without a step log: ${error.message}`,
				);
			} else if (/\bSTALE_ATTEMPT\b/.test(String(error))) {
				// The Attempt is no longer this run's; the lease check ends the run.
				unavailable = true;
				buffer = [];
				applied = [];
				options.log(
					"run-steps-stopped",
					"The Attempt is stale; this run sends no more steps",
				);
			} else if (RATE_LIMITED.test(String(error))) {
				backoffMs = Math.min(
					RUN_STEP_BACKOFF_MAX_MS,
					Math.max(RUN_STEP_FLUSH_MS, backoffMs) * 2,
				);
				if (sentAt >= quietUntil) {
					quietUntil = sentAt + backoffMs;
					options.log(
						"run-steps-failed",
						`Next send in ${backoffMs / 1000} s: ${errorDetail}`,
					);
				}
			} else if (!failing) {
				failing = true;
				options.log("run-steps-failed", errorDetail);
			}
			return false;
		}
		failing = false;
		lastError = undefined;
		backoffMs = 0;
		quietUntil = Number.NEGATIVE_INFINITY;
		const sent = new Set(steps.map((step) => step.seq));
		buffer = buffer.filter((step) => !sent.has(step.seq));
		applied = applied.filter((id) => !ids.includes(id));
		const pending =
			isRecord(result) && Array.isArray(result.pending) ? result.pending : [];
		for (const message of pending) {
			if (
				!isRecord(message) ||
				typeof message.id !== "string" ||
				(message.kind !== "follow_up" && message.kind !== "stop") ||
				seen.has(message.id)
			)
				continue;
			seen.add(message.id);
			try {
				options.onMessage({
					id: message.id,
					kind: message.kind,
					body: typeof message.body === "string" ? message.body : "",
					senderType:
						typeof message.senderType === "string"
							? message.senderType
							: "unknown",
					senderId:
						typeof message.senderId === "string" ? message.senderId : "",
					...(message.kind === "follow_up" && message.interrupt === true
						? { interrupt: true }
						: {}),
					...(typeof message.createdAt === "string"
						? { createdAt: message.createdAt }
						: {}),
				});
			} catch (error) {
				options.log("run-message-failed", String(error).slice(0, 400));
			}
		}
		return true;
	};
	const round = () =>
		(inFlight ??= (async () => {
			for (let sends = 0; sends < 10; sends++) {
				if (!(await sendOnce())) return false;
				if (!buffer.length && !applied.length) return true;
			}
			return false;
		})().finally(() => {
			inFlight = undefined;
		}));
	return {
		add(kind: LaneStep["kind"], text: string, choices?: string[]) {
			const bounded = stepText(text);
			if (!bounded) return;
			const offered = (choices ?? [])
				.map((choice) => stepText(choice, 100))
				.filter(Boolean);
			const step = {
				seq: seq++,
				at: Date.now(),
				kind,
				text: bounded,
				...(kind === "question" && offered.length >= 2
					? { choices: offered.slice(0, 5) }
					: {}),
			};
			if (!unavailable) {
				buffer.push(step);
				if (buffer.length > STEP_BUFFER) buffer.shift();
				options.onSeq?.(seq);
			}
			return step;
		},
		applied(ids: string[]) {
			if (!unavailable) applied.push(...ids);
		},
		/**
		 * Called on a timer. Sends when a send is due: every 5 seconds while
		 * there are steps to send, every 15 seconds to read messages and
		 * inspection claims when there are none, less often when several runs share the budget, and
		 * after the backoff when the server refused the last send as too many.
		 */
		async tick(): Promise<void> {
			if (unavailable || inFlight) return;
			const idle = !buffer.length && !applied.length;
			const shared = Math.max(1, options.runs?.() ?? 1) * RUN_STEP_SHARE_MS;
			const wait = Math.max(
				idle ? RUN_STEP_POLL_MS : RUN_STEP_FLUSH_MS,
				Math.ceil(shared / RUN_STEP_FLUSH_MS) * RUN_STEP_FLUSH_MS,
				backoffMs,
			);
			// Half a tick of slack: a timer that fires a little early still sends.
			if (now() - sentAt >= wait - RUN_STEP_FLUSH_MS / 2) await this.flush();
		},
		/**
		 * Send what is buffered and read new messages. `fresh` waits for a send
		 * already under way and then sends again, so the answer is no older than
		 * the call. Waits at most `waitMs`; the send itself goes on. False means
		 * the send failed, timed out or left buffered steps or applied ids.
		 */
		async flush(fresh = false, waitMs = 10_000): Promise<boolean> {
			if (unavailable) return true;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const work = (async () => {
				if (fresh && inFlight) await inFlight;
				return unavailable || (await round());
			})();
			const sent = await Promise.race([
				work,
				new Promise<false>((done) => {
					timer = setTimeout(() => done(false), waitMs);
				}),
			]);
			if (timer) clearTimeout(timer);
			return sent;
		},
		async endTurn(): Promise<void> {
			for (let tries = 0; tries < 3; tries++) {
				if (await this.flush(true)) return;
			}
			throw new TurnEndFollowUpReadError(lastError);
		},
	};
}
