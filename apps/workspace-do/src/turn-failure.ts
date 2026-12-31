import { isLocalModelFailedText } from "@tedix/api-contract/schemas/local-model";
import { ownProviderFailedText } from "@tedix/api-contract/schemas/model-fallback";
import {
	readRuntimeInferenceDenial,
	runtimeInferenceDenialMessage,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	unknownActionResult,
	unsavedReadResult,
	WHICH_PROJECT,
} from "./call-failure";
import { STEP_LIMIT_NOTICE } from "./turn-result";
import type { TurnErrorKind } from "./wire-events";

const TURN_ERROR_TEXT: Record<TurnErrorKind, string> = {
	step_ceiling: STEP_LIMIT_NOTICE,
	interrupted:
		"Tedix restarted before this reply finished. Your message and anything done so far are kept.",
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
function readsAsPlainText(error: string, maxChars = 300): boolean {
	const text = error.replace(/\s*\([a-z_]+\)/g, "").trim();
	return (
		/^[A-Z]/.test(text) &&
		/[.!?]$/.test(text) &&
		text.length <= maxChars &&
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

/** A refusal names the limit, what to do about it and when it starts again. */
const DENIAL_DETAIL_CHARS = 800;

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
		const plain =
			denial.detail &&
			readsAsPlainText(
				denial.detail.replaceAll(" > ", " "),
				DENIAL_DETAIL_CHARS,
			);
		return {
			error: runtimeInferenceDenialMessage(
				denial.code,
				plain ? denial.detail : "",
			),
			errorKind: "other",
		};
	}
	// The organization's own provider: the text names it and the next step.
	const ownProvider = ownProviderFailedText(error);
	if (ownProvider) return { error: ownProvider, errorKind: "other" };
	if (isLocalModelFailedText(error)) return { error, errorKind: "other" };
	const errorKind = readsAsPlainText(error) ? "other" : turnErrorKind(error);
	return {
		error: readsAsPlainText(error) ? error : TURN_ERROR_TEXT[errorKind],
		errorKind,
	};
}

/** A failure for a place that shows text only: a refusal without its code. */
export function plainTurnError(error: string): string {
	const denial = readRuntimeInferenceDenial(error);
	return denial ? `${denial.reason} ${denial.detail}`.trim() : error;
}

/** Log-only reasons: never add these to the chat's shared TurnErrorKind. */
export type TurnFailureReason =
	| TurnErrorKind
	| "credit_or_plan_limit"
	| "permission_refused";

/** A retry's safe cause and the last progress event when it occurred. */
export interface TurnRetryFailure {
	reason: TurnFailureReason;
	eventSeq: number;
	loggedReasons: TurnFailureReason[];
}

/** Only allow-listed structured codes leave this function, never error text. */
export function turnFailureReason(error: unknown): TurnFailureReason {
	const code =
		error && typeof error === "object" && "code" in error
			? error.code
			: undefined;
	if (code !== undefined && code !== null) {
		switch (code) {
			case "monthly_credit_limit_reached":
			case "credits_set_aside":
			case "tedi_monthly_credit_cap_reached":
			case "member_monthly_credit_cap_reached":
			case "work_budget_exhausted":
			case "provider_spend_limit_reached":
			case "provider_spend_limit_unverifiable":
			case "model_tier_not_allowed":
			case "billing_not_configured":
			case "subscription_inactive":
			case "billing_period_inactive":
			case "TEDIX_CREDITS_OFF":
			case "tedix_credits_off":
				return "credit_or_plan_limit";
			case "entitlement_not_configured":
			case "entitlement_inactive":
			case "entitlement_period_inactive":
			case "EU_PROVIDER_POOL_REQUIRED":
			case "EU_PROVIDER_ROUTE_REQUIRED":
			case "EU_PROVIDER_CREDENTIAL_REQUIRED":
			case "eu_provider_pool_required":
			case "eu_provider_route_required":
			case "eu_provider_credential_required":
			case "FORBIDDEN":
			case "UNAUTHORIZED":
				return "permission_refused";
			case "model_route_unavailable":
			case "provider_key_unavailable":
			case "model_not_found":
			case "model_unavailable":
				return "model_unavailable";
			case "RESIDENCY_POLICY_UNAVAILABLE":
			case "residency_policy_unavailable":
			case "pricing_unavailable":
			case "investigation_access_unavailable":
			case "workspace_resume_access_unavailable":
				return "service";
			default:
				return "other";
		}
	}
	return turnFailure(error instanceof Error ? error.message : String(error))
		.errorKind;
}

/** The longest recorded error a step event carries for its detail. */
const STEP_DETAIL_CHARS = 4_000;

/**
 * A failed step as the chat shows it: a plain line, and the recorded error
 * as `detail` for the step's own detail. The model reads the recorded error
 * from the call itself.
 */
export function stepFailure(
	error: string,
	/** The call was refused before it did anything, for what it contained. */
	notAccepted = false,
): { error: string; detail: string } {
	// The refusal lists projects for the model. The person only needs the question.
	if (error.includes(WHICH_PROJECT)) {
		const question = `${WHICH_PROJECT} Answer in the chat to continue.`;
		return { error: question, detail: question };
	}
	const detail = error.slice(0, STEP_DETAIL_CHARS);
	if (error.includes(unknownActionResult))
		return {
			error: "This may already have happened. Check before trying again.",
			detail,
		};
	if (error.includes(unsavedReadResult))
		return { error: "The result could not be saved.", detail };
	const plain = /approval required|approval_pending|waits for the person/i.test(
		error,
	)
		? "Waiting for approval"
		: readsAsPlainText(error)
			? error
			: turnErrorKind(error) === "service"
				? "A Tedix service was busy"
				: notAccepted
					? "The assistant filled in this step wrongly. Nothing was changed."
					: "Didn't work";
	return { error: plain, detail };
}

/** What the person reads when a request in a chat fails. A storage error names tables, not a next step. */
export function shownRequestError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.includes("SQLITE_")
		? "Tedix could not save or load this right now. Try again in a minute."
		: message;
}
