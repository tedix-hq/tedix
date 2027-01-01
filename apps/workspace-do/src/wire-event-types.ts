import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type { WorkspaceChatAttachment } from "@tedix/api-contract/schemas/workspace-files";
import type { StagedWorkDestination } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { StagedSheetDiff } from "./staged-change-review";

export type AuthorKind = "person" | "tedi";

/** What the review card shows for one staged change. */
export interface StagedCard {
	kind: "output" | "work" | "file_action";
	/** Nothing decided by then expires, and nothing is applied. */
	expiresAt: string;
	/** What saving the sheet changes, in place of `diff`. */
	sheet?: StagedSheetDiff;
	/** Lines the staged file adds and removes, at most a few of each. */
	diff?: {
		added: string[];
		removed: string[];
		moreAdded?: number;
		moreRemoved?: number;
	};
	/** A new sheet's first rows, in place of `diff`. */
	table?: {
		columns: string[];
		rows: string[][];
		moreRows?: number;
		moreColumns?: number;
		moreTabs?: number;
	};
	/** It stands in the document itself, as suggestions people can decide there. */
	suggested?: true;
	/** The staged change this one builds on. */
	dependsOn?: string;
	/** The actual destination and assignee for a new Work Item. */
	work?: StagedWorkDestination;
}

/** Sequence and context shared by ledger replay and the live view. */
export interface WireEventBase {
	/** Object-wide, monotonic, never reused. */
	seq: number;
	at: string;
	conversationId: string;
	turnId?: string;
}

export interface TurnUsage {
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens?: number;
	partial?: boolean;
	/** Governed-rate price of the finished turn, in US dollars. */
	costUsd?: number;
	/** Why the finished turn has no price; set exactly when `costUsd` is absent. */
	costUnavailable?: string;
}

/** What finished replies have used so far, summed from their `assistant.done` usage. */
export interface UsageTotals {
	inputTokens: number;
	outputTokens: number;
	/** Sum of the priced replies, in US dollars; absent when none has a price. */
	costUsd?: number;
	/** Replies with usage but no price, so `costUsd` covers only part of it. */
	unpricedReplies?: number;
}

/** A message sent to a working turn, as each of its events repeats it. */
export interface QueuedMessageBody {
	turnId: string;
	messageId: string;
	text: string;
	displayText?: string;
	attachments?: WorkspaceChatAttachment[];
	focus?: WorkspaceChatFocus;
	authorId: string;
	authorKind: AuthorKind;
	/** The workspace app the person asked from. */
	fromAppId?: string;
	/** It waits for the next turn; the working one does not read it. */
	delivery?: "queue";
}
