import {
	workspaceFileExtractMaxBytes,
	workspaceFileTextFormat,
	workspaceUploadKind,
} from "@tedix/api-contract/utils/workspace-file-text";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { countUnsearchableUploads } from "@tedix/db/queries/unsearchable-uploads-report";
import type { BaseContext } from "../rpc/context";
import { DataResidencyError } from "./data-residency";
import { planDocumentConversionRoutes } from "./document-conversion-routes";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";
import { requireUnrestrictedModelEgress } from "./unrouted-model-egress";

/**
 * Which way a PDF of this organization would go, from its settings alone: the
 * same residency and payer rules as a conversion, without a key or a hold.
 */
async function pdfGroup({ db, env }: BaseContext, organizationId: string) {
	try {
		await requireUnrestrictedModelEgress(
			db,
			organizationId,
			"PDF text conversion",
			{ admitted: true },
		);
	} catch (error) {
		// An unread policy fails the report; it is not a missing route.
		if (
			error instanceof DataResidencyError &&
			error.code === "EU_PROVIDER_ROUTE_REQUIRED"
		)
			return "pdf_no_route";
		throw error;
	}
	const [route] = planDocumentConversionRoutes(
		await getOrganizationRunnerPolicy(db, organizationId),
		!!env.AI,
	);
	if (!route) return "pdf_no_route";
	return route.payer === "tenant" ? "pdf_own_key" : "eligible";
}

export async function runUnsearchableUploads({
	context,
	organizationId,
}: ProductionReportRunInput): Promise<ProductionReportRun> {
	const [{ rows, complete }, pdf] = await Promise.all([
		countUnsearchableUploads(context.db, organizationId, (name, mimeType) => {
			const format = workspaceFileTextFormat(name, mimeType);
			return format
				? {
						type: workspaceUploadKind(mimeType, name),
						maxBytes: workspaceFileExtractMaxBytes(format),
					}
				: null;
		}),
		pdfGroup(context, organizationId),
	]);
	return {
		rows: rows.map((row) =>
			row.type === "pdf" && row.group === "eligible"
				? { ...row, group: pdf }
				: row,
		),
		complete,
		nextCursor: null,
		store: "postgres",
	};
}
