type Harness = "claude-code" | "codex" | "opencode" | "devin";
type CaptureStatus = "captured" | "pending" | "skipped" | "missing";

export interface Counts {
	prompts: number;
	turns: number;
}

export interface LocalChat {
	harness: Harness;
	sessionKey: string;
	updatedAt: string;
	transcript: Counts;
	skipReason?: string;
}

export interface StoredEvent {
	harness: string;
	sessionKey: string;
	kind: "prompt" | "turn";
}

export interface CaptureCheckRow extends LocalChat {
	status: CaptureStatus;
	reason?: string;
	stored: Counts;
	pending: Counts;
}

export interface CaptureCheckReport {
	since: string;
	through: string;
	chats: CaptureCheckRow[];
	note?: string;
}
