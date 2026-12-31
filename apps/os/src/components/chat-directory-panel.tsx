import { ArrowLeft } from "@phosphor-icons/react";
import { CHAT_IMPORT_ENTRY } from "@tedix/api-contract/schemas/chat-import";
import {
	type ComponentProps,
	lazy,
	Suspense,
	useLayoutEffect,
	useRef,
} from "react";
import { ChatSidebar } from "@/components/chat-sidebar";
import { ChatTediListFeed } from "@/components/chat-tedi-thread";
import { Button } from "@/components/kumo/button";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import { germanCopy } from "@/shared/os-copy-de";

const WorkspaceAppRenderer = lazy(async () => ({
	default: (await import("@/components/workspace-app-renderer"))
		.WorkspaceAppRenderer,
}));

export function ChatDirectoryPanel({
	readOnly,
	mobileListOpen,
	desktopListOpen,
	onCloseMobileList,
	topicId,
	onSelectTopic,
	activeConversationId,
	onSelect,
	listRows,
	older,
	onShowArchived,
	listPending,
	personalWorkspace,
	showTediListFeed,
	onTediConversations,
}: {
	readOnly?: boolean;
	mobileListOpen: boolean;
	desktopListOpen: boolean;
	onCloseMobileList: () => void;
	topicId: string | null;
	onSelectTopic: (workspaceId: string) => void;
	activeConversationId: string | null;
	onSelect: ComponentProps<typeof ChatSidebar>["onSelect"];
	listPending: boolean;
	listRows: ComponentProps<typeof ChatSidebar>["extraConversations"];
	older: ComponentProps<typeof ChatSidebar>["older"];
	onShowArchived: ComponentProps<typeof ChatSidebar>["onShowArchived"];
	personalWorkspace: {
		id: string;
		organizationId: string;
		name: string;
		visibility: "private" | "org";
	} | null;
	showTediListFeed: boolean;
	onTediConversations: (conversations: readonly ConversationSummary[]) => void;
}) {
	const back = useRef<HTMLButtonElement>(null);
	useLayoutEffect(() => {
		if (mobileListOpen) back.current?.focus();
	}, [mobileListOpen]);
	return (
		<aside
			id="chat-conversation-directory"
			data-slot="chat-conversation-directory"
			data-focus-ring="inset"
			onKeyDown={(event) => {
				if (
					mobileListOpen &&
					event.key === "Escape" &&
					!event.defaultPrevented
				) {
					event.preventDefault();
					onCloseMobileList();
				}
			}}
			className={`${mobileListOpen ? "block" : "hidden"} ${desktopListOpen ? "md:block" : "md:hidden"} min-h-0 flex-1 overflow-y-auto md:max-h-none md:w-76 md:flex-none md:border-r md:border-kumo-hairline md:px-3 md:py-4`}
		>
			<Button
				aria-label={germanCopy("Return to chat", "Zurück zum Chat")}
				ref={back}
				className="md:hidden"
				onClick={onCloseMobileList}
				size="icon-sm"
				variant="ghost"
			>
				<ArrowLeft aria-hidden />
			</Button>
			<ChatSidebar
				readOnly={readOnly}
				activeConversationId={activeConversationId}
				onSelect={onSelect}
				topicId={topicId}
				onSelectTopic={onSelectTopic}
				extraConversations={listRows}
				older={older}
				onShowArchived={onShowArchived}
				listPending={listPending}
				personalWorkspace={personalWorkspace ?? undefined}
				importAction={
					personalWorkspace ? (
						<Suspense fallback={null}>
							<WorkspaceAppRenderer
								onSelectChat={onSelect}
								manifest={{
									entry: CHAT_IMPORT_ENTRY,
									capabilities: [],
									config: {
										organizationId: personalWorkspace.organizationId,
									},
								}}
							/>
						</Suspense>
					) : null
				}
			/>
			{personalWorkspace && showTediListFeed ? (
				<ChatTediListFeed
					workspaceId={personalWorkspace.id}
					onConversations={onTediConversations}
				/>
			) : null}
		</aside>
	);
}
