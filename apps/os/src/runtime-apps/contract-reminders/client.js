import { ui } from "tedix:ui";
import {
	calculateNotice,
	noticeTaskPrefix,
	noticeWindowEnd,
	reassign,
	registerRows,
	renew,
	upcomingReviewDueDate,
} from "./reminder.ts";

const { el } = ui;
const { role, settings } = await tedix.call("context");
const { copy } = settings;
const slot = settings.slot ?? "register";
const canEdit = role === "owner" || role === "build";
const status = ui.status("");
const rows = el("section", {
	class: "reminder-rows",
	attrs: { "aria-label": copy.title },
});
const upcoming = el("section", {
	class: "reminder-card",
	attrs: { hidden: true, "aria-labelledby": "upcoming-title" },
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
	.reminder-form :is(select, input) { box-sizing: border-box; min-width: 0; width: 100%; min-height: 44px; font: inherit; background: var(--tedix-surface, Canvas); color: var(--tedix-fg, CanvasText); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
	.reminder-form label { display: grid; gap: .25rem; }
	.reminder-card summary { cursor: pointer; align-content: center; min-height: 44px; }
	.reminder-card[hidden] { display: none; }
	.reminder-card ul { margin: 0; padding-inline-start: 1.25rem; }
	.reminder-actions { display: flex; flex-wrap: wrap; gap: .5rem; }
	.reminder-review { display: grid; gap: .5rem; padding-block: .5rem; border-block: 1px solid var(--tedix-border, GrayText); }
	.reminder-review[hidden], .reminders button[hidden] { display: none; }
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
			upcoming,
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

function lockControls() {
	const controls = [...rows.querySelectorAll("input, select, button")];
	const previous = controls.map((control) => control.disabled);
	for (const control of controls) control.disabled = true;
	return () =>
		controls.forEach((control, index) => {
			control.disabled = previous[index];
		});
}

async function saveChanges(revision, change, message) {
	reload.disabled = true;
	const unlock = lockControls();
	try {
		const content = await change();
		if (!content) return;
		await tedix.call("outputs.replace", {
			slot,
			expectedRevision: revision.revision,
			expectedRevisionId: revision.id,
			content,
		});
		await load(message);
		reload.focus();
	} catch (error) {
		status.textContent =
			error.code === "revision_conflict" ? copy.stale : copy.saveError;
	} finally {
		reload.disabled = false;
		unlock();
	}
}

function renewalEditor(record, data, revision) {
	const { terms, explicit, rowIndex } = record;
	const controls = {
		start: el("input", { attrs: { type: "date", required: true } }),
		term: el("input", {
			attrs: { type: "number", min: 1, step: 1, required: true },
		}),
		noticeDays: el("input", {
			attrs: { type: "number", min: 0, step: 1, required: true },
		}),
	};
	for (const [key, input] of Object.entries(controls)) input.value = terms[key];
	const values = () => ({
		start: controls.start.value,
		term: controls.term.value,
		noticeDays: controls.noticeDays.value,
	});
	const previewDate = el("span", { attrs: { translate: "no" } });
	const error = el("p", { attrs: { role: "status" } });
	const save = ui.button(copy.saveTerms, null, { variant: "primary" });
	save.type = "submit";
	const form = el(
		"form",
		{ class: "reminder-form" },
		...Object.entries(controls).map(([key, input]) =>
			el("label", {}, copy[key], input),
		),
		el(
			"p",
			{ attrs: { "aria-live": "polite" } },
			`${copy.calculated}: `,
			previewDate,
		),
		explicit ? el("p", { text: copy.keepsExplicit }) : null,
		error,
		save,
	);
	const refresh = () => {
		const terms = values();
		const notice = calculateNotice(terms);
		previewDate.textContent = notice ?? "—";
		save.disabled = !notice;
		error.textContent =
			!notice && Object.values(terms).some(Boolean) ? copy.invalidTerms : "";
	};
	form.addEventListener("input", refresh);
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		const terms = values();
		if (!calculateNotice(terms)) return;
		void saveChanges(
			revision,
			() => renew(revision.content, data, settings.columns, rowIndex, terms),
			copy.termsSaved,
		);
	});
	refresh();
	return el("details", {}, el("summary", { text: copy.editTerms }), form);
}

function showUpcoming(records, today, end) {
	const due = records
		.filter(
			({ notice, reminder }) => reminder && notice >= today && notice <= end,
		)
		.sort((a, b) => a.notice.localeCompare(b.notice));
	upcoming.replaceChildren(
		el("h2", { text: copy.upcoming, attrs: { id: "upcoming-title" } }),
		el("p", { text: `${today} – ${end}`, attrs: { translate: "no" } }),
		due.length
			? el(
					"ul",
					{},
					...due.map(({ contract, notice }) =>
						el("li", {
							attrs: { translate: "no" },
							text: `${notice} · ${contract}`,
						}),
					),
				)
			: el("p", { text: copy.noneUpcoming }),
	);
	upcoming.hidden = false;
}

function taskSection(record, person, revision, today, end, history) {
	const due = upcomingReviewDueDate(record.notice, record.reminder, today, end);
	const { sourceDocumentId } = record;
	const section = el("div", { class: "reminder-form" });
	if (!sourceDocumentId) {
		if (due && canEdit) section.append(el("p", { text: copy.sourceMissing }));
		return section;
	}
	const linkButton = (label, url) =>
		ui.button(
			label,
			() => {
				void tedix.call("app.openLink", { url }).catch(() => {
					status.textContent = copy.historyError;
				});
			},
			{ variant: "quiet" },
		);
	if (!history) {
		section.append(el("p", { text: copy.historyError }));
		return section;
	}
	const key = noticeTaskPrefix + record.notice;
	const tasks = history.tasks.filter(({ key }) =>
		key.startsWith(noticeTaskPrefix),
	);
	const saved = tasks.find((task) => task.key === key);
	const earlier = tasks.filter((task) => task !== saved);
	const openSource = linkButton(copy.openSource, history.sourceUrl);
	section.append(openSource);
	if (saved) section.append(linkButton(copy.openTask, saved.url));
	if (earlier.length)
		section.append(
			el(
				"details",
				{},
				el("summary", { text: copy.history }),
				el(
					"ul",
					{},
					...earlier.map((task) =>
						el(
							"li",
							{},
							linkButton(task.key.slice(noticeTaskPrefix.length), task.url),
						),
					),
				),
			),
		);
	if (saved || !due || !canEdit) return section;
	if (!person) {
		section.append(el("p", { text: copy.taskOwnerMissing }));
		return section;
	}
	const title = `${copy.taskTitle}: ${record.contract}`.slice(0, 500);
	const review = ui.button(
		copy.review,
		() => {
			review.hidden = true;
			openSource.hidden = true;
			panel.hidden = false;
			confirm.focus();
		},
		{ variant: "quiet" },
	);
	const cancel = ui.button(
		copy.cancel,
		() => {
			panel.hidden = true;
			review.hidden = false;
			openSource.hidden = false;
			review.focus();
		},
		{ variant: "quiet" },
	);
	const confirm = ui.button(
		copy.createTask,
		async () => {
			reload.disabled = true;
			const unlock = lockControls();
			try {
				await tedix.call("work.documentTasks.create", {
					slot,
					revisionId: revision.id,
					sourceDocumentId,
					sourceDocumentTaskKey: key,
					title,
					description: `${copy.taskDetails}\n\n${copy.notice}: ${record.notice}`,
					accountableOwnerId: person.value,
					dueDate: due,
				});
				await load(copy.taskSaved);
			} catch (error) {
				status.textContent =
					error.code === "revision_conflict" ? copy.taskStale : copy.taskError;
			} finally {
				unlock();
				reload.disabled = false;
				reload.focus();
			}
		},
		{ variant: "primary" },
	);
	const panel = el(
		"div",
		{ class: "reminder-review", attrs: { hidden: true } },
		el("p", { text: title }),
		el(
			"dl",
			{},
			detail(copy.recipient, person.label, false),
			detail(copy.reviewDue, due, false),
		),
		linkButton(copy.openSource, history.sourceUrl),
		el("div", { class: "reminder-actions" }, confirm, cancel),
	);
	section.append(review, panel);
	return section;
}

function card(record, people, data, revision, today, tasks) {
	const { contract, notice, reminder, recipient, muteState, rowIndex } = record;
	const person = people?.find(({ value }) => value === recipient);
	const timing = !reminder
		? record.explicit
			? copy.invalidDate
			: copy.needsTerms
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
			detail(
				record.explicit ? copy.explicitNotice : copy.notice,
				notice || "—",
				false,
			),
			detail(copy.reminder, reminder ?? "—", false),
			detail(
				copy.recipient,
				person?.label ?? (people ? copy.noOwner : copy.unknownOwner),
				!person,
			),
			detail(copy.delivery, copy[muteState]),
		),
		timing ? ui.tag(timing, "warning") : null,
		tasks,
	);
	if (canEdit) article.append(renewalEditor(record, data, revision));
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
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		const value = select.value;
		if (!value) return;
		void saveChanges(
			revision,
			async () => {
				const active = await tedix.call("members.activePeople");
				if (!active.some((person) => person.value === value)) {
					status.textContent = copy.left;
					return;
				}
				return reassign(revision.content, data, rowIndex, value);
			},
			copy.saved,
		);
	});
	article.append(form);
	return article;
}

async function load(message) {
	reload.disabled = true;
	rows.replaceChildren();
	upcoming.hidden = true;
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
		const end = noticeWindowEnd(today);
		showUpcoming(data.rows, today, end);
		const sections = data.rows.map(() => el("div", {}));
		rows.replaceChildren(
			...data.rows.map((row, index) =>
				card(row, people, data, revision, today, sections[index]),
			),
		);
		const unlock = lockControls();
		const sources = [
			...new Set(data.rows.map((row) => row.sourceDocumentId).filter(Boolean)),
		];
		const histories = new Map();
		for (let offset = 0; offset < sources.length; offset += 8) {
			await Promise.all(
				sources.slice(offset, offset + 8).map(async (sourceDocumentId) => {
					const history = await tedix
						.call("work.documentTasks.list", { sourceDocumentId })
						.catch(() => null);
					histories.set(sourceDocumentId, history);
				}),
			);
		}
		data.rows.forEach((row, index) => {
			const person = people?.find(({ value }) => value === row.recipient);
			sections[index].replaceWith(
				taskSection(
					row,
					person,
					revision,
					today,
					end,
					histories.get(row.sourceDocumentId),
				),
			);
		});
		unlock();
		status.textContent =
			typeof message === "string"
				? message
				: !people
					? copy.rosterError
					: data.rows.length
						? ""
						: copy.empty;
	} catch (error) {
		status.textContent =
			error.code === "slot_unbound" ? copy.setup : copy.loadError;
	} finally {
		reload.disabled = false;
	}
}

await load();
