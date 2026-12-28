import { computer } from "./computer";
import type { PanelApi, PanelState } from "./api";
import { button, el } from "./ui-dom";

/** A live update can arrive before the first read or a retry finishes. */
export function startPanel(
	shell: PanelApi,
	status: HTMLElement,
	receive: (state: PanelState) => void,
) {
	let ready = false;
	function accept(next: PanelState) {
		ready = true;
		receive(next);
	}
	function read() {
		status.replaceChildren(el("span", "spinner"), `Checking this ${computer}…`);
		void shell.state().then(
			(next) => {
				if (!ready) accept(next);
			},
			() => {
				if (ready) return;
				const retry = button("Retry", "plain", read);
				status.replaceChildren(
					`Couldn’t load your ${computer} settings.`,
					retry,
				);
			},
		);
	}
	status.setAttribute("role", "status");
	shell.onState(accept);
	read();
}
