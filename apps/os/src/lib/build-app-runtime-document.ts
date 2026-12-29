import type { AppRuntimeFiles } from "@tedix/api-contract/schemas/os-app-runtime";
import {
	appRuntimeDocument,
	standaloneAppRuntimeDocument,
} from "./app-runtime-document";
import { prepareGadgetUiBundle } from "./app-runtime-ui-bundle";

/** The document of any app: compiles TypeScript and links its own and the platform's modules. */
export function buildAppRuntimeDocument(
	files: AppRuntimeFiles | Record<string, string>,
): string {
	const standalone = standaloneAppRuntimeDocument(files);
	if (standalone) return standalone;
	const { entryCode, importMapJson } = prepareGadgetUiBundle(files);
	return appRuntimeDocument(entryCode, importMapJson);
}
