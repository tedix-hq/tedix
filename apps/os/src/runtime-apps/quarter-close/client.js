import { ui } from "tedix:ui";

const { settings, role } = await tedix.call("context");
// The viewer's own language where the settings carry it, else `copy`.
const language = tedix.format.locale?.()?.split("-")[0];
const copy = settings.translations?.[language] ?? settings.copy;
const canClose = role === "owner" || role === "build";
const el = ui.el;
const call = (method, input = {}) =>
	tedix.call("app.call", { method, args: [input] });
const date = (value) =>
	tedix.format.date(value, { dateStyle: "medium", timeZone: "UTC" });
const now = new Date();
const quarterIndex = Math.floor(now.getUTCMonth() / 3);
const currentQuarter = `${now.getUTCFullYear()}-Q${quarterIndex + 1}`;
const previousQuarter = quarterIndex
	? `${now.getUTCFullYear()}-Q${quarterIndex}`
	: `${now.getUTCFullYear() - 1}-Q4`;
const status = ui.status("");
const recent = el("nav", { attrs: { "aria-label": copy.recent } });
const content = el("section", {});

function input(label, attrs) {
	const control = el("input", { attrs: { required: true, ...attrs } });
	return {
		control,
		field: el(
			"label",
			{ class: "tx-input" },
			el("span", { text: label }),
			control,
		),
	};
}

const quarter = input(copy.quarter, {
	type: "text",
	pattern: "[1-9][0-9]{3}-Q[1-4]",
	maxlength: 7,
	value: previousQuarter,
});
const open = el("button", {
	class: "tx-button",
	text: copy.open,
	attrs: { type: "submit" },
});
const picker = el("form", { class: "qc-actions" }, quarter.field, open);
picker.addEventListener("submit", (event) => {
	event.preventDefault();
	void show(quarter.control.value);
});

document.getElementById("app").append(
	el("style", {
		text: `
		.quarter-close { display: grid; gap: 1rem; max-width: 68rem; margin: auto;
			padding: 1rem; min-width: 0; overflow-wrap: anywhere; }
		.quarter-close :is(h1, h2, h3, p, dl, dd) { margin: 0; }
		.quarter-close [hidden] { display: none !important; }
		.quarter-close :is(nav, section, article, .qc-draft, .qc-goals) {
			display: grid; gap: .75rem; min-width: 0; }
		.quarter-close nav:empty, .quarter-close > [role="status"]:empty { display: none; }
		.quarter-close .qc-actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: end; }
		.quarter-close fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
		.quarter-close .qc-facts { display: grid; gap: .75rem;
			grid-template-columns: repeat(2, minmax(0, 1fr)); }
		@media (min-width: 52rem) {
			.quarter-close .qc-facts { grid-template-columns: repeat(4, minmax(0, 1fr)); }
		}
		.quarter-close dt { color: var(--tedix-muted-fg, GrayText); margin-bottom: .25rem; }
		.quarter-close :is(button, input, select) { min-height: 44px; max-width: 100%; min-width: 0; }
		.quarter-close :is(input, select) { width: 100%; box-sizing: border-box; }
		.quarter-close button { white-space: normal; }
		.quarter-close .qc-source { display: flex; align-items: center; min-height: 44px;
			color: var(--tedix-primary, LinkText); text-decoration: underline; }
	`,
	}),
	el(
		"main",
		{ class: "quarter-close" },
		el("h1", { text: copy.title }),
		el("p", { text: copy.intro }),
		picker,
		recent,
		status,
		content,
	),
);

function fact(label, ...values) {
	return el("div", {}, el("dt", { text: label }), el("dd", {}, ...values));
}

function goalCard(goal, decision) {
	const { target, actual, result } = goal;
	const measurement = (value, day) =>
		el("span", {
			text: `${tedix.format.number(value, { maximumSignificantDigits: 17 })} ${target.unit} · ${date(day)}`,
			attrs: { translate: "no" },
		});
	const sourceHost = actual ? new URL(actual.source).hostname : null;
	return el(
		"article",
		{ class: "tx-card" },
		el("h3", { text: goal.title, attrs: { translate: "no" } }),
		el(
			"dl",
			{ class: "qc-facts" },
			fact(
				copy.target,
				target ? measurement(target.value, target.date) : copy.noTarget,
			),
			fact(
				copy.actual,
				actual && target
					? measurement(actual.value, actual.date)
					: copy.noReading,
				actual
					? el("a", {
							class: "qc-source",
							text: sourceHost,
							attrs: {
								href: actual.source,
								"aria-label": `${copy.source} · ${sourceHost}`,
								title: actual.source,
							},
							on: {
								click: async (event) => {
									event.preventDefault();
									try {
										await tedix.call("app.openLink", { url: actual.source });
									} catch {
										status.textContent = copy.sourceError;
									}
								},
							},
						})
					: null,
			),
			fact(
				copy.result,
				result
					? ui.tag(copy[result], result === "met" ? "success" : "warning")
					: copy.none,
			),
			fact(copy.decision, decision),
		),
	);
}

function showRecord(record) {
	content.replaceChildren(
		el("h2", { text: record.name, attrs: { translate: "no" } }),
		el("p", { text: `${record.quarter} · ${copy.closed}` }),
		...record.rows.map((goal) => goalCard(goal, copy[goal.decision])),
	);
}

async function loadRecent() {
	try {
		const records = await call("recent");
		recent.replaceChildren();
		if (!records.length) return;
		recent.append(
			el("h2", { text: copy.recent }),
			el(
				"div",
				{ class: "qc-actions" },
				...records.map((record) =>
					ui.button(
						`${record.quarter} · ${record.name}`,
						() => {
							quarter.control.value = record.quarter;
							void show(record.quarter);
						},
						{ variant: "quiet" },
					),
				),
			),
		);
	} catch {
		recent.replaceChildren(ui.alert(copy.listError));
	}
}

let opening = 0;
let saving = false;
async function show(period) {
	if (saving) return;
	const request = ++opening;
	status.textContent = "";
	content.replaceChildren(ui.status(copy.pending));
	try {
		const record = await call("read", { quarter: period });
		if (request !== opening) return;
		if (record) {
			showRecord(record);
		} else if (!canClose || period >= currentQuarter) {
			content.replaceChildren(
				el("p", {
					text: period >= currentQuarter ? copy.stillOpen : copy.missingRecord,
				}),
			);
		} else {
			prepare(period);
		}
	} catch {
		if (request === opening) content.replaceChildren(ui.alert(copy.readError));
	}
}

function prepare(period) {
	const goals = el("div", { class: "qc-goals" });
	const paging = ui.status("");
	const error = ui.alert("");
	error.hidden = true;
	const name = input(copy.name, { value: period, maxlength: 80 });
	const decisions = new Map();
	const seen = new Set();
	let offset = 0;
	const more = ui.button(copy.moreGoals, () => void loadGoals(), {
		variant: "quiet",
	});
	const submit = el("button", {
		class: "tx-button tx-primary",
		text: copy.close,
		attrs: { type: "submit" },
	});
	const fields = el(
		"fieldset",
		{ class: "qc-draft" },
		el("p", { text: copy.help }),
		name.field,
		goals,
		paging,
		el("div", {}, more),
		el("p", { text: copy.saveHelp }),
		error,
		el("div", {}, submit),
	);
	const form = el("form", {}, fields);
	content.replaceChildren(
		el("h2", { text: `${period} · ${copy.draft}` }),
		form,
	);

	async function loadGoals() {
		more.disabled = true;
		submit.disabled = true;
		paging.textContent = copy.pending;
		try {
			const page = await call("goals", { quarter: period, offset });
			for (const goal of page.goals) {
				if (seen.has(goal.id)) continue;
				seen.add(goal.id);
				const select = el(
					"select",
					{
						class: "tx-select",
						attrs: { "aria-label": `${goal.title}: ${copy.decision}` },
						on: {
							change: (event) => {
								const decision = event.target.value;
								const { id, title, revision } = goal;
								if (decision)
									decisions.set(id, { id, title, revision, decision });
								else decisions.delete(goal.id);
							},
						},
					},
					...["", "carryForward", "leaveBehind"].map((value) =>
						el("option", { text: copy[value || "exclude"], attrs: { value } }),
					),
				);
				select.disabled = !goal.result;
				goals.append(goalCard(goal, select));
			}
			offset = page.nextOffset;
			// With no goals there is nothing to name or close; say what to do next.
			if (!seen.size && offset === null) {
				form.replaceChildren(el("p", { text: copy.noGoals }));
				return;
			}
			more.hidden = offset === null;
			paging.textContent = seen.size ? "" : copy.noGoals;
		} catch {
			paging.textContent = copy.goalsError;
		} finally {
			more.disabled = false;
			submit.disabled = false;
		}
	}

	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		if (submit.disabled || saving) return;
		const selected = [...decisions.values()];
		error.hidden = true;
		saving = true;
		fields.disabled = true;
		picker.inert = true;
		recent.inert = true;
		submit.textContent = copy.saving;
		try {
			const result = await call("close", {
				quarter: period,
				name: name.control.value,
				decisions: selected,
			});
			if (result.error) {
				error.textContent = copy[result.error] ?? copy.saveError;
				error.hidden = false;
			} else {
				showRecord(result.record);
				status.textContent = copy.closed;
				void loadRecent();
			}
		} catch {
			error.textContent = copy.saveError;
			error.hidden = false;
		} finally {
			saving = false;
			fields.disabled = false;
			picker.inert = false;
			recent.inert = false;
			submit.textContent = copy.close;
		}
	});
	void loadGoals();
}

void loadRecent();
void show(previousQuarter);
