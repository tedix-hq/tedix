import type { PanelApi } from "./api";
import { button } from "./ui-dom";

declare const tedixShell: PanelApi;

export const act = (action: Parameters<PanelApi["setup"]>[0], id?: string) =>
	tedixShell.setup(action, id);

const CHECKING = { pending: "Checking…", key: "check" };
/** Looks for coding tools and their state again. */
export const checkAgain = (label = "Check again") => {
	const node = button(label, "quiet", () => act("check"), false, CHECKING);
	node.classList.add("recheck");
	return node;
};
