import { ImportedChatMarkdown } from "@/components/chat-markdown";
import { Link } from "@/components/kumo/link";
import { validateChatSearch } from "@/lib/canvas-search";
import {
	parseTediChatConversationId,
	tediChatConversationId,
} from "@/lib/chat-tedi-conversations";
import { optionalUuidSearchParam } from "@/lib/route-params";

const BARE_CONVERSATION_ID = /^[A-Za-z0-9_-]{1,48}$/;

/**
 * The in-app address of a link to one of this site's chats, or null for every
 * other destination. Imported text is untrusted, so the address is rebuilt
 * from the two chat parameters.
 */
function importedChatHref(destination: string, origin: string): string | null {
	const path = destination.startsWith(`${origin}/`)
		? destination.slice(origin.length)
		: destination;
	// A copied earlier chat says where its approvals are still answered.
	if (path === "/work?tab=needs-you&type=approvals") return path;
	if (!path.startsWith("/chat?") || path.includes("#")) return null;
	const params = new URLSearchParams(path.slice("/chat?".length));
	const keys = [...params.keys()];
	if (
		new Set(keys).size !== keys.length ||
		keys.some((key) => key !== "workspace" && key !== "conversation")
	)
		return null;
	let conversation = params.get("conversation");
	if (!conversation) return null;
	const workspaceParam = params.get("workspace");
	const workspace = optionalUuidSearchParam(workspaceParam ?? undefined);
	if (workspaceParam !== null && !workspace) return null;
	// A workspace beside a plain id names a chat of that workspace.
	if (workspace && BARE_CONVERSATION_ID.test(conversation))
		conversation = tediChatConversationId(workspace, conversation);
	const tediChat = parseTediChatConversationId(conversation);
	if (tediChat && workspace && tediChat.workspaceId !== workspace) return null;
	if (validateChatSearch({ conversation }).conversation !== conversation)
		return null;
	return `/chat?${new URLSearchParams({
		...(workspace ? { workspace } : {}),
		conversation,
	})}`;
}

export function ImportedChatReply({ text }: { text: string }) {
	return (
		<ImportedChatMarkdown
			content={text}
			chatHref={(destination) =>
				importedChatHref(destination, window.location.origin)
			}
		/>
	);
}

/** Opens another part of a conversation that was saved as several chats. */
export function ImportedPartLink({
	workspaceId,
	conversationId,
	children,
}: {
	workspaceId: string;
	conversationId: string;
	children: string;
}) {
	return (
		<Link
			href={`/chat?${new URLSearchParams({
				workspace: workspaceId,
				conversation: tediChatConversationId(workspaceId, conversationId),
			})}`}
		>
			{children}
		</Link>
	);
}
