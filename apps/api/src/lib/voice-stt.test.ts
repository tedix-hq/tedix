import { describe, expect, it, vi } from "vite-plus/test";
import {
	type AudioAttachment,
	MAX_AUDIO_BYTES,
	SttError,
	transcribeAudioAttachment,
	type VoiceSttEnv,
} from "@tedix/voice/stt";

function audioAttachment(
	overrides: Partial<AudioAttachment> = {},
): AudioAttachment {
	return {
		content: "SGVsbG8=",
		fileName: "voice.wav",
		mimeType: "audio/wav",
		type: "audio",
		...overrides,
	};
}

describe("transcribeAudioAttachment validation", () => {
	const run = vi.fn(async () => ({ text: "x" }));
	const env = { AI: { run } as unknown as Ai } satisfies VoiceSttEnv;

	it("rejects non-audio attachments, non-audio mime types and payloads over the size cap before calling a provider", async () => {
		const big = "A".repeat(Math.ceil((MAX_AUDIO_BYTES + 4) * 1.4));
		for (const attachment of [
			audioAttachment({ type: "file" }),
			audioAttachment({ mimeType: "application/pdf" }),
			audioAttachment({ content: big }),
		]) {
			await expect(
				transcribeAudioAttachment(env, attachment),
			).rejects.toBeInstanceOf(SttError);
		}
		expect(run).not.toHaveBeenCalled();
	});
});
