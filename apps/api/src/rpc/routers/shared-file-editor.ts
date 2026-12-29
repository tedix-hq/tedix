import { sharedFileRole } from "../../lib/os-share-guest-access";
import {
	buildVersionedEditorBlueprint,
	editorManifestSlot,
	isOutputEditorKind,
} from "../../services/os-output-editor-manifest";
import { getOsOutput } from "../../services/workspace-output-storage-reads";
import { requireOrgId } from "../org-scope";
import { createError, ErrorCodes } from "../orpc";
import { queryDb, readOs } from "./share-link-shared";

/**
 * The page code of a file's editor, for a person who was given that one file
 * and has no workspace app to open it in. It holds no file content.
 */
export const sharedFileOpen = readOs.shares.openFile.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const db = queryDb(context);
		const userId = context.authType === "user" ? context.user?.sub : undefined;
		const [fileRole, output] = await Promise.all([
			userId
				? sharedFileRole(db, {
						organizationId,
						outputId: input.outputId,
						userId,
					})
				: null,
			getOsOutput(db, { organizationId, outputId: input.outputId }),
		]);
		if (
			!fileRole ||
			output?.status !== "active" ||
			!output.workspaceId ||
			!isOutputEditorKind(output.kind)
		)
			throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		const { gadgets } = buildVersionedEditorBlueprint(output.kind);
		const { manifest, files } = gadgets[0]!;
		return {
			fileRole,
			workspaceId: output.workspaceId,
			slot: editorManifestSlot(manifest.config?.settings) ?? output.kind,
			manifest,
			files: files ?? {},
		};
	},
);
