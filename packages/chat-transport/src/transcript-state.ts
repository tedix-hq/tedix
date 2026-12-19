import type { ChatRuntimePhase } from "./runtime-frames";
import type { TenantToolLabels } from "./tool-labels";

export type TranscriptActivityStatus = "running" | "completed" | "error";

export interface TranscriptActivity {
	/** Tool call id from the runtime, or a synthetic key when it is missing. */
	id: string;
	toolName: string;
	status: TranscriptActivityStatus;
	startedAt: number;
	finishedAt?: number;
	args?: unknown;
	result?: unknown;
	error?: string;
	/** Assistant text length when the activity started — groups adjacent tools. */
	textOffset: number;
	/**
	 * The tenant's past-tense words for this tool. Absent unless the tenant
	 * authored them; never derived from `toolName`.
	 */
	displayLabel?: string;
	/** The tenant's present-tense words, shown while the tool runs. */
	pendingLabel?: string;
	/**
	 * Whole code points of tool input streamed so far. Drives a typing
	 * indicator; the text it counts never reaches this model.
	 */
	inputChars?: number;
}

export interface TranscriptTurn {
	id: string;
	role: "user" | "assistant";
	text: string;
	activities: TranscriptActivity[];
	phase?: ChatRuntimePhase;
	phaseDetail?: string;
	reasoning?: string;
	finalized: boolean;
	error?: string;
	/** How the turn reached `finalized`. */
	finalizedBy?: "done" | "error" | "history";
	startedAt: number;
	/** Wall-clock time of the last frame that touched this turn. */
	lastFrameAt?: number;
}

export interface TranscriptState {
	conversationId: string | null;
	turns: TranscriptTurn[];
	/** Tenant-published tool labels. Configuration, so it survives a reset. */
	toolLabels: TenantToolLabels;
}

export type TranscriptAction =
	| { type: "reset"; conversationId?: string | null }
	| { type: "user"; id?: string; text: string; at?: number }
	| { type: "assistant_start"; id?: string; at?: number }
	| {
			type: "history";
			turns: Array<{
				id?: string;
				role: "user" | "assistant";
				text: string;
				activities?: TranscriptActivity[];
			}>;
	  }
	| { type: "frame"; event: Record<string, unknown>; at?: number }
	| { type: "fail"; message: string; at?: number };
