import { useShareCopy } from "@/components/guest-app-copy";
import { formatBytes } from "@/lib/format";
import {
	OsSharedFileSchema,
	type OsSharedFile,
} from "@tedix/api-contract/schemas/os-share-open";
import { imageRenditionUrl } from "@tedix/api-contract/utils/image-renditions";
import { useEffect, useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { buttonVariants } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";

const IMAGE_MIME_TYPES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"image/avif",
];
const VIDEO_MIME_TYPES = ["video/mp4", "video/webm", "video/quicktime"];

/** A shared file by type: a player, an image, a PDF viewer, or a download. */
function SharedFileBody({ file }: { file: OsSharedFile }) {
	const { t } = useShareCopy();
	const download = (
		<Link
			variant="plain"
			className={buttonVariants({ size: "sm", variant: "outline" })}
			href={file.url}
			download={file.filename}
			data-shared-file-download
		>
			{t("share_download")}
		</Link>
	);
	const caption = (
		<Text
			as="span"
			role="label"
			tone="secondary"
			className="min-w-0 wrap-anywhere"
		>
			{file.filename} · {formatBytes(file.size)}
		</Text>
	);
	let body = null;
	if (VIDEO_MIME_TYPES.includes(file.mimeType))
		body = (
			<video
				src={file.url}
				controls
				playsInline
				preload="metadata"
				className="max-h-[75vh] w-full rounded-lg bg-black"
				aria-label={file.filename}
			>
				<track kind="captions" />
			</video>
		);
	else if (IMAGE_MIME_TYPES.includes(file.mimeType))
		body = (
			<img
				src={imageRenditionUrl(file.url, 1280)}
				srcSet={`${imageRenditionUrl(file.url, 640)} 640w, ${imageRenditionUrl(file.url, 1280)} 1280w`}
				sizes="(max-width: 1280px) 100vw, 1280px"
				alt={file.filename}
				className="max-h-[75vh] w-full object-contain"
			/>
		);
	else if (file.mimeType === "application/pdf")
		body = (
			<iframe
				title={file.filename}
				src={file.url}
				className="h-[75vh] w-full rounded-lg border border-kumo-line"
			/>
		);
	return (
		<figure
			className="m-0 mx-auto grid w-full max-w-5xl min-w-0 grid-cols-[minmax(0,1fr)] gap-3"
			data-shared-file={file.mimeType}
		>
			{body}
			<figcaption className="flex flex-wrap items-center justify-between gap-2">
				{caption}
				{download}
			</figcaption>
		</figure>
	);
}

type Loaded =
	| { status: "loading" }
	| { status: "ready"; file: OsSharedFile }
	| { status: "unavailable" };

/**
 * The uploaded file of a shared document, read through the link's own
 * session. The media URL stays the same for the whole session, so the share
 * page's background rechecks never restart a playing video.
 */
export function SharedFileView({
	sessionToken,
	outputId,
}: {
	sessionToken: string;
	outputId: string;
}) {
	const { t } = useShareCopy();
	const [state, setState] = useState<Loaded>({ status: "loading" });
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		const controller = new AbortController();
		setState({ status: "loading" });
		fetch("/api/os-shared/file", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ sessionToken, outputId }),
			signal: controller.signal,
		})
			.then((response) =>
				response.ok
					? response.json()
					: Promise.reject(new Error("This file is unavailable")),
			)
			.then((body) => OsSharedFileSchema.parse(body))
			.then(
				(file) => {
					if (!controller.signal.aborted) setState({ status: "ready", file });
				},
				() => {
					if (!controller.signal.aborted) setState({ status: "unavailable" });
				},
			);
		return () => controller.abort();
	}, [sessionToken, outputId, attempt]);
	if (state.status === "loading")
		return <LoadingArea label={t("share_loading_file")} />;
	if (state.status === "unavailable")
		return (
			<LoadError
				title={t("share_file_failed")}
				help={t("share_file_failed_hint")}
				retryLabel={t("share_try_again")}
				onRetry={() => setAttempt((value) => value + 1)}
			/>
		);
	return <SharedFileBody file={state.file} />;
}
