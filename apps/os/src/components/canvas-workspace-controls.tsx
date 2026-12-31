import { germanCopy } from "@/shared/os-copy-de";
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
import {
	WorkspaceArchiveDialog,
	WorkspaceFormDialog,
	WorkspaceMuteDialog,
	WorkspaceShareDialog,
} from "@/components/workspace-dialogs-on-open";
import { WorkspaceBlueprintDialog } from "@/components/workspace-blueprint-dialog";
import {
	BlueprintUpdateButton,
	BlueprintUpdateDialog,
	useBlueprintUpdate,
} from "@/components/workspace-blueprint-update";
import { ShareButton } from "@/components/share-controls";
import { useWorkspaceLeave } from "@/components/workspace-leave";
import type { WorkspaceShareItem } from "@/components/workspace-item-access";
import { useWorkspaceMute } from "@/lib/use-workspace-mute";
import { useWorkspaceMenuPermissions } from "@/lib/use-workspace-menu-permissions";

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
	const { canBuild, canAdminister, canPublish } = useWorkspaceMenuPermissions();
	const blueprintUpdate = useBlueprintUpdate(
		canPublish ? workspace : undefined,
	);
	const leave = useWorkspaceLeave(workspace, onArchived);
	const canArchive =
		canBuild && (workspace?.visibility === "org" || leave.isOwner);

	const [muteOpen, setMuteOpen] = useState(false);
	const mute = useWorkspaceMute(workspace?.id);

	const workspaceToolbar = workspace ? (
		<Toolbar
			aria-label={germanCopy(
				"Workspace controls",
				"Steuerung der Arbeitsbereichsübersicht",
			)}
			size="sm"
		>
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
					label={germanCopy("Share workspace", "Arbeitsbereich teilen")}
					expanded={shareOpen}
					onClick={() => setShareOpen(true)}
				/>
			) : null}
			{/* Edit, mute and Archive live in the menu on compact headers. */}
			{!compactActions ? (
				<>
					{canBuild ? (
						<Toolbar.Button
							className="hidden sm:inline-flex"
							onClick={() => setEditOpen(true)}
						>
							<PencilSimple size={14} /> {germanCopy("Edit", "Bearbeiten")}
						</Toolbar.Button>
					) : null}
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
					{canArchive ? (
						<Toolbar.Button
							className="hidden sm:inline-flex"
							onClick={() => setArchiveOpen(true)}
						>
							<Archive size={14} /> {germanCopy("Archive", "Archivieren")}
						</Toolbar.Button>
					) : null}
				</>
			) : null}
			<DropdownMenu>
				<DropdownMenuTrigger
					render={
						<Toolbar.Button
							ref={menuTriggerRef}
							aria-label={germanCopy(
								"Workspace actions",
								"Arbeitsbereichsaktionen",
							)}
							icon={<DotsThree size={16} weight="bold" />}
						/>
					}
				/>
				<DropdownMenuContent align="end">
					{shareInMenu ? (
						<DropdownMenuItem onClick={() => setShareOpen(true)}>
							<ShareNetwork size={14} />{" "}
							{germanCopy("Share workspace", "Arbeitsbereich teilen")}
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
					{canBuild ? (
						<>
							<DropdownMenuItem onClick={() => setBlueprintOpen(true)}>
								<Copy size={14} /> Save as template
							</DropdownMenuItem>
							<DropdownMenuItem onClick={() => setEditOpen(true)}>
								<PencilSimple size={14} /> Edit workspace
							</DropdownMenuItem>
						</>
					) : null}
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
					{canArchive || leave.menuItem ? <DropdownMenuSeparator /> : null}
					{canArchive ? (
						<DropdownMenuItem
							variant="destructive"
							onClick={() => setArchiveOpen(true)}
						>
							<Archive size={14} /> Archive workspace
						</DropdownMenuItem>
					) : null}
					{leave.menuItem}
				</DropdownMenuContent>
			</DropdownMenu>
		</Toolbar>
	) : null;

	return (
		<>
			{showCreate && canBuild ? (
				<div
					className={
						compactActions
							? "flex items-center gap-1"
							: "flex flex-wrap items-center gap-2"
					}
				>
					<Button onClick={() => setCreateOpen(true)}>
						<Plus size={14} />{" "}
						{germanCopy("New workspace", "Neuer Arbeitsbereich")}
					</Button>
					{workspaceToolbar}
				</div>
			) : (
				workspaceToolbar
			)}
			{showCreate && canBuild ? (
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
					{canBuild && blueprintOpen ? (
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
						open={canBuild && editOpen}
						workspace={workspace}
						onOpenChange={setEditOpen}
						onSaved={(saved) => onSelected(saved.id)}
					/>
					<WorkspaceArchiveDialog
						workspace={workspace}
						canDelete={canAdminister}
						open={canArchive && archiveOpen}
						onOpenChange={setArchiveOpen}
						onArchived={onArchived}
					/>
					{leave.dialog}
				</>
			)}
		</>
	);
}
