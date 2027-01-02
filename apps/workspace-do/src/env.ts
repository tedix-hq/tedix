import type { LocalFolderEnv } from "@tedix/api-contract/schemas/local-folder";
import type { WorkspaceChatCommand } from "@tedix/api-contract/schemas/workspace-chat-commands";
import type { ModelReasoningEffort } from "@tedix/api-contract/schemas/model-catalog";
import type { WorkspaceChatAttachmentInput } from "@tedix/api-contract/schemas/workspace-files";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type { StartWorkspaceRun } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { WorkspaceModelEnv } from "./model-support";
import type { CommandLocation } from "./workspace-command-summary";

/** Bindings this worker runs with; `worker-configuration.d.ts` is the generated truth. */
export type WorkspaceEnv = Cloudflare.Env &
	WorkspaceModelEnv &
	LocalFolderEnv & {
		/** Set only by the local demo launcher. */
		LOCAL_WORKSPACE_SEED_TOKEN?: string;
	};

export type ActorKind = "user" | "tedi" | "external_agent" | "service";

export function isLocalWorkspaceHost(env: WorkspaceEnv): boolean {
	return (
		env.ENVIRONMENT === "development" && env.TEDIX_LOCAL_DEMO_ENABLED === "true"
	);
}

export interface WorkspaceScope {
	organizationId: string;
	workspaceId: string;
}

export interface ScheduledChatTask {
	id: string;
	dueAt: number;
	/** A trial must still be paused with these saved instructions at intake. */
	trialText?: string;
}

export interface TurnRequest {
	sideChatParentId?: string;
	/** Set only at the authenticated OS chat socket, never by a frame. */
	memberChat?: true;
	/** Caller-supplied for idempotent retries; generated when absent. */
	turnId?: string;
	retryOfTurnId?: string;
	continueOfTurnId?: string;
	resumeWorkItemId?: string;
	resumeReadOfTurnId?: string;
	/** Conversation to continue; null or absent creates one. */
	conversationId?: string | null;
	/** With no `conversationId`: the id a new chat takes, or the chat that has it. */
	newConversationId?: string;
	/** A signed-in person's pick for the first message on a local installation. */
	initialApprovalMode?: ApprovalMode;
	/** The person starts this new chat without memory: nothing is read or kept. */
	withoutMemory?: true;
	actorId: string;
	actorKind: ActorKind;
	text: string;
	/** Internal: this message is a chat control the workspace carries out itself. */
	control?: WorkspaceChatCommand;
	/** Internal: intake already cleared the goal on the interrupted turn. */
	goalClearedAtIntake?: true;
	/**
	 * Internal reply to a decision that denied all the actions it resolved. No
	 * model runs; `reply` replaces the standard sentence.
	 */
	denialAcknowledgment?: true | { reply: string };
	/**
	 * Internal: a turn that runs for a person who did not write it, as its own
	 * turn with service permissions. `schedule` names the task they set; without
	 * it the API runs the turn, for an event they follow or a goal.
	 */
	scheduledTask?: {
		personId: string;
		schedule?: ScheduledChatTask;
		personCreated?: true;
	};
	/** Must name a deployment supported by this runtime. */
	modelId?: string;
	/** The sender's page showed this model as running on their own AI. */
	ownModel?: true;
	reasoningEffort?: ModelReasoningEffort;
	attachments?: WorkspaceChatAttachmentInput[];
	focus?: WorkspaceChatFocus;
	backgroundTask?: StartWorkspaceRun;
	/** Run as this tedi: its persona and recall come from its own object. */
	tediId?: string;
	/**
	 * A signed-in person picked nobody: the workspace's default tedi answers
	 * when it can, otherwise the workspace agent with a line saying why.
	 */
	defaultTedi?: boolean;
	/** The previous answerer handed this turn over; it cannot hand over again. */
	handedFrom?: { tediId: string | null };
	/** Sent while a turn works: wait for the next turn instead of joining it. */
	delivery?: "queue";
	/** The workspace app the person asked from; shown under their message. */
	fromAppId?: string;
	/** The sender's time zone as their browser named it. */
	timeZone?: string;
	/**
	 * An agent run started from this conversation ended: the turn reports it
	 * to the person. It only writes a reply; it runs no code.
	 */
	runReport?: AgentRunRef;
	/** Internal read-only reply to the original request and its background jobs. */
	commandReport?: true;
	/** Internal: an agent test chat that restarts itself during a fixed script. */
	interruptionCheck?: true;
	/**
	 * Internal continuation of a person's request after a checkout opened, or
	 * after its request in Tedix's approvals was answered.
	 */
	checkoutContinuation?: true;
	/** Internal, already scoped to the successful command and the original turn. */
	commandFileRead?: {
		machine: string;
		path: string;
		folder?: string;
		workspace?: string;
	};
	/** Internal candidates from a successful, scoped background discovery. */
	commandInvestigation?: CommandLocation & {
		machine: string;
		paths: string[];
		multiFile?: true;
	};
	/** Internal: the read-only file search a person chose after a blocked start. */
	readOnlyInvestigation?: CommandLocation & { machine: string };
}

/** A run started from a conversation, as its card names it. */
export interface AgentRunRef {
	workItemId: string;
	title: string;
	lessonAttemptId?: string;
}
