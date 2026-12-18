import type { WorkspaceFileState } from "@tedix/api-contract/schemas/workspace-file-action";
import { ENDED_CODE_RUN_ERROR } from "./workspace-binding-call";
import {
	IMAGE_BYTES,
	IMAGE_COUNT,
	isPublishedChatUpload,
	workspaceImageAttachment,
	workspaceChatUpload,
	workspaceUploadManifest,
} from "./attachments";
import { WORKSPACE_IMAGE_MIME_TYPES } from "@tedix/api-contract/schemas/workspace-image";
import { imageRoom } from "./workspace-bindings-apps";
import { MAX_TOOL_IMAGES_PER_TURN } from "./tool-images";
import type { BindingDeps } from "./bindings";
import type {
	WorkspaceBindingContext,
	WorkspaceBindingHost,
} from "./workspace-bindings-types";

export function workspaceOutputBindingDeps(
	host: WorkspaceBindingHost,
	context: WorkspaceBindingContext,
	fileActionExpected?: WorkspaceFileState,
): Pick<
	BindingDeps,
	| "fileAction"
	| "chatFile"
	| "viewOutputImage"
	| "screenshotLink"
	| "showOutputImage"
	| "saveImage"
	| "generateImage"
> {
	const { scope, turn, policy, data, accountActor, codeRun } = context;
	// Saving and generating run as the person who sent this message, never
	// for a scheduled or handed-on turn without one.
	const sender =
		accountActor && policy.personSent
			? {
					organizationId: scope.organizationId,
					workspaceId: scope.workspaceId,
					conversationId: turn.conversationId,
					turnId: turn.turnId,
					userId: accountActor.id,
				}
			: undefined;
	return {
		showOutputImage: async (output, file) => {
			const manifest = await workspaceUploadManifest(
				host.env.SKILL_ARTIFACTS,
				scope,
				file,
			);
			// The browser loads it through the same signed file route Files
			// uses, so older uploads without a recorded type check show too,
			// and so does a chat upload someone saved to Files.
			if (
				!manifest ||
				(manifest.chatOnly &&
					!(await isPublishedChatUpload(
						data,
						output.outputId,
						file.resourceId,
					))) ||
				!(WORKSPACE_IMAGE_MIME_TYPES as readonly string[]).includes(
					manifest.mimeType,
				)
			)
				throw new Error(
					"This file is not a saved workspace PNG, JPEG, WebP or GIF picture",
				);
			if (!imageRoom(host, turn.turnId, 1))
				throw new Error(
					`At most ${MAX_TOOL_IMAGES_PER_TURN} pictures per answer`,
				);
			host.events.append(turn.conversationId, {
				type: "image.shown",
				turnId: turn.turnId,
				imageId: crypto.randomUUID(),
				file: { outputId: output.outputId, title: output.title },
			});
		},
		saveImage: sender
			? (input) => host.saveWorkspaceImage({ ...sender, ...input })
			: undefined,
		generateImage: sender
			? (input) => host.generateWorkspaceImage({ ...sender, ...input })
			: undefined,
		fileAction:
			accountActor && policy.personSent
				? (action) =>
						host.workspaceFileAction({
							...scope,
							phase: "apply",
							userId: accountActor.id,
							turnId: turn.turnId,
							action,
							expected: fileActionExpected,
						})
				: undefined,
		chatFile: (resourceId) =>
			host.events.hasChatFile(turn.conversationId, resourceId)
				? workspaceChatUpload(host.env.SKILL_ARTIFACTS, scope, resourceId)
				: Promise.resolve(null),
		viewOutputImage:
			codeRun && codeRun.id === turn.runId
				? async (outputId, file) => {
						if (!codeRun.supportsImages)
							throw new Error("This model cannot view images");
						const image = await workspaceImageAttachment(
							host.env.SKILL_ARTIFACTS,
							scope,
							file,
							() => isPublishedChatUpload(data, outputId, file.resourceId),
						);
						if (!image)
							throw new Error(
								"This Output is not a readable PNG, JPEG or WebP image",
							);
						if (host.codeRuns.get(turn.turnId) !== codeRun)
							throw new Error(ENDED_CODE_RUN_ERROR);
						const images = codeRun.imageAttachments;
						if (
							images.some(
								(ref) =>
									ref.outputId === outputId &&
									ref.resourceId === image.resourceId,
							)
						)
							return;
						if (
							images.length >= IMAGE_COUNT ||
							images.reduce((total, ref) => total + ref.size, image.size) >
								IMAGE_BYTES
						)
							throw new Error(
								"This Output image exceeds the image budget for this request",
							);
						images.push({ ...image, outputId });
					}
				: undefined,
		screenshotLink: async (attachmentId) => {
			const seq = host.events.chatFileSequence(
				turn.conversationId,
				attachmentId,
			);
			const output =
				seq === undefined ? await data.getOutput(attachmentId) : null;
			const file =
				seq !== undefined
					? { workspaceId: scope.workspaceId, resourceId: attachmentId }
					: output?.status === "active" && output.content?.kind === "document"
						? output.content.file
						: undefined;
			const image =
				file &&
				(await workspaceImageAttachment(
					host.env.SKILL_ARTIFACTS,
					scope,
					file,
					async () => seq !== undefined || output?.id === file.resourceId,
				));
			if (!image) throw new Error("The screenshot attachment is unavailable");
			if (seq === undefined)
				return `[Screenshot](/outputs/${encodeURIComponent(attachmentId)})`;
			const query = new URLSearchParams({
				pane: "chat",
				conversation: turn.conversationId,
				chatFile: `${attachmentId}:${seq}`,
			});
			return `[Screenshot](/workspace/${encodeURIComponent(scope.workspaceId)}?${query})`;
		},
	};
}
