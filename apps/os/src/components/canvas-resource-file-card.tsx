import { WorkspaceFileSourceStatus } from "@/components/workspace-file-source-status";
import { FileUnreadDot } from "@/components/unread-badge";
import type { OsOutputKind } from "@tedix/api-contract/schemas/os-output-content";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import type { WorkspaceUploadKind } from "@tedix/api-contract/schemas/workspace-files";
import { imageRenditionUrl } from "@tedix/api-contract/utils/image-renditions";
import { FILE_LINK_FRESH_MS } from "@/lib/workspace-file-link";
import { ResourceCard } from "@/components/resource-card";
import {
	OUTPUT_KIND_ICONS,
	WORKSPACE_UPLOAD_TYPES,
} from "@/components/output-workshop";
import { OutputPreview } from "@/components/output-preview";
import { OutputArchiveLabel } from "@/components/output-archive-label";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { SAVED_AS_LABELS } from "@/components/outputs-labels";
import { deliveryBadgeLabel } from "@/lib/canvas-deliverables";
import { relativeTime } from "@/lib/time";
import {
	type ReactNode,
	type SyntheticEvent,
	useEffect,
	useRef,
	useState,
} from "react";

export function canvasFileLabel(
	item: OsOutputLibraryItem,
	uploadKind?: WorkspaceUploadKind,
) {
	if (uploadKind) return WORKSPACE_UPLOAD_TYPES[uploadKind].label;
	if (item.output.savedAs) return SAVED_AS_LABELS[item.output.savedAs];
	const label = deliveryBadgeLabel(item);
	return label
		.replace(/^revise/, "Needs changes")
		.replace(/^pass/, "Passed review")
		.replace(/^reject/, "Rejected")
		.replace(/^candidate/, "Draft")
		.replace(/^approved/, "Approved")
		.replace(/^document$/, "Doc")
		.replace(/^sheet$/, "Spreadsheet")
		.replace(/^presentation$/, "Slides")
		.replace(/^video$/, "Video");
}

const OUTPUT_KIND_LABELS: Record<OsOutputKind, string> = {
	document: "Doc",
	sheet: "Spreadsheet",
	presentation: "Slides",
	video: "Video",
};

function FileThumbnail({
	workspaceId,
	resourceId,
	kind,
}: {
	workspaceId: string;
	resourceId: string;
	kind: "image" | "video";
}) {
	const region = useRef<HTMLDivElement>(null);
	const [visible, setVisible] = useState(false);
	useEffect(() => {
		if (!region.current || typeof IntersectionObserver === "undefined") {
			setVisible(true);
			return;
		}
		const observer = new IntersectionObserver(([entry]) =>
			setVisible(entry?.isIntersecting === true),
		);
		observer.observe(region.current);
		return () => observer.disconnect();
	}, []);
	const { data, isError, isStale, refetch } = useQuery({
		...osQuery.osWorkspaces.resources.getFile.queryOptions({
			input: { workspaceId, resourceId },
		}),
		enabled: visible,
		staleTime: FILE_LINK_FRESH_MS,
		retry: false,
	});
	const onError = (event: SyntheticEvent<HTMLElement>) => {
		event.currentTarget.hidden = true;
		// A picture first drawn after its link expired gets a new link.
		if (isStale) void refetch();
	};
	const url = !isError && data?.url;
	return (
		<div
			ref={region}
			className="pointer-events-none absolute inset-0"
			aria-hidden="true"
		>
			{url &&
				(kind === "image" ? (
					<img
						key={url}
						src={imageRenditionUrl(url, 320)}
						alt=""
						loading="lazy"
						className="h-full w-full object-cover"
						onError={onError}
					/>
				) : (
					<video
						key={url}
						src={`${url}#t=0.001`}
						muted
						playsInline
						preload="metadata"
						tabIndex={-1}
						className="h-full w-full object-cover"
						onError={onError}
					>
						<track kind="captions" />
					</video>
				))}
		</div>
	);
}

/** What a file is, with a small picture of an image or a video. */
export function FileSummaryPreview({
	item,
	uploadKind,
}: {
	item: OsOutputLibraryItem;
	uploadKind?: WorkspaceUploadKind;
}) {
	const Icon = uploadKind
		? WORKSPACE_UPLOAD_TYPES[uploadKind].icon
		: OUTPUT_KIND_ICONS[item.output.kind];
	const updated =
		item.output.status === "active" && relativeTime(item.output.updatedAt);
	return (
		<div className="relative grid h-full content-center justify-items-center gap-2 bg-kumo-tint px-4 text-center">
			<Icon
				aria-hidden
				className="text-kumo-subtle"
				size={32}
				weight="duotone"
			/>
			<Text as="span" role="label" tone="secondary">
				{uploadKind
					? WORKSPACE_UPLOAD_TYPES[uploadKind].label
					: OUTPUT_KIND_LABELS[item.output.kind]}
				{updated ? ` · Updated ${updated}` : ""}
			</Text>
			{item.output.workspaceId &&
				item.output.status === "active" &&
				(uploadKind === "image" || uploadKind === "video") && (
					<FileThumbnail
						workspaceId={item.output.workspaceId}
						resourceId={item.output.id}
						kind={uploadKind}
					/>
				)}
		</div>
	);
}

export function CanvasResourceFileCard({
	selected,
	onSelect,
	children,
	item,
	uploadKind,
	menu,
}: {
	selected: boolean;
	onSelect: () => void;
	children: ReactNode;
	item: OsOutputLibraryItem;
	uploadKind?: WorkspaceUploadKind;
	/** The file's "…" menu, beside Open. */
	menu: ReactNode;
}) {
	const label = `Open ${item.output.title}`;
	const disabled = item.preview.kind === "unavailable";
	const UploadIcon = uploadKind && WORKSPACE_UPLOAD_TYPES[uploadKind].icon;
	return (
		<ResourceCard
			label={label}
			selected={selected}
			disabled={disabled}
			// Open covers the whole card; only the "…" button sits above it.
			actions={
				<div className="output-card-actions workspace-app-footer flex items-center justify-between gap-1">
					<Button
						disabled={disabled}
						variant="ghost"
						size="sm"
						aria-label={label}
						onClick={onSelect}
						className="output-card-open static after:absolute after:inset-px after:content-['']"
					>
						Open
					</Button>
					{menu}
				</div>
			}
			preview={
				<div data-workspace-output-preview className="h-full">
					{item.preview.kind === "metadata" ? (
						<FileSummaryPreview item={item} uploadKind={uploadKind} />
					) : (
						<OutputPreview preview={item.preview} />
					)}
				</div>
			}
		>
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<FileUnreadDot outputId={item.output.id} />
				{UploadIcon && (
					<UploadIcon
						size={16}
						aria-hidden
						className="shrink-0 text-kumo-subtle"
					/>
				)}
				{children}
			</div>
			{uploadKind && item.output.workspaceId && !disabled && (
				<WorkspaceFileSourceStatus
					workspaceId={item.output.workspaceId}
					outputId={item.output.id}
					revisionId={item.output.currentRevisionId}
				/>
			)}
			{item.output.status === "archived" && (
				<Text as="p" role="label" tone="secondary" className="m-0">
					<OutputArchiveLabel item={item} />
				</Text>
			)}
		</ResourceCard>
	);
}
