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
	const el = (id: string) => document.getElementById(id)!;
	const still = () =>
		window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	// Every demo timer lives here, so leaving a page cancels all of them.
	const timers = new Set<number>();
	const later = (ms: number, run: () => void) => {
		const id = window.setTimeout(() => {
			timers.delete(id);
			run();
		}, ms);
		timers.add(id);
	};
	function clearDemo() {
		for (const id of timers) window.clearTimeout(id);
		timers.clear();
		document.querySelectorAll(".chip").forEach((chip) => chip.remove());
	}

	const preview = button("previewVoice");
	function previewVoice(playing: boolean) {
		clearDemo();
		el("liveBar").hidden = !playing;
		el("idleCard").hidden = playing;
		el("heard").hidden = true;
		el("voiceHint").textContent = playing
			? "Example only · Microphone off"
			: "Click the microphone to preview voice";
		if (playing) later(900, () => (el("heard").hidden = false));
	}
	preview.onclick = () => {
		previewVoice(true);
		button("voiceStop").focus({ preventScroll: true });
	};
	button("voiceStop").onclick = () => {
		previewVoice(false);
		preview.focus({ preventScroll: true });
	};

	const stopPage = el("stop");
	const pointer = document.getElementById(
		"stopPointer",
	) as Element as SVGElement;
	function showStop(phase: "working" | "stopped" | "idle") {
		stopPage.dataset.phase = phase;
		el("stopBar").hidden = phase === "idle";
		el("stopIdle").hidden = phase !== "idle";
		el("stopBar").querySelector(".label")!.textContent =
			phase === "stopped" ? "Stopped" : "Working…";
		pointer.style.display = phase === "idle" ? "none" : "";
		button("replay").hidden = phase !== "idle";
		el("stopState").textContent =
			phase === "working"
				? "Example: Tedix is filling a form"
				: phase === "stopped"
					? "Stopped. No more actions, listening or sharing."
					: "Back to idle. Nothing is running.";
	}
	function stopDemo() {
		clearDemo();
		const wasFocused = document.activeElement === button("end");
		button("end").classList.remove("pressed");
		showStop("stopped");
		if (wasFocused) next.focus({ preventScroll: true });
		if (still()) showStop("idle");
		else later(1400, () => showStop("idle"));
	}
	function playStop() {
		clearDemo();
		button("end").classList.remove("pressed");
		pointer.style.transform = "";
		showStop("working");
		// With reduced motion the example waits for the person to press Stop.
		if (still()) return;
		later(1100, () => {
			const from = pointer.getBoundingClientRect();
			const to = button("end").getBoundingClientRect();
			pointer.style.transform = `translate(${to.left + to.width / 2 - from.left}px, ${to.top + to.height / 2 - from.top}px)`;
		});
		later(2000, () => button("end").classList.add("pressed"));
		later(2200, stopDemo);
	}
	button("end").onclick = stopDemo;
	button("replay").onclick = () => {
		playStop();
		button("end").focus({ preventScroll: true });
	};

	const fields = ["merchant", "city", "total"] as const;
	const output = (name: string) =>
		document.querySelector<HTMLOutputElement>(`output[data-field="${name}"]`)!;
	const source = (name: string) =>
		document.querySelector<HTMLElement>(`[data-source="${name}"]`)!;
	function progress(done: number) {
		(el("fillProgress") as HTMLProgressElement).value = done;
		const complete = done === fields.length;
		el("fillCount").textContent = complete
			? "✓ All 3 fields filled, not submitted"
			: `${done} of ${fields.length} fields`;
		el("fillCount").classList.toggle("done", complete);
	}
	function resetPractice() {
		button("fill").disabled = false;
		for (const name of fields) {
			output(name).value = "";
			output(name).className = "";
			source(name).classList.remove("on", "copied");
		}
		progress(0);
		el("demoTitle").textContent = "Try “Fill out the expense form”";
		el("demo").textContent =
			"This example runs here without sharing your screen or using your microphone.";
	}
	/** Carries the receipt value to its field, so the link is visible. */
	function carry(name: string, value: string) {
		if (still()) return;
		const from = source(name).getBoundingClientRect();
		const to = output(name).getBoundingClientRect();
		const chip = document.createElement("span");
		chip.className = "chip";
		chip.setAttribute("aria-hidden", "true");
		chip.textContent = value;
		chip.style.left = `${from.left}px`;
		chip.style.top = `${from.top}px`;
		document.body.append(chip);
		chip.animate(
			[
				{ transform: "none" },
				{
					transform: `translate(${to.left + 8 - from.left}px, ${to.top - from.top}px)`,
				},
			],
			{ duration: 480, easing: "ease-in-out", fill: "forwards" },
		);
		later(520, () => chip.remove());
	}
	function fillField(i: number) {
		const name = fields[i]!;
		const value = ["Orbit Café", "Berlin", "€9.50"][i]!;
		source(name).classList.add("on");
		output(name).classList.add("active");
		carry(name, value);
		later(560, () => {
			output(name).value = value;
			output(name).className = "done";
			source(name).classList.replace("on", "copied");
			progress(i + 1);
			if (i + 1 < fields.length) return later(260, () => fillField(i + 1));
			el("demoTitle").textContent = "The form is filled in";
			el("demo").textContent =
				"Example complete. Check the details before submitting a real expense.";
			next.hidden = false;
			skip.hidden = true;
			next.focus();
		});
	}
	let timer: number | undefined;
	function render() {
		clearInterval(timer);
		clearDemo();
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
		if (page === "practice") resetPractice();
		if (page === "stop") playStop();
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
	next.onclick = button("helmet").onclick = advance;
	skip.onclick = () =>
		["practice", "permissions"].includes(pages[index]!.id)
			? advance()
			: send("finish");
	button("fill").onclick = () => {
		button("fill").disabled = true;
		fillField(0);
	};
	window.addEventListener("keydown", (e) => {
		if (e.key === "Escape") helping ? button("return").click() : send("close");
	});
	render();
});
