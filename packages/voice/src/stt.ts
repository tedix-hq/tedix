/**
 * voice-stt — Worker-side speech-to-text for ASYNC VOICE NOTES.
 *
 * API kernel and Agent-runtime dispatch paths transcribe the first
 * `audio` attachment here before running the normal text turn. Callers
 * may still receive the raw attachment for their own media handling, but the
 * model-facing turn text gets the same Tedix-owned transcript block everywhere.
 *
 * The organization's Providers admission picks each route (`./billing`):
 *   - its own Azure OpenAI key: the same deployment name on its own resource,
 *     called directly with its key;
 *   - its own Workers AI key: `@cf/openai/whisper` on its own account;
 *   - Tedix's Azure `gpt-transcribe` through the authenticated Tedix AI
 *     Gateway (Gateway BYOK supplies Tedix's key; no direct-Azure fallback),
 *     then Workers AI whisper via the `AI` binding.
 */

import {
	azureVoiceDeploymentScope,
	estimateAudioSeconds,
	runAdmittedVoiceCall,
	type VoiceBilling,
	type VoiceRouteCandidate,
	workersAiVoiceDeploymentScope,
} from "./billing";
import {
	DEFAULT_AZURE_STT_DEPLOYMENT,
	WORKERS_AI_STT_MODEL,
} from "./provider-models";
import {
	type AudioAttachment,
	resolveTurnImageParts,
	type SttError,
	type TurnImagePart,
	validateAudioAttachment,
} from "./stt-media";
import {
	hasAzureStt,
	transcribeAzure,
	transcribeWorkersAi,
	type VoiceGatewayMetadata,
	type VoiceSttEnv,
} from "./stt-providers";

// Preserve the existing package entry point for voice-note callers.
export {
	type AudioAttachment,
	decodeBase64Audio,
	encodeBase64Audio,
	MAX_AUDIO_BYTES,
	MAX_INLINE_IMAGE_BYTES,
	MAX_TURN_IMAGES,
	type ResolveTurnImagesResult,
	resolveTurnImageParts,
	SttError,
	type TurnImagePart,
} from "./stt-media";
export {
	azureSttTransport,
	hasAiGateway,
	hasAzureStt,
	type VoiceGatewayMetadata,
	type VoiceSttEnv,
} from "./stt-providers";

export type SttProvider = "azure" | "workers-ai";

export interface TranscriptionResult {
	text: string;
	provider: SttProvider;
}

export interface TranscribeOptions {
	gatewayMetadata?: VoiceGatewayMetadata;
	language?: string;
	/** Names the speaker may say. Whisper takes no list and goes without. */
	names?: readonly string[];
	/** Providers admission for each attempt; see `./billing`. */
	billing?: VoiceBilling;
}

/** The vendors and models this Worker can transcribe on, first choice first. */
export function sttRouteCandidates(env: VoiceSttEnv): VoiceRouteCandidate[] {
	const deployment =
		env.AZURE_OPENAI_STT_DEPLOYMENT ?? DEFAULT_AZURE_STT_DEPLOYMENT;
	return [
		{
			provider: "azure-openai",
			model: deployment,
			deploymentScope: hasAzureStt(env)
				? azureVoiceDeploymentScope(
						env,
						env.AZURE_OPENAI_RESOURCE as string,
						deployment,
					)
				: null,
		},
		{
			provider: "workers-ai",
			model: WORKERS_AI_STT_MODEL,
			deploymentScope: workersAiVoiceDeploymentScope(env),
		},
	];
}

/**
 * Transcribe a single audio attachment to text on the routes the
 * organization's Providers admit: its own Azure OpenAI or Workers AI key, or
 * Tedix's Azure `gpt-transcribe` and then Workers AI whisper. A failed
 * attempt moves to the next route only when admission admits the move; an
 * admission refusal throws before any provider request.
 * Throws {@link SttError} when every admitted route fails (or validation
 * fails) — callers fail soft (dispatch the turn with a clear "[audio
 * transcription failed]" note rather than dropping the message).
 */
export async function transcribeAudioAttachment(
	env: VoiceSttEnv,
	attachment: AudioAttachment,
	options?: TranscribeOptions,
): Promise<TranscriptionResult> {
	const bytes = validateAudioAttachment(attachment);
	const estimatedSeconds = estimateAudioSeconds(bytes.length);
	const { value, route } = await runAdmittedVoiceCall(
		options?.billing,
		{
			usageKind: "voice_stt",
			unit: "seconds",
			estimatedQuantity: estimatedSeconds,
			candidates: sttRouteCandidates(env),
		},
		"voice-stt",
		async (admitted) => {
			const transcript =
				admitted.provider === "azure-openai"
					? await transcribeAzure(
							env,
							admitted,
							bytes,
							attachment,
							options?.gatewayMetadata,
							options?.language,
							options?.names,
						)
					: await transcribeWorkersAi(
							env,
							admitted,
							bytes,
							options?.gatewayMetadata,
						);
			return {
				value: transcript.text,
				usage:
					transcript.seconds === null
						? { quantity: estimatedSeconds, measured: false }
						: { quantity: transcript.seconds, measured: true },
			};
		},
	);
	return {
		text: value.trim(),
		provider: route.provider === "azure-openai" ? "azure" : "workers-ai",
	};
}

/**
 * Mirror the runtime transcript convention: inject the
 * transcript into the chat turn, keeping any user-typed text. Returns the
 * content the isolate turn should run with.
 */
export function buildTranscriptContent(
	userText: string,
	transcript: string,
): string {
	const trimmedUser = userText.trim();
	const trimmedTranscript = transcript.trim();
	// Distinguish a SUCCESSFUL-but-silent transcription from a FAILURE: the
	// failed path uses buildFailedTranscriptContent("[audio transcription
	// failed: …]"), so an empty success here means STT ran and heard no speech.
	const block = `[Voice message transcript]\n${trimmedTranscript || "(no speech detected)"}`;
	if (!trimmedUser) return block;
	return `${trimmedUser}\n\n${block}`;
}

/** Fail-soft content used when transcription throws. Keeps the turn alive. */
export function buildFailedTranscriptContent(
	userText: string,
	reason: string,
): string {
	const trimmedUser = userText.trim();
	const note = `[audio transcription failed: ${reason}]`;
	if (!trimmedUser) return note;
	return `${trimmedUser}\n\n${note}`;
}

export interface VoiceTranscriptMetadata {
	transcript: string;
	provider: SttProvider;
	fileName: string;
	mimeType: string;
}

export interface VoiceMessageResolution {
	content: string;
	voiceTranscript: VoiceTranscriptMetadata | null;
}

export type VoiceAttachmentTranscriber = typeof transcribeAudioAttachment;

export interface ResolveVoiceMessageContentInput {
	env: VoiceSttEnv;
	content: string;
	attachments?: AudioAttachment[];
	logContext?: string;
	transcribe?: VoiceAttachmentTranscriber;
	includeNonAudioAttachmentNote?: boolean;
	warn?: (message: string, reason: string) => void;
	/**
	 * Opt-in (FAIL-SOFT): resolve image attachments into model-facing image
	 * parts (see {@link resolveTurnImageParts}). Callers MUST only set this when
	 * the turn's model is vision-capable. Images that become parts are dropped
	 * from the filename note (they reach the model directly); everything else —
	 * non-image files, oversized/over-count/unsupported images — still rides the
	 * existing note. When false/unset, behavior is byte-for-byte unchanged.
	 */
	resolveImages?: boolean;
	/** Flat primitive Gateway metadata; up to three entries reach the Gateway. */
	gatewayMetadata?: VoiceGatewayMetadata;
	/** Credit admission for the transcription; see `./billing`. */
	billing?: VoiceBilling;
}

function buildNonAudioAttachmentNote(
	attachments: AudioAttachment[],
): string | null {
	const nonAudio = attachments.filter(
		(attachment) => attachment.type !== "audio",
	);
	if (nonAudio.length === 0) return null;
	const list = nonAudio
		.map((attachment) => `- ${attachment.fileName} (${attachment.mimeType})`)
		.join("\n");
	return `[Attachments received (not yet processed by this tedi):\n${list}]`;
}

export interface VoiceMessageImageResolution extends VoiceMessageResolution {
	/** Image content parts to attach to the model turn (empty when the caller
	 * did not opt in to image resolution, or every image fell back to a note).
	 * Callers map these to their model client's image-part shape. */
	images: TurnImagePart[];
}

/**
 * Resolve the model-facing text for an async voice message. The raw attachment
 * remains available to callers for ledgers/body-specific media handling; this
 * helper only standardizes the transcript text and optional metadata.
 */
export async function resolveVoiceMessageContent(
	input: ResolveVoiceMessageContentInput,
): Promise<VoiceMessageImageResolution> {
	const attachments = input.attachments ?? [];
	let content = input.content;
	let voiceTranscript: VoiceTranscriptMetadata | null = null;

	const audioAttachment = attachments.find(
		(attachment) => attachment.type === "audio",
	);
	if (audioAttachment) {
		try {
			const result = await (input.transcribe ?? transcribeAudioAttachment)(
				input.env,
				audioAttachment,
				{ gatewayMetadata: input.gatewayMetadata, billing: input.billing },
			);
			content = buildTranscriptContent(content, result.text);
			voiceTranscript = {
				transcript: result.text,
				provider: result.provider,
				fileName: audioAttachment.fileName,
				mimeType: audioAttachment.mimeType,
			};
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			const message = input.logContext
				? `[${input.logContext}] voice-note transcription failed:`
				: "[voice-stt] voice-note transcription failed:";
			if (input.warn) {
				input.warn(message, reason);
			} else {
				console.warn(message, reason);
			}
			content = buildFailedTranscriptContent(content, reason);
		}
	}

	// FAIL-SOFT image resolution: when the caller opts in (vision-capable
	// model), image attachments become model-facing image parts and are
	// dropped from the filename note. Everything that fell back — non-image
	// files, oversized / over-count / unsupported images — still rides the
	// note so nothing is silently dropped. When `resolveImages` is unset, the
	// note covers every non-audio attachment exactly as before.
	let images: TurnImagePart[] = [];
	let noteAttachments = attachments;
	if (input.resolveImages) {
		const resolved = resolveTurnImageParts(attachments);
		images = resolved.images;
		// Keep audio out of the note (the STT path owns it) and list only the
		// attachments that did not become image parts.
		noteAttachments = resolved.fellBack;
	}

	if (input.includeNonAudioAttachmentNote) {
		const note = buildNonAudioAttachmentNote(noteAttachments);
		if (note) content = content.trim() ? `${content}\n\n${note}` : note;
	}

	return { content, voiceTranscript, images };
}
