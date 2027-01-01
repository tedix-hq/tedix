import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import type { SheetRangeRecovery } from "@tedix/api-contract/schemas/os-output-workbook";
import { workbookRangeText } from "@tedix/api-contract/utils/os-workbook-pivot";
import {
	planSheetRangeRecovery,
	SheetRecoveryError,
} from "@tedix/api-contract/utils/sheet-recovery";
import type { OsOutputRow } from "@tedix/db/tenant-store/outputs-schema";
import { mergeOsOutputAccessEnvelopes } from "@tedix/db/utils/os-output-access-envelope";
import { readFullOutputRevision } from "../../services/workspace-output-revisions";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { requireDerivedRevisionAccess } from "./os-output-access";
import {
	persistEditedOutputRevision,
	requireCurrentOutputRevision,
} from "./os-output-edit-revisions";
import { revisionConflict } from "./workspace-errors";
import { queryDb } from "./workspace-request-context";

async function prepareSheetRangeRecovery(
	context: BaseContext,
	output: OsOutputRow,
	{ revision, range }: SheetRangeRecovery,
	expectedRevision?: number,
) {
	if (output.kind !== "sheet")
		throw createError(ErrorCodes.BAD_REQUEST, "Range recovery needs a sheet.");
	const base = await requireCurrentOutputRevision(context, output);
	if (expectedRevision !== undefined && expectedRevision !== base.revision)
		throw revisionConflict("Output", expectedRevision, base.revision);
	if (revision >= base.revision)
		throw createError(ErrorCodes.BAD_REQUEST, "Choose an earlier version.");
	const saved = await readFullOutputRevision(queryDb(context), {
		organizationId: output.organizationId,
		outputId: output.id,
		revision,
	});
	if (!saved || saved.outputId !== output.id)
		throw createError(
			ErrorCodes.NOT_FOUND,
			"The saved version is unavailable.",
		);
	await requireDerivedRevisionAccess(context, saved);
	const current = OsOutputContentSchema.parse(JSON.parse(base.content));
	const earlier = OsOutputContentSchema.parse(JSON.parse(saved.content));
	if (current.kind !== "sheet" || earlier.kind !== "sheet")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Range recovery needs two sheet versions.",
		);
	try {
		return {
			base,
			saved,
			plan: planSheetRangeRecovery(current, earlier, range),
		};
	} catch (error) {
		if (!(error instanceof SheetRecoveryError)) throw error;
		throw createError(ErrorCodes.BAD_REQUEST, error.message);
	}
}

export async function previewSheetRangeRecovery(
	context: BaseContext,
	output: OsOutputRow,
	recovery: SheetRangeRecovery,
) {
	const { base, plan } = await prepareSheetRangeRecovery(
		context,
		output,
		recovery,
	);
	return { expectedRevision: base.revision, cells: plan.cells };
}

export async function restoreSheetRange(
	context: BaseContext,
	output: OsOutputRow,
	recovery: SheetRangeRecovery,
	expectedRevision: number,
) {
	const { base, saved, plan } = await prepareSheetRangeRecovery(
		context,
		output,
		recovery,
		expectedRevision,
	);
	if (!plan.cells.length)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"There are no values to replace in this range.",
		);
	return persistEditedOutputRevision(
		context,
		output,
		base,
		OsOutputContentSchema.parse(await plan.apply()),
		`Restored ${workbookRangeText(recovery.range)} from version ${recovery.revision}`,
		undefined,
		mergeOsOutputAccessEnvelopes(base.accessEnvelope, saved.accessEnvelope),
	);
}
