import { type RefObject, useState } from "react";
import type { CollabParticipant } from "@/collab/presence";
import { Avatar, AvatarFallback } from "@/components/kumo/avatar";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { EntityAvatar } from "@/shared/entity-avatar";
import { Popover, PopoverContent } from "@/components/kumo/popover";
import { Text } from "@/components/kumo/text";
import { sentenceCase } from "@/lib/format";
import { canvasDocKey, type CanvasDocSelection } from "@/lib/canvas-search";
import { cn } from "@/components/kumo/cn";
import "./canvas-page.css";

const MAX_VISIBLE = 3;
const OTHER_TAB_LABEL = "You (another tab)";

/** The item open on this screen, so the roster can mark who is in it too. */
export interface CanvasPresenceOpenItem {
	kind: "gadget" | "output";
	label: string;
}

/** One short line saying where a collaborator is. */
export function presenceWhereLabel(
	participant: CollabParticipant,
	openItem?: CanvasPresenceOpenItem | null,
): string {
	const location = participant.location;
	if (
		openItem &&
		location?.artifactKind === openItem.kind &&
		location.artifactLabel === openItem.label
	) {
		return openItem.kind === "gadget" ? "In this app" : "In this file";
	}
	return location?.artifactLabel
		? `Viewing ${location.artifactLabel}`
		: "In this workspace";
}

/** The file a participant is in, when their location names one a peer can open. */
function presenceArtifactDoc(
	participant: CollabParticipant,
): CanvasDocSelection | null {
	const location = participant.location;
	if (
		location?.artifactId &&
		(location.artifactKind === "gadget" || location.artifactKind === "output")
	) {
		return { type: location.artifactKind, id: location.artifactId };
	}
	return null;
}

/**
 * Participants grouped by the file they are in, keyed like `canvasDocKey`, so a
 * Files row or an open tab asks for its own key (or its editor's) directly.
 */
export function presenceByDocKey(
	participants: readonly CollabParticipant[],
): ReadonlyMap<string, CollabParticipant[]> {
	const byDoc = new Map<string, CollabParticipant[]>();
	for (const participant of participants) {
		const doc = presenceArtifactDoc(participant);
		if (!doc) continue;
		const key = canvasDocKey(doc);
		const inFile = byDoc.get(key) ?? [];
		inFile.push(participant);
		byDoc.set(key, inFile);
	}
	return byDoc;
}

/** Who is in one file, as small stacked avatars for a Files row or a tab. */
export function FilePresenceAvatars({
	participants,
	className,
	avatarClassName,
}: {
	participants: readonly CollabParticipant[];
	className?: string;
	avatarClassName?: string;
}) {
	if (participants.length === 0) return null;
	const visible = participants.slice(0, MAX_VISIBLE);
	const overflow = participants.length - visible.length;
	return (
		<span className={cn("canvas-presence-file", className)}>
			{visible.map((participant) => (
				<span
					key={participant.key}
					className="canvas-presence-pop"
					title={
						participant.isSelf
							? OTHER_TAB_LABEL
							: `${participant.displayName} is in this file`
					}
				>
					<EntityAvatar
						kind="person"
						id={participant.key}
						name={participant.displayName}
						className={cn("size-4", avatarClassName)}
					/>
				</span>
			))}
			{overflow > 0 && (
				<span className="canvas-presence-file-more">+{overflow}</span>
			)}
		</span>
	);
}

function avatar(participant: CollabParticipant, size: "large" | "small") {
	return (
		<EntityAvatar
			kind="person"
			id={participant.key}
			name={participant.displayName}
			className={
				size === "small" ? "size-(--tedix-topbar-avatar-size)" : "size-7"
			}
		/>
	);
}

/** Compact roster backed by the room's server-asserted presence projection. */
export function CanvasPresence({
	participants,
	openItem,
	onOpenDoc,
	overflow,
}: {
	participants: CollabParticipant[];
	openItem?: CanvasPresenceOpenItem | null;
	/** Opens the file a row's person is in; rows without one stay inert text. */
	onOpenDoc?: (doc: CanvasDocSelection) => void;
	overflow?: {
		anchor: RefObject<HTMLButtonElement | null>;
		open: boolean;
		onOpenChange: (open: boolean) => void;
	};
}) {
	const [open, setOpen] = useState(false);
	if (participants.length === 0) return null;
	const visible = participants.slice(0, MAX_VISIBLE);
	const extraParticipants = participants.length - visible.length;
	const collaborators = participants.filter(
		(participant) => !participant.isSelf,
	).length;
	const label = collaborators
		? `${collaborators} ${collaborators === 1 ? "collaborator" : "collaborators"} here now`
		: OTHER_TAB_LABEL;

	return (
		<Popover
			open={overflow?.open ?? open}
			onOpenChange={overflow?.onOpenChange ?? setOpen}
		>
			{!overflow && (
				<Popover.Trigger
					render={
						<Button
							className="canvas-presence-trigger !w-auto !px-1"
							aria-label={`${label}. Open collaborator details.`}
							size="icon-sm"
							variant="ghost"
						>
							<span className="canvas-presence-stack">
								{visible.map((participant) => (
									<span
										key={participant.key}
										className="canvas-presence-pop"
										title={
											participant.isSelf
												? OTHER_TAB_LABEL
												: `${participant.displayName} · ${sentenceCase(participant.kind)}`
										}
									>
										{avatar(participant, "small")}
									</span>
								))}
								{extraParticipants > 0 && (
									<Avatar
										size="sm"
										className="size-(--tedix-topbar-avatar-size) flex-none ring-0"
									>
										<AvatarFallback className="font-semibold text-kumo-default type-tedix-caption">
											+{extraParticipants}
										</AvatarFallback>
									</Avatar>
								)}
								<span className="canvas-presence-online" aria-hidden="true" />
							</span>
						</Button>
					}
				/>
			)}
			<PopoverContent
				anchor={overflow?.anchor}
				finalFocus={overflow?.anchor}
				align="end"
				sideOffset={6}
				/* The adapter layers the positioner above the editor toolbar. Keep
				 * this popup on PopoverContent rather than Kumo's compound Content. */
				className="!w-[280px] !min-w-0 max-h-[min(60dvh,420px,var(--available-height))] overflow-hidden rounded-2xl bg-kumo-base p-1 shadow-tedix-floating"
			>
				<Popover.Title className="px-2.5 pt-1.5 pb-1 text-kumo-subtle type-tedix-label">
					{label}
				</Popover.Title>
				<div className="min-h-0 max-h-[350px] overflow-y-auto overscroll-contain">
					{participants.map((participant) => {
						const doc = onOpenDoc ? presenceArtifactDoc(participant) : null;
						const where = presenceWhereLabel(participant, openItem);
						const row = (
							<>
								{avatar(participant, "large")}
								<span className="min-w-0 flex-1 text-left">
									<Text
										as="span"
										role="label"
										weight="medium"
										className="block truncate"
									>
										{participant.isSelf
											? OTHER_TAB_LABEL
											: participant.displayName}
									</Text>
									<Text
										as="span"
										className="block truncate"
										role="caption"
										tone="secondary"
									>
										{where}
									</Text>
								</span>
								<Badge variant="secondary">
									{sentenceCase(participant.role)}
								</Badge>
							</>
						);
						if (!doc || !onOpenDoc) {
							return (
								<div
									key={participant.key}
									className="flex items-center gap-2.5 rounded-xl px-2.5 py-2"
								>
									{row}
								</div>
							);
						}
						const fileLabel = participant.location?.artifactLabel;
						return (
							<Popover.Close
								key={participant.key}
								render={
									<Button
										type="button"
										variant="ghost"
										multiline
										className="canvas-presence-open flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2"
										onClick={() => onOpenDoc(doc)}
										title={fileLabel ? `Open ${fileLabel}` : "Open this file"}
									/>
								}
							>
								{row}
							</Popover.Close>
						);
					})}
				</div>
			</PopoverContent>
		</Popover>
	);
}
