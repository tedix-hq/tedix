import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import { imageRenditionUrl } from "@tedix/api-contract/utils/image-renditions";
import { osQuery } from "@/lib/os-query-options";
import { IMAGE_MIME_TYPES } from "@/components/workspace-file-preview";

/**
 * A small preview of an uploaded picture attached to a chat message. An
 * uploaded file's document shares its resource's id, so that resource says
 * whether the attachment is a picture. Any other attachment has no such
 * resource and shows nothing; the caller keeps its plain link.
 */
export function ChatImagePreview({
	workspaceId,
	outputId,
	title,
	size = "message",
	onOpen,
}: {
	workspaceId: string;
	outputId: string;
	title: string;
	/** A chip in the composer shows a thumbnail; a sent message shows more. */
	size?: "chip" | "message";
	/** Tapping the picture opens it larger. */
	onOpen?: () => void;
}) {
	// Read the one resource: a workspace's file list is capped, so a new
	// upload in a busy workspace may not be on it.
	const resource = useQuery({
		...osQuery.osWorkspaces.resources.get.queryOptions({
			input: { workspaceId, resourceId: outputId },
		}),
		retry: false,
		staleTime: Infinity,
	}).data?.resource;
	const mimeType =
		resource?.resourceType === "file" ? resource.metadata.mimeType : undefined;
	const isImage =
		typeof mimeType === "string" && IMAGE_MIME_TYPES.includes(mimeType);
	const file = useQuery({
		...osQuery.osWorkspaces.resources.getFile.queryOptions({
			input: { workspaceId, resourceId: outputId },
		}),
		enabled: isImage,
		// The signed link lasts five minutes; renew it before it lapses.
		refetchInterval: 240_000,
	});
	if (!isImage || !file.data) return null;
	// Preset-width renditions: a 96px chip, a 640px message preview (1280 for
	// dense screens). The API serves the original when renditions are off.
	const url = file.data.url;
	const image = (
		<img
			alt={title}
			className="workspace-chat-image-preview"
			data-size={size}
			data-testid="chat-image-preview"
			src={imageRenditionUrl(url, size === "chip" ? 96 : 640)}
			srcSet={
				size === "chip"
					? undefined
					: `${imageRenditionUrl(url, 640)} 1x, ${imageRenditionUrl(url, 1280)} 2x`
			}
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
