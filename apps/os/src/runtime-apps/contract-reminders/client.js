import { ui } from "tedix:ui";
import { reassign, registerRows } from "./reminder.ts";

const { el } = ui;
const { role, settings } = await tedix.call("context");
const { copy } = settings;
const slot = "register";
const canEdit = role === "owner" || role === "build";
const status = ui.status("");
const rows = el("section", {
	class: "reminder-rows",
	attrs: { "aria-label": copy.title },
});
const reload = ui.button(copy.reload, load, { variant: "quiet" });

document.head.append(
	el("style", {
		text: `
	.reminders { display: grid; gap: 1rem; max-width: 68rem; margin: auto; padding: 1rem; }
	.reminders :is(h1, h2, p, dl, dd) { margin: 0; }
	.reminder-rows { display: grid; gap: .75rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 21rem), 1fr)); }
	.reminder-card { display: grid; align-content: start; gap: .75rem; min-width: 0; overflow-wrap: anywhere; padding: .85rem; background: var(--tedix-surface, Canvas); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
	.reminder-card dl { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .65rem; }
	.reminder-card dt { color: var(--tedix-muted-fg, GrayText); }
	.reminder-form { display: grid; gap: .5rem; min-width: 0; }
	.reminder-form select { min-width: 0; width: 100%; min-height: 44px; font: inherit; background: var(--tedix-surface, Canvas); color: var(--tedix-fg, CanvasText); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
	.reminders button { min-height: 44px; justify-self: start; }
`,
	}),
);
document
	.getElementById("app")
	.replaceChildren(
		el(
			"main",
			{ class: "reminders" },
			el("h1", { text: copy.title }),
			el("p", { text: copy.intro }),
			reload,
			status,
			rows,
		),
	);

function detail(label, text, translate = true) {
	return el(
		"div",
		{},
		el("dt", { text: label }),
		el("dd", { text, attrs: translate ? {} : { translate: "no" } }),
	);
}

function disableForms(disabled) {
	for (const control of rows.querySelectorAll("select, button"))
		control.disabled = disabled;
}

function card(record, people, data, revision, today) {
	const { contract, notice, reminder, recipient, muteState, rowIndex } = record;
	const person = people?.find(({ value }) => value === recipient);
	const timing = !reminder
		? copy.invalidDate
		: notice < today
			? copy.noticeOverdue
			: reminder < today
				? copy.reminderOverdue
				: reminder === today
					? copy.dueToday
					: null;
	const article = el(
		"article",
		{ class: "reminder-card" },
		el("h2", { text: contract, attrs: { translate: "no" } }),
		el(
			"dl",
			{},
			detail(copy.notice, notice || "—", false),
			detail(copy.reminder, reminder ?? "—", false),
			detail(
				copy.recipient,
				person?.label ?? (people ? copy.noOwner : copy.unknownOwner),
				!person,
			),
			detail(copy.delivery, copy[muteState]),
		),
		timing ? ui.tag(timing, "warning") : null,
	);
	if (!canEdit || !people?.some(({ value }) => value !== recipient))
		return article;
	const select = el(
		"select",
		{ attrs: { "aria-label": copy.choose, required: true } },
		el("option", { text: copy.choose, attrs: { value: "" } }),
		...people
			.filter(({ value }) => value !== recipient)
			.map(({ value, label }) =>
				el("option", { text: label, attrs: { value, translate: "no" } }),
			),
	);
	const save = ui.button(copy.save, null, { variant: "primary" });
	save.type = "submit";
	const form = el("form", { class: "reminder-form" }, select, save);
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const value = select.value;
		if (!value) return;
		reload.disabled = true;
		disableForms(true);
		try {
			const active = await tedix.call("members.activePeople");
			if (!active.some((person) => person.value === value)) {
				status.textContent = copy.left;
				return;
			}
			await tedix.call("outputs.replace", {
				slot,
				expectedRevision: revision.revision,
				expectedRevisionId: revision.id,
				content: reassign(revision.content, data, rowIndex, value),
			});
			await load(copy.saved);
		} catch (error) {
			status.textContent =
				error.code === "revision_conflict" ? copy.stale : copy.saveError;
		} finally {
			reload.disabled = false;
			reload.focus();
		}
	});
	article.append(form);
	return article;
}

async function load(message) {
	reload.disabled = true;
	rows.replaceChildren();
	status.textContent = copy.loading;
	try {
		const [{ revision }, people] = await Promise.all([
			tedix.call("outputs.readRevision", { slot, fresh: true }),
			tedix.call("members.activePeople").catch(() => null),
		]);
		const data = registerRows(revision.content, settings);
		if (!data) {
			status.textContent = copy.invalidSheet;
			return;
		}
		const today = new Date().toISOString().slice(0, 10);
		rows.replaceChildren(
			...data.rows.map((row) => card(row, people, data, revision, today)),
		);
		status.textContent =
			typeof message === "string"
				? message
				: !people
					? copy.rosterError
					: data.rows.length
						? ""
						: copy.empty;
	} catch {
		status.textContent = copy.loadError;
	} finally {
		reload.disabled = false;
	}
}

await load();
