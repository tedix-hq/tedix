import { ui } from "tedix:ui";
import { formatMinutes } from "./duration.js";

const { el } = ui;
const { settings } = await tedix.call("context");
const { copy } = settings;
const call = (method, input) =>
	tedix.call("app.call", { method, args: [input] });
const label = (value) =>
	el("span", { text: value, attrs: { translate: "no" } });
let fieldId = 0;
const status = ui.status(copy.loading);
const content = el("div", { class: "hours-content" });
const root = document.getElementById("app");
const today = new Date();
const localDate = new Date(
	today.getTime() - today.getTimezoneOffset() * 60_000,
);
const localIso = localDate.toISOString().slice(0, 10);
const weekInput = input("date", localIso);
const monthInput = input("month", localIso.slice(0, 7));
const toolbar = el(
	"div",
	{ class: "hours-fields" },
	field(copy.week, weekInput),
	field(copy.month, monthInput),
	button(copy.reload, () => load()),
);
toolbar.hidden = true;
const initialReload = button(copy.reload, () => load());
const main = el(
	"main",
	{ class: "hours" },
	el("h1", { text: copy.title }),
	el("p", { text: copy.intro }),
	toolbar,
	status,
	initialReload,
	content,
);

root.append(
	el("style", {
		text: `
	.hours { max-inline-size: 62rem; margin: auto; padding: clamp(.85rem, 4vw, 2rem); overflow-wrap: anywhere; }
	.hours h1 { margin: 0; font-size: 1.65rem; }
	.hours h2 { font-size: 1.15rem; }
	.hours p { margin-block: .5rem; }
	.hours-content, .hours form { display: grid; gap: 1rem; }
	.hours-fields, .hours-actions { display: flex; flex-wrap: wrap; gap: .75rem; align-items: end; }
	.hours-fields[hidden] { display: none; }
	.hours-fields > .hours-field { flex: 1 1 10rem; min-inline-size: 0; }
	.hours-field { display: grid; gap: .35rem; }
	.hours input, .hours select, .hours textarea {
		box-sizing: border-box; inline-size: 100%; padding: .45rem;
		background: var(--tedix-surface, Canvas); color: inherit; font: inherit;
		border: 1px solid var(--tedix-border, ButtonBorder); border-radius: var(--tedix-radius, .4rem);
	}
	.hours :is(button, input, select, textarea, summary) { min-block-size: 44px; }
	.hours :focus-visible { outline: 2px solid var(--tedix-primary, AccentColor); outline-offset: 2px; }
	.hours summary { cursor: pointer; align-content: center; }
	.hours-persons { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 21rem), 1fr)); align-items: start; }
	.hours ul { padding-inline-start: 1.25rem; }
	.hours li + li { margin-block-start: .45rem; }
	.hours small { color: var(--tedix-muted-fg, CanvasText); }
`,
	}),
	main,
);

let busy = false;
let board;
let formSlot;

function input(type, value, attrs = {}) {
	const node = el("input", { attrs: { type, required: true, ...attrs } });
	node.value = value;
	return node;
}

function field(title, control) {
	control.id = `hours-field-${++fieldId}`;
	return el(
		"div",
		{ class: "hours-field" },
		el("label", { text: title, attrs: { for: control.id } }),
		control,
	);
}

function button(title, action, variant = "quiet") {
	return ui.button(title, action, { variant });
}

function select(options, value) {
	const node = el(
		"select",
		{ attrs: { required: true } },
		...options.map(([value, name]) =>
			el("option", { text: name, attrs: { value, translate: "no" } }),
		),
	);
	node.value = value;
	return node;
}

function submit(form, title, action) {
	const save = button(title, null, "primary");
	save.type = "submit";
	form.append(save);
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		void mutate(action);
	});
}

function selectedWeek() {
	const date = new Date(`${weekInput.value}T00:00:00Z`);
	date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
	return date.toISOString().slice(0, 10);
}

async function lock(work) {
	if (busy || !weekInput.value || !monthInput.value) return;
	busy = true;
	const controls = [
		...main.querySelectorAll("button, input, select, textarea"),
	].filter((node) => !node.disabled);
	for (const node of controls) node.disabled = true;
	try {
		await work();
	} finally {
		for (const node of controls) node.disabled = false;
		busy = false;
	}
}

async function refresh(message) {
	status.textContent = copy.loading;
	try {
		const week = selectedWeek();
		board = await call("readWeek", { week });
		if ("setup" in board) {
			content.replaceChildren(
				board.setup
					? await setupForm(board.ownerId)
					: el("p", { text: copy.setupWait }),
			);
		} else {
			const monthRows = await call("readMonth", { month: monthInput.value });
			render(week, monthRows);
		}
		status.textContent = message;
	} catch {
		status.textContent = copy.readError;
	}
}

function load() {
	return lock(() => refresh(""));
}

function mutate(action) {
	return lock(async () => {
		try {
			await action();
		} catch (error) {
			const code = [error?.detail, error?.message].find(
				(value) => typeof value === "string" && Object.hasOwn(copy, value),
			);
			status.textContent = code ? copy[code] : copy.error;
			return;
		}
		await refresh(copy.saved);
	});
}

async function setupForm(ownerId) {
	const people = (await tedix.call("members.activePeople")).filter(
		({ value }) => value !== ownerId,
	);
	const options = [
		["", copy.teammate],
		...people.map(({ value, label }) => [value, label]),
	];
	const members = Array.from({ length: 5 }, (_, index) => {
		const control = select(options, "");
		return { control, field: field(`${copy.teammate} ${index + 1}`, control) };
	});
	const projects = el("textarea", {
		attrs: { required: true, rows: 3, maxlength: 1620 },
	});
	const form = el(
		"form",
		{},
		el("p", { text: copy.setupHelp }),
		...members.map((member) => member.field),
		field(copy.projects, projects),
	);
	submit(form, copy.startTeam, () =>
		call("setup", {
			people: members.map(({ control }) => ({
				id: control.value,
				name: people.find(({ value }) => value === control.value)?.label,
			})),
			projects: projects.value
				.split("\n")
				.map((value) => value.trim())
				.filter(Boolean),
		}),
	);
	return ui.card({ title: copy.setup }, form);
}

function entryLabel(entry) {
	const summary = el("span", {}, label(entry.date), " · ");
	if (entry.project === null) summary.append(copy.off);
	else
		summary.append(
			label(entry.project),
			" · ",
			label(`${entry.start}–${entry.end}`),
		);
	return summary;
}

function revisionText(heading, revision) {
	return `${heading} ${revision}`;
}

function history(row) {
	if (!row.corrections?.length && !row.approvals?.length) return null;
	const changes = row.corrections.map((change) => ({
		revision: change.revision,
		element: el(
			"li",
			{},
			el("strong", { text: revisionText(copy.revision, change.revision) }),
			el("p", {}, `${copy.before}: `, entryLabel(change.before)),
			el("p", {}, `${copy.after}: `, entryLabel(change.after)),
			el("p", {}, `${copy.reason}: `, label(change.reason)),
		),
	}));
	for (const approval of row.approvals) {
		const title =
			approval.revision === row.revision ? copy.approved : copy.staleApproval;
		changes.push({
			revision: approval.revision,
			element: el("li", {
				text: `${title} · ${revisionText(copy.revision, approval.revision)}`,
			}),
		});
	}
	changes.sort((a, b) => a.revision - b.revision);
	return el(
		"details",
		{},
		el("summary", { text: copy.history }),
		el("ol", {}, ...changes.map(({ element }) => element)),
	);
}

function editEntry(week, row, entry) {
	const first = new Date(`${week}T00:00:00Z`);
	const last = new Date(first.getTime() + 6 * 86_400_000)
		.toISOString()
		.slice(0, 10);
	const date = input("date", entry?.date ?? row.missing[0] ?? week, {
		min: week,
		max: last,
	});
	const project = select(
		[
			["", copy.project],
			["0", copy.off],
			...board.projects.map((name, index) => [String(index + 1), name]),
		],
		entry ? String(board.projects.indexOf(entry.project) + 1) : "",
	);
	const start = input("time", entry?.start ?? "");
	const end = input("time", entry?.end ?? "");
	const times = el(
		"div",
		{ class: "hours-fields" },
		field(copy.start, start),
		field(copy.end, end),
	);
	const showTimes = () => {
		times.hidden = project.value === "0";
		start.required = end.required = !times.hidden;
	};
	project.addEventListener("change", showTimes);
	showTimes();
	const form = el(
		"form",
		{},
		el(
			"div",
			{ class: "hours-fields" },
			field(copy.date, date),
			field(copy.project, project),
		),
		times,
	);
	const reason = el("textarea", {
		attrs: { required: true, maxlength: 300, rows: 3 },
	});
	if (row.revision) form.append(field(copy.reason, reason));
	const request = { week, version: row.version, entryId: entry?.id };
	submit(form, copy.saveEntry, () =>
		call("saveEntry", {
			...request,
			date: date.value,
			project: board.projects[Number(project.value) - 1] ?? null,
			start: start.value,
			end: end.value,
			reason: reason.value,
		}),
	);
	const actions = el(
		"div",
		{ class: "hours-actions" },
		button(copy.cancel, () => formSlot.replaceChildren()),
	);
	if (entry && !row.revision)
		actions.append(
			button(copy.remove, () =>
				mutate(() => call("saveEntry", { ...request, remove: true })),
			),
		);
	form.append(actions);
	const title = row.revision ? copy.correct : entry ? copy.edit : copy.add;
	formSlot.replaceChildren(ui.card({ title }, form));
	date.focus();
}

function personCard(week, row) {
	const currentApproval = row.approvals?.at(-1)?.revision === row.revision;
	const state = row.revision
		? currentApproval
			? revisionText(copy.approved, row.revision)
			: `${copy.pending} · ${revisionText(copy.revision, row.revision)}`
		: copy.draft;
	const sections = [
		el("p", {}, ui.tag(state, currentApproval ? "success" : "strong")),
		row.missing.length
			? el("p", {}, `${copy.missing}: `, label(row.missing.join(", ")))
			: el("p", { text: copy.noneMissing }),
	];
	if (row.reminder)
		sections.push(
			el(
				"p",
				{},
				`${copy.reminded}: `,
				label(row.reminder.dates.join(", ")),
				` · ${copy.sentNothing}`,
			),
		);
	if (!currentApproval && row.approvals?.length)
		sections.push(el("p", { text: copy.staleApproval }));
	if (row.entries?.length) {
		const entries = [...row.entries].sort((a, b) =>
			a.date.localeCompare(b.date),
		);
		sections.push(
			el(
				"ul",
				{},
				...entries.map((entry) => {
					const item = el("li", {}, entryLabel(entry));
					if (row.own)
						item.append(
							" ",
							button(row.revision ? copy.correct : copy.edit, () =>
								editEntry(week, row, entry),
							),
						);
					return item;
				}),
			),
		);
	}
	const actions = el("div", { class: "hours-actions" });
	if (row.own && !row.revision) {
		actions.append(button(copy.add, () => editEntry(week, row)));
		if (!row.missing.length)
			actions.append(
				button(
					copy.handIn,
					() => mutate(() => call("handIn", { week, version: row.version })),
					"primary",
				),
			);
	}
	if (board.lead && row.missing.length)
		actions.append(
			button(copy.remind, () =>
				mutate(() =>
					call("remind", { week, personId: row.id, dates: row.missing }),
				),
			),
		);
	if (board.lead && row.revision && !currentApproval)
		actions.append(
			button(
				revisionText(copy.approve, row.revision),
				() =>
					mutate(() =>
						call("approve", { week, personId: row.id, revision: row.revision }),
					),
				"primary",
			),
		);
	return ui.card(
		{},
		el("h3", {}, label(row.name)),
		...sections,
		actions,
		history(row) ?? "",
	);
}

function render(week, monthRows) {
	toolbar.hidden = false;
	initialReload.remove();
	formSlot = el("div", {});
	const totals = monthRows.length
		? el(
				"ul",
				{},
				...monthRows.map(({ person, project, minutes }) =>
					el(
						"li",
						{},
						label(person),
						" · ",
						label(project),
						" · ",
						el("strong", { text: formatMinutes(minutes) }),
					),
				),
			)
		: el("p", { text: copy.noTotals });
	content.replaceChildren(
		el("h2", { text: `${copy.weekOf} ${week}` }),
		formSlot,
		el(
			"div",
			{ class: "hours-persons" },
			...board.rows.map((row) => personCard(week, row)),
		),
		ui.card({ title: copy.totals }, el("p", { text: copy.totalsNote }), totals),
		el("small", { text: copy.allocation }),
	);
}

weekInput.addEventListener("change", () => {
	if (weekInput.value) monthInput.value = weekInput.value.slice(0, 7);
	void load();
});
monthInput.addEventListener("change", () => void load());
await load();
