import { ui } from "tedix:ui";
import { goalPace } from "./pace.js";

const root = document.getElementById("app");
const { settings, role } = await tedix.call("context");
const copy = settings.copy;
const canEdit = role === "owner" || role === "build";
const utcToday = () => new Date().toISOString().slice(0, 10);
const formatDate = (value) =>
	value
		? tedix.format.date(value, { dateStyle: "medium", timeZone: "UTC" })
		: copy.none;
const el = ui.el;

const status = ui.status("");
const results = el("div", { class: "check-in-goals" });
const navigation = el("nav", {
	class: "check-in-actions",
	attrs: { "aria-label": copy.title },
});
const reload = ui.button(copy.reload, () => void load(offset), {
	variant: "quiet",
});
let offset = 0;
let pendingWrites = 0;

root.append(
	el("style", {
		text: `
		.check-in { display: grid; gap: 0.75rem; min-width: 0; overflow-wrap: anywhere; }
		.check-in h1, .check-in p, .check-in dl { margin: 0; }
		.check-in-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
		.check-in-goals { display: grid; gap: 0.75rem; }
		.check-in-fields, .check-in-numbers { display: grid; gap: 0.5rem;
			grid-template-columns: repeat(auto-fit, minmax(min(100%, 8rem), 1fr)); }
		.check-in-numbers dd { margin: 0; font-weight: 600; }
		.check-in-numbers dt, .check-in-note { color: var(--tedix-muted-fg, GrayText); }
		.check-in > [role="status"]:empty { display: none; }
		.check-in input { width: 100%; min-width: 0; box-sizing: border-box; }
		.check-in button, .check-in input, .check-in summary { min-height: 44px; }
		.check-in summary { cursor: pointer; align-content: center; font-weight: 600; }
		.check-in form { display: grid; justify-items: start; gap: 0.5rem; }
		.check-in form > div { width: 100%; }
		.check-in li { padding-block: 0.25rem; }
		.check-in [tabindex="-1"]:focus { outline-offset: 4px; }
	`,
	}),
	el(
		"main",
		{ class: "check-in" },
		el("h1", { text: copy.title }),
		el("p", { text: copy.intro }),
		el("div", { class: "check-in-actions" }, reload),
		status,
		results,
		navigation,
	),
);

function sourceButton(url, label) {
	return ui.button(
		label,
		async () => {
			try {
				await tedix.call("app.openLink", { url });
			} catch {
				status.textContent = copy.sourceError;
			}
		},
		{ variant: "quiet" },
	);
}

function fact(label, value) {
	return el("div", {}, el("dt", { text: label }), el("dd", { text: value }));
}

function field(key, label, type, value, attrs = {}) {
	return el(
		"label",
		{ class: "tx-input" },
		el("span", { text: label }),
		el("input", {
			attrs: { name: key, type, value: value ?? "", required: true, ...attrs },
		}),
	);
}

function editForm(
	goal,
	title,
	buttonLabel,
	action,
	fields,
	readData,
	refreshCard,
	note,
) {
	const error = ui.alert("");
	error.hidden = true;
	const fieldsGroup = el("div", { class: "check-in-fields" }, ...fields);
	const submit = el("button", {
		class: "tx-button tx-primary",
		text: buttonLabel,
		attrs: { type: "submit" },
	});
	const form = el("form", {}, fieldsGroup, note, error, submit);
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		if (submit.disabled) return;
		const change = {
			action,
			expectedRevision: goal.metric?.revision ?? null,
			...readData(new FormData(form)),
		};
		error.hidden = true;
		status.textContent = "";
		submit.disabled = true;
		submit.textContent = copy.loadingAction;
		pendingWrites++;
		reload.disabled = true;
		navigation.inert = true;
		try {
			const updated = await tedix.call("work.goalCheckIn.save", {
				id: goal.id,
				change,
			});
			refreshCard(updated, action);
			status.textContent = copy.saved;
		} catch (failure) {
			error.textContent =
				failure.code === "revision_conflict"
					? copy.conflict
					: failure.code === "not_permitted"
						? copy.denied
						: failure.code === "bad_arguments"
							? failure.detail || copy.invalid
							: copy.saveError;
			error.hidden = false;
		} finally {
			submit.disabled = false;
			submit.textContent = buttonLabel;
			pendingWrites--;
			reload.disabled = pendingWrites > 0;
			navigation.inert = pendingWrites > 0;
		}
	});
	return el(
		"details",
		{ attrs: { "data-action": action } },
		el("summary", { text: title }),
		form,
	);
}

function goalCard(goal) {
	const { metric } = goal;
	const plan = metric?.plan;
	const latest = metric?.readings[0];
	const updatedAt = metric?.readings.reduce(
		(latest, entry) => (entry.recordedAt > latest ? entry.recordedAt : latest),
		"",
	);
	const today = utcToday();
	const pace = goalPace(metric, today);
	const measurement = (value, maximumSignificantDigits = 16) =>
		value === undefined
			? copy.none
			: `${tedix.format.number(value, { maximumSignificantDigits })} ${plan.unit}`;
	const dated = (value, day) => `${measurement(value)} · ${formatDate(day)}`;
	const tone =
		pace.status === "risk" || pace.status === "missing"
			? "warning"
			: pace.status === "notStarted"
				? "strong"
				: "success";

	const heading = el("h2", {
		text: goal.title,
		attrs: { translate: "no", tabindex: "-1" },
	});
	const refreshCard = (updated, action) => {
		const replacement = goalCard(updated);
		card.replaceWith(replacement);
		replacement.querySelector(`[data-action="${action}"] summary`)?.focus();
	};
	const card = el(
		"article",
		{ class: "tx-card check-in" },
		heading,
		el("div", {}, ui.tag(copy[pace.status], tone)),
		pace.reason ? el("p", { text: copy[pace.reason] }) : null,
		el(
			"dl",
			{ class: "check-in-numbers" },
			fact(
				copy.current,
				latest
					? `${dated(latest.value, latest.date)} · ${copy.manual}`
					: copy.none,
			),
			fact(copy.planned, measurement(pace.planned, 6)),
			fact(
				copy.baseline,
				plan ? dated(plan.baseline, plan.baselineDate) : copy.none,
			),
			fact(copy.target, plan ? dated(plan.target, plan.targetDate) : copy.none),
			fact(
				copy.lastSaved,
				updatedAt
					? tedix.format.date(updatedAt, {
							dateStyle: "medium",
							timeStyle: "short",
							timeZone: "UTC",
						})
					: copy.none,
			),
		),
		plan
			? el(
					"div",
					{ class: "check-in-actions" },
					latest ? sourceButton(latest.source, copy.readingSource) : null,
					sourceButton(plan.source, copy.planSource),
				)
			: null,
	);
	if (canEdit) {
		card.append(
			editForm(
				goal,
				plan ? copy.editPlan : copy.setPlan,
				copy.savePlan,
				"setPlan",
				[
					field("baseline", copy.baseline, "number", plan?.baseline, {
						step: "any",
					}),
					field(
						"baselineDate",
						copy.baselineDate,
						"date",
						plan?.baselineDate ?? today,
					),
					field("target", copy.target, "number", plan?.target, { step: "any" }),
					field("targetDate", copy.targetDate, "date", plan?.targetDate),
					field("unit", copy.unit, "text", plan?.unit, {
						maxlength: 40,
						readonly: !!latest,
					}),
					field("source", copy.source, "url", plan?.source, {
						maxlength: 2000,
					}),
				],
				(data) => ({
					plan: {
						baseline: Number(data.get("baseline")),
						baselineDate: data.get("baselineDate"),
						target: Number(data.get("target")),
						targetDate: data.get("targetDate"),
						unit: data.get("unit"),
						source: data.get("source"),
					},
				}),
				refreshCard,
			),
		);
		if (plan)
			card.append(
				editForm(
					goal,
					copy.reading,
					copy.saveReading,
					"recordManualReading",
					[
						field("date", copy.readingDate, "date", today, {
							min: plan.baselineDate,
							max: today,
						}),
						field("value", copy.readingValue, "number", "", { step: "any" }),
					],
					(data) => ({
						reading: {
							date: data.get("date"),
							value: Number(data.get("value")),
						},
					}),
					refreshCard,
					el("p", { class: "check-in-note", text: copy.replaceReading }),
				),
			);
	}
	if (latest) {
		const history = el("details", {}, el("summary", { text: copy.history }));
		history.addEventListener(
			"toggle",
			() =>
				history.append(
					el(
						"ul",
						{},
						...metric.readings.map((entry) =>
							el(
								"li",
								{},
								el("span", {
									text: `${dated(entry.value, entry.date)} · ${copy.manual}`,
								}),
								sourceButton(entry.source, copy.readingSource),
							),
						),
					),
				),
			{ once: true },
		);
		card.append(history);
	}
	return card;
}

async function load(pageOffset) {
	reload.disabled = true;
	navigation.inert = true;
	results.inert = true;
	status.textContent = copy.loading;
	try {
		const { goals, previousOffset, nextOffset } = await tedix.call(
			"work.goalCheckIn.list",
			{ offset: pageOffset },
		);
		offset = pageOffset;
		results.replaceChildren(...goals.map(goalCard));
		status.textContent = goals.length ? "" : copy.empty;
		navigation.replaceChildren();
		if (previousOffset !== null)
			navigation.append(
				ui.button(copy.previous, () => void load(previousOffset)),
			);
		if (nextOffset !== null)
			navigation.append(ui.button(copy.next, () => void load(nextOffset)));
	} catch {
		status.textContent = copy.readError;
	} finally {
		reload.disabled = false;
		navigation.inert = false;
		results.inert = false;
	}
	if (pageOffset) results.querySelector("h2")?.focus();
}

await load(0);
