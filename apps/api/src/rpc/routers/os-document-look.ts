import type { OsDocumentLook } from "@tedix/api-contract/schemas/os-output-document";
import { outputAssetDigest } from "@tedix/api-contract/utils/os-output-assets";
import { readOutputAsset } from "../../services/os-output-assets";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireCurrentOutputRevision } from "./os-output-edit-revisions";
import { OS_OUTPUT_NOT_FOUND_MESSAGE, requireOutput } from "./workspace-guards";

/**
 * A look kept in the same workspace, with its logo embedded: stored images
 * belong to one file, so the document that takes the look stores its own.
 */
export async function readSavedLook(
	context: BaseContext,
	lookOutputId: string,
	workspaceId: string | null,
): Promise<{ look: OsDocumentLook; accessEnvelope: string | null }> {
	const source = await requireOutput(context, lookOutputId, "outputs.read");
	if (!workspaceId || source.workspaceId !== workspaceId)
		throw createError(ErrorCodes.NOT_FOUND, OS_OUTPUT_NOT_FOUND_MESSAGE);
	const revision =
		source.savedAs === "look" && source.status === "active"
			? await requireCurrentOutputRevision(context, source)
			: undefined;
	const look = revision
		? (
				JSON.parse(revision.content) as {
					appearance?: { look?: OsDocumentLook };
				}
			).appearance?.look
		: undefined;
	if (!revision || !look)
		throw createError(ErrorCodes.BAD_REQUEST, "Saved look is unavailable");
	if (look.logo && outputAssetDigest(look.logo.src)) {
		const src = await readOutputAsset(
			{ organizationId: source.organizationId, outputId: source.id },
			look.logo.src,
			context.env.R2_BUCKET,
		);
		if (!src)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The saved look's logo is unavailable",
			);
		look.logo.src = src;
	}
	return { look, accessEnvelope: revision.accessEnvelope };
}
