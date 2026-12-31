import { mountSheetClient } from "./sheet-client";
import type { SheetClientBridge } from "./sheet-sync-types";
import { initializeEditorLocale } from "./editor-locale";

const root = document.getElementById("app")!;
const bridge = (window as unknown as { tedix: SheetClientBridge }).tedix;
initializeEditorLocale(bridge);
void mountSheetClient(root, bridge)
	.catch((error) => {
		root.textContent =
			error instanceof Error ? error.message : "Sheet could not open";
	})
	.finally(() => bridge.call("app.ready", {}).catch(() => undefined));
