import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Text } from "@/components/kumo/text";
import { WithTooltip } from "@/components/kumo/tooltip";
import { OutputPreview } from "@/components/output-preview";
import {
	creatorLabel,
	kindLabel,
	type Layout,
	outputMetric,
	workspaceLabel,
} from "@/components/outputs-labels";
import { ResourceCard } from "@/components/resource-card";
import type { OutputOpenAffordance } from "@/lib/output-navigation";
import { absoluteTime, relativeTime } from "@/lib/time";
import {
	Archive,
	ArrowCounterClockwise,
	ArrowSquareOut,
	Clock,
	DotsThree,
	Eye,
	FileText,
	FolderOpen,
	LockKey,
	PencilSimple,
	PresentationChart,
	ShareNetwork,
	SquaresFour,
	Table as TableIcon,
	Trash,
	User,
	VideoCamera,
} from "@phosphor-icons/react";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import type { ComponentType } from "react";

const KIND_ICONS: Record<
	"document" | "sheet" | "presentation" | "video",
	ComponentType<{ size?: number }>
> = {
	document: FileText,
	sheet: TableIcon,
	presentation: PresentationChart,
	video: VideoCamera,
};

type OutputActions = {
	affordance: OutputOpenAffordance;
	onOpen: () => void;
	onOpenStandalone: () => void;
	onOpenReadOnly: () => void;
	onOpenWorkspace: () => void;
	onRename: () => void;
	onShare: () => void;
	onArchive: () => void;
	onRestore: () => void;
	restoreDisabled: boolean;
	/** Set only where the person may permanently delete (os:admin). */
	onDelete?: () => void;
};

/**
 * Open, then ⋯ with everything else. Open's ::after covers the whole card so
 * a click anywhere opens it; only the ⋯ trigger is lifted above that layer,
 * which is why Share lives in the menu and not as a button beside Open.
 */
function OutputMenu(props: OutputActions & { item: OsOutputLibraryItem }) {
	const { affordance } = props;
	const opensInWorkspace = affordance.target.kind === "workspace";
	const contentAvailable = props.item.preview.kind !== "unavailable";
	const archived = props.item.output.status === "archived";
	return (
		<div className="output-card-actions flex shrink-0 items-center gap-1">
			{contentAvailable ? (
				<Button
					type="button"
					tabIndex={0}
					variant="ghost"
					size="sm"
					aria-label={affordance.cardLabel}
					onClick={props.onOpen}
					className="output-card-open static after:absolute after:inset-px after:content-['']"
				>
					{affordance.openLabel}
				</Button>
			) : null}
			<DropdownMenu>
				<WithTooltip label="More actions">
					<DropdownMenuTrigger
						render={
							<Button
								aria-label={`More actions for ${props.item.output.title}`}
								size="icon-sm"
								variant="ghost"
								// Open's height, so the row reads as one line of controls.
								className="relative z-10 !size-7"
							/>
						}
					>
						<DotsThree size={16} weight="bold" />
					</DropdownMenuTrigger>
				</WithTooltip>
				<DropdownMenuContent align="end">
					{contentAvailable ? (
						<DropdownMenuItem onClick={props.onOpen}>
							{opensInWorkspace ? (
								<SquaresFour size={14} />
							) : affordance.openLabel === "View" ? (
								<Eye size={14} />
							) : (
								<ArrowSquareOut size={14} />
							)}{" "}
							{affordance.menuLabel}
						</DropdownMenuItem>
					) : null}
					{contentAvailable && opensInWorkspace ? (
						<>
							{/* Slides get a real read-only view. Other files keep the
							    standalone route, which opens their workspace editor. */}
							{affordance.readOnlyLabel ? (
								<DropdownMenuItem onClick={props.onOpenReadOnly}>
									<Eye size={14} /> {affordance.readOnlyLabel}
								</DropdownMenuItem>
							) : (
								<DropdownMenuItem onClick={props.onOpenStandalone}>
									<ArrowSquareOut size={14} /> Open standalone
								</DropdownMenuItem>
							)}
							<DropdownMenuItem onClick={props.onOpenWorkspace}>
								<FolderOpen size={14} /> Open workspace
							</DropdownMenuItem>
						</>
					) : null}
					<DropdownMenuItem onClick={props.onRename}>
						<PencilSimple size={14} /> Rename
					</DropdownMenuItem>
					{contentAvailable && !archived ? (
						<DropdownMenuItem onClick={props.onShare}>
							<ShareNetwork size={14} /> Share…
						</DropdownMenuItem>
					) : null}
					{archived ? (
						<>
							<DropdownMenuItem
								onClick={props.onRestore}
								disabled={props.restoreDisabled}
							>
								<ArrowCounterClockwise size={14} /> Restore
							</DropdownMenuItem>
							{props.onDelete ? (
								<DropdownMenuItem variant="danger" onClick={props.onDelete}>
									<Trash size={14} /> Delete permanently
								</DropdownMenuItem>
							) : null}
						</>
					) : (
						<DropdownMenuItem onClick={props.onArchive}>
							<Archive size={14} /> Archive
						</DropdownMenuItem>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

export function OutputCard(
	props: OutputActions & { item: OsOutputLibraryItem; layout: Layout },
) {
	const { item, layout, ...actions } = props;
	const Icon = KIND_ICONS[item.output.kind];
	const provenance = workspaceLabel(item);
	const contentAvailable = item.preview.kind !== "unavailable";
	const cardLabel = contentAvailable
		? actions.affordance.cardLabel
		: `${item.output.title} — source access unavailable`;
	const menu = <OutputMenu item={item} {...actions} />;
	if (layout === "list") {
		return (
			<ResourceCard
				asListItem
				layout="list"
				label={cardLabel}
				disabled={!contentAvailable}
			>
				<IconFrame>
					<Icon size={18} />
				</IconFrame>
				{/* One shrinkable column: an auto track grew to an unbroken title
				    and pushed the row past a phone's edge. */}
				<span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-0.5">
					<Text
						as="strong"
						role="body"
						weight="medium"
						tone="strong"
						className="wrap-anywhere"
					>
						{item.output.title}
					</Text>
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="wrap-anywhere"
					>
						{kindLabel(item.output.kind)} · {provenance}
						<time
							className="sm:hidden"
							dateTime={item.output.updatedAt}
							title={absoluteTime(item.output.updatedAt)}
						>
							{" "}
							· {relativeTime(item.output.updatedAt)}
						</time>
					</Text>
					{!contentAvailable ? (
						<Text
							as="span"
							role="label"
							tone="secondary"
							className="inline-flex items-center gap-1"
						>
							<LockKey size={12} aria-hidden="true" /> Source access unavailable
						</Text>
					) : null}
				</span>
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="hidden w-40 shrink-0 items-center gap-1 truncate lg:flex"
					title={`${creatorLabel(item)} (${item.output.createdByKind}:${item.output.createdById})`}
				>
					{item.scope === "mine" ? (
						<User size={12} />
					) : (
						<ShareNetwork size={12} />
					)}{" "}
					{creatorLabel(item)}
				</Text>
				{/* `as="time"` can't carry `dateTime` — Text's props are fixed to
				    span attributes regardless of `as`, so this stays a plain
				    element with the raw utilities. */}
				<time
					dateTime={item.output.updatedAt}
					title={absoluteTime(item.output.updatedAt)}
					className="hidden w-20 shrink-0 items-center justify-end gap-1 text-kumo-subtle text-xs sm:flex"
				>
					<Clock size={11} />
					{relativeTime(item.output.updatedAt)}
				</time>
				{menu}
			</ResourceCard>
		);
	}
	return (
		<ResourceCard
			asListItem
			bodyClassName="grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1"
			label={cardLabel}
			disabled={!contentAvailable}
			preview={<OutputPreview preview={item.preview} />}
			actions={menu}
		>
			<>
				<IconFrame size="sm">
					<Icon size={16} />
				</IconFrame>
				<span className="grid min-w-0">
					<Text
						as="strong"
						tone="strong"
						role="control"
						className="wrap-anywhere"
						weight="medium"
					>
						{item.output.title}
					</Text>
					<Text
						as="span"
						tone="secondary"
						role="caption"
						className="wrap-anywhere"
					>
						{provenance} ·{" "}
						<span className="sr-only">
							{creatorLabel(item)} · {outputMetric(item.preview)}, updated{" "}
						</span>
						<time
							dateTime={item.output.updatedAt}
							title={`Updated ${absoluteTime(item.output.updatedAt)}`}
						>
							{relativeTime(item.output.updatedAt)}
						</time>
					</Text>
				</span>
			</>
		</ResourceCard>
	);
}
