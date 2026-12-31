/* global ui, tedix */
// One thing per screen: a short title, one sentence, the content, one primary
// button. Every action shows working, done or failed with a way to retry.
const style = document.createElement("style");
style.textContent = `
:root,body{background:transparent}
body{margin:0;padding:8px}
.w{display:flex;flex-direction:column;gap:14px;min-height:420px;animation:w-in 180ms ease-out}
@keyframes w-in{from{opacity:0}to{opacity:1}}
@media (prefers-reduced-motion:reduce){.w{animation:none}}
.w-dots{display:flex;gap:8px;align-items:center;list-style:none;margin:0;padding:0}
.w-dots li{display:grid;place-items:center;width:22px;height:22px;border-radius:999px;border:1px solid var(--tx-line);color:var(--tx-muted);font-size:12px;line-height:1}
.w-dots li[data-state=current]{border-color:var(--tx-accent);box-shadow:0 0 0 2px color-mix(in srgb,var(--tx-accent) 35%,transparent)}
.w h2{font-size:1.6rem;line-height:1.2;margin:6px 0 0;outline:none}
.w-lead{margin:0;font-size:1.05rem;color:var(--tx-muted)}
.w-body{flex:1;display:flex;flex-direction:column;gap:12px}
.w-body p{margin:0}
.w-field{display:flex;flex-direction:column;gap:6px;font-size:.9rem;color:var(--tx-muted)}
.w-field input{min-height:44px;padding:8px 12px;border:1px solid var(--tx-line);border-radius:var(--tx-radius);background:var(--tx-surface);color:var(--tx-fg);font:inherit}
.w-field input:focus-visible{outline:3px solid var(--tx-accent);outline-offset:3px}
.w-list{margin:0;padding-left:1.25rem;display:grid;gap:8px}
.w-state{min-height:48px;margin:0}
.w-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.w-actions .w-space{flex:1}
@media (max-width:480px){.w{min-height:0;gap:12px}.w h2{font-size:1.35rem}.w-actions .tx-primary{order:-1;flex-basis:100%}}
`;
document.head.append(style);

const root = document.getElementById("app");
let STEPS = ["name", "model", "computer"];
let config;
let step = 0;
let busy = false;
let error = "";
let name = "";
let modelRef = "";
// The computer step's own action: idle, working, done, choose or failed.
let computer = { state: "idle", text: "" };
let primary = () => {};

function copy(english, german) {
	const locale = tedix.format.locale();
	return locale === "de" || locale.startsWith("de-") ? german : english;
}

function go(next) {
	step = next;
	error = "";
	render(true);
}

async function save(work) {
	if (busy) return;
	busy = true;
	error = "";
	render();
	try {
		await work();
		busy = false;
		go(step + 1);
	} catch (failure) {
		busy = false;
		error =
			failure.message ||
			copy(
				"That did not save. Try again.",
				"Die Änderung konnte nicht gespeichert werden. Versuche es erneut.",
			);
		render();
	}
}

async function setUpComputer(chip) {
	if (busy) return;
	busy = true;
	computer = {
		state: "working",
		text:
			config.computer === "desktop-app"
				? copy("Opening settings…", "Einstellungen werden geöffnet …")
				: copy("Finding the latest version…", "Neueste Version wird gesucht …"),
	};
	render();
	try {
		const result = await tedix.call("welcome.computer", { chip: chip ?? null });
		if (result.state === "choose") computer = { state: "choose", text: "" };
		else {
			computer = {
				state: "done",
				text:
					result.state === "opened"
						? copy(
								"Tedix settings are open. Choose your coding tools, then continue here.",
								"Die Tedix-Einstellungen sind geöffnet. Wähle deine Programmierwerkzeuge und mach dann hier weiter.",
							)
						: copy(
								`Download started (version ${result.version}). Open the file, move Tedix to Applications and open it. ${config.macFirstOpenNote}`,
								`Download gestartet (Version ${result.version}). Öffne die Datei, verschiebe Tedix in den Ordner „Programme“ und öffne die App. Beim ersten Start musst du die App möglicherweise unter „Systemeinstellungen → Datenschutz & Sicherheit“ mit „Dennoch öffnen“ bestätigen.`,
							),
			};
		}
	} catch (failure) {
		computer = {
			state: "failed",
			text:
				failure.message ||
				copy(
					"That did not work. Check your connection and try again.",
					"Das hat nicht geklappt. Prüfe deine Verbindung und versuche es erneut.",
				),
		};
	} finally {
		busy = false;
		render();
	}
}

function dots() {
	if (STEPS.length < 2) return null;
	return ui.el(
		"ol",
		{
			class: "w-dots",
			attrs: {
				"aria-label":
					step < STEPS.length
						? copy(
								`Step ${step + 1} of ${STEPS.length}`,
								`Schritt ${step + 1} von ${STEPS.length}`,
							)
						: copy("All steps seen", "Alle Schritte angesehen"),
			},
		},
		STEPS.map((_, index) =>
			ui.el("li", {
				text: String(index + 1),
				attrs: {
					"data-state": index === step ? "current" : "upcoming",
					"aria-current": index === step ? "step" : null,
				},
			}),
		),
	);
}

function screen({
	title,
	lead,
	body,
	primaryLabel,
	onPrimary,
	skip = true,
	animate,
}) {
	primary = onPrimary;
	const heading = ui.el("h2", { text: title, attrs: { tabindex: -1 } });
	const actions = ui.el("div", { class: "w-actions" });
	if (step > 0)
		actions.append(
			ui.button(copy("Back", "Zurück"), () => go(step - 1), {
				variant: "quiet",
				disabled: busy,
			}),
		);
	actions.append(ui.el("span", { class: "w-space" }));
	if (skip)
		actions.append(
			ui.button(
				copy("Skip for now", "Jetzt überspringen"),
				() => go(step + 1),
				{
					variant: "quiet",
					disabled: busy,
				},
			),
		);
	actions.append(
		ui.button(primaryLabel, onPrimary, { variant: "primary", disabled: busy }),
	);
	const view = ui.el(
		"div",
		{ class: "w" },
		dots(),
		heading,
		ui.el("p", { class: "w-lead", text: lead }),
		ui.el("div", { class: "w-body" }, body),
		error ? ui.alert(error) : null,
		actions,
	);
	if (!animate) view.style.animation = "none";
	root.replaceChildren(view);
	if (animate) heading.focus();
}

function render(animate = false) {
	document.documentElement.lang = tedix.format.locale();
	const id = STEPS[step];
	const nextLabel = busy
		? copy("Saving…", "Wird gespeichert …")
		: error
			? copy("Retry", "Erneut versuchen")
			: copy("Continue", "Weiter");
	if (id === "name") {
		const input = ui.el("input", {
			attrs: {
				id: "welcome-name",
				type: "text",
				maxlength: 100,
				autocomplete: "name",
			},
			on: {
				input: (event) => {
					name = event.target.value;
				},
			},
		});
		input.value = name;
		screen({
			title: copy("What should we call you?", "Wie sollen wir dich nennen?"),
			lead: copy(
				`Your team sees this name, your email address and your role. You are signed in${config.organization ? ` to ${config.organization}` : ""} as ${config.email}.`,
				`Dein Team sieht diesen Namen, deine E-Mail-Adresse und deine Rolle. Du bist${config.organization ? ` bei ${config.organization}` : ""} als ${config.email} angemeldet.`,
			),
			body: ui.el(
				"label",
				{ class: "w-field", attrs: { for: "welcome-name" } },
				copy("Your name", "Dein Name"),
				input,
			),
			primaryLabel: nextLabel,
			onPrimary: () =>
				save(async () => {
					if (name.trim() && name.trim() !== config.name) {
						await tedix.call("welcome.profile", { name: name.trim() });
						config.name = name.trim();
					}
				}),
			animate,
		});
	} else if (id === "model") {
		const choices = config.models.length > 0;
		screen({
			title: copy("Pick a model", "Modell auswählen"),
			lead: copy(
				"It answers your questions. You can change it any time beside the chat box.",
				"Das Modell beantwortet deine Fragen. Du kannst es jederzeit neben dem Chat-Eingabefeld ändern.",
			),
			body: choices
				? ui.select({
						label: copy("Model", "Modell"),
						value: modelRef,
						options: [
							[
								"",
								copy(
									"Use the organization default",
									"Standard der Organisation verwenden",
								),
							],
							...config.models.map((model) => [model.ref, model.label]),
							...(config.modelRef &&
							!config.models.some((model) => model.ref === config.modelRef)
								? [
										[
											config.modelRef,
											copy("Keep current model", "Aktuelles Modell behalten"),
										],
									]
								: []),
						],
						onChange: (value) => {
							modelRef = value;
						},
					})
				: ui.el("p", {
						text: config.modelRef
							? copy(
									"Your saved choice is kept.",
									"Deine gespeicherte Auswahl bleibt erhalten.",
								)
							: copy(
									"Your organization's default is used for now. More choices appear in chat when your organization offers them.",
									"Vorerst gilt der Standard deiner Organisation. Weitere Modelle erscheinen im Chat, sobald deine Organisation sie anbietet.",
								),
					}),
			primaryLabel: nextLabel,
			onPrimary: () =>
				save(async () => {
					if (modelRef !== (config.modelRef || "")) {
						await tedix.call("welcome.model", { ref: modelRef || null });
						config.modelRef = modelRef;
					}
				}),
			skip: choices,
			animate,
		});
	} else if (id === "computer") {
		const kind = config.computer;
		const setupTitle =
			kind === "desktop-app" && config.computerWord === "Mac"
				? copy("Set up this Mac", "Diesen Mac einrichten")
				: copy("Set up this computer", "Diesen Computer einrichten");
		const done = computer.state === "done";
		const body = [];
		if (kind === "other")
			body.push(
				ui.el("p", {
					text: copy(
						"On this computer, setup is a few commands in a terminal. You find them under Set up this computer in your account menu.",
						"Auf diesem Computer genügen ein paar Befehle im Terminal. Du findest sie im Kontomenü unter „Diesen Computer einrichten“.",
					),
				}),
			);
		else
			body.push(
				kind === "mac"
					? ui.el("p", {
							text: copy(
								"The Tedix app for Mac does it for you:",
								"Die Tedix-App für Mac übernimmt die Einrichtung:",
							),
						})
					: null,
				ui.el(
					"ul",
					{ class: "w-list" },
					[
						copy(
							config.macSetupLines[0],
							config.computerWord === "Mac"
								? "Melde dich auf diesem Mac bei Tedix an."
								: "Melde dich auf diesem Computer bei Tedix an.",
						),
						copy(
							config.macSetupLines[1],
							"Wähle, welche Apps du verbinden möchtest, etwa Claude Code oder Codex.",
						),
						copy(
							config.macSetupLines[2],
							"Lege fest, welche Apps zugewiesene Aufgaben automatisch starten dürfen.",
						),
					].map((text) => ui.el("li", { text })),
				),
			);
		if (computer.state === "choose")
			body.push(
				ui.el("p", {
					text: copy(
						"Which Mac is this? Open the Apple menu and choose About This Mac. “Chip: Apple” means Apple silicon.",
						"Welchen Mac nutzt du? Öffne das Apple-Menü und wähle „Über diesen Mac“. Steht bei „Chip“ Apple, hat dein Mac einen Apple-Chip.",
					),
				}),
				ui.el(
					"div",
					{ class: "tx-row" },
					ui.button("Apple silicon", () => setUpComputer("appleSilicon"), {
						disabled: busy,
					}),
					ui.button("Intel", () => setUpComputer("intel"), { disabled: busy }),
				),
			);
		else if (computer.state === "failed") body.push(ui.alert(computer.text));
		else
			body.push(
				ui.el("p", {
					class: "w-state",
					text: `${done ? "✓ " : ""}${computer.text}`,
					attrs: { role: "status" },
				}),
			);
		const moveOn = kind === "other" || done || computer.state === "choose";
		screen({
			title: setupTitle,
			lead: copy(
				"Let Tedix work with the coding agents on your computer, such as Claude Code and Codex.",
				"Verbinde Tedix mit Programmieragenten auf deinem Computer, etwa Claude Code oder Codex.",
			),
			body,
			primaryLabel: moveOn
				? copy("Continue", "Weiter")
				: busy
					? copy("Working…", "Wird vorbereitet …")
					: computer.state === "failed"
						? copy("Retry", "Erneut versuchen")
						: kind === "desktop-app"
							? setupTitle
							: copy(
									"Download the Tedix app for Mac",
									"Tedix-App für Mac herunterladen",
								),
			onPrimary: moveOn ? () => go(step + 1) : () => setUpComputer(),
			skip: kind !== "other" && !done,
			animate,
		});
	} else {
		screen({
			title: config.readOnly
				? copy("Look around", "Umsehen")
				: config.offline
					? copy("Start with a workspace", "Mit einem Arbeitsbereich beginnen")
					: copy("Start chatting", "Chat starten"),
			lead: config.readOnly
				? copy(
						"You can open what your team shares with you, but not change it or start chats.",
						"Du kannst öffnen, was dein Team mit dir teilt. Änderungen und neue Chats sind mit deiner Rolle nicht möglich.",
					)
				: config.offline
					? copy(
							"Create a workspace to organize your files and tasks.",
							"Erstelle einen Arbeitsbereich, um deine Dateien und Aufgaben zu organisieren.",
						)
					: copy(
							"Ask Tedix a question or give it a task.",
							"Stell Tedix eine Frage oder gib ihm eine Aufgabe.",
						),
			body:
				config.offline && !config.readOnly
					? null
					: ui.el("p", {
							class: "tx-muted",
							text: config.readOnly
								? copy(
										"If you need to do more, ask an owner or admin to change your role.",
										"Wenn du mehr Rechte brauchst, bitte die Administration oder den Eigentümer der Organisation, deine Rolle zu ändern.",
									)
								: copy(
										"You can finish setup later from Get started in the sidebar.",
										"Du kannst die Einrichtung später unter „Loslegen“ in der Seitenleiste abschließen.",
									),
						}),
			primaryLabel: busy
				? copy("Opening…", "Wird geöffnet …")
				: error
					? copy("Retry", "Erneut versuchen")
					: config.readOnly
						? copy("Open Home", "Startseite öffnen")
						: config.offline
							? copy("Open Workspaces", "Arbeitsbereiche öffnen")
							: copy("Ask your first question", "Erste Frage stellen"),
			onPrimary: async () => {
				if (busy) return;
				busy = true;
				error = "";
				render();
				try {
					await tedix.call("welcome.complete");
				} catch (failure) {
					busy = false;
					error =
						failure.message ||
						copy(
							"That did not save. Try again.",
							"Die Änderung konnte nicht gespeichert werden. Versuche es erneut.",
						);
					render();
				}
			},
			skip: false,
			animate,
		});
	}
}

// Enter activates the primary button, except where Enter already has a job.
document.addEventListener("keydown", (event) => {
	if (event.key !== "Enter" || event.isComposing || busy) return;
	if (event.target.closest?.("button,select,textarea,a")) return;
	event.preventDefault();
	primary();
});

async function load() {
	root.replaceChildren(
		ui.status(copy("Preparing your welcome…", "Einführung wird vorbereitet …")),
	);
	try {
		config = await tedix.call("welcome.config");
		if (config.readOnly || config.offline) STEPS = ["name"];
		else if (config.phone) STEPS = ["name", "model"];
		name = config.name || "";
		modelRef = config.modelRef || "";
		render(true);
	} catch {
		root.replaceChildren(
			ui.alert(
				copy(
					"Your welcome did not load. Check your connection and retry.",
					"Die Einführung konnte nicht geladen werden. Prüfe deine Verbindung und versuche es erneut.",
				),
			),
			ui.button(copy("Retry", "Erneut versuchen"), load),
		);
	}
}
window.addEventListener("tedix/formatting", () => {
	if (config && document.documentElement.lang !== tedix.format.locale())
		render();
});
load();
