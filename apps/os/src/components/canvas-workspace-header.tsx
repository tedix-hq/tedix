import { germanCopy } from "@/shared/os-copy-de";
import { EntityAvatar } from "@/shared/entity-avatar";
import {
	ArrowLeft,
	ArrowsOut,
	ChatCircle,
	FolderOpen,
	ListChecks,
	MagnifyingGlass,
	ShieldCheck,
	Users,
	Plugs,
} from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { CanvasPresence } from "@/components/canvas-presence";
import { workspaceShortcutLabel } from "@/components/canvas-workpiece-tabs";
import { CanvasWorkspaceControls } from "@/components/canvas-workspace-controls";
import { ApprovalNotifications } from "@/components/approval-notifications";
import { buttonVariants } from "@/components/kumo/button";
import { ShellPageChrome } from "@/components/kumo/page-shell";
import {
	DropdownMenuItem,
	DropdownMenuLinkItem,
} from "@/components/kumo/dropdown-menu";
import { useOpenCommandPalette } from "@/lib/os-command-palette-context";
import {
	presentationFromDocumentAction,
	useOutputArchiveAction,
} from "@/components/output-file-actions";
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
	useState,
	type SetStateAction,
	type Dispatch,
	type ReactNode,
} from "react";
import type { useCanvasWorkspaceData } from "./use-canvas-workspace-data";
import type { useWorkspacePresence } from "@/lib/workspace-presence";
import type {
	CanvasDocSelection,
	CanvasWorkpieceSelection,
	CanvasWorkpieceMode,
} from "@/lib/canvas-search";
import type { useWorkspaceUnread } from "@/lib/workspace-unread";
import type { useCanvasWorkpieceEditor } from "./use-canvas-workpiece-editor";
import type { useCanvasPanelViews } from "./use-canvas-panel-views";
import { PersonBrowserMenu } from "./person-browser-tabs";
import { SidePanelMenu } from "./side-panel-tabs";

export function useCanvasWorkspaceMenu({
	selectedOutput,
	outputs,
	selectedEditedOutputId,
	selectedMediaKind,
	canAuthorWorkspace,
	workspaceId,
	selectedDoc,
	selectWorkpieceMode,
}: {
	selectedOutput: ReturnType<typeof useCanvasWorkspaceData>["selectedOutput"];
	outputs: ReturnType<typeof useCanvasWorkspaceData>["outputs"];
	selectedEditedOutputId: ReturnType<
		typeof useCanvasWorkpieceEditor
	>["selectedEditedOutputId"];
	selectedMediaKind: ReturnType<
		typeof useCanvasWorkspaceData
	>["selectedMediaKind"];
	canAuthorWorkspace: boolean;
	workspaceId: string | null;
	selectedDoc: CanvasWorkpieceSelection | null;
	selectWorkpieceMode: (mode: CanvasWorkpieceMode) => void;
}) {
	// The Overview, Work and Agents open from the Files rail only; the menu
	// keeps what belongs to the open item.
	const openFile =
		selectedOutput ??
		outputs.data?.items.find((output) => output.id === selectedEditedOutputId);
	const archiveFile = useOutputArchiveAction(
		openFile?.status === "active" && canAuthorWorkspace
			? { outputId: openFile.id, title: openFile.title, workspaceId }
			: null,
	);
	const presentation =
		openFile?.kind === "document" &&
		openFile.status === "active" &&
		!selectedMediaKind &&
		canAuthorWorkspace
			? presentationFromDocumentAction({
					outputId: openFile.id,
					title: openFile.title,
					workspaceId,
				})
			: null;
	return selectedDoc ? (
		<>
			{presentation && (
				<DropdownMenuItem onClick={presentation.onSelect}>
					{presentation.icon} {presentation.label}
				</DropdownMenuItem>
			)}
			<DropdownMenuItem onClick={() => selectWorkpieceMode("connections")}>
				<Plugs size={14} /> {germanCopy("Connections", "Verbindungen")}
			</DropdownMenuItem>
			<DropdownMenuItem onClick={() => selectWorkpieceMode("activity")}>
				<ListChecks size={14} /> Review changes
			</DropdownMenuItem>
			<DropdownMenuItem onClick={() => selectWorkpieceMode("change-records")}>
				<ListChecks size={14} /> Change records
			</DropdownMenuItem>
			{archiveFile ? (
				<DropdownMenuItem
					disabled={archiveFile.disabled}
					onClick={archiveFile.onSelect}
				>
					{archiveFile.icon} {archiveFile.label}
				</DropdownMenuItem>
			) : null}
		</>
	) : undefined;
}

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
			aria-label={germanCopy(
				`Rename ${item.title}`,
				`${item.title} umbenennen`,
			)}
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
	phone,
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
	panel,
}: {
	phone: boolean;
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
	panel: Pick<
		ReturnType<typeof useCanvasPanelViews>,
		"personBrowser" | "side" | "cloudBrowser" | "rail"
	> & { onSelect: (view: "person-browser") => void };
}) {
	const menuTrigger = useRef<HTMLButtonElement>(null);
	const [openPanel, setOpenPanel] = useState<"activity" | "people" | null>(
		null,
	);
	const openSearch = useOpenCommandPalette();
	const compact = phone && Boolean(selectedWorkspace);
	const workspaceHref =
		selectedWorkspace && `/workspace/${selectedWorkspace.id}`;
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
	const workspaceCrumb = {
		label: selectedWorkspace?.name ?? germanCopy("Workspace", "Arbeitsbereich"),
		href: breadcrumbTitle ? workspaceHref : undefined,
	};
	const itemCrumb = breadcrumbTitle
		? { label: breadcrumbTitle, content: itemTitle }
		: undefined;
	const appParent =
		compact && selectedApp && itemCrumb ? selectedWorkspace : undefined;
	const chrome = (
		<ShellPageChrome
			breadcrumbs={
				phone
					? [itemCrumb ?? workspaceCrumb]
					: [
							{
								label: germanCopy("Workspaces", "Arbeitsbereiche"),
								href: "/workspaces",
							},
							workspaceCrumb,
							...(itemCrumb ? [itemCrumb] : []),
						]
			}
			leading={
				appParent ? (
					<Link
						activeOptions={{ exact: true, includeSearch: true }}
						aria-label={`Back to ${appParent.name}`}
						className={buttonVariants({
							size: "sm",
							variant: "ghost",
							className:
								"h-11 min-w-0 max-w-1/2 shrink-0 gap-1 px-1 text-kumo-subtle",
						})}
						data-app-parent-link=""
						params={{ workspaceId: appParent.id }}
						search={{}}
						title={appParent.name}
						to="/workspace/$workspaceId"
					>
						<ArrowLeft aria-hidden="true" className="shrink-0" size={16} />
						<span className="truncate">{appParent.name}</span>
					</Link>
				) : selectedWorkspace ? (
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
						overflow={
							compact
								? {
										anchor: menuTrigger,
										open: openPanel === "people",
										onOpenChange: (open) =>
											setOpenPanel(open ? "people" : null),
									}
								: undefined
						}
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
						overflow={
							compact
								? {
										anchor: menuTrigger,
										open: openPanel === "activity",
										onOpenChange: (open) =>
											setOpenPanel(open ? "activity" : null),
									}
								: undefined
						}
						workspaceId={workspaceId}
					/>
					{/* An open side panel has this menu beside its tabs. */}
					{!stageOpen &&
					workspaceId &&
					(panel.personBrowser.available || panel.cloudBrowser) ? (
						<SidePanelMenu
							onDockBrowser={
								panel.cloudBrowser
									? () => panel.rail?.dockBrowser(true)
									: undefined
							}
							leadingItems={
								<PersonBrowserMenu
									available
									openTabs={panel.personBrowser.tabs}
									onShowTab={() => panel.onSelect("person-browser")}
								/>
							}
							closedSideChats={[...panel.side.tabs, ...panel.side.closed]}
							onNewSideChat={panel.side.newSideChat}
							onShowSideChat={panel.side.show}
						/>
					) : null}
					{/* Phones switch panes from the bottom switcher. */}
					<Toolbar
						aria-label={germanCopy(
							"Workspace panes",
							"Bereiche des Arbeitsbereichs",
						)}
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
							aria-label={
								outputsPanelExpanded
									? germanCopy("Hide files", "Dateien ausblenden")
									: germanCopy("Show files", "Dateien anzeigen")
							}
							className="canvas-files-toggle"
							icon={<FolderOpen size={16} />}
							onClick={() => changeOutputsPanelExpanded(!outputsPanelExpanded)}
							title={`${outputsPanelExpanded ? germanCopy("Hide files", "Dateien ausblenden") : germanCopy("Show files", "Dateien anzeigen")} (${workspaceShortcutLabel("B")})`}
						/>
						{canvasView === "doc" && stageOpen ? (
							<Toolbar.Button
								aria-label={germanCopy("Focus", "Fokus")}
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
						phone={phone}
						menuTriggerRef={menuTrigger}
						menuItems={
							compact ? (
								<>
									{selectedWorkspace && itemCrumb && !appParent && (
										<DropdownMenuLinkItem
											render={
												<Link
													to="/workspace/$workspaceId"
													params={{ workspaceId: selectedWorkspace.id }}
													search={{}}
												/>
											}
										>
											<FolderOpen size={14} />{" "}
											{germanCopy("Open workspace", "Arbeitsbereich öffnen")}
										</DropdownMenuLinkItem>
									)}
									{openSearch && (
										<DropdownMenuItem onClick={() => openSearch()}>
											<MagnifyingGlass size={14} />{" "}
											{germanCopy("Search", "Suchen")}
										</DropdownMenuItem>
									)}
									<DropdownMenuItem onClick={() => setOpenPanel("activity")}>
										<ShieldCheck size={14} /> Activity and approvals
									</DropdownMenuItem>
									{workspaceParticipants.length > 0 && (
										<DropdownMenuItem onClick={() => setOpenPanel("people")}>
											<Users size={14} /> Collaborators
										</DropdownMenuItem>
									)}
									{canvasView === "doc" && stageOpen && (
										<DropdownMenuItem onClick={enterFocusMode}>
											<ArrowsOut size={14} /> {germanCopy("Focus", "Fokus")}
										</DropdownMenuItem>
									)}
									{workspaceMenuItems}
								</>
							) : (
								workspaceMenuItems
							)
						}
						onSelected={selectWorkspace}
						onArchived={() => selectWorkspace()}
					/>
				</>
			}
		/>
	);
	return (
		<>
			<h1 className="sr-only">
				{breadcrumbTitle ??
					selectedWorkspace?.name ??
					germanCopy("Workspace", "Arbeitsbereich")}
			</h1>
			{chrome}
		</>
	);
}
