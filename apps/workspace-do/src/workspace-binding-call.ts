import type { WorkspaceFileState } from "@tedix/api-contract/schemas/workspace-file-action";
import type {
	ApprovalMode,
	ReadOnlyCommandPattern,
} from "@tedix/api-contract/schemas/workspace-agent-access";
import type { WorkspaceImageAttachment } from "./attachments";
import type { ActorKind, WorkspaceScope } from "./env";

/** The tedi a turn handed the conversation to, kept until the turn ends. */
export interface HandOff {
	tediId: string;
	name: string;
	/** Who handed it: the answering tedi's name or the workspace agent. */
	from: string;
	note: string;
}

export interface TurnPolicy {
	/** A signed-in person sent it themself, not from an app. */
	personSent: boolean;
	machineAccess: boolean;
	mode: ApprovalMode;
	backgroundMode?: ApprovalMode;
	/** Someone other than the sender can open the workspace. */
	shared: boolean;
	readOnlyCommands?: ReadOnlyCommandPattern[];
}

/** What a call is answered when its code run is not the one the turn waits for. */
export const ENDED_CODE_RUN_ERROR =
	"Not done: this code run has ended, so its calls are no longer accepted. This call changed nothing.";

export interface BindingTurn {
	turnId: string;
	runId?: string;
	callKey?: string;
	conversationId: string;
	actor: { id: string; kind: ActorKind };
	tediId?: string | null;
}

export interface WorkspaceCodeRun {
	id: string;
	supportsImages: boolean;
	files: Array<() => Promise<string>>;
	imageAttachments: WorkspaceImageAttachment[];
}

export type InvokeBinding = (
	scope: WorkspaceScope,
	turn: BindingTurn,
	binding: string,
	method: string,
	args: unknown[],
	approvalRequestId?: string,
	/** The person decided this call: it runs or fails, it never stages. */
	decided?: boolean,
	fileActionExpected?: WorkspaceFileState,
	replayStepId?: string,
) => Promise<
	| { ok: true; value: unknown }
	| {
			ok: false;
			error: string;
			unknown?: true;
			/** The approval this call waits for: its script pauses at it. */
			held?: string;
	  }
>;

/** What the sandbox gets for one call. */
export type ScriptReply =
	| { held: true }
	| ((
			| { ok: true; value: unknown }
			| { ok: false; error: string; unknown?: true }
	  ) & {
			/** Its place among the script's replies, the same on every replay. */
			order?: number;
			/** When it was first given: the script's clock moves to it. */
			at?: number;
	  });
