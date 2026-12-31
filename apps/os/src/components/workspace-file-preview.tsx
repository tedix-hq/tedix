import {
	lazy,
	Suspense,
	useEffect,
	useRef,
	useState,
	type MediaHTMLAttributes,
} from "react";
import {
	WORKSPACE_FILE_AUDIO_TYPES,
	WORKSPACE_FILE_IMAGE_TYPES,
	WORKSPACE_FILE_VIDEO_TYPES,
	type WorkspaceChatFileLocation,
	type WorkspaceFileSource,
} from "@tedix/api-contract/schemas/workspace-files";
import { FILE_LINK_FRESH_MS } from "@/lib/workspace-file-link";
import { LoadingArea } from "@/components/loading-area";
import { formatBytes } from "@/lib/format";
import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { buttonVariants } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { LoadError } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import { officeFileFormat } from "@tedix/api-contract/utils/office-file-format";
import { imageRenditionUrl } from "@tedix/api-contract/utils/image-renditions";
import { ZoomableImage } from "@/components/zoomable-image";
import { isTextFile } from "@tedix/api-contract/utils/workspace-file-text";
import {
	TEXT_PREVIEW_MAX_BYTES,
	TextFilePreview,
} from "@/components/text-file-preview";

const OfficeFilePreview = lazy(async () => ({
	default: (await import("@/components/office-file-preview")).OfficeFilePreview,
}));
const PdfPagePreview = lazy(async () => ({
	default: (await import("@/components/pdf-page-preview")).PdfPagePreview,
}));

/** Larger files are offered as a download; reading them would stall the page. */
const OFFICE_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;

export const IMAGE_MIME_TYPES = WORKSPACE_FILE_IMAGE_TYPES;

/**
 * A media event is obsolete when the element still plays a resource other than
 * the one the current `src` attribute selected — for example events queued
 * before a file change or before a signed-URL rotation finished loading.
 */
function currentSourceLoaded(video: HTMLMediaElement) {
	return video.currentSrc !== "" && video.currentSrc === video.src;
}

export function WorkspaceFilePreview({
	workspaceId,
	resourceId,
	chat,
	embedded = false,
	page,
}: {
	workspaceId: string;
	resourceId: string;
	chat?: WorkspaceChatFileLocation;
	embedded?: boolean;
	/** The page a PDF opens at. */
	page?: number;
}) {
	const query = useQuery({
		...osQuery.osWorkspaces.resources.getFile.queryOptions({
			input: { workspaceId, resourceId, ...(chat ? { chat } : {}) },
		}),
		staleTime: FILE_LINK_FRESH_MS,
	});
	const renewLink = () => {
		if (query.isStale && !query.isFetching) void query.refetch();
	};
	if (query.isPending) {
		return <LoadingArea className="h-60" label="Loading file" />;
	}
	if (query.isError) {
		return (
			<LoadError
				title="This file could not be loaded"
				help="It may be unavailable or you may no longer have access."
				error={query.error}
				onRetry={() => void query.refetch()}
				retrying={query.isFetching}
			/>
		);
	}
	return (
		<FilePreviewContent
			workspaceId={workspaceId}
			resourceId={resourceId}
			file={query.data}
			page={page}
			allowEditableCopy={!chat && !embedded}
			getCopyUrl={async () => {
				if (!query.isStale) return query.data.url;
				const { data } = await query.refetch({
					cancelRefetch: false,
					throwOnError: true,
				});
				if (!data) throw new Error("The file could not be loaded.");
				return data.url;
			}}
			onUse={renewLink}
		/>
	);
}

export function WorkspaceLocalFilePreview({
	workspaceId,
	resourceId,
	file,
	mimeType,
}: {
	workspaceId: string;
	resourceId: string;
	file: File;
	mimeType: string;
}) {
	const [source, setSource] = useState<string>();
	useEffect(() => {
		const url = URL.createObjectURL(file.slice(0, file.size, mimeType));
		setSource(url);
		return () => URL.revokeObjectURL(url);
	}, [file, mimeType]);
	if (!source) return <LoadingArea className="h-60" label="Loading file" />;
	return (
		<FilePreviewContent
			workspaceId={workspaceId}
			resourceId={resourceId}
			file={{ filename: file.name, size: file.size, mimeType, url: source }}
			allowEditableCopy={false}
		/>
	);
}

/** The page a file was downloaded from in a browser tab, and by which tedi. */
function DownloadedFrom({ source }: { source: WorkspaceFileSource }) {
	return (
		<>
			{" · Downloaded "}
			{source.tedi ? `by ${source.tedi} ` : ""}
			{"from "}
			<Link href={source.url} target="_blank" rel="noopener noreferrer">
				{URL.parse(source.url)?.host ?? source.url}
			</Link>
		</>
	);
}

function FilePreviewContent({
	workspaceId,
	resourceId,
	file,
	page,
	allowEditableCopy,
	getCopyUrl,
	onUse,
}: {
	workspaceId: string;
	resourceId: string;
	file: {
		filename: string;
		size: number;
		mimeType: string;
		url: string;
		source?: WorkspaceFileSource;
	};
	page?: number;
	allowEditableCopy: boolean;
	getCopyUrl?: () => Promise<string>;
	/** The person points at the file, focuses it, or it needs more data. */
	onUse?: () => void;
}) {
	const fileKey = `${workspaceId}/${resourceId}`;
	const playback = useRef({ fileKey, time: 0, playing: false });
	const isVideo = WORKSPACE_FILE_VIDEO_TYPES.includes(file.mimeType);
	const isAudio = WORKSPACE_FILE_AUDIO_TYPES.includes(file.mimeType);
	const Player = isVideo ? "video" : "audio";
	// A refreshed signed URL keeps playback state only for the same file.
	if (playback.current.fileKey !== fileKey || !(isVideo || isAudio))
		playback.current = { fileKey, time: 0, playing: false };
	const src = file.url;
	const [failedSource, setFailedSource] = useState<string>();
	const mediaProps: MediaHTMLAttributes<HTMLMediaElement> = {
		src,
		controls: true,
		preload: "metadata",
		"aria-label": file.filename,
		onError: () => {
			setFailedSource(src);
			onUse?.();
		},
		onTimeUpdate: ({ currentTarget: media }) => {
			if (currentSourceLoaded(media) && media.readyState > 0)
				playback.current.time = media.currentTime;
		},
		onPlay: ({ currentTarget: media }) => {
			if (currentSourceLoaded(media)) playback.current.playing = true;
		},
		onPause: ({ currentTarget: media }) => {
			if (currentSourceLoaded(media) && media.readyState > 0)
				playback.current.playing = false;
		},
		onLoadedMetadata: ({ currentTarget: media }) => {
			if (!currentSourceLoaded(media)) return;
			media.currentTime = playback.current.time;
			if (playback.current.playing)
				void media.play().catch(() => {
					playback.current.playing = false;
				});
		},
	};
	const officeFormat =
		file.size <= OFFICE_PREVIEW_MAX_BYTES
			? officeFileFormat(file.filename, file.mimeType)
			: null;
	return (
		<figure
			className="m-0 grid w-full min-w-0 grid-cols-[minmax(0,1fr)] gap-3"
			onPointerEnter={onUse}
			onFocusCapture={onUse}
		>
			{(isVideo || isAudio) && failedSource !== src ? (
				<Player
					key={`${fileKey}/${src}`}
					{...mediaProps}
					className={
						isVideo ? "max-h-[70vh] w-full rounded-lg bg-black" : "w-full"
					}
					playsInline={isVideo || undefined}
				>
					{isVideo && <track kind="captions" />}
				</Player>
			) : file.mimeType === "application/pdf" ? (
				page === undefined ? (
					<iframe
						title={file.filename}
						src={src}
						className="h-[70vh] w-full rounded-lg border border-kumo-line"
					/>
				) : (
					<Suspense
						fallback={
							<LoadingArea className="h-60" label={`Loading page ${page}`} />
						}
					>
						<PdfPagePreview key={`${src}#${page}`} url={src} page={page} />
					</Suspense>
				)
			) : IMAGE_MIME_TYPES.includes(file.mimeType) ? (
				<ZoomableImage
					src={imageRenditionUrl(src, 1280)}
					srcSet={`${imageRenditionUrl(src, 640)} 640w, ${imageRenditionUrl(src, 1280)} 1280w`}
					sizes="(max-width: 1280px) 100vw, 1280px"
					alt={file.filename}
				/>
			) : officeFormat ? (
				<Suspense
					fallback={
						<Text as="p" role="body" tone="secondary">
							Reading file…
						</Text>
					}
				>
					<OfficeFilePreview
						key={JSON.stringify([fileKey, officeFormat, allowEditableCopy])}
						workspaceId={workspaceId}
						resourceId={resourceId}
						url={src}
						filename={file.filename}
						format={officeFormat}
						allowEditableCopy={allowEditableCopy}
					/>
				</Suspense>
			) : !officeFileFormat(file.filename, file.mimeType) &&
			  isTextFile(file.filename, file.mimeType) ? (
				<TextFilePreview
					key={fileKey}
					partial={file.size > TEXT_PREVIEW_MAX_BYTES}
					workspaceId={workspaceId}
					resourceId={resourceId}
					url={src}
					copy={
						allowEditableCopy && getCopyUrl
							? { filename: file.filename, size: file.size, getUrl: getCopyUrl }
							: undefined
					}
				/>
			) : (
				<Text as="p" role="body">
					Download this file to open it.
				</Text>
			)}
			<figcaption className="flex flex-wrap items-center justify-between gap-2">
				<Text
					as="span"
					role="label"
					tone="secondary"
					className="min-w-0 wrap-anywhere"
				>
					{file.filename} · {formatBytes(file.size)}
					{page !== undefined && file.mimeType === "application/pdf"
						? ` · Page ${page}`
						: null}
					{file.source ? <DownloadedFrom source={file.source} /> : null}
				</Text>
				<div className="flex flex-wrap gap-2">
					{page !== undefined && file.mimeType === "application/pdf" && (
						<Link
							variant="plain"
							className={buttonVariants({ size: "sm", variant: "outline" })}
							render={<a href={`${src}#page=${page}`} />}
							target="_blank"
							rel="noopener noreferrer"
						>
							Open full PDF
						</Link>
					)}
					<Link
						variant="plain"
						className={buttonVariants({ size: "sm", variant: "outline" })}
						href={
							src.startsWith("/api/workspace-files/")
								? `${src}&download=1`
								: src
						}
						download={file.filename}
					>
						Download file
					</Link>
				</div>
			</figcaption>
		</figure>
	);
}
