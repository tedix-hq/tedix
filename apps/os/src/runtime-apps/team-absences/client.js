import { ui } from "tedix:ui";

const { el } = ui;
const { settings } = await tedix.call("context");
const { copy: c, roster } = settings;
const call = (method, input = {}) =>
	tedix.call("app.call", { method, args: [input] });
const names = new Map(roster.map(({ id, name }) => [id, name]));
const root = document.getElementById("app");
const text = (tag, value, className) =>
	el(tag, { text: String(value), class: className });
const section = (title, ...children) =>
	el(
		"section",
		{ class: "panel", attrs: { "aria-label": title } },
		text("h2", title),
		...children,
	);
const status = el("p", { attrs: { role: "status" } });
const views = el("div", { class: "stack" });
const requestArea = el("div");
const retry = ui.button(c.retry, () => void refresh(true), {
	variant: "quiet",
});
let editing;
let busy = false;
let refreshVersion = 0;

document.head.append(
	text(
		"style",
		`
	.absences { max-width: 66rem; margin: auto; padding: clamp(.75rem, 3vw, 1.5rem); overflow-wrap: anywhere; }
	.absences :is(h1,h2,h3,p,ul) { margin: 0; }
	.absences h1 { font-size: 1.65rem; }
	.absences h2 { font-size: 1.2rem; }
	.absences h3 { font-size: 1rem; }
	.absences .stack, .absences .panel { display: grid; gap: .75rem; min-width: 0; }
	.absences .panel { padding: 1rem; border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .65rem); background: var(--tedix-surface, Canvas); }
	.absences .bar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .5rem; }
	.absences .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: start; }
	.absences .fields, .absences .coverage { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: .75rem; }
	.absences .field { display: grid; gap: .3rem; min-width: 0; }
	.absences :is(input, select, textarea) { box-sizing: border-box; min-width: 0; width: 100%; min-height: 44px; padding: .5rem; border: 1px solid var(--tedix-border, GrayText); border-radius: .375rem; background: var(--tedix-bg, Canvas); color: var(--tedix-fg, CanvasText); font: inherit; }
	.absences textarea { resize: vertical; }
	.absences button, .absences summary { min-height: 44px; }
	.absences button { max-width: 100%; white-space: normal; }
	.absences .muted { color: var(--tedix-muted-fg, GrayText); }
	.absences .line { border-block-start: 1px solid var(--tedix-border, GrayText); padding-block: .75rem; }
	.absences .coverage > div { padding: .65rem; border-radius: var(--tedix-radius, .5rem); background: var(--tedix-muted, Canvas); }
	.absences .short { font-weight: 700; color: var(--tedix-danger, CanvasText); }
	.absences summary { align-content: center; cursor: pointer; }
`,
	),
);

const from = el("input", { attrs: { type: "date", required: "" } });
const through = el("input", { attrs: { type: "date", required: "" } });
const period = el(
	"select",
	{},
	...["full", "am", "pm"].map((value) =>
		el("option", { text: c.periods[value], attrs: { value } }),
	),
);
const reason = el("textarea", {
	attrs: { maxlength: "500", "aria-describedby": "reason-access", rows: "2" },
});
const field = (label, control) =>
	el("label", { class: "field" }, text("span", label), control);
const heading = text("h2", c.request);
const submit = ui.button(c.send, undefined, { variant: "primary" });
submit.type = "submit";
const cancel = ui.button(c.cancel, () => setEditing(), { variant: "quiet" });
cancel.hidden = true;
const form = el(
	"form",
	{ class: "panel" },
	heading,
	el(
		"div",
		{ class: "fields" },
		field(c.from, from),
		field(c.through, through),
		field(c.period, period),
	),
	field(c.reason, reason),
	el("p", { text: c.privacy, class: "muted", attrs: { id: "reason-access" } }),
	el("div", { class: "actions" }, submit, cancel),
);
from.addEventListener("change", () => {
	if (!through.value) through.value = from.value;
});
form.addEventListener("submit", (event) => {
	event.preventDefault();
	void save(
		"save",
		{
			...(editing && { id: editing.id, version: editing.version }),
			from: from.value,
			through: through.value,
			period: period.value,
			reason: reason.value,
		},
		() => setEditing(),
	);
});
root.replaceChildren(
	el(
		"main",
		{ class: "absences stack" },
		el("header", { class: "bar" }, text("h1", c.title), retry),
		status,
		requestArea,
		views,
	),
);
status.textContent = c.loading;

function setEditing(request) {
	editing = request;
	heading.textContent = request ? c.editing : c.request;
	submit.textContent = request ? c.save : c.send;
	cancel.hidden = !request;
	from.value = request?.from ?? "";
	through.value = request?.through ?? "";
	period.value = request?.period ?? "full";
	reason.value = request?.reason ?? "";
	if (request) from.focus();
}

function dates(request) {
	const range =
		request.from === request.through
			? request.from
			: `${request.from} – ${request.through}`;
	return `${range} · ${c.periods[request.period]}`;
}

function history(request) {
	return el(
		"details",
		{},
		text("summary", c.history),
		el(
			"ul",
			{},
			...request.history.map((event) =>
				el(
					"li",
					{},
					text(
						"span",
						`${c.statuses[event.action]} · ${event.by} · ${event.at.slice(0, 10)}`,
					),
					...(event.from
						? [
								text("p", dates(event)),
								...(event.reason ? [text("p", event.reason)] : []),
							]
						: []),
				),
			),
		),
	);
}

function requestCard(request, actions, extra = []) {
	return el(
		"article",
		{ class: "line stack" },
		el(
			"div",
			{ class: "bar" },
			text("h3", request.name),
			ui.tag(c.statuses[request.status]),
		),
		text("p", dates(request)),
		...(request.reason ? [text("p", request.reason)] : []),
		...extra,
		history(request),
		actions,
	);
}

function ownCard(request) {
	const actions = el("div", { class: "actions" });
	if (request.status === "pending") {
		const edit = ui.button(c.edit, () => setEditing(request), {
			variant: "quiet",
		});
		const withdraw = ui.button(
			c.withdraw,
			() => {
				actions.replaceChildren(
					ui.confirm({
						label: c.withdraw,
						question: c.withdrawQuestion,
						confirmLabel: c.withdraw,
						cancelLabel: c.cancel,
						onConfirm: () =>
							save(
								"withdraw",
								{ id: request.id, version: request.version },
								() => {
									if (editing?.id === request.id) setEditing();
								},
							),
						onCancel: () => {
							actions.replaceChildren(edit, withdraw);
							withdraw.focus();
						},
					}),
				);
			},
			{ variant: "quiet" },
		);
		actions.append(edit, withdraw);
	}
	return requestCard(request, actions);
}

function managerCard(request, floor, ownRequests) {
	const actions = el("div", { class: "actions" });
	const belowFloor = request.coverage.some((slot) => slot.ifApproved < floor);
	if (!ownRequests.has(request.id)) {
		for (const [decision, label] of [
			["approved", c.approve],
			["declined", c.decline],
		]) {
			actions.append(
				ui.button(
					label,
					() =>
						save("decide", {
							id: request.id,
							version: request.version,
							status: decision,
						}),
					{
						variant: decision === "approved" ? "primary" : "quiet",
						disabled: decision === "approved" && belowFloor,
					},
				),
			);
		}
	}
	return requestCard(request, actions, [
		...(belowFloor ? [text("p", c.errors.staffingFloor, "short")] : []),
		el(
			"div",
			{ class: "coverage" },
			...request.coverage.map((slot) =>
				el(
					"div",
					{ class: "stack" },
					text("strong", `${slot.day} · ${c.periods[slot.period]}`),
					text("p", `${c.present} · ${slot.present}`),
					text(
						"p",
						`${c.ifApproved} · ${slot.ifApproved}`,
						slot.ifApproved < floor ? "short" : "",
					),
					text(
						"p",
						`${c.ifAllApproved} · ${slot.ifAllApproved}`,
						slot.ifAllApproved < floor ? "short" : "",
					),
					text(
						"p",
						`${c.overlaps} · ${slot.overlaps.map(({ person, status }) => `${names.get(person)} (${c.statuses[status]})`).join(", ") || c.none}`,
					),
				),
			),
		),
	]);
}

function render(privateView, plan) {
	const panels = [];
	if (!privateView.error) {
		if (!requestArea.contains(form)) requestArea.replaceChildren(form);
		const ownRequests = new Set(privateView.mine.map(({ id }) => id));
		panels.push(
			section(
				c.mine,
				...(privateView.mine.length
					? privateView.mine.map(ownCard)
					: [text("p", c.noRequests)]),
			),
		);
		if (privateView.manager) {
			panels.push(
				section(
					c.review,
					text("p", `${c.floor} · ${privateView.minimumPresent}`),
					...(privateView.pending.length
						? privateView.pending.map((r) =>
								managerCard(r, privateView.minimumPresent, ownRequests),
							)
						: [text("p", c.noPending)]),
				),
			);
			if (privateView.answered.length)
				panels.push(
					section(
						c.answered,
						...privateView.answered.map((r) => requestCard(r, el("div"))),
					),
				);
		}
	} else {
		requestArea.replaceChildren();
	}
	panels.push(
		section(
			c.plan,
			...(plan.days.length
				? [
						el(
							"ul",
							{ class: "stack" },
							...plan.days.map(({ day, period, name }) =>
								el(
									"li",
									{},
									text("span", `${day} · `),
									text("strong", name),
									text("span", ` · ${c.periods[period]}`),
								),
							),
						),
					]
				: [text("p", c.noPlan)]),
		),
	);
	views.replaceChildren(...panels);
}

async function refresh(clearStatus = false) {
	if (!roster.length) {
		status.textContent = c.setup;
		return false;
	}
	const version = ++refreshVersion;
	if (clearStatus) status.textContent = c.loading;
	try {
		const [privateView, plan] = await Promise.all([
			call("read"),
			call("teamPlan"),
		]);
		if (version !== refreshVersion) return false;
		if (plan.error) {
			requestArea.replaceChildren();
			views.replaceChildren();
			status.textContent = c.errors[plan.error];
			return false;
		}
		render(privateView, plan);
		if (clearStatus) status.textContent = "";
		return true;
	} catch {
		if (version === refreshVersion) status.textContent = c.loadError;
		return false;
	}
}

async function save(method, input, onSaved) {
	if (busy) return;
	busy = true;
	submit.disabled = true;
	try {
		const result = await call(method, input);
		if (result.error) {
			status.textContent = c.errors[result.error] ?? c.writeError;
			if (result.error === "stale" || result.error === "staffingFloor")
				await refresh();
			return;
		}
		onSaved?.();
		status.textContent = c.saved;
		await refresh();
	} catch {
		status.textContent = c.writeError;
	} finally {
		busy = false;
		submit.disabled = false;
	}
}

function csvCell(value) {
	const text = String(value);
	const safe = /^[\s]*[=+@-]|^[\t\r\n]/.test(text) ? "'" + text : text;
	return '"' + safe.replaceAll('"', '""') + '"';
}

tedix.registerExport("teamPlanCsv", async () => {
	const plan = await call("teamPlan");
	if (plan.error) throw new Error(c.errors[plan.error]);
	return [
		[c.day, c.name, c.period],
		...plan.days.map(({ day, name, period }) => [day, name, c.periods[period]]),
	]
		.map((row) => row.map(csvCell).join(","))
		.join("\r\n");
});
tedix.onStateChange(() => refresh());
await refresh(true);
