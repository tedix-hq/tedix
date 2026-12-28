import { skipOutputValidation } from "../../orpc";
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
