import type { PanelApi, PanelState } from "./api";
import { icon, type IconName } from "./icons";
import {
	CHATGPT_CHAT_SUB,
	checkAgain,
	chatgptChatSteps,
	claudeCowork,
	foundTools,
	keepFocus,
	namedAgentTool,
	nextFix,
	onButtonsChange,
	openAgentApp,
	runnerFor,
	TOOL_APPS,
	TOOL_ICONS,
	toolView,
} from "./ui-parts";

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
let optionalAppsOpen = false;

type Child = Node | string | false | undefined;
function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className = "",
	...children: Child[]
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (className) node.className = className;
	node.append(...children.filter((child): child is Node | string => !!child));
	return node;
}

function button(
	label: string,
	kind: "primary" | "plain" | "quiet" | "link",
	click: () => void,
	disabled = false,
): HTMLButtonElement {
	const node = el(
		"button",
		kind === "link" ? "link" : `btn ${kind === "plain" ? "" : kind}`,
		label,
	);
	node.type = "button";
	node.disabled = disabled;
	node.dataset.key = label;
	node.onclick = click;
	return node;
}

const act = (action: Parameters<PanelApi["setup"]>[0], id?: string) =>
	void tedixShell.setup(action, id);

const done = (label: string) => el("span", "done", icon("check", 13), label);

function row(view: {
	key: string;
	icon: IconName;
	/** The app's own icon, in place of the drawing. */
	image?: string;
	title: string;
	sub: string;
	control?: Child;
	working?: string;
	failed?: string;
	details?: string;
	/** Under the text, across the row: steps with their own buttons. */
	below?: Child;
	retry?: () => void;
	cancel?: () => void;
}): HTMLElement {
	if (view.control instanceof HTMLButtonElement)
		view.control.dataset.key = view.key;
	return el(
		"div",
		"r",
		el(
			"span",
			"glyph",
			view.image
				? Object.assign(el("img", "app-icon"), { src: view.image, alt: "" })
				: icon(view.icon, 22),
		),
		el(
			"div",
			"text",
			el("div", "title", view.title),
			el("div", "sub", view.working ?? view.sub),
		),
		el(
			"div",
			"control",
			view.control,
			view.working &&
				(view.cancel
					? button("Cancel", "quiet", view.cancel)
					: el("span", "spinner")),
		),
		view.below && el("div", "below", view.below),
		view.failed &&
			el(
				"div",
				"fail",
				el("span", "", view.failed),
				view.retry && button("Try again", "link", view.retry),
				view.details &&
					button("Copy details", "link", () => {
						void tedixShell.copy(view.details!);
					}),
			),
	);
}

/** One of the big choices on the first screen. */
interface Choice {
	title: string;
	sub: string;
	click: () => void;
}

interface Screen {
	/** Centred: a mark, an optional pill, a headline and up to two lines. */
	centre?: { mark: Child; pill?: Child; lines: Child[]; choices?: Choice[] };
	/** Split: a headline and one sentence on the left, rows on the right. */
	sentence?: Child;
	rows?: Child[];
	headline: string;
	/** The bottom-right button; Return presses it. */
	/** Absent when the screen offers big choices instead. */
	primary?: { label: string; click: () => void; disabled?: boolean };
}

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

function threadHostRows(now: PanelState, name: string): HTMLElement[] {
	const tool = foundTools(now).find((entry) => entry.id === "thread-host");
	const desktop = now.setup.desktopApps["thread-host"];
	const installed = desktop || tool?.found === "found";
	const found = tool?.found === "found" ? tool : undefined;
	const connection = found && toolView(now, found, "connection");
	const runner = found && runnerFor(now, found);
	const tasks = found && toolView(now, found);
	const enrollment = found && now.setup.steps[`run:${found.executor}`];
	const busy = Boolean(enrollment?.working || enrollment?.approval);
	const ready = Boolean(tasks?.ready && !now.app.paused && !busy);
	const enable = () => act("run-tasks", "thread-host");
	const open = () => void tedixShell.open("thread-host-app");
	const taskAction = busy
		? tasks?.action
		: connection?.ready && !runner?.enabled && !enrollment?.error
			? button("Enable tasks", "primary", enable)
			: undefined;
	const taskSummary = busy
		? enrollment?.working || "Waiting for approval."
		: !connection?.ready
			? `Connect ${name} first.`
			: now.app.paused && runner?.enabled
				? "Tasks are paused on this Mac."
				: runner?.enabled
					? ready
						? "This Mac is ready to receive tasks."
						: tasks?.sub || "Checking…"
					: "Allow Tedix to send tasks to this Mac.";

	return [
		row({
			key: "thread-host-install",
			icon: "window",
			image: now.setup.appIcons?.["thread-host"],
			title: `Get ${name}`,
			sub: installed
				? ""
				: now.setup.looking
					? "Looking for the app on this Mac…"
					: "Open the installer and drag the app to Applications.",
			control: installed
				? done("Installed")
				: now.setup.looking
					? undefined
					: el(
							"span",
							"controls",
							checkAgain(),
							button(
								`Download ${name}`,
								"primary",
								() => void tedixShell.open("install-thread-host"),
							),
						),
		}),
		row({
			key: "thread-host-connect",
			icon: "bubble",
			title: `Connect ${name} to Tedix`,
			sub: connection?.ready
				? "One connection for the agents you use here."
				: !installed
					? `Install ${name} first.`
					: connection?.sub || `Open ${name} and set up at least one agent.`,
			control: connection?.ready
				? done("Connected")
				: (connection?.action ??
					(desktop && !connection?.working
						? button(`Open ${name}`, "plain", open)
						: undefined)),
			working: connection?.working,
			failed: connection?.error,
			details: connection?.details,
			retry: connection?.retry,
			cancel: connection?.cancel,
		}),
		row({
			key: "thread-host-tasks",
			icon: "laptop",
			title: "Run tasks on this Mac",
			sub: taskSummary,
			control: ready ? done("Ready") : taskAction,
			working: enrollment?.working,
			failed: !busy ? enrollment?.error : undefined,
			details: enrollment?.details,
			retry: enrollment?.error ? enable : undefined,
			cancel: busy ? tasks?.cancel : undefined,
		}),
	];
}

const plural = (count: number, word: string) =>
	`${count} ${word}${count === 1 ? "" : "s"}`;

/** Trying Tedix on this Mac: what it can use here, with no account. */
function localScreen(now: PanelState): Screen {
	const heading = (text: string) => el("div", "title", text);
	const models = now.app.localModels.map((server) =>
		row({
			key: `model:${server.label}`,
			icon: "laptop",
			title: server.label,
			sub: server.models
				? `${plural(server.models, "model")} ready on port ${server.port}.`
				: `Not running on port ${server.port}. Start it with a chat model to use it.`,
			control: server.models ? done("Found") : undefined,
		}),
	);
	const agents = foundTools(now).filter(
		(tool) => tool.found === "found" && tool.id !== "thread-host",
	);
	const apps = agents.length
		? agents.map((tool) => {
				const named = namedAgentTool(tool);
				const appId = TOOL_APPS[named.id];
				const local = named.id === "claude" ? now.app.localClaude : undefined;
				const configured = local?.connection === "configured";
				const canChange = configured || local?.connection === "absent";
				return row({
					key: `local-app:${named.id}`,
					icon: TOOL_ICONS[named.id] ?? "bubble",
					image: appId && now.setup.appIcons?.[appId],
					title: named.name,
					sub: !local
						? "Found on this Mac. Local workspace connection is not available for this app yet."
						: configured
							? "Local connection saved. Open the workspace and start a new Claude Code session to use it."
							: canChange
								? "Give Claude Code access to the workspace on this Mac, including tools that change files."
								: "Check the tedix-on-this-mac entry in Claude Code’s user config.",
					control: canChange
						? button(
								configured ? "Remove" : "Connect",
								"plain",
								() => void tedixShell.localClaude(!configured),
								Boolean(local?.working),
							)
						: !local && done("Found"),
					working: local?.working,
					failed: local?.error,
				});
			})
		: [
				row({
					key: "local-apps-none",
					icon: "bubble",
					title: "No agent apps found yet",
					sub: now.setup.looking
						? "Looking…"
						: "Apps such as Claude Code, Codex or Cursor show here once they are installed.",
				}),
			];
	return {
		headline: "Tedix on this Mac",
		sentence:
			"Work on a folder without a Tedix account. Its workspace and tasks stay on this Mac, and the agents found here run its tasks. Claude Code sends what it reads to its own AI provider.",
		rows: [
			heading("AI models on this Mac"),
			...models,
			el("div", "controls", checkAgainModels()),
			heading("Agent apps on this Mac"),
			...apps,
			heading("Cloudflare (optional)"),
			row({
				key: "local-cloudflare",
				icon: "bubble",
				title: "Cloudflare",
				sub: "Chat in the local workspace with Workers AI or AI Gateway. Prompts go to Cloudflare, which may charge your account.",
				control: button(
					"Connect Cloudflare",
					"plain",
					() => void tedixShell.action("start-local-cloudflare"),
				),
			}),
		],
		primary: {
			label: "Open Tedix on this Mac",
			click: () => void tedixShell.action("start-local-workspace"),
		},
	};
}

const checkAgainModels = () =>
	button(
		"Check for models again",
		"quiet",
		() => void tedixShell.action("check-local-models"),
	);

function screenFor(id: StepId, now: PanelState): Screen {
	const { app, desktopApps } = now.setup;
	const openTedix = {
		label: "Open Tedix",
		click: () => void tedixShell.action("close-setup"),
	};

	if (id === "welcome") {
		const signIn = {
			title: "Sign in",
			sub: "Use Tedix with your own account.",
			click: () => {
				go(app.state === "in" ? "tools" : "mac");
				if (app.state !== "in") act("app-sign-in");
			},
		};
		return {
			headline: "Welcome to Tedix",
			centre: {
				mark: appIcon(),
				lines: [],
				choices: now.app.localWorkspace
					? [
							signIn,
							{
								title: "On this Mac",
								sub: "No account needed. Use models and agent apps on this Mac.",
								click: () => {
									void tedixShell.action("check-local-models");
									go("local");
								},
							},
						]
					: undefined,
			},
			primary: now.app.localWorkspace
				? undefined
				: { label: signIn.title, click: signIn.click },
		};
	}

	if (id === "local") return localScreen(now);

	if (app.state !== "in") {
		const waiting = app.state === "out" && app.waiting;
		return {
			headline: "Sign in to Tedix",
			centre: {
				mark: appIcon(),
				lines: [
					el(
						"p",
						"",
						"Finish signing in in your browser, then return to Tedix.",
					),
				],
			},
			primary: {
				label: waiting ? "Open browser again" : "Sign in",
				click: () => act("app-sign-in"),
			},
		};
	}

	const rows = foundTools(now)
		.filter((tool) => tool.id !== "thread-host" && tool.found === "found")
		.map((tool) => {
			const named = namedAgentTool(tool);
			const view = toolView(now, named, "connection");
			const appId = TOOL_APPS[named.id];
			return row({
				key: `tool:${named.id}`,
				icon: TOOL_ICONS[named.id] ?? "bubble",
				image: appId && now.setup.appIcons?.[appId],
				title: named.name,
				sub: [named.bothInstalled ? "Connects the desktop app." : "", view.sub]
					.filter(Boolean)
					.join(" "),
				control:
					view.ready ||
					(!view.working && named.connection === "signed-in" && !view.action)
						? el(
								"span",
								"controls",
								view.ready && done("Connected"),
								// A connected app can still have a step left, such as
								// adding or allowing hooks: show it beside Connected.
								(view.ready && view.action) || openAgentApp(now, named),
							)
						: view.action,
				working: view.working,
				failed: view.error,
				details: view.details,
				retry: view.retry,
				cancel: view.cancel,
			});
		});
	if (desktopApps.chatgpt)
		rows.unshift(
			row({
				key: "chat:chatgpt",
				icon: "bubble",
				image: now.setup.appIcons?.chatgpt,
				title: "ChatGPT (Chat)",
				sub: CHATGPT_CHAT_SUB,
				control: button("Open Plugins", "plain", () =>
					tedixShell.open("chatgpt-plugins"),
				),
				below: chatgptChatSteps(),
			}),
		);
	if (desktopApps.claude) {
		const cowork = claudeCowork(now);
		rows.unshift(
			row({
				key: "chat:claude",
				icon: "bubble",
				image: now.setup.appIcons?.claude,
				title: "Claude (Cowork)",
				sub: cowork.sub,
				control: cowork.connected
					? el(
							"span",
							"controls",
							done("Connected"),
							button("Open Claude", "quiet", () =>
								tedixShell.open("claude-app"),
							),
						)
					: cowork.control,
				working: cowork.working,
				below: cowork.below,
			}),
		);
	}
	const threadHostTitle = now.setup.threadHostName || "Thread host";
	for (const [app, id, name] of [
		["claude", "claude", "Claude Code"],
		["chatgpt", "codex", "ChatGPT"],
		["cursor", "cursor", "Cursor"],
		["antigravity", "antigravity", "Antigravity"],
		["devin", "devin", "Devin"],
		["opencode", "opencode", "OpenCode"],
	] as const) {
		if (
			!desktopApps[app] ||
			now.setup.tools.some((tool) => tool.id === id && tool.found === "found")
		)
			continue;
		rows.push(
			row({
				key: `app:${app}`,
				icon: "bubble",
				image: now.setup.appIcons?.[app],
				title: name,
				sub:
					app === "claude"
						? "Open the Code tab in Claude once. Tedix finds it when you come back."
						: `Open ${name} and sign in. Tedix finds it when you come back.`,
				control: button(
					`Open ${app === "claude" ? "Claude" : name}`,
					"plain",
					() => void tedixShell.open(`${app}-app`),
				),
			}),
		);
	}
	for (const vault of (now.setup.vaults ?? []).filter((item) => item.found)) {
		const stepKey = `vault:${vault.id}`;
		const ran = now.setup.steps[stepKey];
		rows.push(
			row({
				key: stepKey,
				icon: "shield",
				title: vault.name,
				sub: vault.signedIn
					? `Signed in${vault.account ? ` as ${vault.account}` : ""}. Shared team credentials are ready.`
					: "Sign in through your browser so Tedix can load shared team credentials.",
				control: vault.signedIn
					? done("Connected")
					: ran?.working && ran.address?.startsWith("https://")
						? button("Open sign-in again", "plain", () =>
								act("open-sign-in", stepKey),
							)
						: button("Sign in", "plain", () => act("vault-sign-in", vault.id)),
				working: ran?.working,
				failed: ran?.error,
				details: ran?.details,
				retry: ran?.error ? () => act("vault-sign-in", vault.id) : undefined,
				cancel: ran?.working ? () => act("cancel", stepKey) : undefined,
			}),
		);
	}
	if (
		!desktopApps.opencode &&
		!now.setup.tools.some(
			(tool) => tool.id === "opencode" && tool.found !== "absent",
		)
	) {
		rows.push(
			row({
				key: "install:opencode",
				icon: "window",
				title: "OpenCode",
				sub: "Coding agent with shared organization models and credentials.",
				control: button(
					"Get OpenCode",
					"plain",
					() => void tedixShell.open("install-opencode"),
				),
			}),
		);
	}
	if (!desktopApps.chatgpt && !desktopApps.claude && !now.setup.looking) {
		for (const [id, name] of [
			["chatgpt", "ChatGPT"],
			["claude", "Claude"],
		] as const) {
			rows.push(
				row({
					key: `install:${id}`,
					icon: "window",
					title: name,
					sub: "Opens the official download page in your browser.",
					control: button(
						`Get ${name}`,
						"plain",
						() => void tedixShell.open(`install-${id}`),
					),
				}),
			);
		}
	}
	// Only a real name: the sign-in may give the email address as the name.
	const firstName = app.name.includes("@")
		? ""
		: app.name.trim().split(/\s+/)[0];
	const looking = now.setup.looking;
	// Check this Mac: the first thing to fix, once the apps were looked at.
	if (rows.length && !looking) {
		const next = nextFix(now);
		rows.push(
			row({
				key: "check",
				icon: "laptop",
				title: next?.text ?? "Check your apps on this Mac",
				sub: "",
				control: el(
					"span",
					"",
					next?.fix,
					!next?.fix?.classList.contains("recheck") &&
						checkAgain("Check this Mac"),
				),
			}),
		);
	}
	const summary = el("summary", "", "Other apps and credentials (optional)");
	summary.dataset.key = "optional-apps";
	const optional = el("details", "optional-apps", summary, ...rows);
	optional.open = optionalAppsOpen;
	optional.ontoggle = () => {
		if (optional.isConnected) optionalAppsOpen = optional.open;
	};
	return {
		headline: "Add Tedix to your apps",
		sentence: el(
			"span",
			"",
			firstName ? `Welcome, ${firstName}. ` : "",
			`Use ${threadHostTitle} to connect your agents in one place. You can connect individual apps later.`,
		),
		rows: [
			...threadHostRows(now, threadHostTitle),
			rows.length > 0 && optional,
		],
		primary: openTedix,
	};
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
foot.append(
	backButton,
	el("div", "dashes", ...dashes),
	el("span", "space"),
	actions,
);

function draw(): void {
	const now = state;
	if (!now) return;
	current ??= now.setup.app.state === "in" ? "tools" : "welcome";
	// Back from the browser signed in: straight on to the apps.
	if (current === "mac" && now.setup.app.state === "in") current = "tools";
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
								el("span", "title", choice.title),
								el("span", "sub", choice.sub),
							);
							node.type = "button";
							node.dataset.key = `choice:${index}`;
							node.onclick = choice.click;
							return node;
						}),
					),
			)
		: el(
				"div",
				"split",
				el("div", "side", headline, el("p", "", view.sentence)),
				el("div", "rows", ...(view.rows ?? [])),
			);
	// A new screen fades and slides in: the left column first, then each row.
	if (!same) {
		const parts = view.centre
			? [...body.children]
			: [body.firstElementChild!, ...body.lastElementChild!.children];
		parts.forEach((part, index) => {
			part.classList.add("in");
			(part as HTMLElement).style.setProperty(
				"--i",
				String(Math.min(index, 6)),
			);
		});
	}
	screen.replaceChildren(body);
	const rows = screen.querySelector(".rows");
	if (rows) rows.scrollTop = scroll;

	const at = position(id);
	backButton.hidden = at === 0;
	dashes.forEach((dash, index) => {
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
	state = incoming;
	draw();
};
onButtonsChange(() => keepFocus(draw));
tedixShell.onState(receive);
void tedixShell.state().then(receive);
