import { computer } from "./computer";
import type { PanelApi, PanelState } from "./api";

declare const tedixShell: PanelApi;
const message = document.querySelector<HTMLElement>("#message")!;
const button = document.querySelector<HTMLButtonElement>("#sign-in")!;
const turnOn = document.querySelector<HTMLButtonElement>("#turn-on")!;
const notNow = document.querySelector<HTMLButtonElement>("#not-now")!;
const dismiss = document.querySelector<HTMLButtonElement>("#dismiss")!;
const openChat = document.querySelector<HTMLButtonElement>("#open-chat")!;
let hasState = false;

function render({
	setup,
	status,
	askingNotifications,
	browserNotice,
}: PanelState): void {
	hasState = true;
	const { loginRecovery, loginRecovered } = setup;
	const step = setup.steps["sign-in"];
	// A sign-in message comes first, then a browser tab that did not open;
	// the question about notifications waits for both.
	const refused = loginRecovery ? undefined : browserNotice;
	const asking =
		askingNotifications &&
		!refused &&
		!loginRecovery &&
		!(loginRecovered && Date.now() - loginRecovered.at < 120_000);
	turnOn.hidden = notNow.hidden = !asking;
	turnOn.disabled = notNow.disabled = false;
	button.hidden = !loginRecovery;
	button.disabled = Object.values(setup.steps).some((step) => step.working);
	dismiss.hidden = !refused;
	openChat.hidden = !refused?.canOpenChat;
	dismiss.disabled = openChat.disabled = false;
	message.title = "";
	if (refused) {
		message.textContent = refused.canOpenChat
			? "A browser tab didn’t open because its chat wasn’t on screen. Go there and ask the agent again."
			: "A browser tab didn’t open because its chat wasn’t on screen. Ask the agent again from an open chat.";
		message.title = message.textContent;
		return;
	}
	if (asking) {
		message.textContent = `Get notified when a task on this ${computer} finishes or needs you?`;
		return;
	}
	if (loginRecovery) {
		const expired = loginRecovery.state === "needs-sign-in";
		button.textContent = expired ? "Sign in again" : "Renew sign-in";
		const expiry = loginRecovery.expiresAt
			? new Date(loginRecovery.expiresAt).toLocaleDateString()
			: undefined;
		message.textContent = step?.working
			? "Finish signing in in your browser…"
			: (step?.error ??
				(expired
					? `Sign in again so this ${computer} can receive work.`
					: `Your Tedix sign-in ${expiry ? `ends on ${expiry}` : "ends soon"}.`));
	} else if (loginRecovered) {
		const runners = status.runners.filter(
			(runner) =>
				runner.enabled &&
				(!runner.workspace || runner.workspace === loginRecovered.workspace),
		);
		message.textContent =
			runners.length > 0 &&
			runners.every(
				(runner) =>
					runner.running &&
					(runner.lastSuccessfulAdmissionPassAt ?? 0) >= loginRecovered.at,
			)
				? `This ${computer} can receive work again.`
				: `This ${computer} is signed in again.`;
	} else {
		message.textContent = "";
	}
	if (message.textContent && setup.signInLeftOut)
		message.textContent += ` ${setup.signInLeftOut}`;
}

button.addEventListener("click", () => {
	button.disabled = true;
	void tedixShell.setup("sign-in").catch(() => {
		button.disabled = false;
	});
});
for (const [choice, on] of [
	[turnOn, true],
	[notNow, false],
] as const)
	choice.addEventListener("click", () => {
		turnOn.disabled = notNow.disabled = true;
		void tedixShell.macNotifications(on).catch(() => {
			turnOn.disabled = notNow.disabled = false;
		});
	});
for (const [choice, open] of [
	[openChat, true],
	[dismiss, false],
] as const)
	choice.addEventListener("click", () => {
		dismiss.disabled = openChat.disabled = true;
		void tedixShell.closeBrowserNotice(open).catch(() => {
			dismiss.disabled = openChat.disabled = false;
		});
	});
tedixShell.onState(render);
void tedixShell
	.state()
	.then((initial) => {
		if (!hasState) render(initial);
	})
	.catch(() => {
		if (!hasState)
			message.textContent = "Couldn’t load your Tedix sign-in status.";
	});
