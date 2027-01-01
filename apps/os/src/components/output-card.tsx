import { WorkspaceFileSourceStatus } from "@/components/workspace-file-source-status";
import { germanCopy } from "@/shared/os-copy-de";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { IconFrame } from "@/components/kumo/icon-frame";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { WithTooltip } from "@/components/kumo/tooltip";
import { FileSummaryPreview } from "@/components/canvas-resource-file-card";
import { OutputArchiveLabel } from "@/components/output-archive-label";
import { OutputPreview } from "@/components/output-preview";
import {
	creatorLabel,
	fileType,
	type Layout,
	outputMetric,
	workspaceLabel,
} from "@/components/outputs-labels";
import { ResourceCard } from "@/components/resource-card";
import {
	READ_ONLY_OUTPUT_VIEW,
	type OutputOpenAffordance,
} from "@/lib/output-navigation";
import { absoluteTime, relativeTime } from "@/lib/time";
import {
	Archive,
	ArrowCounterClockwise,
	ArrowSquareOut,
	CheckSquare,
	Checks,
	Copy,
	DotsThree,
	Eye,
	FolderOpen,
	Globe,
	LockKey,
	PencilSimple,
	ShareNetwork,
	Square,
	Trash,
} from "@phosphor-icons/react";
import { useRouter } from "@tanstack/react-router";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { useRef } from "react";

type OutputActions = {
	affordance: OutputOpenAffordance;
	onOpenStandalone: () => void;
	onOpenReadOnly: () => void;
	onOpenWorkspace: () => void;
	onDuplicate?: () => void;
	onRename: (trigger: HTMLButtonElement | null) => void;
	onShare: (trigger: HTMLButtonElement | null) => void;
	onArchive: () => void;
	onRestore: () => void;
	restoreDisabled: boolean;
	onSelect?: () => void;
	/** Set only where the person may permanently delete (os:admin). */
	onDelete?: () => void;
};

function OutputMenu(props: OutputActions & { item: OsOutputLibraryItem }) {
	const { affordance } = props;
	const trigger = useRef<HTMLButtonElement>(null);
	const openingRename = useRef(false);
	const opensInWorkspace = affordance.target.kind === "workspace";
	const contentAvailable = props.item.preview.kind !== "unavailable";
	const archived = props.item.output.status === "archived";
	return (
		<div className="output-card-actions flex shrink-0 items-center gap-1">
			<DropdownMenu
				onOpenChange={(open) => {
					if (open) openingRename.current = false;
				}}
			>
				<WithTooltip label={germanCopy("More actions", "Weitere Aktionen")}>
					<DropdownMenuTrigger
						render={
							<Button
								ref={trigger}
								aria-label={germanCopy(
									`More actions for ${props.item.output.title}`,
									`Weitere Aktionen für ${props.item.output.title}`,
								)}
								size="icon-sm"
								variant="ghost"
								className="relative z-10"
							/>
						}
					>
						<DotsThree size={16} weight="bold" />
					</DropdownMenuTrigger>
				</WithTooltip>
				<DropdownMenuContent
					align="end"
					finalFocus={() => !openingRename.current}
				>
					{props.onSelect && (
						<DropdownMenuItem onClick={props.onSelect}>
							<Checks size={14} /> {germanCopy("Select", "Auswählen")}
						</DropdownMenuItem>
					)}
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
									<ArrowSquareOut size={14} />{" "}
									{germanCopy("Open file", "Datei öffnen")}
								</DropdownMenuItem>
							)}
							<DropdownMenuItem onClick={props.onOpenWorkspace}>
								<FolderOpen size={14} />{" "}
								{germanCopy("Open workspace", "Arbeitsbereich öffnen")}
							</DropdownMenuItem>
						</>
					) : null}
					<DropdownMenuItem
						onClick={() => {
							openingRename.current = true;
							props.onRename(trigger.current);
						}}
					>
						<PencilSimple size={14} /> {germanCopy("Rename", "Umbenennen")}
					</DropdownMenuItem>
					{contentAvailable && !archived && props.onDuplicate && (
						<DropdownMenuItem onClick={props.onDuplicate}>
							<Copy size={14} /> {germanCopy("Make a copy", "Kopie erstellen")}
						</DropdownMenuItem>
					)}
					{contentAvailable && !archived ? (
						<DropdownMenuItem onClick={() => props.onShare(trigger.current)}>
							<ShareNetwork size={14} /> {germanCopy("Share…", "Teilen …")}
						</DropdownMenuItem>
					) : null}
					{archived ? (
						<>
							<DropdownMenuItem
								onClick={props.onRestore}
								disabled={props.restoreDisabled}
							>
								<ArrowCounterClockwise size={14} />{" "}
								{germanCopy("Restore", "Wiederherstellen")}
							</DropdownMenuItem>
							{props.onDelete ? (
								<DropdownMenuItem variant="danger" onClick={props.onDelete}>
									<Trash size={14} />{" "}
									{germanCopy("Delete permanently", "Endgültig löschen")}
								</DropdownMenuItem>
							) : null}
						</>
					) : (
						<DropdownMenuItem onClick={props.onArchive}>
							<Archive size={14} /> {germanCopy("Archive", "Archivieren")}
						</DropdownMenuItem>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

/** Says at a glance that people outside the organization can open the file. */
function PublicLinkNote({ item }: { item: OsOutputLibraryItem }) {
	return item.publicLink ? (
		<span
			title={germanCopy(
				"Anyone with the link can open this file",
				"Alle mit dem Link können diese Datei öffnen",
			)}
		>
			{" "}
			· <Globe size={12} aria-hidden className="inline align-[-1px]" />{" "}
			{germanCopy("Public link", "Öffentlicher Link")}
		</span>
	) : null;
}

function SharedNote({ item }: { item: OsOutputLibraryItem }) {
	return item.shared ? (
		<>
			{" "}
			<Badge
				variant="outline"
				title={germanCopy(
					"Other people can open this file",
					"Andere Personen können diese Datei öffnen",
				)}
				aria-label={germanCopy(
					"Shared with other people",
					"Mit anderen Personen geteilt",
				)}
			>
				{germanCopy("Shared", "Geteilt")}
			</Badge>
		</>
	) : null;
}

export function OutputCard(
	props: OutputActions & {
		item: OsOutputLibraryItem;
		layout: Layout;
		selection?: { checked: boolean; busy: boolean; toggle: () => void };
	},
) {
	const { item, layout, selection, ...actions } = props;
	const router = useRouter();
	const type = fileType(item);
	const Icon = type.icon;
	const provenance = workspaceLabel(item);
	const contentAvailable = item.preview.kind !== "unavailable";
	const cardLabel = contentAvailable
		? actions.affordance.cardLabel
		: `${item.output.title} — source access unavailable`;
	const controls = selection ? (
		<span className="output-card-actions flex shrink-0">
			<Button
				size="icon"
				variant="ghost"
				className="output-card-open !static after:absolute after:inset-px after:content-['']"
				aria-label={germanCopy(
					`Select ${item.output.title}`,
					`${item.output.title} auswählen`,
				)}
				aria-pressed={selection.checked}
				disabled={selection.busy}
				onClick={selection.toggle}
			>
				{selection.checked ? (
					<CheckSquare size={20} weight="fill" aria-hidden />
				) : (
					<Square size={20} aria-hidden />
				)}
			</Button>
		</span>
	) : (
		<OutputMenu item={item} {...actions} />
	);
	const { target, openLabel } = actions.affordance;
	const href =
		target.kind === "workspace"
			? router.buildLocation({
					to: "/workspace/$workspaceId",
					params: { workspaceId: target.workspaceId },
					search: target.search,
				}).href
			: router.buildLocation({
					to: "/outputs/$outputId",
					params: { outputId: target.outputId },
					search: openLabel === "View" ? { view: READ_ONLY_OUTPUT_VIEW } : {},
				}).href;
	const title =
		contentAvailable && !selection ? (
			<Link
				href={href}
				data-file-open={item.output.id}
				variant="record"
				aria-label={cardLabel}
				aria-description={
					target.kind === "workspace"
						? (item.output.folderPath ?? undefined)
						: provenance
				}
				className="output-card-record w-fit max-w-full type-tedix-body aria-[current=page]:font-medium"
			>
				<span className="line-clamp-2 wrap-anywhere">{item.output.title}</span>
			</Link>
		) : (
			<Text as="span" role="body" className="line-clamp-2 wrap-anywhere">
				{item.output.title}
			</Text>
		);
	const passage = contentAvailable && item.match && (
		<Text
			as="span"
			role="label"
			tone="secondary"
			className="line-clamp-2 wrap-anywhere"
		>
			{item.output.kind === "presentation"
				? `Slide ${item.match.index + 1} · `
				: null}
			{item.match.snippet}
		</Text>
	);
	const archived = item.output.status === "archived";
	const sourceStatus = !selection &&
		contentAvailable &&
		!archived &&
		item.fileKind &&
		item.output.workspaceId && (
			<WorkspaceFileSourceStatus
				workspaceId={item.output.workspaceId}
				outputId={item.output.id}
				revisionId={item.output.currentRevisionId}
			/>
		);
	if (layout === "list") {
		return (
			<ResourceCard
				asListItem
				layout="list"
				label={cardLabel}
				disabled={!contentAvailable && !selection}
			>
				<IconFrame>
					<Icon size={18} />
				</IconFrame>
				{/* One shrinkable column: an auto track grew to an unbroken title
				    and pushed the row past a phone's edge. */}
				<span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-0.5">
					{title}
					{passage}
					{sourceStatus}
					<Text
						as="span"
						role="label"
						tone="secondary"
						className="wrap-anywhere"
					>
						{type.label} · {provenance} ·{" "}
						{archived ? <OutputArchiveLabel item={item} /> : creatorLabel(item)}
						<SharedNote item={item} />
						<PublicLinkNote item={item} />
						{!archived && (
							<span className="md:hidden">
								{" "}
								· {relativeTime(item.output.updatedAt)}
							</span>
						)}
					</Text>
					{!contentAvailable ? (
						<Text
							as="span"
							role="label"
							tone="secondary"
							className="inline-flex items-center gap-1"
						>
							<LockKey size={12} aria-hidden="true" />{" "}
							{germanCopy(
								"Source access unavailable",
								"Zugriff auf die Quelle nicht verfügbar",
							)}
						</Text>
					) : null}
				</span>
				{!archived && (
					<time
						dateTime={item.output.updatedAt}
						title={`Updated ${absoluteTime(item.output.updatedAt)}`}
						className="hidden shrink-0 text-kumo-subtle tabular-nums type-tedix-label md:block"
					>
						{relativeTime(item.output.updatedAt)}
					</time>
				)}
				{controls}
			</ResourceCard>
		);
	}
	return (
		<ResourceCard
			asListItem
			bodyClassName="grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3"
			label={cardLabel}
			disabled={!contentAvailable && !selection}
			preview={
				item.preview.kind === "metadata" ? (
					<FileSummaryPreview item={item} uploadKind={item.fileKind} />
				) : (
					<OutputPreview preview={item.preview} />
				)
			}
			actions={controls}
		>
			<>
				<IconFrame size="sm">
					<Icon size={16} />
				</IconFrame>
				<span className="grid min-w-0 gap-0.5">
					{title}
					{passage}
					{sourceStatus}
					<Text
						as="span"
						tone="secondary"
						role="label"
						className="line-clamp-2 wrap-anywhere"
					>
						{provenance} ·{" "}
						{archived ? <OutputArchiveLabel item={item} /> : creatorLabel(item)}
						<SharedNote item={item} />
						<PublicLinkNote item={item} />
						{!archived && (
							<>
								{" · "}
								<span className="sr-only">
									{outputMetric(item.preview)},{" "}
									{germanCopy("updated", "aktualisiert")}{" "}
								</span>
								<time
									dateTime={item.output.updatedAt}
									title={`Updated ${absoluteTime(item.output.updatedAt)}`}
								>
									{relativeTime(item.output.updatedAt)}
								</time>
							</>
						)}
					</Text>
				</span>
			</>
		</ResourceCard>
	);
}
