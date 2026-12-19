import {
	createAppAdapter,
	preflightAppAdapterConfig,
	updateAppAdapter,
} from "./app-adapter-config";
import {
	deleteAppAdapter,
	disableAppAdapter,
	enableAppAdapter,
	setAppAdapterPriority,
} from "./app-adapter-lifecycle";
import { appAdaptersOs } from "./app-adapter-procedures";
import { getAppAdapter, listAppAdapters } from "./app-adapter-reads";

export const appAdaptersContractRouter = appAdaptersOs.router({
	list: listAppAdapters,
	get: getAppAdapter,
	create: createAppAdapter,
	update: updateAppAdapter,
	delete: deleteAppAdapter,
	enable: enableAppAdapter,
	disable: disableAppAdapter,
	setPriority: setAppAdapterPriority,
	preflight: preflightAppAdapterConfig,
});
