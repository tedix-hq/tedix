import { AUTHZ } from "../../orpc-authorization";
import { ErrorCodes, createError } from "../../orpc";
import { isPlatformPrincipal } from "@tedix/auth/types";
import { getLogStores } from "@tedix/db/log-stores";
import {
	CatalogHistoryCopyError,
	copyCatalogHealthHistory,
	copyCompletedCatalogSyncLogs,
} from "@tedix/db/queries/catalog/history-archive";
import { fleetCatalogOs } from "./policy-quality";

export const copyCompletedCatalogHistoryProcedure =
	fleetCatalogOs.copyCompletedHistory
		.use(AUTHZ.platformAdmin)
		.handler(async ({ input, context }) => {
			if (!isPlatformPrincipal(context))
				throw createError(ErrorCodes.FORBIDDEN, "Platform operator required");
			const core = context.db;
			const logs = getLogStores(core)?.logs;
			if (!logs)
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"The LOGS_DB writer is not configured",
				);
			try {
				return input.table === "sync_logs"
					? await copyCompletedCatalogSyncLogs(core, logs, input)
					: await copyCatalogHealthHistory(core, logs, input);
			} catch (error) {
				if (error instanceof CatalogHistoryCopyError)
					throw createError(ErrorCodes.CONFLICT, error.message);
				throw error;
			}
		});
