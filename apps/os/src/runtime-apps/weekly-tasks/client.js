import { ui } from "tedix:ui";

const { el, button, input, tag } = ui;
const { settings } = await tedix.call("context");
const { copy, baseUrl } = settings;
const { date, number } = tedix.format;
const dateOptions = { month: "short", day: "numeric", timeZone: "UTC" };

document.head.append(
	el("style", {
		text: `
	main { max-width: 75rem; margin: auto; padding: clamp(.75rem, 3vw, 1.5rem); }
	h1 { margin: 0; }
	p { margin: .4rem 0; color: var(--tedix-muted-fg, GrayText); }
	.week-controls { display: flex; flex-wrap: wrap; align-items: end; gap: .5rem; margin-top: 1rem; }
	.week-controls button, .week-controls input { min-height: 44px; }
	.week-controls label { max-width: 100%; }
	.range { margin-top: .75rem; font-weight: 600; color: var(--tedix-fg, CanvasText); }
	.owners { display: grid; gap: .75rem; grid-template-columns: repeat(auto-fit, minmax(min(16rem, 100%), 1fr)); align-items: start; margin-top: .75rem; }
	.owner { min-width: 0; margin: 0; }
	.owner h2 { overflow-wrap: anywhere; margin: 0; }
	.owner header { display: flex; justify-content: space-between; align-items: start; flex-wrap: wrap; gap: .35rem .5rem; }
	.owner ul { list-style: none; margin: .6rem 0 0; padding: 0; }
	.owner li { border-top: 1px solid var(--tedix-border, GrayText); }
	.owner a { display: flex; flex-direction: column; justify-content: center; min-height: 44px; padding: .35rem 0; overflow-wrap: anywhere; }
	.owner time { color: var(--tedix-muted-fg, GrayText); font-size: .875rem; }
`,
	}),
);

function shiftDay(day, delta) {
	const value = new Date(`${day}T00:00:00Z`);
	value.setUTCDate(value.getUTCDate() + delta);
	return value.toISOString().slice(0, 10);
}

function weekStarting(day) {
	const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
	return shiftDay(day, -((weekday + 6) % 7));
}

function taskCount(count) {
	return (count === 1 ? copy.oneTask : copy.manyTasks).replace(
		"{count}",
		number(count),
	);
}

const now = new Date();
const today = new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
	.toISOString()
	.slice(0, 10);
let week = weekStarting(today);
let request = 0;
const project = el("p", { attrs: { translate: "no" } });
const range = el("p", { class: "range" });
const status = el("p", { attrs: { role: "status" } });
const error = el("p", { attrs: { role: "alert" } });
const results = el("div", { class: "owners" });
const dayControl = input({
	label: copy.week,
	type: "date",
	value: week,
	onChange: (day) => {
		if (day) selectWeek(weekStarting(day));
		else dateField.value = week;
	},
});
const dateField = dayControl.querySelector("input");
const controls = el(
	"div",
	{ class: "week-controls" },
	dayControl,
	button(copy.previous, () => selectWeek(shiftDay(week, -7))),
	button(copy.next, () => selectWeek(shiftDay(week, 7))),
	button(copy.reload, () => void load()),
);
document
	.getElementById("app")
	.append(
		el(
			"main",
			{},
			el("h1", { text: copy.title }),
			project,
			el("p", { text: copy.description }),
			el("p", { text: copy.ownerHelp }),
			controls,
			range,
			status,
			error,
			results,
		),
	);

function selectWeek(start) {
	week = start;
	dateField.value = start;
	void load();
}

function taskLink({ id, title, day }) {
	const url = new URL(`/work/items/${encodeURIComponent(id)}`, baseUrl).href;
	return el(
		"li",
		{},
		el(
			"a",
			{
				attrs: { href: url },
				on: {
					click: (event) => {
						event.preventDefault();
						void tedix.call("app.openLink", { url }).catch(() => {
							error.textContent = copy.linkFailed;
						});
					},
				},
			},
			el("span", { text: title, attrs: { translate: "no" } }),
			el("time", {
				text: date(day, { ...dateOptions, weekday: "short" }),
				attrs: { datetime: day },
			}),
		),
	);
}

function showTasks(rows) {
	const groups = new Map();
	for (const row of rows) {
		const key = row.ownerId ? `${row.ownerType}:${row.ownerId}` : null;
		const group = groups.get(key) ?? {
			name: row.ownerName ?? (key ? copy.unknownOwner : copy.unassigned),
			tasks: [],
		};
		group.tasks.push(row);
		groups.set(key, group);
	}
	const sorted = [...groups.values()].sort(
		(a, b) => b.tasks.length - a.tasks.length || a.name.localeCompare(b.name),
	);
	for (const { name, tasks } of sorted) {
		tasks.sort(
			(a, b) => a.day.localeCompare(b.day) || a.title.localeCompare(b.title),
		);
		results.append(
			el(
				"section",
				{ class: "tx-card owner" },
				el(
					"header",
					{},
					el("h2", { text: name, attrs: { translate: "no" } }),
					tag(taskCount(tasks.length)),
				),
				el("ul", {}, ...tasks.map(taskLink)),
			),
		);
	}
}

async function load() {
	const current = ++request;
	const from = week;
	const through = shiftDay(from, 6);
	range.textContent = `${date(from, dateOptions)} – ${date(through, { ...dateOptions, year: "numeric" })}`;
	status.textContent = copy.loading;
	error.textContent = "";
	results.replaceChildren();
	try {
		const rows = new Map();
		let offset = 0;
		let page;
		do {
			page = await tedix.call("app.call", {
				method: "dueTasks",
				args: [{ from, through, offset }],
			});
			if (current !== request) return;
			for (const row of page.rows) rows.set(row.id, row);
			offset += page.rows.length;
			if (page.pagination.hasMore && !page.rows.length)
				throw new Error("Page did not advance");
		} while (page.pagination.hasMore);
		if (rows.size !== page.pagination.total)
			throw new Error("Task list changed while reading");
		showTasks([...rows.values()]);
		project.textContent = page.project.name;
		status.textContent = rows.size ? taskCount(rows.size) : copy.empty;
	} catch {
		if (current !== request) return;
		results.replaceChildren();
		status.textContent = "";
		error.textContent = copy.unavailable;
	}
}

void load();
