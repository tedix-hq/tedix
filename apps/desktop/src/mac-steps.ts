/**
 * What a Control Mac task did, in plain words, for the list shown after it.
 * It lives in memory like the recap: no pictures, and nothing is written.
 */
import type { Action } from "./mac-control";
import { inGerman, stepInGerman } from "./mac-german";

export type MacRun = {
	asked: string;
	steps: string[];
	/** Typed into a private field. Taken out of every line that is shown. */
	secrets: string[];
	startedAt: number;
	endedAt?: number;
	/** The result read from the screen, or why the task stopped. */
	outcome?: string;
};

/** A finished record, already without private text. */
export type MacReport = {
	asked: string;
	steps: string[];
	seconds: number;
	done: boolean;
	outcome: string;
};

const short = (text: string) => {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > 80 ? line.slice(0, 79) + "…" : line;
};

export function plainStep(a: Action, app: string, hidden = false): string {
	switch (a.action) {
		case "open_app":
		case "open_page":
			return "Opened " + short(a.text);
		case "press":
			return `Pressed ${short(a.text)} in ${app}`;
		case "type":
			return hidden
				? `Typed private text in ${app}`
				: `Typed “${short(a.text)}” in ${app}`;
		case "hold":
			return `Held ${a.text && !a.text.startsWith("cycle ") ? short(a.text) : "the pointer or keys"} in ${app}`;
		case "drag":
			return `Dragged in ${app}`;
		case "scroll":
			return `Scrolled in ${app}`;
		case "move":
			return `Moved the pointer in ${app}`;
		case "right_click":
			return `Right-clicked in ${app}`;
		case "double_click":
			return `Double-clicked in ${app}`;
		default:
			return `Clicked in ${app}`;
	}
}

const NO_CHANGE = " (no visible change)";

/**
 * Marks the latest step after the next picture showed no change, so that it is
 * not listed as the last one that worked. The step may still have had an effect
 * that cannot be seen, and it stays listed.
 */
export function noVisibleChange(steps: string[]) {
	const last = steps.at(-1);
	if (last && !last.endsWith(NO_CHANGE))
		steps[steps.length - 1] = last + NO_CHANGE;
}

/** The Mac's own name for the control that was clicked, when it gave one. */
export function clickedWords(said: string) {
	return /^(?:Right-c|Double-c|C)licked (?:the|a) (?:[^“.\n]|“[^”\n]*”)*/.exec(
		said,
	)?.[0];
}

export function macReport(run: MacRun, now = performance.now()): MacReport {
	const safe = (text: string) =>
		run.secrets.reduce(
			(line, secret) =>
				secret.trim()
					? line.replace(
							new RegExp(
								secret.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
								"gi",
							),
							"[private]",
						)
					: line,
			text,
		);
	const outcome = run.outcome ?? "Sharing stopped.";
	return {
		asked: safe(run.asked).slice(0, 600),
		steps: run.steps.map(safe),
		seconds: Math.max(
			0,
			Math.round(((run.endedAt ?? now) - run.startedAt) / 1000),
		),
		done: outcome.startsWith("done:"),
		outcome: safe(outcome.replace(/^(done|blocked):\s*/, "")).slice(0, 400),
	};
}

export const duration = (seconds: number) =>
	seconds < 60
		? `${seconds || "<1"} s`
		: `${Math.floor(seconds / 60)} min ${seconds % 60} s`;

type Wording = (english: string, german: string) => string;

/** A report keeps its steps in English; they are translated as shown. */
const stepsShown = (report: MacReport, german: boolean) =>
	german
		? report.steps.map((step) =>
				step.endsWith(NO_CHANGE)
					? stepInGerman(step.slice(0, -NO_CHANGE.length)) +
						" (keine sichtbare Änderung)"
					: stepInGerman(step),
			)
		: report.steps;

/** The lines under the steps: how long, and the result or why it stopped. */
function ending(report: MacReport, wording: Wording, german: boolean) {
	const worked = report.steps.findLastIndex(
		(step) => !step.endsWith(NO_CHANGE),
	);
	const last = stepsShown(report, german)[worked];
	const outcome = german ? inGerman(report.outcome) : report.outcome;
	return [
		wording("Time: ", "Dauer: ") + duration(report.seconds),
		report.done
			? wording("Result: ", "Ergebnis: ") + outcome
			: wording("Stopped: ", "Angehalten: ") + outcome,
		...(report.done
			? []
			: [
					last
						? wording(
								"Last step that worked: ",
								"Letzter erfolgreicher Schritt: ",
							) + last
						: wording("No step had worked yet.", "Noch kein Schritt gelang."),
				]),
	];
}

/** The same record as text, for the chat draft. */
export function reportText(
	report: MacReport,
	wording: Wording,
	german = false,
) {
	return [
		wording("Task: ", "Aufgabe: ") + report.asked,
		...stepsShown(report, german).map((step, i) => `${i + 1}. ${step}`),
		...ending(report, wording, german),
	].join("\n");
}

export function showReport(
	root: HTMLElement,
	report: MacReport,
	wording: Wording,
	german = false,
) {
	const make = (tag: string, text: string) => {
		const node = root.ownerDocument.createElement(tag);
		node.textContent = text;
		node.setAttribute("dir", "auto");
		return node;
	};
	const list = make("ol", "");
	list.append(...stepsShown(report, german).map((step) => make("li", step)));
	root.replaceChildren(
		make("h2", wording("What Control Mac did", "Was Control Mac getan hat")),
		make("p", report.asked),
		...(report.steps.length ? [list] : []),
		...ending(report, wording, german).map((line) => make("p", line)),
	);
	root.hidden = false;
}

/** Earlier requests, each with a button to run it now or to change it first. */
export function showRecent(
	root: HTMLElement,
	requests: string[],
	wording: Wording,
	act: {
		/** Starting is not possible now, as without Accessibility. */
		blocked: boolean;
		run: (text: string) => void;
		edit: (text: string) => void;
		clear: () => void;
	},
) {
	const make = (tag: string, text = "") => {
		const node = root.ownerDocument.createElement(tag);
		node.textContent = text;
		return node;
	};
	const button = (text: string, click: () => void) => {
		const node = make("button", text) as HTMLButtonElement;
		node.type = "button";
		node.onclick = click;
		return node;
	};
	const head = make("div");
	head.className = "line";
	head.append(
		make("h2", wording("Recent requests", "Letzte Anfragen")),
		button(wording("Clear", "Leeren"), act.clear),
	);
	const list = make("ul");
	list.append(
		...requests.map((request) => {
			const text = make("p", request);
			text.setAttribute("dir", "auto");
			text.title = request;
			const again = button(wording("Run again", "Erneut ausführen"), () =>
				act.run(request),
			);
			again.disabled = act.blocked;
			const row = make("div");
			row.append(
				button(wording("Edit", "Bearbeiten"), () => act.edit(request)),
				again,
			);
			const item = make("li");
			item.append(text, row);
			return item;
		}),
	);
	root.replaceChildren(head, list);
	root.hidden = !requests.length;
}
