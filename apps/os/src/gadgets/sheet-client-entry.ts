import { mountSheetClient, type SheetClientBridge } from "./sheet-client";
const root = document.getElementById("app")!;
void mountSheetClient(
	root,
	(window as unknown as { tedix: SheetClientBridge }).tedix,
)
	.catch((error) => {
		root.textContent =
			error instanceof Error ? error.message : "Sheet could not open";
	})
	.finally(() =>
		(window as unknown as { tedix: SheetClientBridge }).tedix
			.call("app.ready", {})
			.catch(() => undefined),
	);
