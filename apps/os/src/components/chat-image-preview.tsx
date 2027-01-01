import { type ReactNode, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { WorkspaceChatFileLocation } from "@tedix/api-contract/schemas/workspace-files";
import { Button } from "@/components/kumo/button";
import { imageRenditionUrl } from "@tedix/api-contract/utils/image-renditions";
import { osQuery } from "@/lib/os-query-options";
import { IMAGE_MIME_TYPES } from "@/components/workspace-file-preview";

/**
 * A small preview of an uploaded picture. Workspace uploads have a resource
 * that identifies pictures; chat-only uploads get their type from the file.
 */
export function ChatImagePreview({
	workspaceId,
	outputId,
	title,
	size = "message",
	onOpen,
	chat,
}: {
	workspaceId: string;
	outputId: string;
	title: string;
	/** A chip in the composer shows a thumbnail; a sent message shows more. */
	size?: "chip" | "message";
	/** Tapping the picture opens it larger. */
	onOpen?: () => void;
	chat?: WorkspaceChatFileLocation;
}) {
	// Read the one resource: a workspace's file list is capped, so a new
	// upload in a busy workspace may not be on it.
	const resource = useQuery({
		...osQuery.osWorkspaces.resources.get.queryOptions({
			input: { workspaceId, resourceId: outputId },
		}),
		enabled: !chat,
		retry: false,
		staleTime: Infinity,
	}).data?.resource;
	const mimeType =
		resource?.resourceType === "file" ? resource.metadata.mimeType : undefined;
	const isImage =
		typeof mimeType === "string" && IMAGE_MIME_TYPES.includes(mimeType);
	const input = {
		workspaceId,
		resourceId: outputId,
		...(chat ? { chat } : {}),
	};
	const file = useQuery({
		...osQuery.osWorkspaces.resources.getFile.queryOptions({ input }),
		enabled: Boolean(chat) || isImage,
		...(chat ? { retry: false } : {}),
	});
	if (
		!file.data ||
		!(chat ? IMAGE_MIME_TYPES.includes(file.data.mimeType) : isImage)
	)
		return null;
	const image = (
		<ChatPreviewImage
			key={JSON.stringify(input)}
			title={title}
			size={size}
			fileUrl={file.data.url}
			refresh={() => void file.refetch({ cancelRefetch: false })}
		/>
	);
	return onOpen ? (
		<ChatImageOpen title={title} onOpen={onOpen}>
			{image}
		</ChatImageOpen>
	) : (
		image
	);
}

export function ChatPreviewImage({
	title,
	size,
	fileUrl,
	refresh,
	className = "workspace-chat-image-preview",
}: {
	title: string;
	size: "chip" | "message";
	fileUrl: string;
	refresh: () => void;
	className?: string;
}) {
	// A loaded image doesn't need a new signature, even if another reader
	// refreshes the shared file query.
	const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
	const retried = useRef(false);
	const url = loadedUrl ?? fileUrl;
	// Preset-width renditions: a 96px chip, a 640px message preview (1280 for
	// dense screens). The API serves the original when renditions are off.
	return (
		<img
			alt={title}
			className={className}
			data-size={size}
			data-testid="chat-image-preview"
			src={imageRenditionUrl(url, size === "chip" ? 96 : 640)}
			srcSet={
				size === "chip"
					? undefined
					: `${imageRenditionUrl(url, 640)} 1x, ${imageRenditionUrl(url, 1280)} 2x`
			}
			onLoad={() => {
				setLoadedUrl(url);
				retried.current = false;
			}}
			onError={() => {
				if (retried.current) return;
				retried.current = true;
				setLoadedUrl(null);
				if (url === fileUrl) refresh();
			}}
		/>
	);
}

/** Makes a chat picture a button that opens it larger, as other AI chats do. */
export function ChatImageOpen({
	title,
	onOpen,
	children,
}: {
	title: string;
	onOpen: () => void;
	children: ReactNode;
}) {
	return (
		<Button
			type="button"
			variant="ghost"
			multiline
			className="workspace-chat-image-open"
			aria-label={`Open ${title}`}
			onClick={onOpen}
		>
			{children}
		</Button>
	);
}
