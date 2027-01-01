import { germanCopy } from "@/shared/os-copy-de";
import { WithTooltip } from "@/components/kumo/tooltip";
import {
	ArrowsIn,
	ClockCounterClockwise,
	FloppyDisk,
	X,
} from "@phosphor-icons/react";
import { AppVersionHistoryDialog } from "@/components/app-version-history";
import type { OutputFile } from "@/components/output-file-actions";
import { OutputVersionHistoryDialog } from "@/components/output-version-history";
import { ItemShareButton } from "@/components/item-share-button";
import { CanvasPresence } from "@/components/canvas-presence";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import {
	OutputWorkshopActions,
	OutputWorkshopStatus,
} from "@/components/output-workshop";
import { WorkspaceThemeButton } from "@/components/app-theme-button";
import { AppTranslateButton } from "@/components/app-translate-button";
import { sentenceCase } from "@/lib/format";
import { UNACKNOWLEDGED_COMMIT_MESSAGE } from "@/components/canvas-doc-commit";
import type { useCanvasDoc } from "@/components/use-canvas-doc";

export type CollabConnectionStatus =
	| "connecting"
	| "connected"
	| "disconnected";

const CONNECTION_VARIANTS: Record<CollabConnectionStatus, BadgeVariant> = {
	connecting: "info",
	connected: "success",
	disconnected: "error",
};

export function ConnectionChip({
	status,
	peers,
}: {
	status: CollabConnectionStatus;
	peers: number;
}) {
	return (
		<Badge variant={CONNECTION_VARIANTS[status]} data-connection={status}>
			{sentenceCase(status)}
			{status === "connected" &&
				` · ${peers} ${peers === 1 ? "peer" : "peers"}`}
		</Badge>
	);
}

type CanvasDocState = ReturnType<typeof useCanvasDoc>;

export function CanvasDocStatusActions({
	d,
	workspaceId,
	docId,
	focusMode,
	onFocusModeChange,
	onShare,
	file,
}: {
	d: CanvasDocState;
	workspaceId: string;
	docId: string;
	focusMode: boolean;
	onFocusModeChange: (focused: boolean) => void;
	onShare?: () => void;
	file?: Pick<OutputFile, "outputId" | "title" | "kind">;
}) {
	const {
		status,
		peers,
		participants,
		unsynced,
		recoveryRequired,
		gadgetDetail,
		detail,
		title,
		canonicalDoc,
		live,
		isRuntimeApp,
		effectiveGadgetView,
		translation,
		versionsOpen,
		setVersionsOpen,
		documentSaveStatus,
		revisionLabel,
		gadgetWidgetTarget,
		manifestStatusHidden,
	} = d;
	return (
		<>
			{/* A built-in or runtime app saves its own content; the manifest's
			    draft and sync status belongs to the Code view only. */}
			<OutputWorkshopStatus
				className={
					manifestStatusHidden
						? "canvas-document-status hidden!"
						: "canvas-document-status"
				}
			>
				{detail.data && !detail.isError && (
					<>
						{status !== "connected" && (
							<ConnectionChip status={status} peers={peers} />
						)}
						{/* Who is here shows once, in the workspace top bar; focus
					    mode hides that bar, so the open item shows it instead. */}
						{focusMode && <CanvasPresence participants={participants ?? []} />}
					</>
				)}
				<span className="sr-only" data-canvas-revision-status>
					{revisionLabel}
				</span>
				{recoveryRequired && canonicalDoc && live ? (
					<Button
						size="xs"
						variant="outline"
						data-canvas-newer-version
						onClick={() =>
							document
								.querySelector<HTMLElement>("[data-canonical-recovery]")
								?.focus()
						}
					>
						{documentSaveStatus}
					</Button>
				) : !unsynced ? null : (
					<Badge
						variant="warning"
						title={`${revisionLabel ?? "No saved version"} · Edits are shared live. Save a version to keep them.`}
					>
						Draft · Syncing…
					</Badge>
				)}
			</OutputWorkshopStatus>
			<OutputWorkshopActions className="canvas-document-actions">
				{isRuntimeApp && effectiveGadgetView === "preview" && (
					<AppTranslateButton translation={translation} compact />
				)}
				{(isRuntimeApp || Boolean(gadgetWidgetTarget)) &&
					effectiveGadgetView === "preview" && (
						<WorkspaceThemeButton workspaceId={workspaceId} />
					)}
				{(file || (isRuntimeApp && gadgetDetail.data?.currentRevision)) && (
					<WithTooltip label={germanCopy("Version history", "Versionsverlauf")}>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={germanCopy("Version history", "Versionsverlauf")}
							onClick={() => setVersionsOpen(true)}
						>
							<ClockCounterClockwise size={16} />
						</Button>
					</WithTooltip>
				)}
				{versionsOpen &&
					(file ? (
						<OutputVersionHistoryDialog
							key={file.outputId}
							outputId={file.outputId}
							title={file.title}
							isSheet={file.kind === "sheet"}
							canCompare={file.kind === "document"}
							onClose={() => setVersionsOpen(false)}
						/>
					) : (
						<AppVersionHistoryDialog
							workspaceId={workspaceId}
							gadgetId={docId}
							title={title ?? "This app"}
							onClose={() => setVersionsOpen(false)}
						/>
					))}
				{/* Entering focus is a workspace top-bar control; leaving it has
			    to live here, where the top bar is hidden. */}
				{onShare && (
					<ItemShareButton
						type={file ? "output" : "gadget"}
						id={file?.outputId ?? docId}
						onClick={onShare}
					/>
				)}
				{focusMode && (
					<WithTooltip label="Exit focus">
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label="Exit focus"
							onClick={() => onFocusModeChange(false)}
						>
							<ArrowsIn size={16} />
							<span className="sr-only">Exit focus</span>
						</Button>
					</WithTooltip>
				)}
			</OutputWorkshopActions>
		</>
	);
}

export function CanvasDocSaveControls({ d }: { d: CanvasDocState }) {
	const {
		unacknowledged,
		recoveryRequired,
		canonicalDoc,
		live,
		confirming,
		setConfirming,
		committedRevision,
		keepingChanges,
		commitDisabled,
		committing,
		commitDraft,
		beginSave,
		setDraftError,
	} = d;
	return (
		<>
			{unacknowledged && live && !recoveryRequired && (
				<span
					className="text-kumo-subtle type-tedix-caption"
					data-canvas-commit-waiting
				>
					{UNACKNOWLEDGED_COMMIT_MESSAGE}
				</span>
			)}
			{!confirming ? (
				<Button size="sm" disabled={commitDisabled} onClick={beginSave}>
					<FloppyDisk size={14} />{" "}
					{keepingChanges && canonicalDoc
						? `Save as v${canonicalDoc.revision + 1}`
						: "Save"}
				</Button>
			) : (
				<>
					<Button
						loading={committing}
						size="sm"
						disabled={committing || commitDisabled}
						onClick={() => void commitDraft()}
					>
						<FloppyDisk size={14} />{" "}
						{keepingChanges && canonicalDoc
							? `Save as v${canonicalDoc.revision + 1} now`
							: "Save now"}
					</Button>
					<Button
						variant="ghost"
						size="sm"
						disabled={committing}
						onClick={() => {
							setConfirming(false);
							setDraftError(null);
						}}
					>
						<X size={14} /> Cancel
					</Button>
				</>
			)}
			{committedRevision !== null && (
				<Text as="span" role="label" tone="secondary">
					Saved version {committedRevision}.
				</Text>
			)}
		</>
	);
}
