import { computer } from "./computer";
import { clipboard } from "electron";
import type { DesktopPanel } from "./desktop-panel";
import { windowState } from "./desktop-window-state";
import { log } from "./log";
import { type AppSignIn, setupState } from "./setup-state";

/**
 * Opens Get help in the Tedix window, filled in with what setup found on this
 * Mac. The person reviews it and approves before it is sent, and gets a
 * receipt there. Without a signed-in Tedix window, the details are copied and
 * Settings says what to do instead.
 */
export function createGetHelp({
	panel,
	getAppSignIn,
	showMain,
	closeSettings,
}: {
	panel: DesktopPanel;
	getAppSignIn: () => AppSignIn;
	showMain: () => void;
	closeSettings: () => void;
}): () => Promise<void> {
	return async function getHelp(): Promise<void> {
		const report = setupState().report;
		const view = windowState.os;
		const copied = () => {
			clipboard.writeText(report.slice(0, 20_000));
			panel.notes.helpNote =
				getAppSignIn().state === "in"
					? "Tedix could not open Get help. The setup details are copied: in Tedix, open Get help and paste them."
					: "Sign in to Tedix to send this. The setup details are copied: after signing in, open Get help and paste them.";
		};
		if (
			getAppSignIn().state !== "in" ||
			!view ||
			view.webContents.isDestroyed()
		) {
			copied();
			return panel.refresh();
		}
		showMain();
		// The form opens in the Tedix page, which Settings would cover.
		closeSettings();
		const prefill = {
			title: `An agent will not connect on this ${computer}`,
			expected: "The app connects to Tedix and can start assigned work.",
			actual: report,
			page: "Desktop app: Settings > Setup details",
		};
		const opened = await view.webContents
			.executeJavaScript(
				`(async (detail) => {
					for (let tries = 0; tries < 50; tries++) {
						const event = new CustomEvent("tedix:get-help", { detail });
						window.dispatchEvent(event);
						if (detail.handled) return true;
						await new Promise((resolve) => setTimeout(resolve, 200));
					}
					return false;
				})(${JSON.stringify(prefill)})`,
			)
			.catch(() => false);
		log(
			`help: Get help ${opened ? "opened with the setup details" : "not opened; details copied"}`,
		);
		if (opened) panel.notes.helpNote = "";
		else copied();
		return panel.refresh();
	};
}
