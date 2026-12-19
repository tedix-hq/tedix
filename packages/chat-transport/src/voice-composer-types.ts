export type VoiceComposerErrorCode =
	| "permission_denied"
	| "device_unavailable"
	| "device_busy"
	| "connection_timeout"
	| "transcription_timeout"
	| "empty_transcript"
	| "recording_too_large"
	| "credits_used_up"
	| "service_unavailable";

export type VoiceComposerEventName =
	| "connecting"
	| "recording"
	| "transcribing"
	| "transcript_received"
	| "cancelled"
	| "failed";

export interface VoiceComposerEvent {
	name: VoiceComposerEventName;
	durationMs: number;
	errorCode?: VoiceComposerErrorCode;
}

export type VoiceComposerPhase =
	| "idle"
	| "connecting"
	| "recording"
	| "transcribing";

export interface VoiceComposerSnapshot {
	audioLevel: number;
	audioHistory: number[];
	connected: boolean;
	error: string | null;
	errorCode: VoiceComposerErrorCode | null;
	interimTranscript: string | null;
	phase: VoiceComposerPhase;
}
