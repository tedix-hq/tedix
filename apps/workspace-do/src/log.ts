/**
 * Diagnostic lines for a workspace object: why a chat socket closed, what a
 * handler caught, and what the object held when it woke. Counts, sizes and
 * identifiers only; never message text, file content or credentials.
 */
import { createLogger } from "@tedix/worker-kit/logger";

export type WorkspaceLogFields = {
	/** The Durable Object id, which Cloudflare's own logs also carry. */
	objectId: string;
	workspaceId: string;
	/** The reference shown under Details in chat. */
	traceId: string;
	turnId: string;
	/** The tool a failed chat step called, such as `views.show`. */
	step: string;
	/** The code path that wrote the line. */
	where: string;
	/** A closed reason class, never free text from a person or a model. */
	reason: string;
	frameType: string;
	closeCode: number;
	wasClean: boolean;
	/** Chat sockets attached to the object. */
	sockets: number;
	/** Turns by stored status. */
	turns: { [status: string]: number };
	latestSeq: number;
	cursor: number;
	replayEvents: number;
	replayBytes: number;
	/** The replay stopped at its size budget; the client asks for the rest. */
	replayMore: boolean;
	historyMessages: number;
	imageAttachments: number;
	historyBytes: number;
	piEntries: number;
	piMessages: number;
	scriptPendingMs: number;
	scriptLogChars: number;
	scriptResultChars: number;
	coldWake: boolean;
	interrupted: number;
	retryCount: number;
	durationMs: number;
	stage: string;
	tediLookupMs: number;
	memoryAccessMs: number;
	profileRpcMs: number;
	systemBytes: number;
	sourceBytes: Record<string, number>;
	inputTokens: number | null;
	/** From the start of a turn to the model call, then to its first answer text. */
	modelCalledMs: number | null;
	firstTextMs: number | null;
	/** From the start of a turn until its plan was ready. */
	planMs: number | null;
	/** From the start of the reply's run: opened, access checked, call allowed. */
	readyMs: number | null;
	checkedMs: number | null;
	admittedMs: number | null;
	cachedInputTokens: number | null;
	cacheWriteTokens: number | null;
	usagePartial: boolean | null;
	accessMs: number;
	helloMs: number;
	queuedAt: number;
	lagMs: number;
};

export const workspaceLog = createLogger<WorkspaceLogFields>({
	component: "workspace.object",
});
