import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	appendVoiceTranscript,
	createRecordedVoiceComposerController,
} from "@tedix/chat-transport/voice-composer";
import { voiceTranscriptionHttpFailure } from "@tedix/chat-transport/voice-composer-errors";
import type {
	VoiceComposerEvent,
	VoiceComposerSnapshot,
} from "@tedix/chat-transport/voice-composer-types";
import type { VoiceRecording } from "@tedix/chat-transport/voice-recorder";
import { VOICE_WAVE_BAR_COUNT } from "@tedix/chat-transport/voice-waveform";
import { useReloadHold } from "@/lib/background-reload";
import { useCallback, useEffect, useRef, useState } from "react";

export { appendVoiceTranscript };

export interface ComposerDictationState extends VoiceComposerSnapshot {
	cancel: () => void;
	start: () => Promise<void>;
	stop: () => void;
}

async function fetchVoiceInputToken(
	apiUrl = `${window.location.origin}/api`,
): Promise<string> {
	const response = await fetch(`${apiUrl.replace(/\/$/, "")}/kernel/ws-token`, {
		credentials: "include",
	});
	if (!response.ok) throw new Error("Voice input is unavailable");
	const token = asRecord(await response.json())?.token;
	if (typeof token !== "string" || !token)
		throw new Error("Voice input is unavailable");
	return token;
}

async function transcribeVoiceRecording(
	recording: VoiceRecording,
	apiUrl = `${window.location.origin}/api`,
): Promise<string> {
	const token = await fetchVoiceInputToken(apiUrl);
	const body = new FormData();
	body.append("file", recording.blob, recording.fileName);
	const response = await fetch(
		`${apiUrl.replace(/\/$/, "")}/kernel/voice/transcribe`,
		{
			method: "POST",
			credentials: "include",
			headers: { Authorization: `Bearer ${token}` },
			body,
		},
	);
	if (!response.ok) {
		const refusal = await response.json().catch(() => null);
		throw voiceTranscriptionHttpFailure(response.status, refusal);
	}
	const text = asRecord(await response.json())?.text;
	if (typeof text !== "string" || !text.trim())
		throw new Error("No speech was detected");
	return text;
}

const INITIAL_STATE: VoiceComposerSnapshot = {
	audioLevel: 0,
	audioHistory: Array.from({ length: VOICE_WAVE_BAR_COUNT }, () => 0),
	connected: false,
	error: null,
	errorCode: null,
	interimTranscript: null,
	phase: "idle",
};

/** Whether this browser can record a voice message for dictation. */
export function dictationSupported(): boolean {
	return (
		typeof window !== "undefined" &&
		typeof MediaRecorder !== "undefined" &&
		typeof navigator.mediaDevices?.getUserMedia === "function"
	);
}

function dispatchVoiceComposerEvent(event: VoiceComposerEvent): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(new CustomEvent("tedix:voice", { detail: event }));
}

export function useComposerDictation(
	onTranscript: (text: string) => void,
): ComposerDictationState {
	const callbackRef = useRef(onTranscript);
	callbackRef.current = onTranscript;
	const controllerRef = useRef<ReturnType<
		typeof createRecordedVoiceComposerController
	> | null>(null);
	const [state, setState] = useState<VoiceComposerSnapshot>(INITIAL_STATE);
	useReloadHold(state.phase !== "idle");

	useEffect(() => {
		const controller = createRecordedVoiceComposerController({
			onTranscript: (text) => callbackRef.current(text),
			onEvent: dispatchVoiceComposerEvent,
			transcribeRecording: transcribeVoiceRecording,
		});
		controllerRef.current = controller;
		const unsubscribe = controller.subscribe(setState);
		return () => {
			unsubscribe();
			controller.dispose();
			controllerRef.current = null;
		};
	}, []);

	const start = useCallback(
		async () => controllerRef.current?.start(),
		[],
	) as () => Promise<void>;
	const stop = useCallback(() => controllerRef.current?.stop(), []);
	const cancel = useCallback(() => controllerRef.current?.cancel(), []);

	return { ...state, cancel, start, stop };
}
