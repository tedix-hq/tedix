import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import {
	hasWords,
	searchPhraseMatcher,
} from "@tedix/api-contract/utils/search-words";
import type { KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";
import { nonNullRecord } from "../kernel/runtime-shared";

export function emptyKernelRunSet(input: {
	conversationId: string;
	organizationId: string;
}): HomeRunSet {
	return {
		activeRunIds: [],
		approvalMirrors: {},
		conversationId: input.conversationId,
		organizationId: input.organizationId,
		runs: [],
		updatedAt: null,
		metadata: {
			source: "kernelRuntime.readRunSet",
		},
	};
}

export function kernelConversationMatchesInput(
	conversation: Pick<
		HomeConversation,
		"id" | "title" | "channel" | "workspaceId"
	>,
	input: {
		channel?: string;
		search?: string;
		workspaceId?: string;
	},
): boolean {
	if (input.workspaceId && conversation.workspaceId !== input.workspaceId)
		return false;
	if (input.channel && conversation.channel !== input.channel) return false;
	if (input.search) {
		const typed = input.search;
		const find = searchPhraseMatcher(typed);
		return [conversation.id, conversation.title, conversation.channel].some(
			(text) => text && (hasWords(text, typed) || find(text)),
		);
	}
	return true;
}

export function isHomeMessageEvent(row: KernelRuntimeEvent): boolean {
	if (row.kind !== "message.received" && row.kind !== "message.completed") {
		return false;
	}
	// Kernel-internal inbox-wake prompts ("[System: N delegated task(s)
	// completed — summarize…]") are machinery, not operator conversation: the
	// wake either delivers its update as a normal assistant message or completes
	// as a quiet no-op. Surfacing the synthetic prompt renders a user-role
	// message that may never receive a reply — indistinguishable from a hang.
	if (row.kind === "message.received") {
		const payload = nonNullRecord(row.payload);
		const metadata = nonNullRecord(payload?.metadata);
		if (metadata?.dispatchMode === "kernel-inbox-wake") return false;
	}
	if (row.kind === "message.completed") {
		const payload = nonNullRecord(row.payload);
		const metadata = nonNullRecord(payload?.metadata);
		// Per-assignment completions drive the live coordination panel and event
		// ledger. The settled plan publishes one parent synthesis; surfacing every
		// branch as a separate chat answer makes Home look fragmented and forces
		// the operator to ask for reconciliation manually.
		if (metadata?.source === "kernelRuntime.planAssignmentCompletion") {
			return false;
		}
	}
	return true;
}
