import { ORPCError } from "@orpc/server";
import type { OsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import type { instantiateGalleryBlueprintInput } from "@tedix/api-contract/schemas/os-blueprint-installation";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { gallerySheetInputs } from "@tedix/api-contract/utils/os-app-starter";
import { starterSampleSheet } from "@tedix/api-contract/utils/os-app-starter-columns";
import type { z } from "zod";
import { parseOutputContentWithImages } from "../../services/os-output-assets";
import { mergeOsOutputAccessEnvelopes } from "@tedix/db/utils/os-output-access-envelope";
import type { BlueprintInputSheet } from "../../services/blueprint-outputs";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { resolveAccessEnvelope } from "./os-output-access";
import { requireCurrentOutputRevision } from "./os-output-edit-revisions";
import { requireOutput, requireWorkspace } from "./workspace-guards";

export async function resolveGallerySheets(
	context: BaseContext,
	definition: OsBlueprintDefinition,
	input: z.output<typeof instantiateGalleryBlueprintInput>,
): Promise<BlueprintInputSheet[]> {
	const requirements = gallerySheetInputs(definition);
	const choices = new Map(
		input.sheetInputs.map(({ slot, source }) => [slot, source]),
	);
	if (
		choices.size !== input.sheetInputs.length ||
		[...choices.keys()].some(
			(slot) => !requirements.some((need) => need.slot === slot),
		) ||
		input.resourceBindings.some(({ slot }) => choices.has(slot))
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Choose one sheet source for each sheet field shown in the template.",
		);

	return Promise.all(
		requirements.map(async ({ slot, label, columns, sampleRows }) => {
			const source = choices.get(slot);
			const unavailable = () =>
				createError(
					ErrorCodes.BAD_REQUEST,
					`Choose an active sheet from an organization workspace for “${label}”${columns.length ? " or use sample data" : ""}.`,
				);
			if (!source) throw unavailable();
			const accessEnvelope = await resolveAccessEnvelope(context);
			if (source === "sample") {
				if (!columns.length) throw unavailable();
				return {
					slot,
					title: `${label} (sample)`,
					content: starterSampleSheet(columns, new Date(), sampleRows),
					accessEnvelope,
				};
			}
			try {
				const output = await requireOutput(context, source);
				if (
					output.kind !== "sheet" ||
					output.status !== "active" ||
					!output.workspaceId
				)
					throw unavailable();
				const workspace = await requireWorkspace(context, output.workspaceId);
				if (workspace.visibility !== "org" || workspace.status !== "active")
					throw unavailable();
				const revision = await requireCurrentOutputRevision(context, output);
				const content = OsOutputContentSchema.parse(
					await parseOutputContentWithImages(revision),
				);
				if (content.kind !== "sheet") throw unavailable();
				return {
					slot,
					title: output.title,
					content,
					accessEnvelope: mergeOsOutputAccessEnvelopes(
						revision.accessEnvelope,
						accessEnvelope,
					),
				};
			} catch (error) {
				if (
					error instanceof ORPCError &&
					(error.code === ErrorCodes.NOT_FOUND ||
						error.code === ErrorCodes.FORBIDDEN)
				)
					throw unavailable();
				throw error;
			}
		}),
	);
}
