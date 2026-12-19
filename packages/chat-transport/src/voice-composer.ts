import {
	createVoiceComposerError,
	voiceComposerErrorCode,
	voiceComposerErrorMessage,
} from "./voice-composer-errors";
import type {
	VoiceComposerErrorCode,
	VoiceComposerEvent,
	VoiceComposerEventName,
	VoiceComposerSnapshot,
} from "./voice-composer-types";
import {
	createBrowserVoiceRecorder,
	type VoiceRecorderLike,
	type VoiceRecording,
} from "./voice-recorder";
import { VOICE_WAVE_BAR_COUNT } from "./voice-waveform";

export const VOICE_TRANSCRIPTION_TIMEOUT_MS = 15_000;

export interface RecordedVoiceComposerOptions {
	onTranscript: (text: string) => void;
	transcribeRecording: (recording: VoiceRecording) => Promise<string>;
	onEvent?: (event: VoiceComposerEvent) => void;
	transcriptionTimeoutMs?: number;
	createRecorder?: (onAudioLevel: (level: number) => void) => VoiceRecorderLike;
}

/** Shared native + embedded controller for transient, file-based dictation. */
export function createRecordedVoiceComposerController(
	options: RecordedVoiceComposerOptions,
) {
	let recorder: VoiceRecorderLike | null = null;
	let disposed = false;
	let operationId = 0;
	let startedAt = Date.now();
	let timeout: ReturnType<typeof setTimeout> | null = null;
	let state: VoiceComposerSnapshot = {
		audioLevel: 0,
		audioHistory: Array.from({ length: VOICE_WAVE_BAR_COUNT }, () => 0),
		connected: false,
		error: null,
		errorCode: null,
		interimTranscript: null,
		phase: "idle",
	};
	const listeners = new Set<(snapshot: VoiceComposerSnapshot) => void>();
	const publish = (patch: Partial<VoiceComposerSnapshot>) => {
		state = { ...state, ...patch };
		for (const listener of listeners) listener(state);
	};
	const emit = (
		name: VoiceComposerEventName,
		errorCode?: VoiceComposerErrorCode,
	) =>
		options.onEvent?.({
			name,
			durationMs: Math.max(0, Date.now() - startedAt),
			...(errorCode ? { errorCode } : {}),
		});
	const clearTimeoutIfNeeded = () => {
		if (timeout) clearTimeout(timeout);
		timeout = null;
	};
	const reset = (
		error: string | null = null,
		errorCode: VoiceComposerErrorCode | null = null,
	) => {
		clearTimeoutIfNeeded();
		publish({
			audioLevel: 0,
			audioHistory: Array.from({ length: VOICE_WAVE_BAR_COUNT }, () => 0),
			connected: false,
			error,
			errorCode,
			interimTranscript: null,
			phase: "idle",
		});
	};
	const fail = (reason: unknown) => {
		const code = voiceComposerErrorCode(reason);
		reset(voiceComposerErrorMessage(code), code);
		emit("failed", code);
	};
	return {
		getSnapshot: () => state,
		subscribe(listener: (snapshot: VoiceComposerSnapshot) => void) {
			listeners.add(listener);
			listener(state);
			return () => listeners.delete(listener);
		},
		async start() {
			const currentOperation = ++operationId;
			startedAt = Date.now();
			publish({ error: null, errorCode: null, phase: "connecting" });
			emit("connecting");
			recorder = (options.createRecorder ?? createBrowserVoiceRecorder)(
				(value) =>
					publish({
						audioLevel: value,
						audioHistory: [
							...state.audioHistory.slice(-(VOICE_WAVE_BAR_COUNT - 1)),
							Math.max(0, Number(value) || 0),
						],
					}),
			);
			try {
				await recorder.start();
				if (disposed || operationId !== currentOperation) return;
				publish({ connected: true, phase: "recording" });
				emit("recording");
			} catch (reason) {
				recorder?.cancel();
				recorder = null;
				fail(reason);
				throw reason;
			}
		},
		stop() {
			if (!recorder || state.phase !== "recording") return;
			const currentOperation = operationId;
			const activeRecorder = recorder;
			recorder = null;
			publish({ connected: false, phase: "transcribing" });
			emit("transcribing");
			timeout = setTimeout(() => {
				if (state.phase !== "transcribing") return;
				operationId += 1;
				fail(createVoiceComposerError("transcription_timeout"));
			}, options.transcriptionTimeoutMs ?? VOICE_TRANSCRIPTION_TIMEOUT_MS);
			void activeRecorder
				.stop()
				.then(options.transcribeRecording)
				.then((text) => {
					if (disposed || operationId !== currentOperation) return;
					const transcript = text.trim();
					if (!transcript) throw createVoiceComposerError("empty_transcript");
					options.onTranscript(transcript);
					emit("transcript_received");
					reset();
				})
				.catch((reason) => {
					if (!disposed && operationId === currentOperation) fail(reason);
				});
		},
		cancel() {
			operationId += 1;
			recorder?.cancel();
			recorder = null;
			reset();
			emit("cancelled");
		},
		dispose() {
			disposed = true;
			operationId += 1;
			recorder?.cancel();
			recorder = null;
			clearTimeoutIfNeeded();
			listeners.clear();
		},
	};
}

export function appendVoiceTranscript(
	draft: string,
	transcript: string,
): string {
	return [draft.trim(), transcript.trim()].filter(Boolean).join(" ");
}
