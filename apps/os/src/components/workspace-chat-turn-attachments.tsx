import { Link as RouterLink } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { ChatImagePreview } from "@/components/chat-image-preview";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import type { ChatToolImage, ChatTurn } from "@/lib/workspace-chat-state";

const WidgetFrame = lazy(async () => ({
	default: (await import("@/components/widget-frame")).WidgetFrame,
}));

export function TurnAttachments({
	views,
	images,
	workspaceId,
}: {
	views: ChatTurn["views"];
	images: ChatTurn["images"];
	workspaceId: string;
}) {
	return (
		<>
			{views?.map((view) => (
				<div
					className="workspace-chat-view"
					data-testid="workspace-chat-view"
					key={view.viewId}
				>
					<Suspense
						fallback={<LoadingArea className="h-24" label="Opening view" />}
					>
						<WidgetFrame
							appSlug={view.appSlug}
							resourceUri={view.resourceUri}
							title={view.title}
							toolResult={view.toolResult}
							unavailable={
								<Text role="caption" tone="secondary">
									This view could not be loaded.
								</Text>
							}
						/>
					</Suspense>
				</div>
			))}
			{images?.map((image) => (
				<ToolImage
					image={image}
					key={image.imageId}
					workspaceId={workspaceId}
				/>
			))}
		</>
	);
}

const TOOL_IMAGE_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);

/**
 * A picture under the answer: a saved workspace file, or one an app step
 * returned. Only checked base64 pictures reach the chat.
 */
function ToolImage({
	image,
	workspaceId,
}: {
	image: ChatToolImage;
	workspaceId: string;
}) {
	if ("file" in image)
		return (
			<RouterLink
				className="block w-fit"
				data-testid="workspace-chat-saved-image"
				to="/outputs/$outputId"
				params={{ outputId: image.file.outputId }}
				aria-label={`Open ${image.file.title}`}
			>
				<ChatImagePreview
					workspaceId={workspaceId}
					outputId={image.file.outputId}
					title={image.file.title}
				/>
			</RouterLink>
		);
	if (
		!TOOL_IMAGE_TYPES.has(image.mimeType) ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
	)
		return null;
	return (
		<img
			alt="Picture returned by an app"
			className="workspace-chat-image-preview workspace-chat-tool-image"
			data-testid="workspace-chat-tool-image"
			src={`data:${image.mimeType};base64,${image.data}`}
		/>
	);
}
