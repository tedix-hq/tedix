import { randomUUID } from "node:crypto";
import { CONFIRM_HEIGHT, icons } from "./browser-chrome";
import type { RiskyStep } from "./browser-risk";

const LINK = "https://controls.invalid/confirm";
/** Shorter than the caller waits for an answer. */
const ANSWER_MS = 90_000;
/** A click meant for the page must not answer a question that just appeared. */
const SETTLE_MS = 500;
const WHY =
	"Tedix asks before a step that may send, buy, delete, save, record or give access.";

/** The row under the toolbar that asks before one step of a tedi. */
export const confirmRow = `<div class="row" id="confirm" hidden>
<span class="banner-icon">${icons.bot}</span>
<span class="banner-text" role="alert"><b id="confirm-text"></b><small id="confirm-why"></small></span>
<a class="action primary" id="confirm-allow">Allow</a>
<a class="action" id="confirm-no">Not now</a>
<a class="icon" id="confirm-dismiss" href="${LINK}?do=dismiss" aria-label="Dismiss" title="Dismiss">${icons.close}</a>
</div>`;

export type Question = {
	step: RiskyStep | { how: "send"; to: string } | { how: "record" };
	/** The page's own script is about to do it, not the tedi. */
	byPage?: boolean;
};
/** "late" when nobody answered, "gone" when the tedi lost the tab meanwhile. */
export type Answer = "allow" | "no" | "late" | "gone";

/** The page chose these words, so they must not reshape the question. */
const clean = (text: string, room = 60) => {
	const line = text.replace(/[\p{C}\p{Z}\s]+/gu, " ").trim();
	return line.length > room ? `${line.slice(0, room)}…` : line;
};
function doing({ step }: Question) {
	switch (step.how) {
		case "press":
			return `press “${clean(step.text)}”`;
		case "submit":
			return `send the form with “${clean(step.text)}”`;
		case "key":
			return `press ${clean(step.key)} in “${clean(step.text)}”`;
		case "drop":
			return `drop “${clean(step.text, 30)}” on “${clean(step.onto, 30)}”`;
		case "choose":
			return `choose “${clean(step.text, 30)}” in “${clean(step.onto, 30)}”`;
		case "download":
			return `save “${clean(step.text)}” in this chat’s workspace Files`;
		case "send":
			return `send what this page holds to ${clean(step.to, 80)}`;
		case "record":
			return "record up to 30 minutes and save the video in Downloads";
	}
}

/**
 * The questions of one tab. They show in the tab's own bar, which the page and
 * the tedi can neither read nor press.
 */
export function tabConfirm(host: {
	/** Runs code in the document that has the row. */
	update: (code: string) => void;
	/** The row came or went. */
	onRow: () => void;
	/** The person has to see the tab. */
	bringForward?: () => void;
	/** The tedi's name and the site it uses. */
	who: () => { name: string; site: string };
}) {
	let open: { id: string; settle: (answer: Answer) => void } | null = null;
	let shownAt = 0;
	/** It says that nobody answered, until a click or the next question. */
	let note = false;
	function render(text: string, why: string) {
		const show = JSON.stringify;
		host.update(`{
			const show = (id, on) => document.querySelector("#confirm" + id).hidden = !on;
			show("", ${Boolean(text)});
			show("-allow", ${Boolean(open)});
			show("-no", ${Boolean(open)});
			show("-dismiss", ${!open});
			document.querySelector("#confirm-allow").href = "${LINK}?do=allow&id=${open?.id}";
			document.querySelector("#confirm-no").href = "${LINK}?do=no&id=${open?.id}";
			document.querySelector("#confirm-text").textContent = ${show(text)};
			document.querySelector("#confirm-why").textContent = ${show(why)};
			document.querySelector("#confirm").title = ${show(`${text} ${why}`.trim())};
		}`);
		host.onRow();
	}
	function clear() {
		if (!note) return;
		note = false;
		if (!open) render("", "");
	}
	return {
		get height() {
			return open || note ? CONFIRM_HEIGHT : 0;
		},
		get waiting() {
			return Boolean(open);
		},
		/** `settled` runs at once with the answer, before anything else can. */
		ask(question: Question, settled = (_answer: Answer) => {}) {
			const { promise, resolve } = Promise.withResolvers<Answer>();
			const { name, site } = host.who();
			if (open) {
				settled("late");
				return Promise.resolve<Answer>("late");
			}
			const what = doing(question);
			const timer = setTimeout(() => open?.settle("late"), ANSWER_MS);
			open = {
				id: randomUUID(),
				settle(answer) {
					clearTimeout(timer);
					open = null;
					settled(answer);
					note = answer === "late";
					if (note)
						render(
							`Nobody answered, so ${name} did not ${what}.`,
							`Ask ${name} in the chat to try again.`,
						);
					else render("", "");
					resolve(answer);
				},
			};
			shownAt = Date.now();
			note = false;
			render(
				question.byPage
					? `After ${name}’s step, this page wants to ${what} on ${site}. Allow it?`
					: `Let ${name} ${what} on ${site}?`,
				WHY,
			);
			host.bringForward?.();
			return promise;
		},
		/** The tedi lost the tab or the person took control. */
		cancel: () => open?.settle("gone"),
		clear,
		/** Takes a click in the row. Returns false for another address. */
		handle(url: URL) {
			if (url.origin + url.pathname !== LINK) return false;
			const answer = url.searchParams.get("do");
			if (answer === "dismiss") clear();
			// A click meant for an earlier question answers none.
			else if (
				open?.id === url.searchParams.get("id") &&
				Date.now() - shownAt >= SETTLE_MS &&
				(answer === "allow" || answer === "no")
			)
				open.settle(answer);
			return true;
		},
	};
}
export type TabConfirm = ReturnType<typeof tabConfirm>;
