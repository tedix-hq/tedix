import { computer } from "./computer";
import type { PanelApi, PanelState } from "./api";

declare const tedixShell: PanelApi;
const message = document.querySelector<HTMLElement>("#message")!;
const button = document.querySelector<HTMLButtonElement>("button")!;
let hasState = false;

function render({ setup, status }: PanelState): void {
	hasState = true;
	const { loginRecovery, loginRecovered } = setup;
	const step = setup.steps["sign-in"];
	button.hidden = !loginRecovery;
	button.disabled = Object.values(setup.steps).some((step) => step.working);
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
