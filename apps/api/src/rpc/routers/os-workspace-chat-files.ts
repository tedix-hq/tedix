import {
	MACHINE_CHAT_FILE_TEXT_MAX_CHARS,
	MACHINE_CHAT_FILES_MAX_BYTES,
} from "@tedix/api-contract/schemas/machine-constants";
import { ChatFileMimeTypeSchema } from "@tedix/api-contract/schemas/machine-tool-calls";
import {
	workspaceFileKey,
	type OwnPlanMiss,
	type WorkspaceChatFileInput,
	type WorkspaceFileManifest,
	type WorkspaceFilePart,
} from "@tedix/api-contract/schemas/workspace-files";
import {
	workspaceFileTextFormat,
	type WorkspaceFileText,
} from "@tedix/api-contract/utils/workspace-file-text";
import { readWorkspaceFileManifest } from "../../lib/workspace-file-manifest";
import { storeWorkspaceFileText } from "../../lib/workspace-files";
import type { BaseContext } from "../orpc";
import { readFileText } from "../../services/os-workspace-file-text";
import {
	missingWorkspaceFile,
	validateUploadedFile,
} from "./os-workspace-file-upload";
import { requireOrgId } from "../org-scope";
import { resolveCreator } from "./workspace-request-context";
import { requireWorkspace } from "./workspace-guards";
import { requireWorkspaceRuntime } from "../../services/workspace-runtime";

/**
 * What a reply on the person's own computer misses of this file, so the chat
 * can say it before the message is sent. The message itself settles it.
 */
function ownPlanMisses(
	file: WorkspaceFileManifest,
	text: WorkspaceFileText | null,
	startRead: boolean,
): OwnPlanMiss | undefined {
	const format = workspaceFileTextFormat(file.filename, file.mimeType);
	// A plain text or table is read from the upload itself.
	const length =
		text?.status === "text"
			? text.text.length
			: !text && (format === "text" || format === "csv")
				? file.size
				: null;
	if (length !== null)
		return length > MACHINE_CHAT_FILE_TEXT_MAX_CHARS ? "rest" : undefined;
	if (
		ChatFileMimeTypeSchema.safeParse(file.mimeType).success &&
		file.size <= MACHINE_CHAT_FILES_MAX_BYTES
	)
		return file.mimeType === "application/pdf" ? "scan" : undefined;
	return startRead ? "rest" : "all";
}

export async function prepareChatFileUpload(
	context: BaseContext,
	input: {
		workspaceId: string;
		resourceId: string;
		parts: WorkspaceFilePart[];
	},
) {
	const organizationId = requireOrgId(context);
	const [, manifest] = await Promise.all([
		requireWorkspace(context, input.workspaceId),
		readWorkspaceFileManifest(
			context.env,
			organizationId,
			input.workspaceId,
			input.resourceId,
		),
	]);
	const uploader = resolveCreator(context);
	if (
		!manifest?.chatOnly ||
		manifest.createdByKind !== uploader.kind ||
		manifest.createdById !== uploader.id
	)
		missingWorkspaceFile();
	if (!manifest.chatReady) {
		await validateUploadedFile(context, manifest, input.parts);
		const { text, blocks } = await readFileText(context.env, manifest);
		manifest.ownPlanMisses = ownPlanMisses(manifest, text, blocks.length > 0);
		manifest.chatReady = true;
		const key = workspaceFileKey(
			manifest.organizationId,
			manifest.workspaceId,
			manifest.resourceId,
		);
		await Promise.all([
			text && storeWorkspaceFileText(context.env, manifest, text, true),
			context.env.SKILL_ARTIFACTS.put(`${key}.json`, JSON.stringify(manifest)),
		]);
	}
	return {
		resourceId: manifest.resourceId,
		filename: manifest.filename,
		mimeType: manifest.mimeType,
		size: manifest.size,
		...(manifest.ownPlanMisses
			? { ownPlanMisses: manifest.ownPlanMisses }
			: {}),
	};
}

/** A file ID is not sufficient to read or publish a chat upload. */
export async function requireChatFile(
	context: BaseContext,
	organizationId: string,
	input: WorkspaceChatFileInput,
) {
	const scope = { organizationId, workspaceId: input.workspaceId };
	const { conversationId, seq } = input.chat;
	const runtime = requireWorkspaceRuntime(context.env);
	if (!(await runtime.hasConversation(scope, conversationId)))
		missingWorkspaceFile();
	const events = await runtime.readEvents(scope, {
		conversationId,
		after: seq - 1,
		limit: 1,
	});
	const event = events[0] as
		| {
				conversationId?: string;
				seq?: number;
				type?: string;
				attachments?: Array<{ outputId: string; chatOnly?: boolean }>;
		  }
		| undefined;
	if (
		event?.seq !== seq ||
		event.conversationId !== conversationId ||
		![
			"turn.started",
			"message.queued",
			"message.read",
			"message.returned",
		].includes(event.type ?? "") ||
		!event.attachments?.some(
			(file) => file.chatOnly && file.outputId === input.resourceId,
		)
	)
		missingWorkspaceFile();
	const manifest = await readWorkspaceFileManifest(
		context.env,
		organizationId,
		input.workspaceId,
		input.resourceId,
	);
	if (!manifest?.chatOnly || !manifest.chatReady) missingWorkspaceFile();
	return manifest;
}
