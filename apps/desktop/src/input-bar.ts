import type { PanelApi } from "./api";
import { Computer, computer } from "./computer";

/**
 * The New Chat launcher. Return sends the Cloud draft; On This Mac opens
 * the local composer without sending or moving that draft.
 */
declare const tedixShell: PanelApi;
const form = document.getElementById("bar") as HTMLFormElement;
const message = document.getElementById("message") as HTMLInputElement;
const send = document.getElementById("send") as HTMLButtonElement;
const local = document.getElementById("local") as HTMLButtonElement;
const voice = document.getElementById("voice") as HTMLButtonElement;

message.addEventListener("input", () => {
	send.disabled = !message.value.trim();
});
form.addEventListener("submit", (event) => {
	event.preventDefault();
	const text = message.value.trim();
	if (!text) return;
	message.value = "";
	send.disabled = true;
	void tedixShell
		.newChat(text)
		.catch(() => undefined)
		.then((outcome) => {
			if (outcome === "sent" || outcome === "filled") return;
			// Keep anything typed since; otherwise the text waits here to send again.
			if (message.value) return;
			message.value = text;
			send.disabled = false;
		});
});
document.addEventListener("keydown", (event) => {
	if (event.key === "Escape") void tedixShell.closeInputBar();
});
if (computer === "Mac") {
	local.textContent = `On This ${Computer}`;
	local.hidden = false;
	local.addEventListener("click", () => void tedixShell.openLocalChat());
	void tedixShell
		.macVoiceLauncher()
		.then((available) => {
			voice.hidden = !available;
		})
		.catch(() => {});
	voice.addEventListener("click", () => void tedixShell.macVoiceLauncher(true));
}
// The window is reused: each time it opens, the field is ready to type in.
window.addEventListener("focus", () => message.focus());
message.focus();
