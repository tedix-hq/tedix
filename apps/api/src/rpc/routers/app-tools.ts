import { skipOutputValidation } from "../orpc";
import { appToolsOs } from "./app-tool-procedures";
import {
	getAppTool,
	listAppTools,
	listPendingAppToolReviews,
} from "./app-tool-reads";
import {
	createAppTool,
	deleteAppTool,
	disableAppTool,
	enableAppTool,
	preflightAppToolConfig,
	reorderAppTools,
	updateAppTool,
} from "./app-tool-writes";

/**
 * Contract-based router using os.router() pattern
 * This enforces that all procedures match the contract
 */
export const appToolsContractRouter = appToolsOs.router({
	list: skipOutputValidation(listAppTools),
	get: skipOutputValidation(getAppTool),
	create: createAppTool,
	update: updateAppTool,
	delete: deleteAppTool,
	enable: enableAppTool,
	disable: disableAppTool,
	reorder: reorderAppTools,
	preflight: preflightAppToolConfig,
	listPendingReviews: listPendingAppToolReviews,
});
