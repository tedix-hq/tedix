import type {
	HomeConversation,
	HomeMessage,
	ListHomeConversationsInput,
} from "@tedix/api-contract/schemas/kernel-conversations";
import { osApi } from "@/lib/api";
import {
	conversationMarkdownFilename,
	conversationToMarkdown,
	downloadMarkdownFile,
} from "@/lib/conversation-markdown";
import { formatNumber } from "@/lib/format";
import { pollingBackoff } from "@/lib/polling-backoff";
import { homeConversationsQueryKey } from "@/lib/query-options/home";

/** The org's durable operator thread — implicit, undeletable (contract §6). */
export const MAIN_HOME_CONVERSATION_ID = "home:main";

export const CONVERSATION_TITLE_FALLBACK = "New conversation";

/**
 * Untitled conversations surface their own id as `title` (contract:
 * `title === id` is the "no title" signal), so both a missing title and the
 * id-echo fall back to the placeholder.
 */
export function conversationTitle(conversation: HomeConversation): string {
	const title = conversation.title?.trim();
	if (!title || title === conversation.id) return CONVERSATION_TITLE_FALLBACK;
	return title;
}

export function isPinned(conversation: HomeConversation): boolean {
	return typeof conversation.pinnedAt === "string";
}

/** Most recent activity instant, used for ordering and the row timestamp. */
export function conversationActivityAt(conversation: HomeConversation): string {
	// A rename, pin or archive moves `updatedAt`, so the last message comes first.
	return (
		conversation.lastMessageAt ??
		conversation.updatedAt ??
		conversation.createdAt
	);
}

/**
 * Which overflow actions a conversation offers. `home:main` cannot be deleted
 * (the API refuses with BAD_REQUEST), so its menu hides Delete entirely.
 */
export function conversationMenuActions(conversation: HomeConversation): {
	rename: true;
	pin: "pin" | "unpin";
	archive: "archive" | "restore" | null;
	delete: boolean;
} {
	return {
		rename: true,
		pin: isPinned(conversation) ? "unpin" : "pin",
		archive:
			conversation.id === MAIN_HOME_CONVERSATION_ID
				? null
				: conversation.status === "archived"
					? "restore"
					: "archive",
		delete: conversation.id !== MAIN_HOME_CONVERSATION_ID,
	};
}

const EXPORT_PAGE_LIMIT = 40;
const EXPORT_PAGE_SIZE = 500;
export const CONVERSATION_EXPORT_TRUNCATION_NOTE = `Transcript truncated after ${formatNumber(EXPORT_PAGE_LIMIT * EXPORT_PAGE_SIZE, undefined, "en-US")} messages`;

/** Downloads a Markdown transcript and reports whether more messages remained. */
export async function downloadConversationMarkdown(
	conversationId: string,
	title: string,
) {
	const messages: HomeMessage[] = [];
	let cursor: string | undefined;
	for (let page = 0; page < EXPORT_PAGE_LIMIT; page++) {
		const result = await osApi.kernelRuntime.readMessages({
			conversationId,
			limit: EXPORT_PAGE_SIZE,
			cursor,
		});
		messages.push(...result.messages);
		cursor = result.nextCursor ?? undefined;
		if (!cursor) break;
	}
	const truncated = Boolean(cursor);
	downloadMarkdownFile(
		conversationMarkdownFilename(title),
		conversationToMarkdown(
			title,
			messages,
			truncated ? CONVERSATION_EXPORT_TRUNCATION_NOTE : undefined,
		),
	);
	return truncated;
}

const CONVERSATIONS_PAGE_LIMIT = 50;
function conversationListInput({
	workspaceId,
	includeArchived = false,
	search,
	pageParam,
	excludeAutomated = false,
}: {
	workspaceId?: string;
	includeArchived?: boolean;
	search?: string;
	pageParam?: string;
	excludeAutomated?: boolean;
}): ListHomeConversationsInput {
	return {
		limit: CONVERSATIONS_PAGE_LIMIT,
		...(pageParam ? { cursor: pageParam } : {}),
		workspaceId,
		includeArchived,
		...(excludeAutomated ? { excludeAutomated } : {}),
		search: search?.trim() || undefined,
	};
}
/**
 * One cache contract for every conversation-list reader. TanStack Query does
 * not permit a finite query and an infinite query to share a key: the former
 * stores one page while the latter reads `{ pages, pageParams }`. Keeping the
 * options together makes the workspace header -> list transition cache-safe.
 */
export function conversationListQueryOptions(
	workspaceId?: string,
	includeArchived = false,
	search?: string,
	excludeAutomated = false,
) {
	const normalizedSearch = search?.trim() || undefined;
	return {
		queryKey: homeConversationsQueryKey(
			workspaceId,
			includeArchived,
			normalizedSearch,
			excludeAutomated,
		),
		queryFn: ({ pageParam }: { pageParam: string | undefined }) =>
			osApi.kernelRuntime.listConversations(
				conversationListInput({
					pageParam,
					workspaceId,
					includeArchived,
					search: normalizedSearch,
					excludeAutomated,
				}),
			),
		initialPageParam: undefined as string | undefined,
		// The Cap'n stream covers the FOLLOWED conversation's run-free markers;
		// edits to every other row still arrive only through the canonical read.
		refetchInterval: (query: Parameters<typeof pollingBackoff>[0]) =>
			pollingBackoff(query, 15_000, 120_000),
		refetchIntervalInBackground: false,
		// The composite keyset cursor is opaque to the UI; pass it back verbatim.
		getNextPageParam: (lastPage: { nextCursor?: string | null }) =>
			lastPage.nextCursor ?? undefined,
	};
}
