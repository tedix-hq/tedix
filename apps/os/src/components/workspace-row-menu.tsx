import { germanCopy } from "@/shared/os-copy-de";
import {
	Archive,
	Bell,
	BellSlash,
	Checks,
	DotsThree,
	Info,
	PencilSimple,
	PushPin,
	PushPinSlash,
	ShareNetwork,
} from "@phosphor-icons/react";
import { useNavigate } from "@tanstack/react-router";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { type ReactElement, type ReactNode, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@/components/kumo/context-menu";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import {
	WorkspaceArchiveDialog,
	WorkspaceFormDialog,
	WorkspaceInfoDialog,
	WorkspaceMuteDialog,
	WorkspaceShareDialog,
} from "@/components/workspace-dialogs-on-open";
import { useWorkspaceMute } from "@/lib/use-workspace-mute";
import { useWorkspaceMenuPermissions } from "@/lib/use-workspace-menu-permissions";
import { cn } from "@/lib/utils";
import {
	useMarkWorkspaceRead,
	useWorkspaceUnreadCount,
} from "@/lib/workspace-unread";

/** The row's pin, owned by the list that shows it. */
export interface WorkspaceRowPin {
	pinned: boolean;
	/** True while the pin is unknown or being saved. */
	disabled?: boolean;
	onToggle: () => void;
}

type OpenDialog = "rename" | "share" | "archive" | "info" | "mute" | null;

/**
 * Wraps a workspace row with its actions, so a workspace can be managed
 * without opening it: a "⋯" button and the same menu on right-click.
 */
export function WorkspaceRowMenu({
	workspace,
	pin,
	render,
	className,
	buttonClassName,
	showButton = true,
	children,
}: {
	workspace: OsWorkspace;
	pin: WorkspaceRowPin;
	/** The element the row is; a plain block when left out. */
	render?: ReactElement;
	className?: string;
	buttonClassName?: string;
	/** False where a row has no room for the button; right-click still works. */
	showButton?: boolean;
	children?: ReactNode;
}) {
	const navigate = useNavigate();
	const [dialog, setDialog] = useState<OpenDialog>(null);
	const actionsButton = useRef<HTMLButtonElement>(null);
	const close = (open: boolean) => {
		if (!open) setDialog(null);
	};
	const unread = useWorkspaceUnreadCount(workspace.id);
	const markRead = useMarkWorkspaceRead();
	const mute = useWorkspaceMute(workspace.id);
	// The workspace list already excludes other people's private workspaces.
	const { canBuild, canAdminister } = useWorkspaceMenuPermissions();

	const actions = (
		Item: typeof DropdownMenuItem | typeof ContextMenuItem,
		Separator: () => ReactNode,
	) => (
		<>
			{canBuild ? (
				<Item onClick={() => setDialog("rename")}>
					<PencilSimple size={14} /> Rename
				</Item>
			) : null}
			<Item disabled={pin.disabled} onClick={pin.onToggle}>
				{pin.pinned ? <PushPinSlash size={14} /> : <PushPin size={14} />}
				{pin.pinned ? "Unpin" : "Pin"}
			</Item>
			{mute.muted ? (
				<>
					<Item disabled>
						<BellSlash size={14} /> {mute.label}
					</Item>
					<Item disabled={mute.disabled} onClick={mute.unmute}>
						<Bell size={14} /> Unmute
					</Item>
				</>
			) : (
				<Item disabled={mute.disabled} onClick={() => setDialog("mute")}>
					<BellSlash size={14} /> Mute…
				</Item>
			)}
			<Item
				disabled={unread === 0 || markRead.isPending}
				onClick={() =>
					markRead.mutate({
						workspaceId: workspace.id,
						target: { type: "all" },
					})
				}
			>
				<Checks size={14} /> Mark as read
			</Item>
			<Item onClick={() => setDialog("share")}>
				<ShareNetwork size={14} /> Share
			</Item>
			<Item onClick={() => setDialog("info")}>
				<Info size={14} /> Information
			</Item>
			{canBuild ? (
				<>
					<Separator />
					<Item variant="danger" onClick={() => setDialog("archive")}>
						<Archive size={14} /> Archive
					</Item>
				</>
			) : null}
		</>
	);

	return (
		<>
			<ContextMenu>
				<ContextMenuTrigger
					className={className}
					data-workspace-row-menu=""
					render={render}
				>
					{children}
					{showButton ? (
						<DropdownMenu>
							<DropdownMenuTrigger
								render={
									<Button
										ref={actionsButton}
										aria-label={germanCopy(
											`Actions for ${workspace.name}`,
											`Aktionen für ${workspace.name}`,
										)}
										className={cn("shrink-0", buttonClassName)}
										size="icon-sm"
										variant="ghost"
									>
										<DotsThree size={16} weight="bold" />
									</Button>
								}
							/>
							<DropdownMenuContent align="end">
								{actions(DropdownMenuItem, () => (
									<DropdownMenuSeparator />
								))}
							</DropdownMenuContent>
						</DropdownMenu>
					) : null}
				</ContextMenuTrigger>
				<ContextMenuContent>
					{actions(ContextMenuItem, () => (
						<ContextMenuSeparator />
					))}
				</ContextMenuContent>
			</ContextMenu>
			{canBuild && dialog === "rename" ? (
				<WorkspaceFormDialog
					mode="edit"
					open
					workspace={workspace}
					onOpenChange={close}
					onSaved={() => undefined}
				/>
			) : null}
			{dialog === "mute" ? (
				<WorkspaceMuteDialog
					workspaceName={workspace.name}
					open
					onOpenChange={close}
					onChoose={mute.mute}
				/>
			) : null}
			<WorkspaceShareDialog
				workspaceId={workspace.id}
				workspaceName={workspace.name}
				visibility={workspace.visibility}
				open={dialog === "share"}
				opener={showButton ? actionsButton : undefined}
				onOpenChange={close}
			/>
			{dialog === "info" ? (
				<WorkspaceInfoDialog workspace={workspace} onOpenChange={close} />
			) : null}
			{canBuild && dialog === "archive" ? (
				<WorkspaceArchiveDialog
					workspace={workspace}
					canDelete={canAdminister}
					open
					onOpenChange={close}
					onArchived={() => {
						// The person may be looking at the workspace they just archived.
						if (
							window.location.pathname.startsWith(`/workspace/${workspace.id}`)
						)
							void navigate({ to: "/workspaces" });
					}}
				/>
			) : null}
		</>
	);
}
