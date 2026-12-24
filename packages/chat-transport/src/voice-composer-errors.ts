import type { VoiceComposerErrorCode } from "./voice-composer-types";

export const createVoiceComposerError = (code: VoiceComposerErrorCode) =>
	Object.assign(new Error(code), { voiceComposerErrorCode: code });

const CREDIT_REFUSAL_CODES = new Set([
	"entitlement_not_configured",
	"entitlement_inactive",
	"entitlement_period_inactive",
	"billing_not_configured",
	"subscription_inactive",
	"billing_period_inactive",
	"monthly_credit_limit_reached",
	"tedi_monthly_credit_cap_reached",
	"member_monthly_credit_cap_reached",
	"work_budget_exhausted",
	"provider_spend_limit_reached",
	"tedix_credits_off",
]);

/** Maps a refused transcription reply (413, or 403 with a credit code) to an error that keeps its reason. */
export function voiceTranscriptionHttpFailure(
	status: number,
	payload: unknown,
): Error {
	if (status === 413) return createVoiceComposerError("recording_too_large");
	const code = (payload as { code?: unknown } | null)?.code;
	if (
		status === 403 &&
		typeof code === "string" &&
		CREDIT_REFUSAL_CODES.has(code)
	)
		return createVoiceComposerError("credits_used_up");
	return new Error("Voice transcription failed");
}

export function voiceComposerErrorCode(value: unknown): VoiceComposerErrorCode {
	const explicit = (value as { voiceComposerErrorCode?: unknown } | null)
		?.voiceComposerErrorCode;
	if (typeof explicit === "string") return explicit as VoiceComposerErrorCode;
	const name = value instanceof Error ? value.name.toLowerCase() : "";
	const message =
		value instanceof Error
			? value.message.toLowerCase()
			: typeof value === "string"
				? value.toLowerCase()
				: "";
	if (
		name === "notallowederror" ||
		name === "securityerror" ||
		/permission|not allowed|denied|blocked/.test(message)
	)
		return "permission_denied";
	if (
		name === "notfounderror" ||
		/no microphone|no device|not found/.test(message)
	)
		return "device_unavailable";
	if (
		name === "notreadableerror" ||
		name === "aborterror" ||
		/in use|busy|could not start audio/.test(message)
	)
		return "device_busy";
	for (const line of message.split(/[\r\n\u2028\u2029]/)) {
		const connection = line.indexOf("connection");
		const connect = line.indexOf("connect");
		if (
			(connection !== -1 &&
				line.includes("timed out", connection + "connection".length)) ||
			(connect !== -1 && line.includes("timeout", connect + "connect".length))
		)
			return "connection_timeout";
	}
	if (/no speech|empty transcript|nothing to transcribe/.test(message))
		return "empty_transcript";
	return "service_unavailable";
}

export function voiceComposerErrorMessage(
	code: VoiceComposerErrorCode,
): string {
	if (code === "permission_denied")
		return "Microphone access is blocked. Allow access in your browser settings, then try again.";
	if (code === "device_unavailable")
		return "No microphone is available. Connect or enable one, then try again.";
	if (code === "device_busy")
		return "The microphone is in use by another app. Release it there, then try again.";
	if (code === "connection_timeout")
		return "The microphone connection timed out. Try again.";
	if (code === "transcription_timeout")
		return "Transcription took too long. Try again.";
	if (code === "empty_transcript")
		return "No speech was detected. Try speaking again.";
	if (code === "recording_too_large")
		return "That recording is too large to transcribe. Record a shorter message and try again.";
	if (code === "credits_used_up")
		return "Your Tedix credits are used up, so voice input can't transcribe right now. An organization owner can add credits in Billing.";
	return "Voice input is temporarily unavailable. Try again.";
}
