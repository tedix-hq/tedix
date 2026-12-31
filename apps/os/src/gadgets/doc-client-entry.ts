import { mountDocClient } from "./doc-client";
import type { DocClientBridge } from "./doc-client-types";
import { initializeEditorLocale } from "./editor-locale";

declare global {
	interface Window {
		tedix: DocClientBridge;
	}
}
const root = document.getElementById("app")!;
initializeEditorLocale(window.tedix);
void mountDocClient(root, window.tedix)
	.catch((error) => {
		root.textContent = "This document could not open. Reload to try again.";
		// The gadget build strips bare console calls.
		globalThis.console.error("Document mount failed", error);
	})
	.finally(() => window.tedix.call("app.ready", {}).catch(() => undefined));
