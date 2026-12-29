import {
	readRuntimeContext,
	readPlatformCosts,
	openAppLink,
	handleAgentCall,
	callAppServer,
} from "./app-runtime-context";
import { exportOutput, downloadText } from "./app-runtime-download";
import type { AppRuntimeHostDeps } from "./app-runtime-host-types";
import { liveOutput } from "./app-runtime-live-output";
import { handleDraftCall } from "./app-runtime-output-drafts";
import { workspaceDocumentLook } from "./app-runtime-doc-look";
import { readAppRuntimeFont } from "./app-runtime-font";
import { workspaceSlidesBrand } from "./app-runtime-slides-brand";
import {
	readOutput,
	readOutputRevision,
	readOutputChanges,
	readOutputImage,
} from "./app-runtime-output-readers";
import {
	replaceOutput,
	patchOutput,
	uploadOutputImage,
} from "./app-runtime-output-writers";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";

/**
 * The browser half of the workspace app host. `client.js` runs in the OS
 * sandbox and can only talk to this module; this module decides what the app
 * may ask for (the shared role x operation matrix plus the manifest's grants)
 * and performs the allowed reads with the signed-in person's own session. The
 * app never sees a cookie, a token or another app's data.
 *
 * Server-side calls (`app.call`) belong to the app's own isolated instance,
 * served by the runtime through a signed session pinned to the displayed revision.
 */
type AppRuntimeCallHandler = (
	deps: AppRuntimeHostDeps,
	args: unknown,
	method: string,
) => AppRuntimeHostResult | Promise<AppRuntimeHostResult>;

const handlers = new Map<string, AppRuntimeCallHandler>([
	["context", readRuntimeContext],
	["billing.platformCosts", readPlatformCosts],
	["app.openLink", openAppLink],
	["agent.ask", handleAgentCall],
	["agent.status", handleAgentCall],
	["app.call", callAppServer],

	["outputs.read", readOutput],
	["outputs.readRevision", readOutputRevision],
	["outputs.changes", readOutputChanges],
	["outputs.live", liveOutput],
	["outputs.image", readOutputImage],
	["outputs.font", readAppRuntimeFont],
	["outputs.replace", replaceOutput],
	["outputs.patch", patchOutput],
	["outputs.uploadImage", uploadOutputImage],
	["slides.workspaceBrand", workspaceSlidesBrand],
	["doc.workspaceLook", workspaceDocumentLook],
	["app.draft.read", handleDraftCall],
	["app.draft.write", handleDraftCall],
	["app.draft.clear", handleDraftCall],
	[
		"sheet.evaluate",
		// The formula library is large, and only a Sheet needs it.
		async (deps, args) =>
			(await import("./app-runtime-sheet")).evaluateSheet(deps, args),
	],

	["app.exportOutput", exportOutput],
	["app.download", downloadText],
]);

/** Answer one call from the sandboxed client. */
export async function handleAppRuntimeCall(
	deps: AppRuntimeHostDeps,
	method: unknown,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	if (typeof method !== "string") return { ok: false, error: "unknown_method" };
	const handler = handlers.get(method);
	if (!handler) return { ok: false, error: "unknown_method" };
	return handler(deps, args, method);
}
