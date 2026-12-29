import {
	Archive,
	ArrowCircleUp,
	Bell,
	BellSlash,
	Copy,
	DotsThree,
	PencilSimple,
	Plus,
	ShareNetwork,
} from "@phosphor-icons/react";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { type ReactNode, type RefObject, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Toolbar } from "@/components/kumo/toolbar";
import { WorkspaceArchiveDialog } from "@/components/workspace-archive-dialog";
import { WorkspaceBlueprintDialog } from "@/components/workspace-blueprint-dialog";
import {
	BlueprintUpdateButton,
	BlueprintUpdateDialog,
	useBlueprintUpdate,
} from "@/components/workspace-blueprint-update";
import { ShareButton } from "@/components/share-controls";
import { WorkspaceFormDialog } from "@/components/workspace-dialogs-on-open";
import { useWorkspaceLeave } from "@/components/workspace-leave";
import type { WorkspaceShareItem } from "@/components/workspace-item-access";
import {
	useWorkspaceMute,
	WorkspaceMuteDialog,
} from "@/components/workspace-mute-dialog";
import { WorkspaceShareDialog } from "@/components/workspace-dialogs-on-open";

export function CanvasWorkspaceControls({
	workspace,
	showCreate = true,
	compactActions = false,
	phone = false,
	menuTriggerRef,
	openItem,
	menuItems,
	onSelected,
	onArchived,
}: {
	workspace?: OsWorkspace;
	showCreate?: boolean;
	compactActions?: boolean;
	phone?: boolean;
	menuTriggerRef?: RefObject<HTMLButtonElement | null>;
	/** The open app or file; Share also offers a link to it alone. */
	openItem?: WorkspaceShareItem;
	/** The host's own entries, listed first in the workspace menu. */
	menuItems?: ReactNode;
	onSelected: (workspaceId: string) => void;
	onArchived: () => void;
}) {
	const [createOpen, setCreateOpen] = useState(false);
	const [editOpen, setEditOpen] = useState(false);
	const [archiveOpen, setArchiveOpen] = useState(false);
	const [shareOpen, setShareOpen] = useState(false);
	const shareTrigger = useRef<HTMLButtonElement>(null);
	const shareInMenu = phone && Boolean(openItem);
	const [blueprintOpen, setBlueprintOpen] = useState(false);
	const [updateOpen, setUpdateOpen] = useState(false);
	const blueprintUpdate = useBlueprintUpdate(workspace);
	const leave = useWorkspaceLeave(workspace, onArchived);

	const [muteOpen, setMuteOpen] = useState(false);
	const mute = useWorkspaceMute(workspace?.id);

	const workspaceToolbar = workspace ? (
		<Toolbar aria-label="Workspace controls" size="sm">
			{blueprintUpdate && !phone ? (
				<BlueprintUpdateButton
					compact={compactActions}
					inToolbar
					revision={blueprintUpdate.candidate.revision}
					blueprintName={blueprintUpdate.blueprintName}
					onOpen={() => setUpdateOpen(true)}
				/>
			) : null}
			{!shareInMenu ? (
				<ShareButton
					buttonRef={shareTrigger}
					inToolbar
					label="Share workspace"
					expanded={shareOpen}
					onClick={() => setShareOpen(true)}
				/>
			) : null}
			{/* Edit, mute and Archive live in the menu on compact headers. */}
			{!compactActions ? (
				<>
					<Toolbar.Button
						className="hidden sm:inline-flex"
						onClick={() => setEditOpen(true)}
					>
						<PencilSimple size={14} /> Edit
					</Toolbar.Button>
					<Toolbar.Button
						className="hidden sm:inline-flex"
						disabled={mute.disabled}
						title={
							mute.muted
								? `${mute.label}. Approval requests still reach you.`
								: "Mute notifications"
						}
						onClick={mute.muted ? mute.unmute : () => setMuteOpen(true)}
					>
						{mute.muted ? <BellSlash size={14} /> : <Bell size={14} />}
						{mute.muted ? "Unmute" : "Mute"}
					</Toolbar.Button>
					<Toolbar.Button
						className="hidden sm:inline-flex"
						onClick={() => setArchiveOpen(true)}
					>
						<Archive size={14} /> Archive
					</Toolbar.Button>
				</>
			) : null}
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Toolbar.Button
							ref={menuTriggerRef}
							aria-label="Workspace actions"
							icon={<DotsThree size={16} weight="bold" />}
						/>
					}
				/>
				<DropdownMenuContent align="end">
					{shareInMenu ? (
						<DropdownMenuItem onClick={() => setShareOpen(true)}>
							<ShareNetwork size={14} /> Share workspace
						</DropdownMenuItem>
					) : null}
					{menuItems ? (
						<>
							{menuItems}
							<DropdownMenuSeparator />
						</>
					) : null}
					{blueprintUpdate ? (
						<DropdownMenuItem onClick={() => setUpdateOpen(true)}>
							<ArrowCircleUp size={14} /> Update available
						</DropdownMenuItem>
					) : null}
					<DropdownMenuItem onClick={() => setBlueprintOpen(true)}>
						<Copy size={14} /> Save as template
					</DropdownMenuItem>
					<DropdownMenuItem onClick={() => setEditOpen(true)}>
						<PencilSimple size={14} /> Edit workspace
					</DropdownMenuItem>
					{mute.muted ? (
						<>
							<DropdownMenuItem disabled>
								<BellSlash size={14} /> {mute.label}
							</DropdownMenuItem>
							<DropdownMenuItem disabled={mute.disabled} onClick={mute.unmute}>
								<Bell size={14} /> Unmute
							</DropdownMenuItem>
						</>
					) : (
						<DropdownMenuItem
							disabled={mute.disabled}
							onClick={() => setMuteOpen(true)}
						>
							<BellSlash size={14} /> Mute notifications…
						</DropdownMenuItem>
					)}
					<DropdownMenuSeparator />
					<DropdownMenuItem
						variant="destructive"
						onClick={() => setArchiveOpen(true)}
					>
						<Archive size={14} /> Archive workspace
					</DropdownMenuItem>
					{leave.menuItem}
				</DropdownMenuContent>
			</DropdownMenu>
		</Toolbar>
	) : null;

	return (
		<>
			{showCreate ? (
				<div
					className={
						compactActions
							? "flex items-center gap-1"
							: "flex flex-wrap items-center gap-2"
					}
				>
					<Button onClick={() => setCreateOpen(true)}>
						<Plus size={14} /> New workspace
					</Button>
					{workspaceToolbar}
				</div>
			) : (
				workspaceToolbar
			)}
			{showCreate ? (
				<WorkspaceFormDialog
					mode="create"
					open={createOpen}
					onOpenChange={setCreateOpen}
					onSaved={(saved) => onSelected(saved.id)}
				/>
			) : null}
			{workspace && (
				<>
					{updateOpen && blueprintUpdate ? (
						<BlueprintUpdateDialog
							workspace={workspace}
							blueprintName={blueprintUpdate.blueprintName}
							candidate={blueprintUpdate.candidate}
							onOpenChange={setUpdateOpen}
						/>
					) : null}
					{blueprintOpen ? (
						<WorkspaceBlueprintDialog
							workspace={workspace}
							onOpenChange={setBlueprintOpen}
						/>
					) : null}
					{muteOpen ? (
						<WorkspaceMuteDialog
							workspaceName={workspace.name}
							open
							onOpenChange={setMuteOpen}
							onChoose={mute.mute}
						/>
					) : null}
					<WorkspaceShareDialog
						workspaceId={workspace.id}
						workspaceName={workspace.name}
						visibility={workspace.visibility}
						item={openItem}
						open={shareOpen}
						opener={shareInMenu ? menuTriggerRef : shareTrigger}
						onOpenChange={setShareOpen}
					/>
					<WorkspaceFormDialog
						mode="edit"
						open={editOpen}
						workspace={workspace}
						onOpenChange={setEditOpen}
						onSaved={(saved) => onSelected(saved.id)}
					/>
					<WorkspaceArchiveDialog
						workspace={workspace}
						open={archiveOpen}
						onOpenChange={setArchiveOpen}
						onArchived={onArchived}
					/>
					{leave.dialog}
				</>
			)}
		</>
	);
}
