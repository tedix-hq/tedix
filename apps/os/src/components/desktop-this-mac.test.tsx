import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import type { DesktopShellApi, PanelState } from "@/lib/desktop-shell";
import { ThisMacBody } from "./desktop-this-mac";

test("This Mac displays a failed recheck alongside the staged update action", () => {
	const state = {
		status: { runners: [], activeTasks: [], activeRuns: 0 },
		setup: {
			cli: { kind: "included", version: "1.0.0" },
			app: { state: "out" },
			steps: {},
			repo: "",
		},
		app: {
			version: "1.0.0",
			updateReady: "2.0.0",
			update: { kind: "ready", text: "Update ready" },
			updateCheckFailure: "The release feed could not be reached.",
		},
	} as unknown as PanelState;

	const html = renderToStaticMarkup(
		<ThisMacBody api={{} as DesktopShellApi} state={state} />,
	);
	expect(html).toContain("Update ready · 2.0.0");
	expect(html).toContain("Restart to update");
	expect(html).toContain("Last update check failed");
	expect(html).toContain("The release feed could not be reached.");
});
