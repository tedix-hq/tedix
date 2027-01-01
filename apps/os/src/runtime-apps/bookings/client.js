import { ui } from "tedix:ui";

const { settings } = await tedix.call("context");
// The viewer's own language where the settings carry it, else `copy`.
const language = tedix.format.locale?.()?.split("-")[0];
const copy = settings.translations?.[language] ?? settings.copy;
const el = ui.el;
const call = (method, input) =>
	tedix.call("app.call", { method, args: input ? [input] : [] });
const fill = (template, values) =>
	template.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const say = (key) => copy.errors[key] ?? copy.errors.failed;
const people = (await tedix.call("members.activePeople").catch(() => [])).map(
	({ value, label, signInId }) => ({
		id: signInId ?? value,
		name: label,
	}),
);

const pad = (n) => String(n).padStart(2, "0");
const isoDay = (date) =>
	`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const asDate = (day) => new Date(`${day}T12:00:00`);
function addDays(day, n) {
	const date = asDate(day);
	date.setDate(date.getDate() + n);
	return isoDay(date);
}
const monday = (day) => addDays(day, -((asDate(day).getDay() + 6) % 7));
const show = (day, options) =>
	tedix.format.date(asDate(day).toISOString(), options);
const longDay = (day) =>
	show(day, { weekday: "short", day: "numeric", month: "short" });
const shortDay = (day) => show(day, { day: "numeric", month: "short" });

const narrow = matchMedia("(max-width: 519px)");
const today = isoDay(new Date());
let selected = today;
let thingId;
let state;
let managing = false;
let loads = 0;

const status = ui.status("");
const top = el("div", { class: "bk-stack" });
const manage = el("div", { class: "bk-stack" });
const calendar = el("div", { class: "bk-stack" });
const booking = el("div", {});

function button(label, onClick, attrs = {}) {
	return el("button", {
		class: "tx-button",
		text: label,
		attrs: { type: "button", ...attrs },
		on: {
			click: async (event) => {
				const target = event.currentTarget;
				target.disabled = true;
				try {
					await onClick();
				} catch {
					status.textContent = copy.errors.failed;
				} finally {
					target.disabled = false;
				}
			},
		},
	});
}

function field(label, attrs) {
	const control = el("input", { attrs });
	return {
		control,
		node: el(
			"label",
			{ class: "bk-field" },
			el("span", { text: label }),
			control,
		),
	};
}

const nameOf = (row) =>
	row.mine
		? copy.mine
		: (people.find(({ id }) => id === row.personId)?.name ??
			row.personName ??
			copy.someone);

function takenMessage(taken, weeks) {
	const [first] = taken;
	if (weeks === 1)
		return fill(copy.takenOne, {
			day: longDay(first.day),
			start: first.start,
			end: first.end,
			name: nameOf(first),
		});
	return fill(copy.takenWeeks, {
		weeks: taken
			.map((row) =>
				fill(copy.takenWeek, {
					week: shortDay(monday(row.day)),
					day: longDay(row.day),
					start: row.start,
					end: row.end,
					name: nameOf(row),
				}),
			)
			.join(", "),
	});
}

/** Runs one change, then shows what the app saved. */
async function change(method, input) {
	status.textContent = "";
	const result = await call(method, input);
	await refresh();
	if (result?.error)
		status.textContent =
			result.error === "taken"
				? takenMessage(result.taken, input.weeks ?? 1)
				: say(result.error);
	return result?.error ? null : result;
}

function thingForm(thing) {
	const name = field(copy.name, {
		type: "text",
		maxlength: 80,
		value: thing?.name ?? "",
	});
	const chosen = thing?.people ?? [];
	// Someone who left the organization stays listed until unticked.
	const options = [
		...people,
		...chosen.filter(({ id }) => !people.some((person) => person.id === id)),
	];
	const boxes = options.map((person) => {
		const control = el("input", { attrs: { type: "checkbox" } });
		control.checked = chosen.some(({ id }) => id === person.id);
		return {
			person,
			control,
			node: el(
				"label",
				{ class: "bk-check" },
				control,
				el("span", { text: person.name, attrs: { translate: "no" } }),
			),
		};
	});
	const node = el(
		"form",
		{ class: "tx-card bk-stack" },
		name.node,
		el(
			"fieldset",
			{},
			el("legend", { text: copy.who }),
			el("p", { class: "bk-muted", text: copy.whoHelp }),
			...boxes.map((box) => box.node),
		),
		el(
			"div",
			{ class: "bk-actions" },
			el("button", {
				class: "tx-button tx-primary",
				text: thing ? copy.save : copy.addThing,
				attrs: { type: "submit" },
			}),
		),
	);
	if (thing) {
		const actions = node.lastElementChild;
		const confirm = button(fill(copy.removeConfirm, { name: thing.name }), () =>
			change("removeThing", { id: thing.id }),
		);
		const remove = button(copy.remove, () => remove.replaceWith(confirm));
		actions.append(remove);
	}
	node.addEventListener("submit", async (event) => {
		event.preventDefault();
		const saved = await change("saveThing", {
			...(thing && { id: thing.id }),
			name: name.control.value,
			people: boxes
				.filter(({ control }) => control.checked)
				.map(({ person }) => person),
		}).catch(() => {
			status.textContent = copy.errors.failed;
		});
		if (saved) {
			// After the first thing, the next step is booking it.
			if (!thing && state.things.length === 1) managing = false;
			thingId = saved.id;
			renderManage();
			render();
		}
	});
	return node;
}

function renderManage() {
	manage.replaceChildren(
		...(managing && state?.manager
			? [...state.things.map(thingForm), thingForm()]
			: []),
	);
}

function showBooking() {
	const thing = state.things.find(({ id }) => id === thingId);
	const day = field(copy.day, {
		type: "date",
		min: today,
		value: selected < today ? today : selected,
		required: true,
	});
	const start = field(copy.from, {
		type: "time",
		value: "09:00",
		required: true,
	});
	const end = field(copy.to, { type: "time", value: "10:00", required: true });
	const repeat = el("input", { attrs: { type: "checkbox" } });
	const weeks = field(copy.weeks, {
		type: "number",
		min: 2,
		max: 26,
		value: 4,
	});
	weeks.node.hidden = true;
	repeat.addEventListener("change", () => {
		weeks.node.hidden = !repeat.checked;
	});
	const note = field(copy.note, { type: "text", maxlength: 120 });
	const submit = el("button", {
		class: "tx-button tx-primary",
		text: copy.book,
		attrs: { type: "submit" },
	});
	const node = el(
		"form",
		{ class: "tx-card bk-stack", attrs: { novalidate: "" } },
		el("h2", { text: fill(copy.bookTitle, { name: thing.name }) }),
		el("div", { class: "bk-row" }, day.node, start.node, end.node),
		el(
			"label",
			{ class: "bk-check" },
			repeat,
			el("span", { text: copy.repeat }),
		),
		weeks.node,
		note.node,
		el("p", { class: "bk-muted", text: copy.timesHelp }),
		el("div", { class: "bk-actions" }, submit),
	);
	node.addEventListener("submit", async (event) => {
		event.preventDefault();
		submit.disabled = true;
		const count = repeat.checked ? Number(weeks.control.value) : 1;
		try {
			const result = await change("book", {
				thingId: thing.id,
				day: day.control.value,
				start: start.control.value,
				end: end.control.value,
				weeks: count,
				note: note.control.value,
			});
			if (result) {
				selected = result.days[0];
				note.control.value = "";
				await refresh();
				status.textContent =
					count > 1 ? fill(copy.bookedWeeks, { weeks: count }) : copy.booked;
			}
		} catch {
			status.textContent = copy.errors.failed;
		} finally {
			submit.disabled = false;
		}
	});
	booking.replaceChildren(node);
}

function entry(row) {
	const node = el(
		"li",
		{ class: row.mine ? "bk-entry bk-mine" : "bk-entry" },
		el("strong", { text: `${row.start}–${row.end}` }),
		el("span", { text: nameOf(row), attrs: { translate: "no" } }),
		row.note
			? el("span", { text: row.note, attrs: { translate: "no" } })
			: null,
		row.repeats ? el("span", { class: "bk-muted", text: copy.weekly }) : null,
	);
	if (!row.canCancel) return node;
	const cancel = button(
		copy.cancel,
		() => {
			const confirm = el(
				"div",
				{ class: "bk-stack" },
				button(copy.cancelOne, () => change("cancel", { id: row.id })),
				row.repeats
					? button(copy.cancelFollowing, () =>
							change("cancel", { id: row.id, following: true }),
						)
					: null,
				button(copy.keep, () => confirm.replaceWith(cancel)),
			);
			cancel.replaceWith(confirm);
		},
		{
			"aria-label": `${copy.cancel}: ${longDay(row.day)} ${row.start}–${row.end}`,
		},
	);
	node.append(cancel);
	return node;
}

function dayList(day) {
	const rows = state.bookings.filter(
		(row) => row.day === day && row.thingId === thingId,
	);
	return el(
		"section",
		{
			class: day === today ? "bk-day bk-today" : "bk-day",
			attrs: { "aria-label": longDay(day) },
		},
		el("h3", { text: longDay(day) }),
		rows.length
			? el("ul", {}, ...rows.map(entry))
			: el("p", { class: "bk-muted", text: copy.free }),
	);
}

function move(to) {
	const week = monday(selected);
	selected = to;
	if (monday(to) === week) render();
	else return refresh();
}

function render() {
	if (!state) return;
	const things = state.things;
	// With nothing to book, someone who manages starts on the form to add it.
	if (state.manager && !things.length && !managing) {
		managing = true;
		renderManage();
	}
	const thing = things.find(({ id }) => id === thingId) ?? things[0];
	const switched = thing?.id !== thingId;
	thingId = thing?.id;

	const toggle =
		state.manager && thing
			? button(managing ? copy.done : copy.manage, () => {
					managing = !managing;
					renderManage();
					render();
				})
			: null;
	let picker = null;
	if (thing) {
		const select = el(
			"select",
			{},
			...things.map((item) =>
				el("option", {
					text: item.name,
					attrs: { value: item.id, translate: "no" },
				}),
			),
		);
		select.value = thingId;
		select.addEventListener("change", () => {
			thingId = select.value;
			status.textContent = "";
			booking.replaceChildren();
			render();
		});
		picker = el(
			"label",
			{ class: "bk-field" },
			el("span", { text: copy.thing }),
			select,
		);
	}
	top.replaceChildren(
		el("div", { class: "bk-row" }, picker, toggle),
		...(thing
			? []
			: [
					el("p", {
						class: "bk-muted",
						text: state.manager ? copy.noThings : copy.noThingsMember,
					}),
				]),
	);
	if (!thing) {
		calendar.replaceChildren();
		booking.replaceChildren();
		return;
	}
	const step = narrow.matches ? 1 : 7;
	const week = monday(selected);
	calendar.replaceChildren(
		el(
			"div",
			{ class: "bk-actions" },
			button(copy.previous, () => move(addDays(selected, -step))),
			button(copy.today, () => move(today)),
			button(copy.next, () => move(addDays(selected, step))),
		),
		narrow.matches
			? dayList(selected)
			: el(
					"div",
					{ class: "bk-stack" },
					el("h2", { text: fill(copy.week, { date: shortDay(week) }) }),
					el(
						"div",
						{ class: "bk-week" },
						...Array.from({ length: 7 }, (_, n) => dayList(addDays(week, n))),
					),
				),
	);
	if (!thing.canBook)
		booking.replaceChildren(
			el("p", { class: "bk-muted", text: copy.notAllowed }),
		);
	// A refresh keeps what someone has typed into the form.
	else if (switched || !booking.querySelector("form")) showBooking();
}

async function refresh() {
	const load = ++loads;
	const result = await call("list", { from: monday(selected), days: 7 });
	if (load !== loads) return;
	if (result.error) {
		status.textContent = say(result.error);
		return;
	}
	const known = JSON.stringify(state?.things);
	state = result;
	// Rebuilding the setup forms on every booking would drop half-typed names.
	if (JSON.stringify(state.things) !== known) renderManage();
	render();
}

document.getElementById("app").append(
	el("style", {
		text: `
		.bookings { display: grid; gap: 1rem; margin: auto; padding: 1rem;
			max-width: 75rem; min-width: 0; overflow-wrap: anywhere; }
		.bookings :is(h1, h2, h3, p, ul) { margin: 0; }
		.bookings [hidden] { display: none !important; }
		.bookings h2 { font-size: 1.05rem; }
		.bookings h3 { font-size: .9rem; }
		.bookings :is(.bk-stack, fieldset, .bk-field) { display: grid; gap: .6rem; min-width: 0; align-content: start; }
		.bookings .bk-field { gap: .3rem; }
		.bookings fieldset { border: 0; margin: 0; padding: 0; }
		.bookings :is(input:not([type="checkbox"]), select) { box-sizing: border-box; width: 100%;
			min-width: 0; min-height: 44px; padding: .5rem; font: inherit; color: inherit;
			background: var(--tedix-surface, Canvas); border: 1px solid var(--tedix-border, ButtonBorder);
			border-radius: var(--tedix-radius, .4rem); }
		.bookings .bk-row { display: flex; flex-wrap: wrap; gap: .5rem; align-items: end; }
		.bookings .bk-row > label { flex: 1 1 8rem; max-width: 20rem; }
		.bookings .bk-check { display: flex; gap: .5rem; align-items: center; min-height: 44px; }
		.bookings button { min-height: 44px; min-width: 44px; max-width: 100%; white-space: normal; }
		.bookings .bk-actions { display: flex; flex-wrap: wrap; gap: .5rem; }
		.bookings .bk-week { display: grid; gap: .6rem; }
		.bookings .bk-day { display: grid; gap: .4rem; align-content: start; min-width: 0;
			border-top: 2px solid var(--tedix-border, ButtonBorder); padding-top: .4rem; }
		.bookings .bk-today { border-top-color: var(--tedix-primary, AccentColor); }
		.bookings ul { list-style: none; padding: 0; display: grid; gap: .4rem; }
		.bookings .bk-entry { display: grid; gap: .2rem; padding: .4rem; min-width: 0;
			border: 1px solid var(--tedix-border, ButtonBorder); border-radius: var(--tedix-radius, .4rem); }
		.bookings .bk-mine { border-color: var(--tedix-primary, AccentColor); }
		@media (min-width: 800px) {
			.bookings .bk-week { grid-template-columns: repeat(7, minmax(0, 1fr)); gap: .35rem; }
			.bookings .bk-week button { padding-inline: .3rem; font-size: .85rem; }
		}
		.bookings .bk-muted { color: var(--tedix-muted-fg, GrayText); }
		.bookings [role="status"]:empty { display: none; }
		.bookings :focus-visible { outline: 2px solid var(--tedix-primary, AccentColor); outline-offset: 2px; }
	`,
	}),
	el(
		"main",
		{ class: "bookings" },
		el("h1", { text: copy.title }),
		el("p", { text: copy.intro }),
		top,
		manage,
		calendar,
		status,
		booking,
	),
);

calendar.textContent = copy.loading;
narrow.addEventListener("change", () => render());
tedix.onStateChange(() => void refresh());
await refresh();
