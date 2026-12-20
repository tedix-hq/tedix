import type { PanelApi } from "./api";
import { icon, type IconName } from "./icons";
import { el, type Child } from "./ui-dom";

declare const tedixShell: PanelApi;

export function button(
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

export const done = (label: string) =>
	el("span", "done", icon("check", 13), label);

export function row(view: {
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
	icon: IconName;
	title: string;
	sub: string;
	click: () => void;
}

export interface Screen {
	/** Centred: a mark, an optional pill, a headline and up to two lines. */
	centre?: {
		mark: Child;
		pill?: Child;
		lines: Child[];
		choices?: Choice[];
		/** A quiet link under the choices. */
		aside?: Child;
	};
	/** Split: a headline and one sentence on the left, rows on the right. */
	sentence?: Child;
	rows?: Child[];
	headline: string;
	/** The bottom-right button; Return presses it. */
	/** Absent when the screen offers big choices instead. */
	primary?: { label: string; click: () => void; disabled?: boolean };
}
