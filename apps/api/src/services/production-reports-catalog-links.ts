import { countCatalogLinks } from "@tedix/db/queries/catalog-link-health";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

/** The day the links were repaired. A plain date sorts before every time on it. */
const REPAIRED_ON = "2026-12-27";

export async function runCatalogLinkHealth({
	context,
}: ProductionReportRunInput): Promise<ProductionReportRun> {
	return {
		rows: [await countCatalogLinks(context.db, REPAIRED_ON)],
		complete: true,
		nextCursor: null,
		store: "postgres",
	};
}
