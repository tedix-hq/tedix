import { mountSlidesClient } from "./slides-client";
import type { SlidesClientBridge } from "./slides-context";

const root = document.getElementById("app")!;
const bridge = (window as unknown as { tedix: SlidesClientBridge }).tedix;
void mountSlidesClient(root, bridge)
	.catch((error) => {
		root.textContent =
			error instanceof Error ? error.message : "Slides could not open";
	})
	// The host keeps a placeholder in the editor's colour until this arrives.
	.finally(() => bridge.call("app.ready", {}).catch(() => undefined));
