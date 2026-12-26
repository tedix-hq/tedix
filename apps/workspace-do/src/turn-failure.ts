import {
	readRuntimeInferenceDenial,
	runtimeInferenceDenialMessage,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import type { TurnErrorKind } from "./wire-events";

const TURN_ERROR_TEXT: Record<TurnErrorKind, string> = {
	interrupted: "The workspace restarted before this reply finished.",
	no_answer:
		"The model couldn't finish this reply after retrying. Try again. If it keeps happening, start a new chat and restate what you'd like to continue.",
	service:
		"Something went wrong on our side, so this reply stopped. Try again.",
	model_unavailable:
		"This model is not available right now. Pick another model and try again.",
	model_busy:
		"The model is busy or out of credits right now. Wait a moment and try again.",
	timeout: "The model took too long to answer. Try again.",
	other: "Something went wrong, so this reply stopped. Try again.",
};

/**
 * Text already written for a person: whole sentences without status codes,
 * markup or names of internal services. A credit or plan refusal ends with
 * its gate in brackets and counts.
 */
function readsAsPlainText(error: string): boolean {
	const text = error.replace(/\s*\([a-z_]+\)/g, "").trim();
	return (
		/^[A-Z]/.test(text) &&
		/[.!?]$/.test(text) &&
		text.length <= 300 &&
		!/[{}<>_"]|^\d{3}\b|\b\w+Error\b|https?:\/\/|\bD1\b|\bDB\b|\bSQL\b|\bquery\b|Connection error|Durable Object|executor/i.test(
			text,
		)
	);
}

function turnErrorKind(error: string): TurnErrorKind {
	const text = error.toLowerCase();
	const says = (pattern: RegExp) => pattern.test(text);
	// The reply had no text and no step, e.g. the model spent its whole output
	// budget reasoning.
	if (text.startsWith("model returned no answer")) return "no_answer";
	if (
		error === "interrupted" ||
		says(/no live executor|durable object (?:was )?reset/)
	)
		return "interrupted";
	// Tedix's own storage or services, not the model.
	if (
		says(
			/\bd1\b|database|failed query|sqlite|durable object|could not determine|connection error|internal error/,
		)
	)
		return "service";
	if (
		says(
			/deprecat|retired|decommission|no such model|model[^.]*not found|unavailable|\b(404|410|503)\b/,
		)
	)
		return "model_unavailable";
	if (
		says(
			/\b(402|429)\b|rate.?limit|too many requests|quota|capacity|overloaded|credit|billing|insufficient/,
		)
	)
		return "model_busy";
	if (says(/time.?out|timed out|deadline|\b(408|504)\b/)) return "timeout";
	return "other";
}

/**
 * Why a reply failed, as the chat shows it. A provider or database error
 * becomes one plain sentence by its kind; the recorded error stays on the
 * turn row, never in the event. A refusal by credits, plan or provider key is
 * kept with its code, which the chat reads to link to the page that helps.
 */
export function turnFailure(error: string): {
	error: string;
	errorKind: TurnErrorKind;
} {
	const denial = readRuntimeInferenceDenial(error);
	if (denial) {
		const message = runtimeInferenceDenialMessage(denial.code);
		return {
			error:
				denial.detail && readsAsPlainText(denial.detail.replaceAll(" > ", " "))
					? `${message} ${denial.detail}`
					: message,
			errorKind: "other",
		};
	}
	const errorKind = readsAsPlainText(error) ? "other" : turnErrorKind(error);
	return {
		error: readsAsPlainText(error) ? error : TURN_ERROR_TEXT[errorKind],
		errorKind,
	};
}

/** The longest recorded error a step event carries for its detail. */
const STEP_DETAIL_CHARS = 4_000;

/**
 * A failed step as the chat shows it: a plain line, and the recorded error
 * as `detail` for the step's own detail. The model reads the recorded error
 * from the call itself.
 */
export function stepFailure(error: string): { error: string; detail: string } {
	const plain = /approval required|approval_pending|waits for the person/i.test(
		error,
	)
		? "Waiting for approval"
		: readsAsPlainText(error)
			? error
			: turnErrorKind(error) === "service"
				? "A Tedix service was busy"
				: "Didn't work";
	return { error: plain, detail: error.slice(0, STEP_DETAIL_CHARS) };
}
