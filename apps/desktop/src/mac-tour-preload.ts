import { ipcRenderer } from "electron";
import { controlMacKeys } from "./channel";

const keys = `${[...controlMacKeys.symbols].join(" ")} Space`;

window.addEventListener("DOMContentLoaded", () => {
	const send = (action: string) => ipcRenderer.send("tour", action);
	const button = (id: string) =>
		document.querySelector<HTMLButtonElement>("#" + id)!;
	const pages = Array.from(document.querySelectorAll("section"));
	const next = button("next"),
		back = button("back"),
		skip = button("skip");
	const helper = document.querySelector("aside")!,
		main = document.querySelector("main")!;
	let index =
		new URLSearchParams(window.location.search).get("page") === "permissions"
			? 1
			: 0;
	let helping: "control" | "screen" | undefined;
	let granted = false;
	const keyboard = document.getElementById("keyboard")!;
	document.getElementById("keys")!.textContent = keys;
	const rows = [
		"esc ☀ ☼ ▢ ⌕ ♩ ☾ ◀ ▷ ▶ ◁ ▷ ♪ ◉",
		"` 1 2 3 4 5 6 7 8 9 0 - = ⌫",
		"⇥ Q W E R T Y U I O P [ ] \\",
		"⇪ A S D F G H J K L ; ' ↵",
		"⇧ Z X C V B N M , . / ⇧",
		"fn ⌃ ⌥ ⌘ Space ⌘ ⌥ ◀ ▲ ▼ ▶",
	];
	for (const row of rows) {
		const line = document.createElement("div");
		for (const key of row.split(" ")) {
			const cap = document.createElement("kbd");
			cap.textContent = key === "Space" ? "" : key;
			cap.classList.toggle("space", key === "Space");
			if (
				key === "Space" ||
				(controlMacKeys.symbols.includes(key) &&
					!line.textContent?.includes(key))
			)
				cap.classList.add("hot");
			line.append(cap);
		}
		keyboard.append(line);
	}
	const preview = button("previewVoice");
	function previewVoice(playing: boolean) {
		preview.setAttribute("aria-pressed", String(playing));
		preview.querySelector("span")!.textContent = playing
			? "Fill out the expense form"
			: "Control computer";
		document.getElementById("voiceHint")!.textContent = playing
			? "Example only · Microphone off"
			: "Click the microphone to preview voice";
	}
	preview.onclick = () =>
		previewVoice(preview.getAttribute("aria-pressed") !== "true");
	let timer: number | undefined;
	function render() {
		clearInterval(timer);
		const page = pages[index]!.id;
		pages.forEach((section, i) => (section.hidden = i !== index));
		main.hidden = !!helping;
		helper.hidden = !helping;
		back.style.visibility = index ? "visible" : "hidden";
		next.textContent = page === "ready" ? "Done" : "Continue";
		next.disabled = page === "permissions" && !granted;
		skip.hidden = page === "ready" || page === "stop";
		skip.textContent =
			page === "practice"
				? "Skip example"
				: page === "permissions"
					? "Set up later"
					: "Skip tour";
		next.hidden = (page === "launch" && keyboard.hidden) || page === "practice";
		if (page === "permissions") {
			send("status");
			timer = window.setInterval(() => send("status"), 900);
		}
		if (page === "ready") {
			document.getElementById("readyTitle")!.textContent = granted
				? "Control Mac is ready"
				: "Finish setup when you’re ready";
			document.querySelector("#ready p")!.textContent = granted
				? "Start voice or type a task. The first time, macOS may ask to access your screen and audio directly. Choose Allow to continue the task."
				: "Open the tour in Control Mac settings to finish permissions.";
		}
		if (page === "voice") previewVoice(false);
		if (page === "practice") {
			button("fill").disabled = false;
			document
				.querySelectorAll("output")
				.forEach((field) => (field.value = ""));
			document.getElementById("demoTitle")!.textContent =
				"Try “Fill out the expense form”";
			document.getElementById("demo")!.textContent =
				"This example runs here without sharing your screen or using your microphone.";
		}
		if (!helping)
			(page === "launch" && keyboard.hidden
				? button("helmet")
				: page === "practice"
					? button("fill")
					: next.disabled
						? button("control").disabled
							? button("screen")
							: button("control")
						: next
			).focus({ preventScroll: true });
	}
	ipcRenderer.on(
		"permissions",
		(
			_,
			state: {
				control: boolean;
				screen: boolean;
				device: boolean;
				name: string;
				hasShortcut: boolean;
			},
		) => {
			if (index !== 1) return;
			document.getElementById("name")!.textContent = state.name;
			keyboard.hidden = document.getElementById("shortcutTitle")!.hidden =
				!state.hasShortcut;
			document.getElementById("clickTitle")!.hidden = state.hasShortcut;
			document.querySelector("#launch p")!.textContent = state.hasShortcut
				? `Use it from any app, or choose Control Mac in ${state.name}.`
				: `Choose Control Mac in ${state.name}. ${keys} is unavailable in this copy.`;
			const stop = document.getElementById("stopShortcut")!;
			stop.textContent = ` or press ${keys}`;
			stop.hidden = !state.hasShortcut;
			document.getElementById("access")!.textContent = state.device
				? "Device Control and Data Access"
				: "Accessibility";
			for (const key of ["control", "screen"] as const) {
				const item = button(key);
				item.disabled = state[key];
				item.textContent = state[key] ? "Done ✓" : "Allow";
				item.classList.toggle(
					"primary",
					!state[key] && (key === "control" || state.control),
				);
			}
			granted = state.control && state.screen;
			skip.hidden = granted;
			next.disabled = !granted;
			if (helping && state[helping]) {
				helping = undefined;
				render();
			}
		},
	);
	for (const key of ["control", "screen"] as const)
		button(key).onclick = () => {
			helping = key;
			send(key);
			render();
		};
	document.getElementById("drag")!.ondragstart = (e) => {
		e.preventDefault();
		send("drag");
	};
	ipcRenderer.on("settings-error", () => {
		helping = undefined;
		render();
		document.querySelector(".privacy")!.textContent =
			"Open System Settings → Privacy & Security and enable Tedix there.";
	});
	button("return").onclick = () => {
		helping = undefined;
		send("back");
		render();
	};
	button("close").onclick = () => send("close");
	back.onclick = () => {
		if (index > 0) {
			index--;
			render();
		}
	};
	const advance = () => {
		if (index === pages.length - 1) return send("finish");
		index++;
		render();
	};
	next.onclick = button("helmet").onclick = button("end").onclick = advance;
	skip.onclick = () =>
		["practice", "permissions"].includes(pages[index]!.id)
			? advance()
			: send("finish");
	button("fill").onclick = () => {
		button("fill").disabled = true;
		const values = ["Orbit Café", "Berlin", "€9.50"];
		const outputs = document.querySelectorAll("output");
		let i = 0;
		timer = window.setInterval(() => {
			outputs[i]!.value = values[i]!;
			if (++i === values.length) {
				clearInterval(timer);
				document.getElementById("demoTitle")!.textContent =
					"The form is filled in";
				document.getElementById("demo")!.textContent =
					"Example complete. Check the details before submitting a real expense.";
				next.hidden = false;
				skip.hidden = true;
				next.focus();
			}
		}, 480);
	};
	window.addEventListener("keydown", (e) => {
		if (e.key === "Escape") helping ? button("return").click() : send("close");
	});
	render();
});
