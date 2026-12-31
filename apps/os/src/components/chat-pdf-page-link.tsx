import type { WorkspaceChatFileLocation } from "@tedix/api-contract/schemas/workspace-files";
import {
	createContext,
	lazy,
	type MouseEvent,
	type ReactNode,
	Suspense,
	useContext,
	useState,
} from "react";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Link } from "@/components/kumo/link";
import { LoadingArea } from "@/components/loading-area";
import type { ChatTurn } from "@/lib/workspace-chat-state-types";
import { isPlainPrimaryClick } from "./chat-markdown-links";

const SavedFileView = lazy(async () => ({
	default: (await import("@/components/saved-file-view")).SavedFileView,
}));
const WorkspaceFilePreview = lazy(async () => ({
	default: (await import("@/components/workspace-file-preview"))
		.WorkspaceFilePreview,
}));

type ChatUploads = {
	workspaceId: string;
	turns: readonly Pick<
		ChatTurn,
		"attachments" | "attachmentSeq" | "conversationId"
	>[];
};

/** The open chat, whose uploads are kept in the chat and not in Files. */
export const ChatUploadsContext = createContext<ChatUploads | null>(null);

function chatUpload(
	chat: ChatUploads | null,
	outputId: string,
): WorkspaceChatFileLocation | undefined {
	for (const turn of chat?.turns ?? [])
		if (
			turn.attachmentSeq &&
			turn.attachments?.some(
				(file) => file.chatOnly && file.outputId === outputId,
			)
		)
			return { conversationId: turn.conversationId, seq: turn.attachmentSeq };
}

/**
 * A page an answer names. It opens the PDF at that page over the chat, so
 * closing it leads back to the answer, on a phone too.
 */
export function PdfPageLink({
	href,
	outputId,
	page,
	children,
}: {
	href: string;
	outputId: string;
	page: number;
	children?: ReactNode;
}) {
	const uploads = useContext(ChatUploadsContext);
	const chat = chatUpload(uploads, outputId);
	const [open, setOpen] = useState(false);
	const address =
		uploads && chat
			? `/workspace/${encodeURIComponent(uploads.workspaceId)}?${new URLSearchParams(
					{
						pane: "chat",
						conversation: chat.conversationId,
						chatFile: `${outputId}:${chat.seq}`,
						page: String(page),
					},
				)}`
			: href;
	return (
		<>
			<Link
				variant="prose"
				render={<a href={address} />}
				onClick={(event: MouseEvent<HTMLAnchorElement>) => {
					if (!isPlainPrimaryClick(event)) return;
					event.preventDefault();
					setOpen(true);
				}}
			>
				{children}
			</Link>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent size="xl">
					<DialogHeader>
						<DialogTitle>Page {page}</DialogTitle>
					</DialogHeader>
					<Suspense
						fallback={<LoadingArea className="h-60" label="Loading file" />}
					>
						{uploads && chat ? (
							<WorkspaceFilePreview
								workspaceId={uploads.workspaceId}
								resourceId={outputId}
								chat={chat}
								page={page}
							/>
						) : (
							<SavedFileView outputId={outputId} page={page} />
						)}
					</Suspense>
				</DialogContent>
			</Dialog>
		</>
	);
}
