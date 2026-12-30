import {
	workspaceFileKey,
	type WorkspaceFileManifest,
} from "@tedix/api-contract/schemas/workspace-files";
import {
	readWorkspaceFileContent,
	storeWorkspaceFileText,
	type PdfToMarkdown,
} from "../../lib/workspace-files";
import {
	convertDocumentToMarkdown,
	DocumentConversionFailed,
} from "../../services/document-conversion";
import { type BaseContext, createError, ErrorCodes } from "../orpc";

/** PDF text through a conversion route the organization's Providers admit. */
function pdfConverter(
	context: BaseContext,
	organizationId: string,
): PdfToMarkdown {
	return async (bytes, name, signal) => {
		try {
			const converted = await convertDocumentToMarkdown(
				context.env,
				{ organizationId, surface: "workspace-file" },
				{ name, blob: new Blob([bytes], { type: "application/pdf" }) },
				{ signal },
			);
			return converted.data;
		} catch (error) {
			if (error instanceof DocumentConversionFailed)
				throw createError(ErrorCodes.BAD_GATEWAY, "PDF text conversion failed");
			throw error;
		}
	};
}

/** Read a stored file's text and the blocks for its document preview. */
export function readFileText(
	context: BaseContext,
	file: { organizationId: string; workspaceId: string; resourceId: string },
	manifest: WorkspaceFileManifest,
) {
	return readWorkspaceFileContent(
		context.env,
		workspaceFileKey(file.organizationId, file.workspaceId, file.resourceId),
		manifest,
		pdfConverter(context, file.organizationId),
	);
}

/** Read a file's text and keep it for later reads. */
export async function readAndKeepFileText(
	context: BaseContext,
	file: { organizationId: string; workspaceId: string; resourceId: string },
	manifest: WorkspaceFileManifest,
) {
	const content = await readFileText(context, file, manifest);
	if (content.text)
		await storeWorkspaceFileText(context.env, file, content.text);
	return content;
}
