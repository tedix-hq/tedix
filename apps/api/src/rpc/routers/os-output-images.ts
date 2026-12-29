import { getOrganizationProfile } from "@tedix/db/queries/organizations/records";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { type OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { type OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { listOsOutputRevisions } from "../../services/workspace-output-storage-reads";
import type { OsOutputRow } from "@tedix/db/tenant-store/outputs-schema";
import { fetchOsExportImage } from "../../lib/os-export-images";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { outputAssetDigest } from "@tedix/api-contract/utils/os-output-assets";
import {
	readOutputAsset,
	storeOutputAsset,
} from "../../services/os-output-assets";
import { mapOsOutputRevisionRow } from "../../services/os-output-library";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { queryDb } from "./workspace-request-context";
import { requireSharedOutput } from "./workspace-guards";
import { requireDerivedRevisionAccess } from "./os-output-access";
import { requireCurrentOutputRevision } from "./os-output-edits";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

const DISPLAY_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** Whether the content itself links to this image. A deck's logo element is checked separately. */
function contentLinksImage(content: OsOutputContent, url: string): boolean {
	if (content.kind === "presentation")
		return (
			content.deck?.logo?.src === url ||
			(content.deck?.slides ?? []).some(
				(slide) =>
					slide.backgroundImage === url ||
					slide.elements.some(
						(element) =>
							(element.type === "image" ||
								element.type === "svg" ||
								element.type === "logo") &&
							element.src === url,
					),
			)
		);
	if (content.kind !== "document") return false;
	const linked = (node: OsRichTextNode): boolean =>
		(node.type === "image" && node.attrs?.src === url) ||
		(node.content ?? []).some(linked);
	return [content.richText, content.suggested].some((text) =>
		(text?.content ?? []).some(linked),
	);
}

/** The output an image call names, once the caller may read its current revision. */
async function requireImageOutput(
	context: BaseContext,
	input: { outputId: string; workspaceId?: string },
	need: "comment" | "edit" = "comment",
): Promise<OsOutputRow> {
	const output = await requireSharedOutput(context, input.outputId, need);
	if (
		input.workspaceId !== undefined &&
		output.workspaceId !== input.workspaceId
	)
		throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
	const [current] = await listOsOutputRevisions(
		queryDb(context),
		{ organizationId: output.organizationId, outputId: output.id },
		{ limit: 1 },
	);
	if (!current)
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"OS output current revision was not readable",
		);
	await requireDerivedRevisionAccess(context, current);
	return output;
}

/**
 * One image of an output, embedded for an editor that has no network or an
 * agent that wants to see it. A stored image is served when the caller may
 * read the output and the output holds it. A linked image is fetched only
 * when the saved file uses the link, so this reaches nothing an export of
 * the same file does not.
 */
export const outputsImage = readOs.outputs.image.handler(
	async ({ input, context }) => {
		if (outputAssetDigest(input.url)) {
			const output = await requireImageOutput(context, input);
			const dataUrl = await readOutputAsset(
				{ organizationId: output.organizationId, outputId: output.id },
				input.url,
			);
			if (!dataUrl)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"This file holds no such image",
				);
			return { dataUrl };
		}
		const output = await requireSharedOutput(
			context,
			input.outputId,
			"comment",
		);
		if (
			input.workspaceId !== undefined &&
			output.workspaceId !== input.workspaceId
		)
			throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		const { content } = mapOsOutputRevisionRow(
			await requireCurrentOutputRevision(context, output),
		);
		let linked = contentLinksImage(content, input.url);
		if (
			!linked &&
			content.kind === "presentation" &&
			content.deck?.slides.some((slide) =>
				slide.elements.some((element) => element.type === "logo"),
			)
		) {
			const profile = await getOrganizationProfile(
				context.db,
				output.organizationId,
			);
			linked = profile?.logoUrl === input.url;
		}
		if (!linked)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This link is not an image of the saved file",
			);
		try {
			return {
				dataUrl: await fetchOsExportImage(input.url, DISPLAY_IMAGE_MAX_BYTES),
			};
		} catch (error) {
			console.warn("Linked output image fetch failed", {
				exception: safeExceptionTopology(error),
			});
			throw createError(
				ErrorCodes.BAD_GATEWAY,
				"The image could not be loaded. It must be a public HTTPS image of at most 5 MB.",
			);
		}
	},
);

/** Store one image with a file so its content can name it by reference. */
export const outputsUploadImage = authorOs.outputs.uploadImage.handler(
	async ({ input, context }) => {
		const output = await requireImageOutput(context, input, "edit");
		if (output.kind !== "presentation" && output.kind !== "document")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Images are stored with presentations and documents; this output is a ${output.kind}`,
			);
		return {
			reference: await storeOutputAsset(
				{ organizationId: output.organizationId, outputId: output.id },
				input.dataUrl,
			),
		};
	},
);
