import { CallNotApplied } from "./call-failure";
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
import {
	MAX_IMAGE_GENERATIONS_PER_TURN,
	MAX_TOOL_IMAGES_PER_TURN,
} from "./tool-images";
import type { BindingDeps } from "./bindings";
import type {
	WorkspaceBindingContext,
	WorkspaceBindingHost,
} from "./workspace-bindings-types";
import { withChatLocation } from "./file-actions";

export function workspaceOutputBindingDeps(
	host: WorkspaceBindingHost,
	context: WorkspaceBindingContext,
	generatingImages: Set<string>,
	fileActionExpected?: WorkspaceFileState,
): Pick<
	BindingDeps,
	| "fileAction"
	| "chatFile"
	| "viewOutputImage"
	| "openWorkFile"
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
				throw new CallNotApplied(
					"This file is not a saved workspace PNG, JPEG, WebP or GIF picture",
				);
			if (!imageRoom(host, turn.turnId, 1))
				throw new CallNotApplied(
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
			? async (input) => {
					const { conversationId, turnId, runId } = turn;
					if (runId && host.codeRuns.get(turnId)?.id !== runId)
						throw new CallNotApplied(ENDED_CODE_RUN_ERROR);
					const key = `image-generations:${conversationId}:${turnId}`;
					const attempts = host.store.get<number>(key) ?? 0;
					if (attempts >= MAX_IMAGE_GENERATIONS_PER_TURN)
						throw new CallNotApplied(
							`This turn has reached its limit of ${MAX_IMAGE_GENERATIONS_PER_TURN} picture generation attempts. Save any remaining links and ask the person to continue in a new message.`,
						);
					if (generatingImages.has(turnId))
						throw new CallNotApplied(
							"A picture is already being generated for this turn. Wait for it to finish before generating another.",
						);

					// A failed call may already have reached the paid provider.
					// Count it across code runs and approval replays for this turn.
					host.store.put(key, attempts + 1);
					generatingImages.add(turnId);
					try {
						return await host.generateWorkspaceImage({ ...sender, ...input });
					} finally {
						generatingImages.delete(turnId);
					}
				}
			: undefined,
		fileAction:
			accountActor && policy.personSent
				? (action) =>
						host.workspaceFileAction({
							...scope,
							phase: "apply",
							userId: accountActor.id,
							turnId: turn.turnId,
							action: withChatLocation(
								action,
								turn.conversationId,
								(conversationId, resourceId) =>
									host.events.chatFileSequence(conversationId, resourceId),
							),
							expected: fileActionExpected,
						})
				: undefined,
		chatFile: async (resourceId) => {
			const seq = host.events.chatFileSequence(turn.conversationId, resourceId);
			if (seq === undefined) return null;
			const file = await workspaceChatUpload(
				host.env.SKILL_ARTIFACTS,
				scope,
				resourceId,
			);
			return (
				file && { ...file, chat: { conversationId: turn.conversationId, seq } }
			);
		},
		openWorkFile: async (input) => {
			const images = codeRun?.imageAttachments;
			// Inline task photos cannot be hydrated using the workspace's storage key.
			// Bound their stored bytes separately from workspace image references.
			const room =
				codeRun?.supportsImages && images && images.length < IMAGE_COUNT
					? Math.max(
							0,
							512 * 1024 -
								images.reduce((sum, ref) => sum + (ref.data ? ref.size : 0), 0),
						)
					: 0;
			const { result, image } = await data.openWorkFile(input, room);
			if (!image || !codeRun || !images) return result;
			if (host.codeRuns.get(turn.turnId) !== codeRun)
				throw new CallNotApplied(ENDED_CODE_RUN_ERROR);
			if (
				!images.some(({ resourceId }) => resourceId === image.resourceId) &&
				images.length < IMAGE_COUNT &&
				images.reduce(
					(sum, ref) => sum + (ref.data ? ref.size : 0),
					image.size,
				) <=
					512 * 1024 &&
				images.reduce((sum, ref) => sum + ref.size, image.size) <= IMAGE_BYTES
			)
				images.push(image);
			return {
				...result,
				imageShown: images.some(
					({ resourceId }) => resourceId === image.resourceId,
				),
			};
		},
		viewOutputImage:
			codeRun && codeRun.id === turn.runId
				? async (outputId, file) => {
						if (!codeRun.supportsImages)
							throw new CallNotApplied("This model cannot view images");
						const image = await workspaceImageAttachment(
							host.env.SKILL_ARTIFACTS,
							scope,
							file,
							() => isPublishedChatUpload(data, outputId, file.resourceId),
						);
						if (!image)
							throw new CallNotApplied(
								"This Output is not a readable PNG, JPEG or WebP image",
							);
						if (host.codeRuns.get(turn.turnId) !== codeRun)
							throw new CallNotApplied(ENDED_CODE_RUN_ERROR);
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
							throw new CallNotApplied(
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
			if (!image)
				throw new CallNotApplied("The screenshot attachment is unavailable");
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
