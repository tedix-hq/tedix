import type { PanelApi, PanelLink, PanelState } from "./api";
import type { DesktopApp } from "./harness-target";
import type { ToolRow } from "./setup-tools";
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
	/** Found, Not installed: beside the title. */
	status?: string;
	/** What the app is, in one plain line. */
	sub: string;
	/** Where the connection stands now, under the line above. */
	note?: string;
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
			el(
				"div",
				"title",
				view.title,
				view.status && el("span", "status", view.status),
			),
			view.sub && el("div", "sub", view.sub),
			(view.working ?? view.note) &&
				el("div", "sub note", view.working ?? view.note),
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

type AgentApp = Exclude<DesktopApp, "t3"> | "t3";

/**
 * The agent apps the Connect apps step lists, in the same row layout. Found
 * apps move to the top; the multi-agent app stays an optional choice.
 */
const AGENT_APPS: {
	id: string;
	app: AgentApp;
	name: string;
	what: string;
	install?: PanelLink;
}[] = [
	{
		id: "claude",
		app: "claude",
		name: "Claude",
		what: "Anthropic’s Claude Code for coding and the Claude app for chat.",
		install: "install-claude",
	},
	{
		id: "codex",
		app: "chatgpt",
		name: "ChatGPT and Codex",
		what: "OpenAI’s Codex for coding and the ChatGPT app for chat.",
		install: "install-chatgpt",
	},
	{
		id: "devin",
		app: "devin",
		name: "Devin",
		what: "Cognition’s coding agent.",
		install: "install-devin",
	},
	{
		id: "opencode",
		app: "opencode",
		name: "OpenCode",
		what: "Open-source coding agent that works with many AI models.",
		install: "install-opencode",
	},
	{
		id: "cursor",
		app: "cursor",
		name: "Cursor",
		what: "Code editor with a built-in coding agent.",
		install: "install-cursor",
	},
	{
		id: "antigravity",
		app: "antigravity",
		name: "Antigravity",
		what: "Google’s agent coding app.",
	},
	{
		id: "t3",
		app: "t3",
		// Shown with the configured name, `t3Name`.
		name: "",
		what: "Optional: one app that runs several agents (Claude, Codex, OpenCode) side by side.",
		install: "install-t3",
	},
];

function installButton(link: PanelLink, name: string) {
	return button(
		link === "install-chatgpt" ? "Get ChatGPT" : `Get ${name}`,
		"plain",
		() => void tedixShell.open(link),
	);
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
				: server.reachable
					? "The server is running. Load a chat model, then check again."
					: `Can’t reach port ${server.port}. Start the server or check its port in Chat on this Mac.`,
			control: server.models ? done("Found") : undefined,
		}),
	);
	const apps = now.setup.tools
		.filter((tool) => ["claude", "codex", "opencode"].includes(tool.id))
		.map((tool) => {
			const named = namedAgentTool(tool);
			const appId = TOOL_APPS[named.id];
			const open = openAgentApp(now, named);
			if (tool.found !== "found") {
				const get = AGENT_APPS.find((entry) => entry.id === named.id)?.install;
				return row({
					key: `local-app:${named.id}`,
					icon: TOOL_ICONS[named.id] ?? "bubble",
					title: named.name,
					sub: open
						? named.id === "claude"
							? "Open the Code tab in Claude once, then return here."
							: "Open the app and sign in, then return here."
						: "Install the app and sign in to use it for folder tasks.",
					control: open ?? (get && installButton(get, named.name)),
				});
			}
			const local = named.id === "claude" ? now.app.localClaude : undefined;
			const configured = local?.connection === "configured";
			const canChange = configured || local?.connection === "absent";
			return row({
				key: `local-app:${named.id}`,
				icon: TOOL_ICONS[named.id] ?? "bubble",
				image: appId && now.setup.appIcons?.[appId],
				title: named.name,
				status: "Found",
				sub: "Choose this agent under Run with to use its existing sign-in and plan.",
				note: !local
					? undefined
					: configured
						? "Local connection saved. Open the workspace and start a new Claude Code session to use it."
						: canChange
							? "Optional. Connect to let your own Claude Code sessions use workspace tools that can change files."
							: "Tedix couldn’t add workspace tools to Claude Code. You can still post tasks here.",
				control: canChange
					? button(
							configured ? "Remove" : "Connect",
							"plain",
							() => void tedixShell.localClaude(!configured),
							Boolean(local?.working),
						)
					: open,
				working: local?.working,
				failed: local?.error,
			});
		});
	return {
		headline: "Tedix on this Mac",
		sentence:
			"Choose a folder next. You can save tasks for yourself or pick AI under Run with. Agent apps can edit files and send their contents to a provider.",
		rows: [
			heading("AI models on this Mac"),
			...models,
			el(
				"div",
				"controls",
				checkAgainModels(),
				button(
					"Chat on this Mac",
					"plain",
					() => void tedixShell.action("local-model"),
				),
			),
			heading("Use an agent app"),
			...apps,
			row({
				key: "local-keys",
				icon: "shield",
				title: "Use your own API key",
				sub: "Tedix checks which models your existing Anthropic or OpenAI key can use. Running a task with that key sends the task, folder name and top-level file names to the provider, which may charge you. Never paste a key into a task.",
			}),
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

	if (id === "welcome") {
		const lines = [];
		if (now.app.installAdvice) lines.push(el("p", "", now.app.installAdvice));
		if (!now.app.localWorkspace)
			lines.push(
				el(
					"p",
					"",
					"This copy doesn’t include the local workspace. Sign in to use Tedix Cloud or install the full Mac app to work without an account.",
				),
			);
		const signIn = {
			title: app.state === "in" ? "Connect apps" : "Sign in",
			sub:
				app.state === "in"
					? "Choose which apps to use with Tedix Cloud."
					: "Use Tedix Cloud with your team. You’ll need an invitation.",
			click: () => {
				go(app.state === "in" ? "tools" : "mac");
				if (app.state !== "in") act("app-sign-in");
			},
		};
		return {
			headline: "Welcome to Tedix",
			centre: {
				mark: appIcon(),
				lines,
				choices: now.app.localWorkspace
					? [
							signIn,
							{
								title: "On this Mac",
								sub: "Keep tasks in a folder. No Tedix account or AI subscription needed.",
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
		const attempt = now.setup.steps["app-sign-in"];
		const instructions =
			attempt?.working ??
			attempt?.error ??
			(app.waiting
				? "In your browser, confirm your account, choose Continue, then choose Open the Tedix app."
				: "Tedix will check for a saved sign-in on this Mac, then open your browser if needed.");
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
				click: () => act("app-sign-in"),
			},
		};
	}

	const toolRow = (tool: ToolRow, what: string) => {
		const named = namedAgentTool(tool);
		const view = toolView(now, named, "connection");
		const appId = TOOL_APPS[named.id];
		return row({
			key: `tool:${named.id}`,
			icon: TOOL_ICONS[named.id] ?? "bubble",
			image: appId && now.setup.appIcons?.[appId],
			title: named.name,
			status: view.ready ? undefined : "Found",
			sub: what,
			note: [named.bothInstalled ? "Connects the desktop app." : "", view.sub]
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
	};
	const found = (id: string) =>
		foundTools(now).find((tool) => tool.id === id && tool.found === "found");
	/** A desktop app is here but its coding tool is not set up yet. */
	const openRow = (
		app: AgentApp,
		name: string,
		what: string,
		note: string,
		label = `Open ${name}`,
	) =>
		row({
			key: `app:${app}`,
			icon: "bubble",
			image: now.setup.appIcons?.[app],
			title: name,
			status: "Found",
			sub: what,
			note,
			control: button(label, "plain", () => void tedixShell.open(`${app}-app`)),
		});
	const t3Name = now.setup.t3Name || "T3";
	// One neutral list: every agent app in the same row layout. Apps found on
	// this Mac come first; none is the required or primary path.
	const apps = AGENT_APPS.map((entry) => {
		const name = entry.id === "t3" ? t3Name : entry.name;
		const what = entry.what;
		const rows: HTMLElement[] = [];
		if (entry.id === "claude") {
			const code = found("claude");
			if (code) rows.push(toolRow(code, what));
			if (desktopApps.claude) {
				const cowork = claudeCowork(now);
				rows.push(
					row({
						key: "chat:claude",
						icon: "bubble",
						image: now.setup.appIcons?.claude,
						title: "Claude (Cowork)",
						status: cowork.connected ? undefined : "Found",
						sub: "Chat and Cowork in the Claude desktop app.",
						note: cowork.sub,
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
				if (!code)
					rows.push(
						openRow(
							"claude",
							"Claude Code",
							what,
							"Open the Code tab in Claude once. Tedix finds it when you come back.",
							"Open Claude",
						),
					);
			}
		} else if (entry.id === "codex") {
			const codex = found("codex");
			if (codex) rows.push(toolRow(codex, what));
			if (desktopApps.chatgpt) {
				rows.push(
					row({
						key: "chat:chatgpt",
						icon: "bubble",
						image: now.setup.appIcons?.chatgpt,
						title: "ChatGPT (Chat)",
						status: "Found",
						sub: "Chat in the ChatGPT desktop app.",
						note: CHATGPT_CHAT_SUB,
						control: button("Open Plugins", "plain", () =>
							tedixShell.open("chatgpt-plugins"),
						),
						below: chatgptChatSteps(),
					}),
				);
				if (!codex)
					rows.push(
						openRow(
							"chatgpt",
							"Codex",
							what,
							"Open ChatGPT and sign in. Tedix finds Codex when you come back.",
							"Open ChatGPT",
						),
					);
			}
		} else {
			const tool = found(entry.id);
			if (tool) rows.push(toolRow(tool, what));
			else if (desktopApps[entry.app])
				rows.push(
					openRow(
						entry.app,
						name,
						what,
						`Open ${name} and sign in. Tedix finds it when you come back.`,
					),
				);
		}
		const missing = !rows.length;
		if (missing && entry.install)
			rows.push(
				row({
					key: `install:${entry.id}`,
					icon: TOOL_ICONS[entry.id] ?? "window",
					image: now.setup.appIcons?.[entry.app],
					title: name,
					status: now.setup.looking ? "Looking…" : "Not installed",
					sub: what,
					control: now.setup.looking
						? undefined
						: installButton(entry.install, name),
				}),
			);
		return { found: !missing, rows };
	});
	const rows = [
		...apps.filter((app) => app.found),
		...apps.filter((app) => !app.found),
	].flatMap((app) => app.rows);
	const vaults = (now.setup.vaults ?? []).filter((item) => item.found);
	if (vaults.length) rows.push(el("div", "group", "Shared sign-ins"));
	for (const vault of vaults) {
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
	// Only a real name: the sign-in may give the email address as the name.
	const firstName = app.name.includes("@")
		? ""
		: app.name.trim().split(/\s+/)[0];
	// Check this Mac: the first thing to fix, once the apps were looked at.
	if (!now.setup.looking) {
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
	return {
		headline: "Connect the agent apps you use",
		sentence: el(
			"span",
			"",
			firstName ? `Welcome, ${firstName}. ` : "",
			"Connect any agent apps you want Tedix to work with, or continue without one. You can add apps later in Settings > Agents.",
		),
		rows,
		primary: {
			label: "Continue",
			click: () => void tedixShell.action("close-setup"),
		},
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
		dash.hidden = id === "local" || (signedIn && STEPS[index]?.[0] === "mac");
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
	state = incoming;
	draw();
};
onButtonsChange(() => keepFocus(draw));
tedixShell.onState(receive);
void tedixShell.state().then((initial) => {
	if (!state) receive(initial);
});
