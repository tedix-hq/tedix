import { EntityAvatar } from "@/shared/entity-avatar";
import { ArrowsOut, ChatCircle, FolderOpen } from "@phosphor-icons/react";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { CanvasPresence } from "@/components/canvas-presence";
import { workspaceShortcutLabel } from "@/components/canvas-workpiece-tabs";
import { CanvasWorkspaceControls } from "@/components/canvas-workspace-controls";
import { ApprovalNotifications } from "@/components/approval-notifications";
import { ShellPageChrome } from "@/components/kumo/page-shell";
import {
	WorkspaceItemRenameInput,
	type WorkspaceMenuItem,
} from "@/components/workspace-item-menu";
import { Toolbar } from "@/components/kumo/toolbar";
import { WORKSPACE_OUTPUTS_PANEL_ID } from "@/components/workspace-outputs-panel";
import {
	WORKSPACE_CHAT_PANE_ID,
	type canvasColumnView,
} from "./canvas-layout-state";
import {
	useEffect,
	useRef,
	type SetStateAction,
	type Dispatch,
	type ReactNode,
} from "react";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";
import type { useWorkspacePresence } from "@/lib/workspace-presence";
import type { CanvasDocSelection } from "@/lib/canvas-search";
import type { useWorkspaceUnread } from "@/lib/workspace-unread";
import type { useCanvasWorkpieceEditor } from "./use-canvas-workpiece-editor";

function WorkspaceBreadcrumbTitle({
	item,
	workspaceId,
	renaming,
	onRenameChange,
}: {
	item: WorkspaceMenuItem;
	workspaceId: string;
	renaming: boolean;
	onRenameChange: (renaming: boolean) => void;
}) {
	const title = useRef<HTMLSpanElement>(null);
	const restoreFocus = useRef(false);
	useEffect(() => {
		if (renaming || !restoreFocus.current) return;
		restoreFocus.current = false;
		title.current?.focus();
	}, [renaming]);
	return renaming ? (
		<WorkspaceItemRenameInput
			item={item}
			workspaceId={workspaceId}
			onFinish={(restore) => {
				restoreFocus.current = restore;
				onRenameChange(false);
			}}
		/>
	) : (
		<span
			ref={title}
			className="block max-w-full truncate"
			title={item.title}
			role="button"
			aria-label={`Rename ${item.title}`}
			tabIndex={0}
			onDoubleClick={() => onRenameChange(true)}
			onKeyDown={(event) => {
				if (event.key === "Enter" || event.key === "F2") {
					event.preventDefault();
					onRenameChange(true);
				}
			}}
		>
			{item.title}
		</span>
	);
}

export function CanvasHeader({
	chatCollapsed,
	toggleChatCollapsed,
	outputsPanelExpanded,
	activeConversationId,
	renamingItemKey,
	setRenamingItemKey,
	selectedWorkspace,
	workspaceId,
	selectWorkspace,
	selectedApp,
	selectedOutput,
	workspaceParticipants,
	openOutputsPanelItem,
	changeOutputsPanelExpanded,
	enterFocusMode,
	canvasView,
	stageOpen,
	unread,
	breadcrumbTitle,
	breadcrumbItem,
	breadcrumbItemKey,
	selectedShareItem,
	workspaceMenuItems,
}: {
	chatCollapsed: boolean;
	toggleChatCollapsed: () => void;
	outputsPanelExpanded: boolean;
	activeConversationId: string | null;
	renamingItemKey: string | null;
	setRenamingItemKey: Dispatch<SetStateAction<string | null>>;
	selectedWorkspace: ReturnType<
		typeof useCanvasWorkspaceData
	>["selectedWorkspace"];
	workspaceId: string | null;
	selectWorkspace: (nextWorkspaceId?: string) => void;
	selectedApp: ReturnType<typeof useCanvasWorkspaceData>["selectedApp"];
	selectedOutput: ReturnType<typeof useCanvasWorkspaceData>["selectedOutput"];
	workspaceParticipants: ReturnType<typeof useWorkspacePresence>;
	openOutputsPanelItem: (doc: CanvasDocSelection) => void;
	changeOutputsPanelExpanded: (expanded: boolean) => void;
	enterFocusMode: () => void;
	canvasView: ReturnType<typeof canvasColumnView>;
	stageOpen: boolean;
	unread: ReturnType<typeof useWorkspaceUnread>["unread"];
	breadcrumbTitle: string | undefined;
	breadcrumbItem: WorkspaceMenuItem | undefined;
	breadcrumbItemKey: string | undefined;
	selectedShareItem: ReturnType<
		typeof useCanvasWorkpieceEditor
	>["selectedShareItem"];
	workspaceMenuItems: ReactNode;
}) {
	const itemTitle =
		workspaceId && breadcrumbItem && breadcrumbItemKey ? (
			<WorkspaceBreadcrumbTitle
				key={breadcrumbItemKey}
				item={breadcrumbItem}
				workspaceId={workspaceId}
				renaming={renamingItemKey === breadcrumbItemKey}
				onRenameChange={(renaming) =>
					setRenamingItemKey(renaming ? breadcrumbItemKey : null)
				}
			/>
		) : undefined;
	return (
		<ShellPageChrome
			breadcrumbs={[
				{ label: "Workspaces", href: "/workspaces" },
				{
					label: selectedWorkspace?.name ?? "Workspace",
					href:
						selectedWorkspace && breadcrumbTitle
							? `/workspace/${selectedWorkspace.id}`
							: undefined,
				},
				...(breadcrumbTitle
					? [{ label: breadcrumbTitle, content: itemTitle }]
					: []),
			]}
			leading={
				selectedWorkspace ? (
					<EntityAvatar
						id={selectedWorkspace.id}
						name={selectedWorkspace.name}
						role={
							selectedWorkspace.visibility === "private" ? "private" : undefined
						}
						image={selectedWorkspace.iconUrl}
						imageFit="contain"
						kind="workspace"
						className="size-6 shrink-0 rounded-md max-sm:hidden"
					/>
				) : null
			}
			actions={
				<>
					<CanvasPresence
						participants={workspaceParticipants}
						onOpenDoc={openOutputsPanelItem}
						openItem={
							selectedApp
								? { kind: "gadget", label: selectedApp.name }
								: selectedOutput
									? { kind: "output", label: selectedOutput.title }
									: null
						}
					/>
					{/* Activity and approvals: their one entry point. */}
					<ApprovalNotifications
						conversationId={activeConversationId}
						workspaceId={workspaceId}
					/>
					{/* Phones switch panes from the bottom switcher. */}
					<Toolbar
						aria-label="Workspace panes"
						className="canvas-pane-toolbar"
						size="sm"
					>
						{stageOpen ? (
							<Toolbar.Button
								aria-controls={WORKSPACE_CHAT_PANE_ID}
								aria-expanded={!chatCollapsed}
								aria-label={
									chatCollapsed && unread?.chat
										? `Show chat, ${unread.chat} unread`
										: chatCollapsed
											? "Show chat"
											: "Hide chat"
								}
								className="canvas-chat-toggle"
								icon={
									<ChatCircle
										size={16}
										weight={chatCollapsed && unread?.chat ? "fill" : "regular"}
									/>
								}
								onClick={toggleChatCollapsed}
								title={`${chatCollapsed ? "Show chat" : "Hide chat"} (${workspaceShortcutLabel("Alt+B")})`}
							/>
						) : null}
						<Toolbar.Button
							aria-controls={WORKSPACE_OUTPUTS_PANEL_ID}
							aria-expanded={outputsPanelExpanded}
							aria-label={outputsPanelExpanded ? "Hide files" : "Show files"}
							className="canvas-files-toggle"
							icon={<FolderOpen size={16} />}
							onClick={() => changeOutputsPanelExpanded(!outputsPanelExpanded)}
							title={`${outputsPanelExpanded ? "Hide files" : "Show files"} (${workspaceShortcutLabel("B")})`}
						/>
						{canvasView === "doc" && stageOpen ? (
							<Toolbar.Button
								aria-label="Focus"
								className="canvas-workspace-focus"
								icon={<ArrowsOut size={16} />}
								onClick={enterFocusMode}
								title="Focus on the open item"
							/>
						) : null}
					</Toolbar>
					<CanvasWorkspaceControls
						workspace={selectedWorkspace as OsWorkspace | undefined}
						showCreate={false}
						compactActions
						openItem={selectedShareItem}
						menuItems={workspaceMenuItems}
						onSelected={selectWorkspace}
						onArchived={() => selectWorkspace()}
					/>
				</>
			}
		/>
	);
}
