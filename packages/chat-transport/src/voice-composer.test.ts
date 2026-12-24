import { describe, expect, it } from "vite-plus/test";
import {
	voiceComposerErrorCode,
	voiceComposerErrorMessage,
	voiceTranscriptionHttpFailure,
} from "./voice-composer-errors";

const messageFor = (status: number, payload: unknown) =>
	voiceComposerErrorMessage(
		voiceComposerErrorCode(voiceTranscriptionHttpFailure(status, payload)),
	);

it.each([
	["Connection to the microphone timed out", "connection_timeout"],
	["Connect attempt hit a timeout", "connection_timeout"],
	["The timeout passed before connect", "service_unavailable"],
	["Connection closed.\nAnother operation timed out.", "service_unavailable"],
])("classifies voice timeout messages: %s", (message, code) => {
	expect(voiceComposerErrorCode(new Error(message))).toBe(code);
});

describe("voiceTranscriptionHttpFailure", () => {
	it("explains an oversized recording", () => {
		expect(messageFor(413, { error: "Audio recording is too large" })).toMatch(
			/too large/,
		);
	});

	it("explains used-up credits on a credit refusal", () => {
		expect(
			messageFor(403, { error: "x", code: "monthly_credit_limit_reached" }),
		).toMatch(/credits are used up/);
	});

	it("keeps the generic message for other failures", () => {
		const generic = "Voice input is temporarily unavailable. Try again.";
		expect(messageFor(502, { error: "Transcription failed" })).toBe(generic);
		expect(messageFor(403, { error: "EU_PROVIDER_X" })).toBe(generic);
		expect(messageFor(403, null)).toBe(generic);
	});
});
