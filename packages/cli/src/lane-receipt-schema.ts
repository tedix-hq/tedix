import { agentTraits } from "./agent-traits";
import * as z from "zod";
import { credentialExpired, sessionStatementFailure } from "./agent-failure";
import { CliReadError } from "./hooks/cli-json-read";
import type { LaneDeferral } from "./lane-result";
import { SessionCommandLineError } from "./session-run-usage";

/** How many follow-up turns one Attempt takes on its thread. */
export const MAX_FOLLOW_UP_TURNS = 5;
/** How long a tedi-started run that asked a question waits for the answer before it settles. */
export const QUESTION_WAIT_MS = 60 * 60_000;
/** How often that wait reads new messages from the run's step channel. */
export const QUESTION_WAIT_POLL_MS = 5_000;
/**
 * True when a run that a tedi started ended its turn on a question for the
 * person: it posted a question step, or its answer ends on a "Question:" line
 * and carries no result line. Such a run stays live so the answer sent from
 * the conversation reaches the same run.
 */
export function turnAwaitsAnswer(input: {
	tediStarted: boolean;
	askedQuestionStep: boolean;
	finalMessage: string | undefined;
}): boolean {
	if (!input.tediStarted) return false;
	const message = input.finalMessage ?? "";
	if (message.includes("TEDIX_LANE_RESULT")) return false;
	if (input.askedQuestionStep) return true;
	const lastLine = message.trim().split("\n").at(-1) ?? "";
	return /^(?:[*_#>\s-]*)question\s*:/i.test(lastLine);
}
/** How many bounded turns a verify-only Attempt gets to fix a malformed declaration. */
/** How many bounded recovery rounds a completed turn waits for a failed turn-end follow-up read. */
export const MAX_TURN_END_READ_RETRIES = 4;
/**
 * How often a tedi's next turn waits for the machine-tools connection, which a
 * CLI update restarts. The growing delays add up to about 18 minutes.
 */
export const MAX_CONNECTION_WAITS = 7;
/**
 * How long a turn gets to end after it was asked to stop for an urgent
 * follow-up. Past it the runner says so in the run's log and goes on waiting:
 * it never escalates to a harder signal, which could cost the session.
 */
export const TURN_INTERRUPT_TIMEOUT_MS = 20_000;

/**
 * The signal that ends an agent's turn and leaves its session resumable, as
 * observed with the real command-line agents: both end the turn within about
 * a second and the next `resume` turn still has the whole conversation. An
 * agent without a confirmed clean stop gets none, and its follow-ups wait for
 * the turn to end.
 */
export function turnInterruptSignal(
	executor: string,
): NodeJS.Signals | undefined {
	return agentTraits(executor).interruptSignal;
}

/** Only explicit dates schedule another run. */
export function laneDeferralAt(result: LaneDeferral) {
	const declared = result.notBefore ?? result.until;
	const until = declared ? Date.parse(declared) : NaN;
	return Number.isFinite(until) ? until : undefined;
}

/** A run left by a stopped runner cannot continue where it stopped. */
export class RestartResumeFallback extends Error {
	constructor(reason: string) {
		super(
			`Not continued after the runner restarted: ${reason}. This Attempt ends and the Work starts again with a clean retry`,
		);
	}
}
/**
 * A run left by a stopped runner whose agent session is gone but whose
 * checkout is still there. A new session needs a new identity and so a new
 * Attempt. Which checkout that one gets is decided when it starts.
 */
export class RestartSessionLost extends Error {
	constructor(reason: string) {
		super(
			`The agent session was lost when the runner restarted: ${reason}. This Attempt ends; its checkout keeps the commits and uncommitted files, and the next Attempt continues there or is told the Git ref that holds them`,
		);
	}
}

export interface RunnerFailure {
	category:
		| "agent_gave_up"
		| "push_conflict"
		| "timeout"
		| "tedix_service_error"
		| "database_unavailable"
		| "validation_unavailable"
		| "verifier_protocol"
		| "acceptance_failed"
		| "model_context_too_small"
		| "credential_exchange"
		| "credential_expired"
		| "provider_auth"
		| "provider_route"
		| "provider_setup"
		| "provider_quota"
		| "provider_stall"
		| "stale_receipt"
		| "session_store_unavailable"
		| "transport_interrupted"
		| "provider_process_exited"
		| "invalid_command_line"
		| "runner_error";
	step: string;
	source: "agent" | "tedix" | "runner";
	/** A plain sentence naming the cause, when the category alone is not enough. */
	detail?: string;
}

// Classify caught step errors, never the agent's free-form explanation.
export function runnerFailure(
	error: unknown,
	step: string,
	model?: string,
): RunnerFailure {
	const message = String(error);
	if (error instanceof SessionCommandLineError)
		return {
			category: "invalid_command_line",
			step,
			source: "runner",
			detail: error.message,
		};
	if (credentialExpired.test(message))
		return {
			category: "credential_expired",
			step,
			source: error instanceof CliReadError ? "tedix" : "runner",
		};
	const statementFailure =
		step === "execution" && !(error instanceof CliReadError)
			? sessionStatementFailure(
					error instanceof Error ? error.message : message,
				)
			: undefined;
	if (statementFailure)
		return {
			category: "session_store_unavailable",
			step,
			source: "runner",
			detail: statementFailure,
		};
	if (
		/compaction\.failed|context (?:length|window|size)|n_ctx|exceeds? the (?:available )?context|context overflow/i.test(
			message,
		)
	) {
		const sizes = message
			.match(/\b\d[\d,]{2,}\b/g)
			?.slice(0, 2)
			.join(" and ");
		return {
			category: "model_context_too_small",
			step,
			source: "runner",
			detail: `${model ? `The model ${model}` : "The local model"} has a context window smaller than the lane prompt${sizes ? ` (token counts in the error: ${sizes})` : ""}. Load it with a larger context or route to another model.`,
		};
	}
	if (
		/(?:credential|session).*exchange|exchange.*(?:credential|session)|EXTERNAL_AGENT_IDENTITY_REQUIRED/i.test(
			message,
		)
	)
		return { category: "credential_exchange", step, source: "tedix" };
	if (
		/D1_ERROR|database (?:temporarily )?(?:unavailable|is locked)|SQLITE_BUSY/i.test(
			message,
		)
	)
		return { category: "database_unavailable", step, source: "tedix" };
	if (/timed? ?out|timeout|ETIMEDOUT/i.test(message))
		return { category: "timeout", step, source: "runner" };
	if (error instanceof CliReadError)
		return { category: "tedix_service_error", step, source: "tedix" };
	return {
		category:
			step === "result_validation" ? "validation_unavailable" : "runner_error",
		step,
		source: "runner",
	};
}

export const tediLaneTurnReceiptSchema = z.object({
	followUpTurns: z.number().int().min(0).max(MAX_FOLLOW_UP_TURNS),
	workspace: z.string().regex(/^lane-[0-9a-f]{24}(?:[0-9a-f]{8})?$/),
	messageIds: z.array(z.string()).optional(),
});
