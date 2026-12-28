import { computer } from "./computer";
import type { PanelApi, PanelState } from "./api";
import { icon } from "./icons";
import { startPanel } from "./panel-startup";
import { connectAppsScreen } from "./onboarding-connect";
import { localScreen } from "./onboarding-local";
import { button, type Screen } from "./onboarding-view";
import { act } from "./setup-controls";
import { el, keepFocus, onButtonsChange } from "./ui-dom";

declare const tedixShell: PanelApi;
const screen = document.getElementById("screen")!;
const foot = document.getElementById("foot")!;

const STEPS = [
	["welcome", "Welcome"],
	["mac", "Sign in"],
	["tools", "Connect apps"],
] as const;
/** "local" is the on-this-Mac path, beside the sign-in steps. */
type StepId = (typeof STEPS)[number][0] | "local";
const position = (id: StepId) => STEPS.findIndex(([step]) => step === id);

let state: PanelState | undefined;
let current: StepId | undefined;
let drawn: StepId | undefined;

function go(id: StepId): void {
	current = id;
	draw();
}
const back = () => {
	if (current === "local") return go("welcome");
	let at = position(current ?? "welcome") - 1;
	// Signed in, the sign-in step has nothing to do: Back skips it.
	if (STEPS[at]?.[0] === "mac" && state?.setup.app.state === "in") at--;
	const step = STEPS[at];
	if (step) go(step[0]);
};

const appIcon = () =>
	Object.assign(el("img"), { src: "assets/icon.png", alt: "" });

function screenFor(id: StepId, now: PanelState): Screen {
	const { app } = now.setup;

	if (id === "welcome") {
		const lines = [];
		if (now.app.installAdvice) lines.push(el("p", "", now.app.installAdvice));
		if (!now.app.localWorkspace)
			lines.push(
				el(
					"p",
					"",
					computer === "Mac"
						? "This copy doesn’t include the local workspace. Sign in to use Tedix Cloud or install the full Mac app to work without an account."
						: "Tedix for Linux doesn’t include the local workspace yet, so it needs an account. Sign in to use Tedix Cloud.",
				),
			);
		const signIn = {
			icon: app.state === "in" ? ("plug" as const) : ("person" as const),
			title: app.state === "in" ? "Connect apps" : "Sign in to Tedix Cloud",
			sub:
				app.state === "in"
					? "Choose the apps you want to use with your team."
					: "Use your account, on your own or with your team.",
			click: () => {
				go(app.state === "in" ? "tools" : "mac");
				if (app.state !== "in") void act("app-sign-in");
			},
		};
		if (now.app.localWorkspace)
			lines.unshift(
				el("p", "", "Manage tasks and files on your own or with your team."),
			);
		return {
			headline: "Welcome to Tedix",
			centre: {
				mark: appIcon(),
				lines,
				choices: now.app.localWorkspace
					? [
							{
								icon: "folder",
								title: `Try on this ${computer}`,
								sub: "Choose a folder. No account or AI needed.",
								click: () => void tedixShell.action("start-local-workspace"),
							},
							signIn,
						]
					: undefined,
				aside: now.app.localWorkspace
					? button(`AI options for this ${computer}`, "link", () => {
							void tedixShell.action("check-local-models");
							go("local");
						})
					: undefined,
			},
			primary: now.app.localWorkspace
				? undefined
				: { label: signIn.title, click: signIn.click },
		};
	}

	if (id === "local") return localScreen(now);

	if (app.state !== "in") {
		const attempt = now.setup.steps["app-sign-in"];
		const instructions =
			attempt?.working ??
			attempt?.error ??
			(app.waiting
				? "In your browser, confirm your account, choose Continue, then choose Open the Tedix app."
				: `Tedix will check for a saved sign-in on this ${computer}, then open your browser if needed.`);
		return {
			headline: "Sign in to Tedix",
			centre: {
				mark: appIcon(),
				lines: [el("p", "", instructions)],
			},
			primary: {
				label: attempt?.error
					? "Try again"
					: app.waiting
						? "Open browser again"
						: "Sign in",
				disabled: Boolean(attempt?.working),
				click: () => void act("app-sign-in"),
			},
		};
	}

	return connectAppsScreen(now, app.name);
}

/** The footer is built once, so the progress dashes can change width smoothly. */
const backButton = el("button", "back", icon("back", 16));
backButton.type = "button";
backButton.setAttribute("aria-label", "Back");
backButton.onclick = back;
const dashes = STEPS.map(([step, name]) => {
	const dash = el("button", "dash");
	dash.type = "button";
	dash.setAttribute("aria-label", name);
	dash.onclick = () => go(step);
	return dash;
});
const actions = el("div", "actions");
function showSteps() {
	foot.append(
		backButton,
		el("div", "dashes", ...dashes),
		el("span", "space"),
		actions,
	);
}

function draw(): void {
	const now = state;
	if (!now) return;
	const signedIn = now.setup.app.state === "in";
	current ??= signedIn ? "tools" : now.setup.app.waiting ? "mac" : "welcome";
	if (current === "mac" || current === "tools")
		current = signedIn ? "tools" : "mac";
	const id = current;
	const view = screenFor(id, now);
	const same = drawn === id;
	const focused = (document.activeElement as HTMLElement | null)?.dataset?.key;
	const scroll = screen.querySelector(".rows")?.scrollTop ?? 0;

	const headline = el("h1", "", view.headline);
	const body = view.centre
		? el(
				"div",
				"centre",
				el("div", "mark", view.centre.mark),
				view.centre.pill,
				headline,
				...view.centre.lines,
				view.centre.choices &&
					el(
						"div",
						"choices",
						...view.centre.choices.map((choice, index) => {
							const node = el(
								"button",
								"choice",
								icon(choice.icon, 22),
								el("span", "title", choice.title),
								el("span", "sub", choice.sub),
								icon("arrow", 18),
							);
							node.type = "button";
							node.dataset.key = `choice:${index}`;
							node.onclick = choice.click;
							return node;
						}),
					),
				view.centre.aside,
			)
		: el(
				"div",
				"split",
				el("div", "side", headline, el("p", "", view.sentence)),
				el("div", "rows", ...(view.rows ?? [])),
			);
	if (!same && view.centre) body.classList.add("entering");
	screen.replaceChildren(body);
	const rows = screen.querySelector(".rows");
	if (rows) rows.scrollTop = scroll;

	const at = position(id);
	backButton.hidden = at === 0;
	dashes.forEach((dash, index) => {
		// Welcome and the Mac path have no steps to count.
		dash.hidden =
			id === "welcome" ||
			id === "local" ||
			(signedIn && STEPS[index]?.[0] === "mac");
		dash.disabled = !signedIn && STEPS[index]?.[0] === "tools";
		if (index === at) dash.setAttribute("aria-current", "step");
		else dash.removeAttribute("aria-current");
	});
	const primary =
		view.primary &&
		button(
			view.primary.label,
			"primary",
			view.primary.click,
			view.primary.disabled,
		);
	if (primary) {
		primary.id = "primary";
		primary.append(el("kbd", "", "↵"));
	}
	actions.replaceChildren(...(primary ? [primary] : []));

	const again =
		same && focused
			? [...document.querySelectorAll<HTMLElement>("[data-key]")].find(
					(node) => node.dataset.key === focused,
				)
			: undefined;
	(again ?? (same ? undefined : primary))?.focus();
	drawn = id;
}

// The page file names the Mac; the window shows this title.
document.title = `Set up this ${computer}`;
document.addEventListener("keydown", (event) => {
	const target = event.target as HTMLElement;
	if (event.key === "Escape") back();
	// Return on another button presses that button; anywhere else it continues.
	else if (event.key === "Enter" && !target.closest("button, summary")) {
		event.preventDefault();
		document.getElementById("primary")?.click();
	}
});

const receive = (incoming: PanelState) => {
	// A browser link can relaunch Tedix at Welcome before sign-in finishes.
	if (
		current === "welcome" &&
		state?.setup.app.state !== "in" &&
		incoming.setup.app.state === "in"
	)
		current = "tools";
	if (!state) showSteps();
	state = incoming;
	draw();
};
onButtonsChange(() => keepFocus(draw));
const progress = el("div", "panel-progress");
screen.append(
	el(
		"div",
		"centre",
		el("div", "mark", appIcon()),
		el("h1", "", `Set up this ${computer}`),
		progress,
	),
);
startPanel(tedixShell, progress, receive);
