import type { WorkspaceChatAttachmentInput } from "@tedix/api-contract/schemas/workspace-files";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type { StartWorkspaceRun } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { WorkspaceModelEnv } from "./model-support";
import type { CommandLocation } from "./workspace-command-summary";

/** Bindings this worker runs with; `worker-configuration.d.ts` is the generated truth. */
export type WorkspaceEnv = Cloudflare.Env &
	WorkspaceModelEnv & {
		/** Set only by the local demo launcher. */
		LOCAL_WORKSPACE_SEED_TOKEN?: string;
		/** JSON pair [organizationId, workspaceId] selected for the conversation pilot. */
		WORKSPACE_CONVERSATION_PILOT?: string;
		/** Exact JSON pair [organizationId, workspaceId]; unset outside the Pi pilot. */
		WORKSPACE_PI_DURABLE_PILOT?: string;
		/** JSON pair [organizationId, workspaceId] selected for the feed owner-store pilot. */
		WORKSPACE_FEED_PILOT?: string;
		/** JSON pair [organizationId, workspaceId] selected for the calendar owner-store pilot. */
		WORKSPACE_CALENDAR_PILOT?: string;
		/** Installation operator opt-in for one `organization/workspace`, or one organization for all its workspaces, after all callers are deployed. */
		WORKSPACE_SKILL_COLLABORATION_PILOT?: string;
		/** Organization ID whose tedi memory an operator may move to its owner store. */
		TEDI_MEMORY_OWNER_PILOT?: string;
	};

export type ActorKind = "user" | "tedi" | "external_agent" | "service";

export interface WorkspaceScope {
	organizationId: string;
	workspaceId: string;
}

/** Set to `all`, `[organizationId]` or `[organizationId, workspaceId]`; empty is off. */
export function usesWorkspacePiPilot(
	env: WorkspaceEnv,
	scope: WorkspaceScope,
): boolean {
	const pilot = env.WORKSPACE_PI_DURABLE_PILOT;
	return (
		pilot === "all" ||
		pilot === JSON.stringify([scope.organizationId]) ||
		pilot === JSON.stringify([scope.organizationId, scope.workspaceId])
	);
}

export interface TurnRequest {
	/** Set only at the authenticated OS chat socket, never by a frame. */
	memberChat?: true;
	/** Caller-supplied for idempotent retries; generated when absent. */
	turnId?: string;
	retryOfTurnId?: string;
	continueOfTurnId?: string;
	resumeWorkItemId?: string;
	/** Conversation to continue; null or absent creates one. */
	conversationId?: string | null;
	actorId: string;
	actorKind: ActorKind;
	text: string;
	/** Internal alarm delivery. Wait for a separate turn with service permissions. */
	scheduledTask?: { id: string; dueAt: number };
	/** Must name a deployment supported by this runtime. */
	modelId?: string;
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
	/** The workspace app the person asked from; shown under their message. */
	fromAppId?: string;
	/** Force the turn into its own facet (long or risky work). */
	isolate?: boolean;
	/**
	 * An agent run started from this conversation ended: the turn reports it
	 * to the person. It only writes a reply; it runs no code.
	 */
	runReport?: AgentRunRef;
	/** Internal read-only reply to the original request and its background jobs. */
	commandReport?: true;
	/** Internal continuation of a person's request after a checkout opens. */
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
