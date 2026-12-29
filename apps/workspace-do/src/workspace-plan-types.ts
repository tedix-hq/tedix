import type { Message } from "@earendil-works/pi-ai";
import type { ModelReasoningEffort } from "@tedix/api-contract/schemas/model-catalog";
import type { Actor } from "@tedix/agent-governance/types";
import type { WorkspaceImageAttachment } from "./attachments";
import type { ActorKind, WorkspaceScope } from "./env";

/** What one turn needs that does not change while it runs. */
export interface TurnPlan {
	scope: WorkspaceScope;
	turnId: string;
	conversationId: string;
	actor: Actor;
	actorKind: ActorKind;
	/** The guest tedi the turn runs as; its monthly credit cap applies. */
	tediId?: string;
	/**
	 * Sign-in subject of the member who sent the turn; their monthly credit
	 * cap applies. Absent when a tedi, an agent or a service sent it.
	 */
	memberId?: string;
	/** An agent test chat's restart check: its fixed script replaces the model's code. */
	interruptionCheck?: true;
	systemPrompt: string;
	/**
	 * A model on the person's own computer answers, with short instructions and
	 * few tools. It reads the current time with the person's message.
	 */
	smallModel?: { currentTime: string; chatOnly: boolean };
	priorSummary?: string | null;
	history: Message[];
	/** Negative history offsets of tool results from this request's linked turns. */
	outcomeOffsets?: number[];
	userText: string;
	imageAttachments?: WorkspaceImageAttachment[];
	modelId?: string;
	reasoningEffort?: ModelReasoningEffort;
	/** Where the organization's own gateway takes this turn's model, if it does. */
	gatewayBaseUrl?: string;
	/** The organization's own Workers AI key pays this turn's model. */
	ownKey?: boolean;
	requireOwn?: boolean;
	supportsImages?: boolean;
}
