import { randomUUID } from "node:crypto";
import { CONFIRM_HEIGHT, icons } from "./browser-chrome";

const LINK = "https://controls.invalid/confirm";
/** Shorter than the caller waits for an answer. */
const ANSWER_MS = 90_000;
/** A click meant for the page must not answer a question that just appeared. */
const SETTLE_MS = 500;
const WHAT = "record up to 30 minutes and save the video in Downloads";

/** The row under the toolbar that asks to record a private tab. */
export const confirmRow = `<div class="row" id="confirm" hidden>
<span class="banner-icon">${icons.bot}</span>
<span class="banner-text" role="alert"><b id="confirm-text"></b><small id="confirm-why"></small></span>
<a class="action primary" id="confirm-allow">Allow</a>
<a class="action" id="confirm-no">Not now</a>
<a class="icon" id="confirm-dismiss" href="${LINK}?do=dismiss" aria-label="Dismiss" title="Dismiss">${icons.close}</a>
</div>`;

/** "late" when nobody answered, "gone" when the tedi lost the tab meanwhile. */
type Answer = "allow" | "no" | "late" | "gone";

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
		ask() {
			const { promise, resolve } = Promise.withResolvers<Answer>();
			const { name, site } = host.who();
			if (open) return Promise.resolve<Answer>("late");
			const timer = setTimeout(() => open?.settle("late"), ANSWER_MS);
			open = {
				id: randomUUID(),
				settle(answer) {
					clearTimeout(timer);
					open = null;
					note = answer === "late";
					if (note)
						render(
							`Nobody answered, so ${name} did not record this tab.`,
							`Ask ${name} in the chat to try again.`,
						);
					else render("", "");
					resolve(answer);
				},
			};
			shownAt = Date.now();
			note = false;
			render(`Let ${name} ${WHAT} on ${site}?`, "");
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
