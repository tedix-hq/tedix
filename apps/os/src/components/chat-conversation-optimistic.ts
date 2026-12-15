import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import type { QueryClient } from "@tanstack/react-query";
import { homeConversationsQueryKey } from "@/lib/query-options/home";

/**
 * The paged shape `useInfiniteQuery` holds for this key. Declared locally and
 * narrowly: the patch only ever rewrites conversation rows, so it must not
 * depend on (or accidentally rebuild) the cursor plumbing around them.
 */
type ConversationPages = {
	pages: Array<{
		conversations: HomeConversation[];
		nextCursor?: string | null;
	}>;
	pageParams: unknown[];
};

/**
 * Rewrite ONE conversation across every loaded page.
 *
 * Returns the SAME reference when the id is not loaded, which is what makes the
 * optimistic write a no-op rather than a fabricated row: a conversation the
 * cache has never seen cannot be synthesized here (the row carries timestamps,
 * origin and metadata this call site does not have), so the mutation falls back
 * to the invalidate it already did.
 */
function patchConversationPages(
	data: ConversationPages | undefined,
	conversationId: string,
	patch: (conversation: HomeConversation) => HomeConversation,
): ConversationPages | undefined {
	if (data === undefined) return data;
	let changed = false;
	const pages = data.pages.map((page) => {
		const index = page.conversations.findIndex(
			(conversation) => conversation.id === conversationId,
		);
		if (index < 0) return page;
		changed = true;
		const conversations = page.conversations.map((conversation, at) =>
			at === index ? patch(conversation) : conversation,
		);
		return { ...page, conversations };
	});
	return changed ? { ...data, pages } : data;
}

/**
 * Optimistic pin/unpin. `pinnedAt` is the contract's pinned marker (`isPinned`
 * tests for a string), so unpinning writes null rather than deleting the key —
 * an absent field and an explicit null must read identically here and in the
 * server's echo.
 */
export function pinnedConversationPatch(
	pinned: boolean,
	at: string,
): (conversation: HomeConversation) => HomeConversation {
	return (conversation) => ({ ...conversation, pinnedAt: pinned ? at : null });
}

/** What `onMutate` hands `onError` so a rejection can be undone exactly. */
export type OptimisticConversationContext = {
	previous: ConversationPages | undefined;
	queryKey: ReturnType<typeof homeConversationsQueryKey>;
};

/**
 * Apply a reversible conversation edit locally, returning the snapshot that
 * undoes it.
 *
 * Cancelling first is load-bearing: an in-flight list refetch would land AFTER
 * the local write and overwrite it with the pre-mutation server state, so the
 * optimistic value would flicker away while the mutation was still succeeding.
 */
export async function beginOptimisticConversationPatch(
	queryClient: QueryClient,
	conversationId: string,
	patch: (conversation: HomeConversation) => HomeConversation,
	workspaceId?: string,
	includeArchived = false,
	search?: string,
	excludeAutomated = false,
): Promise<OptimisticConversationContext> {
	const queryKey = homeConversationsQueryKey(
		workspaceId,
		includeArchived,
		search,
		excludeAutomated,
	);
	await queryClient.cancelQueries({ queryKey });
	const previous = queryClient.getQueryData<ConversationPages>(queryKey);
	queryClient.setQueryData<ConversationPages>(queryKey, (current) =>
		patchConversationPages(current, conversationId, patch),
	);
	return { previous, queryKey };
}

/**
 * Undo by SNAPSHOT restore, not by inverse patch: an inverse would silently
 * drop any concurrent write that landed between `onMutate` and `onError`.
 */
export function rollbackOptimisticConversationPatch(
	queryClient: QueryClient,
	context: OptimisticConversationContext,
): void {
	if (context.previous === undefined) return;
	queryClient.setQueryData(context.queryKey, context.previous);
}
