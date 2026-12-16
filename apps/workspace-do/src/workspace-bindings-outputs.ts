import type { WorkspaceFileState } from "@tedix/api-contract/schemas/workspace-file-action";
import { ENDED_CODE_RUN_ERROR } from "./workspace-binding-call";
import {
	IMAGE_BYTES,
	IMAGE_COUNT,
	isPublishedChatUpload,
	workspaceImageAttachment,
	workspaceChatUpload,
} from "./attachments";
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
	"fileAction" | "chatFile" | "viewOutputImage" | "screenshotLink"
> {
	const { scope, turn, policy, data, accountActor, codeRun } = context;
	return {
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
