import { ORPCError } from "@orpc/server";
import { Buffer } from "node:buffer";
import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import {
	WORKSPACE_FILE_IMAGE_TYPES,
	WORKSPACE_PHOTO_MAX_BYTES,
	WorkspaceFileReferenceSchema,
	workspaceFileKey,
} from "@tedix/api-contract/schemas/workspace-files";
import type { ExportedWorkspaceFile } from "@tedix/api-contract/utils/os-document-html";
import { workspaceFileMimeMatches } from "../../lib/workspace-file-validation";
import { type BaseContext, ErrorCodes } from "../orpc";
import { requirePublishedFile } from "./os-workspace-files";
import { requireWorkspace } from "./workspace-guards";

export async function readExportWorkspaceFiles(
	context: BaseContext,
	output: { organizationId: string; workspaceId: string | null },
	nodes: readonly OsRichTextNode[],
) {
	const files = new Map<OsRichTextNode, ExportedWorkspaceFile>();
	let remainingBytes = WORKSPACE_PHOTO_MAX_BYTES;
	let workspaceAccess: Promise<boolean> | undefined;
	function* fileNodes(
		nodes: readonly OsRichTextNode[],
	): Generator<OsRichTextNode> {
		for (const node of nodes) {
			if (node.type === "workspaceFile") yield node;
			else if (node.content) yield* fileNodes(node.content);
		}
	}
	async function canRead<T>(read: () => Promise<T>): Promise<T | undefined> {
		try {
			return await read();
		} catch (error) {
			if (
				error instanceof ORPCError &&
				(error.code === ErrorCodes.NOT_FOUND ||
					error.code === ErrorCodes.FORBIDDEN)
			)
				return undefined;
			throw error;
		}
	}
	for (const node of fileNodes(nodes)) {
		const savedName = node.attrs?.name;
		const file: ExportedWorkspaceFile = {
			name:
				typeof savedName === "string" && savedName.trim()
					? savedName.trim().slice(0, 200)
					: "Workspace file",
		};
		files.set(node, file);
		const ref = WorkspaceFileReferenceSchema.safeParse(node.attrs);
		if (!ref.success || ref.data.workspaceId !== output.workspaceId) continue;
		const { workspaceId, resourceId } = ref.data;
		// The Doc only opens embeds in its own workspace. A share of the Doc
		// does not confer access to that workspace or to a derived file revision.
		workspaceAccess ??= canRead(() =>
			requireWorkspace(context, workspaceId),
		).then((workspace) => workspace?.organizationId === output.organizationId);
		if (!(await workspaceAccess)) continue;
		const manifest = await canRead(() =>
			requirePublishedFile(
				context,
				output.organizationId,
				workspaceId,
				resourceId,
			),
		);
		if (!manifest) continue;
		file.name = manifest.filename;
		const { mimeType, size } = manifest;
		if (
			!manifest.mimeValidated ||
			!WORKSPACE_FILE_IMAGE_TYPES.includes(mimeType)
		)
			continue;
		// Bound the total embedded bytes, including repeated placements.
		if (size > remainingBytes) continue;
		const object = await context.env.SKILL_ARTIFACTS.get(
			workspaceFileKey(output.organizationId, workspaceId, resourceId),
		);
		if (!object || object.size !== size) {
			await object?.body.cancel();
			continue;
		}
		const bytes = Buffer.from(await object.arrayBuffer());
		if (!workspaceFileMimeMatches(mimeType, bytes.subarray(0, 512))) continue;
		remainingBytes -= bytes.byteLength;
		file.src = `data:${mimeType};base64,${bytes.toString("base64")}`;
	}
	return files;
}
