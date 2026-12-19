import {
	workspaceFileKey,
	type WorkspaceChatFileInput,
	type WorkspaceFilePart,
} from "@tedix/api-contract/schemas/workspace-files";
import { readWorkspaceFileManifest } from "../../lib/workspace-files";
import type { BaseContext } from "../orpc";
import { readAndKeepFileText } from "./os-workspace-file-text";
import {
	missingWorkspaceFile,
	validateUploadedFile,
} from "./os-workspace-file-upload";
import { resolveCreator } from "./workspace-request-context";

export async function prepareChatFileUpload(
	context: BaseContext,
	workspace: { organizationId: string; id: string },
	resourceId: string,
	parts: WorkspaceFilePart[],
) {
	const uploader = resolveCreator(context);
	const manifest = await readWorkspaceFileManifest(
		context.env,
		workspace.organizationId,
		workspace.id,
		resourceId,
	);
	if (
		!manifest?.chatOnly ||
		manifest.createdByKind !== uploader.kind ||
		manifest.createdById !== uploader.id
	)
		missingWorkspaceFile();
	if (!manifest.chatReady) {
		await validateUploadedFile(context, manifest, parts);
		await readAndKeepFileText(context, manifest, manifest, true);
		manifest.chatReady = true;
		const key = workspaceFileKey(
			manifest.organizationId,
			manifest.workspaceId,
			manifest.resourceId,
		);
		await context.env.SKILL_ARTIFACTS.put(
			`${key}.json`,
			JSON.stringify(manifest),
		);
	}
	return {
		resourceId: manifest.resourceId,
		filename: manifest.filename,
		mimeType: manifest.mimeType,
		size: manifest.size,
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
	const runtime = context.env.WORKSPACE_RUNTIME as unknown as {
		hasConversation(
			scope: { organizationId: string; workspaceId: string },
			id: string,
		): Promise<boolean>;
		readEvents(
			scope: { organizationId: string; workspaceId: string },
			input: { conversationId: string; after: number; limit: number },
		): Promise<unknown[]>;
	};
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
