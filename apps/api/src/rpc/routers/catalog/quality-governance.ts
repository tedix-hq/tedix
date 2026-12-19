import { AUTHZ } from "../../orpc-authorization";
import { skipOutputValidation } from "../../orpc";
import { backfillCatalogToolProvenance } from "@tedix/db/queries/catalog/catalog-provenance-backfill";
import { requireCatalogOperatorAccess } from "../catalog-operator-access";
import { fleetCatalogOs } from "./policy-quality";
import {
	getAppChangelogCatalog,
	getRecentChangesCatalog,
} from "./catalog-changelog-procedures";
import {
	getToolTestStatsCatalog,
	getToolTestsCatalog,
} from "./catalog-tool-tests";
import { getDriftReportsCatalog } from "./catalog-integrity-procedures";

export const getAppChangelogRoute = skipOutputValidation(
	getAppChangelogCatalog,
);

export const getRecentChangesRoute = skipOutputValidation(
	getRecentChangesCatalog,
);

export const getToolTestsRoute = skipOutputValidation(getToolTestsCatalog);

export const getToolTestStatsRoute = skipOutputValidation(
	getToolTestStatsCatalog,
);

export const getDriftReportsRoute = skipOutputValidation(
	getDriftReportsCatalog,
);

export const backfillToolProvenanceCatalog =
	fleetCatalogOs.backfillToolProvenance
		.use(AUTHZ.catalogWrite)
		.handler(async ({ input, context }) => {
			requireCatalogOperatorAccess(context);
			return backfillCatalogToolProvenance(context.db, input);
		});
