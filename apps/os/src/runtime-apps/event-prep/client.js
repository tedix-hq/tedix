import { ui } from "tedix:ui";

const { el, button } = ui;
const { settings } = await tedix.call("context");
const { copy } = settings;
const call = (method, input) =>
	tedix.call("app.call", { method, args: [input] });
const dayText = (day) =>
	day
		? tedix.format.date(day.slice(0, 10) + "T00:00:00Z", {
				month: "short",
				day: "numeric",
				year: "numeric",
				timeZone: "UTC",
			})
		: copy.noDue;

document.head.append(
	el("style", {
		text: `
	main { max-width: 50rem; margin: auto; padding: clamp(.75rem, 3vw, 1.5rem); }
	h1, h2, p { margin-block: 0 .65rem; }
	h2 { margin-block-start: 1.25rem; }
	p, small { color: var(--tedix-muted-fg, GrayText); }
	ul { list-style: none; padding: 0; }
	li { border-top: 1px solid var(--tedix-border, GrayText); padding-block: .7rem; overflow-wrap: anywhere; }
	.task { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: .5rem; align-items: center; }
	small, label { display: block; }
	input { box-sizing: border-box; min-height: 44px; font: inherit; color: inherit;
		background: var(--tedix-surface, Canvas); border: 1px solid var(--tedix-border, GrayText);
		border-radius: 8px; padding: .35rem .55rem; }
	input[type=number] { width: 7rem; }
	button { min-height: 44px; }
	.actions { display: flex; gap: .65rem; flex-wrap: wrap; margin-block: .85rem; }
	form { margin-top: 1rem; }
	[role=alert]:not(:empty) { margin-block: .75rem; }
`,
	}),
);

let rows = [];
let draftDay = "";
let savedDay = "";
let nextOffset = null;
let canEdit = false;
let busy = false;
let review = null;
const edits = new Map();
const status = el("p", { attrs: { role: "status" } });
const error = el("p", { attrs: { role: "alert" } });
const body = el("div");
document
	.getElementById("app")
	.append(el("main", {}, el("h1", { text: copy.title }), status, error, body));

function taskRow(task) {
	const row = el(
		"li",
		{ class: "task" },
		el(
			"div",
			{},
			el("strong", { text: task.title, attrs: { translate: "no" } }),
			el("small", { text: dayText(task.dueDate) }),
		),
	);
	if (!canEdit) return row;
	const field = el("input", {
		attrs: {
			type: "number",
			min: "0",
			max: "3650",
			step: "1",
			"aria-label": copy.offset + " · " + task.title,
		},
	});
	field.value =
		(edits.has(task.id) ? edits.get(task.id) : task.daysBefore) ?? "";
	field.addEventListener("input", () => {
		const value = field.value === "" ? null : field.valueAsNumber;
		if (value === task.daysBefore) edits.delete(task.id);
		else edits.set(task.id, value);
	});
	row.append(el("label", {}, copy.offset, field));
	return row;
}

function schedule() {
	const summary = el("p", {
		text: savedDay ? copy.savedDate + " · " + dayText(savedDay) : copy.noDate,
	});
	const form = el("form");
	const actions = el("div", { class: "actions" });
	if (canEdit) {
		const field = el("input", { attrs: { type: "date", required: "" } });
		field.value = draftDay;
		field.addEventListener("input", () => {
			draftDay = field.value;
		});
		form.append(el("label", {}, copy.event, field));
		const submit = button(copy.review, undefined, {
			variant: "primary",
			attrs: { type: "submit" },
		});
		actions.append(submit);
		form.addEventListener("submit", (event) => {
			event.preventDefault();
			const input = {
				day: draftDay,
				edits: [...edits].map(([id, daysBefore]) => ({ id, daysBefore })),
			};
			void run(async () => {
				review = { input, ...(await call("previewDates", input)) };
			});
		});
	} else {
		form.append(el("p", { text: copy.readOnly }));
	}
	form.append(el("h2", { text: copy.tasks }));
	if (canEdit) form.append(el("p", { text: copy.taskHelp }));
	form.append(
		rows.length
			? el("ul", {}, ...rows.map(taskRow))
			: el("p", { text: copy.empty }),
	);
	if (nextOffset !== null)
		actions.append(button(copy.more, () => void run(() => read(nextOffset))));
	actions.append(button(copy.reload, () => void run(() => read(0))));
	form.append(actions);
	return [summary, form];
}

function dateReview() {
	const { day, fromDay, changes, kept, input, reviewToken } = review;
	const panel = el(
		"section",
		{},
		el("h2", { text: copy.reviewTitle, attrs: { tabindex: "-1" } }),
		el("p", {
			text:
				copy.event +
				" · " +
				(fromDay ? dayText(fromDay) + " → " : "") +
				dayText(day),
		}),
	);
	const changeRow = (row, caption) =>
		el(
			"li",
			{},
			el("strong", { text: row.title, attrs: { translate: "no" } }),
			el("small", { text: caption }),
		);
	if (!changes.length) panel.append(el("p", { text: copy.none }));
	if (changes.length || kept.length)
		panel.append(
			el(
				"ul",
				{},
				...changes.map((row) =>
					changeRow(row, dayText(row.dueDate) + " → " + dayText(row.nextDay)),
				),
				...kept.map((row) =>
					changeRow(row, copy.kept + " · " + dayText(row.day)),
				),
			),
		);
	panel.append(
		el(
			"div",
			{ class: "actions" },
			button(
				copy.apply,
				() =>
					void run(async () => {
						const result = await call("applyDates", { ...input, reviewToken });
						review = null;
						if (result.status === "saved") {
							await read(0);
							status.textContent = copy.saved;
						} else {
							await read(0);
							error.textContent =
								result.status === "changed" ? copy.changed : copy.stopped;
						}
					}),
				{ variant: "primary" },
			),
			button(copy.cancel, () => {
				review = null;
				render();
				body.querySelector("input")?.focus();
			}),
		),
	);
	return panel;
}

async function read(offset) {
	const page = await call("read", { offset });
	if (offset === 0) {
		rows = [];
		edits.clear();
		savedDay = page.day;
		draftDay = page.day;
	}
	rows.push(
		...page.rows.filter(({ id }) => !rows.some((row) => row.id === id)),
	);
	nextOffset = page.nextOffset;
	canEdit = page.canEdit;
}

function render() {
	body.replaceChildren(...(review ? [dateReview()] : schedule()));
}

async function run(action) {
	if (busy) return;
	busy = true;
	const current = review;
	const scroll = window.scrollY;
	body.inert = true;
	body.setAttribute("aria-busy", "true");
	status.textContent = "";
	error.textContent = "";
	try {
		await action();
	} catch {
		error.textContent = copy.error;
	} finally {
		busy = false;
		body.inert = false;
		body.removeAttribute("aria-busy");
		render();
		if (review && review !== current) body.querySelector("h2")?.focus();
		else window.scrollTo(0, scroll);
	}
}

status.textContent = copy.loading;
await run(() => read(0));
