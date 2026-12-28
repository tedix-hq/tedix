import { transcribeAudioAttachment } from "@tedix/voice/stt";

// Voice-note STT for the kernel path, indirected so tests stub it without real
// Azure/Workers-AI calls. The real implementation is `@tedix/voice/stt`
// (Gateway BYOK gpt-transcribe primary, Whisper fallback). It lives apart from
// `kernel-test-hooks`, which loads the planner: every message imports this.
export let activeTranscribeAudio: typeof transcribeAudioAttachment =
	transcribeAudioAttachment;

/** @internal */
export function setTranscribeForTest(
	fn: typeof transcribeAudioAttachment | null,
) {
	activeTranscribeAudio = fn ?? transcribeAudioAttachment;
}
