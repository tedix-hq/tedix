import { ui } from "tedix:ui";

const { el } = ui;
const { settings } = await tedix.call("context");
const { copy: c, roster } = settings;
const root = document.getElementById("app");
const label = (tag, text, attrs) => el(tag, { text, attrs });
const person = (name) => label("span", name, { translate: "no" });
const status = el("p", { class: "quiet", attrs: { role: "status" } });
const error = el("p", { class: "error", attrs: { role: "alert", hidden: "" } });
let busy = false;
let selectedMonth;

async function call(method, input = {}) {
	const result = await tedix.call("app.call", { method, args: [input] });
	if (result.error) throw new Error(result.error);
	return result;
}

async function run(task, progress = c.loading) {
	if (busy) return;
	busy = true;
	error.hidden = true;
	status.textContent = progress;
	try {
		await task();
		if (status.textContent === progress) status.textContent = "";
	} catch (cause) {
		status.textContent = "";
		const key = cause?.code ?? cause?.message;
		error.textContent = Object.hasOwn(c.errors, key)
			? c.errors[key]
			: c.errors.failed;
		error.hidden = false;
		error.focus();
	} finally {
		busy = false;
	}
}
error.tabIndex = -1;

const field = (name, control) =>
	el("label", { class: "field" }, label("span", name), control);
const input = (type, attrs = {}) =>
	el("input", { attrs: { type, required: "", ...attrs } });
const quiet = (name, handler) => ui.button(name, handler, { variant: "quiet" });
const heading = (name) => label("h2", name, { tabindex: "-1" });
const panel = (id, title, ...children) =>
	el(
		"section",
		{ class: "panel", attrs: { "aria-labelledby": id } },
		Object.assign(heading(title), { id }),
		...children,
	);
const personPicker = (except) =>
	el(
		"select",
		{ attrs: { required: "" } },
		label("option", c.chooseOwner, { value: "" }),
		...roster
			.filter(({ id }) => id !== except)
			.map(({ id, name }) =>
				label("option", name, { value: id, translate: "no" }),
			),
	);

function form(buttonText, fields, submit) {
	const button = ui.button(buttonText, undefined, { variant: "primary" });
	button.type = "submit";
	const node = el("form", { class: "form" }, ...fields, el("div", {}, button));
	node.addEventListener("submit", (event) => {
		event.preventDefault();
		submit();
	});
	return node;
}

const name = input("text", { maxlength: "120" });
const location = input("text", { maxlength: "120" });
const owner = personPicker();
const lastCheck = input("date");
const interval = input("number", { min: "1", max: "3650", step: "1" });
let registrationId;
const registration = form(
	c.saveTool,
	[
		el(
			"div",
			{ class: "fields" },
			field(c.name, name),
			field(c.location, location),
			field(c.owner, owner),
			field(c.lastCheck, lastCheck),
			field(c.interval, interval),
		),
	],
	() =>
		void run(async () => {
			registrationId ??= crypto.randomUUID();
			toolId.value = registrationId;
			const { id } = await call("register", {
				id: registrationId,
				name: name.value,
				location: location.value,
				ownerId: owner.value,
				lastCheck: lastCheck.value,
				interval: Number(interval.value),
			});
			registration.reset();
			registrationId = undefined;
			await showTool(id);
			await refreshLists();
			status.textContent = c.saved;
		}, c.saving),
);

const toolId = input("text", { maxlength: "36", spellcheck: "false" });
const lookup = form(
	c.open,
	[field(c.toolId, toolId)],
	() => void run(() => showTool(toolId.value.trim())),
);
const month = input("month");
const today = new Date();
month.value = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;
const checkList = el("div");
const inventory = el("div");
const detail = el("div");
const checkForm = form(c.showChecks, [field(c.month, month)], () => {
	const chosen = month.value;
	void run(async () => {
		const { tools } = await call("list", { month: chosen });
		selectedMonth = chosen;
		showList(checkList, tools, true);
	});
});

function showList(container, tools, checks = false) {
	container.replaceChildren(
		tools.length
			? el(
					"ul",
					{ class: "rows" },
					...tools.map((tool) =>
						el(
							"li",
							{},
							quiet(tool.name, () => void run(() => showTool(tool.id))),
							label("span", checks ? tool.due : c.statuses[tool.status]),
							label("span", tool.location, { translate: "no" }),
						),
					),
				)
			: label("p", checks ? c.noChecks : c.noTools),
	);
	for (const button of container.querySelectorAll("button"))
		button.translate = false;
}

async function refreshLists() {
	const [all, checks] = await Promise.all([
		call("list"),
		selectedMonth && call("list", { month: selectedMonth }),
	]);
	showList(inventory, all.tools);
	if (checks) showList(checkList, checks.tools, true);
}

function pairs(entries) {
	return el(
		"dl",
		{ class: "facts" },
		...entries.flatMap(([key, value]) => [
			label("dt", key),
			el("dd", {}, value),
		]),
	);
}

function historyEntry(event) {
	const { action, actor, at, owner, borrower, photo, note } = event;
	const details = [];
	if (action === "registered") {
		details.push(
			pairs([
				[c.name, person(event.name)],
				[c.location, person(event.location)],
				[c.owner, person(owner.name)],
				[c.lastCheck, event.lastCheck],
				[c.interval, String(event.interval)],
			]),
		);
	}
	if (action === "handoff")
		details.push(
			el("p", {}, person(event.from.name), " → ", person(owner.name)),
		);
	if (borrower) details.push(pairs([[c.borrower, person(borrower)]]));
	if (note) details.push(pairs([[c.note, person(note)]]));
	if (photo)
		details.push(
			quiet(
				c.openPhoto,
				() =>
					void run(() =>
						tedix.call("sheet.openSource", {
							outputId: photo.outputId,
							revision: photo.revision,
						}),
					),
			),
		);
	const actorKind = actor.kind === "user" ? "" : ` · ${c.actors[actor.kind]}`;
	const [date, time] = at.split("T");
	return el(
		"li",
		{},
		label("strong", c.events[action]),
		el(
			"p",
			{ class: "quiet" },
			person(actor.name),
			actorKind,
			" · ",
			label("time", `${date} ${time.slice(0, 5)} UTC`, { datetime: at }),
		),
		...details,
	);
}

async function showTool(id) {
	const { tool, events } = await call("history", { id });
	const title = heading(tool.name);
	title.translate = false;
	const editor = el("div");
	const choices = el("div", { class: "actions" });

	function actionForm(action) {
		const borrower = input("text", { maxlength: "120" });
		const owner = personPicker(tool.owner.id);
		const note = el("textarea", {
			attrs: { maxlength: "500", rows: "3", required: "" },
		});
		const file = input("file", {
			accept: "image/jpeg,image/png,image/webp,image/gif,image/avif",
		});
		const fields = {
			lend: [field(c.borrower, borrower)],
			return: [],
			damaged: [field(c.note, note), field(c.photo, file)],
			handoff: [field(c.owner, owner)],
		};
		let upload;
		const actionHeading = heading(c.actions[action]);
		editor.replaceChildren(
			actionHeading,
			form(
				c.saveAction,
				fields[action],
				() =>
					void run(async () => {
						const args = { id, version: tool.version, action };
						if (action === "lend") args.borrower = borrower.value;
						if (action === "handoff") args.ownerId = owner.value;
						if (action === "damaged") {
							const chosen = file.files[0];
							if (upload?.file !== chosen) {
								const { outputId, revisionId } = await tedix.call(
									"workspaceFiles.uploadPhoto",
									chosen,
								);
								upload = { file: chosen, photo: { outputId, revisionId } };
							}
							args.photo = upload.photo;
							args.note = note.value;
						}
						await call("update", args);
						await showTool(id);
						await refreshLists();
						status.textContent = c.saved;
					}, c.saving),
			),
			quiet(c.cancel, () => {
				editor.replaceChildren();
				choices.querySelector("button")?.focus();
			}),
		);
		actionHeading.focus();
	}

	const actions =
		tool.status === "available"
			? ["lend"]
			: tool.status === "lent"
				? ["return", "damaged"]
				: [];
	if (roster.some(({ id }) => id !== tool.owner.id)) actions.push("handoff");
	choices.replaceChildren(
		...actions.map((action) =>
			quiet(c.actions[action], () => actionForm(action)),
		),
	);
	detail.replaceChildren(
		el(
			"article",
			{ class: "panel" },
			title,
			label("p", c.statuses[tool.status], { class: `badge ${tool.status}` }),
			pairs([
				[c.toolId, label("code", tool.id)],
				[c.location, person(tool.location)],
				[c.owner, person(tool.owner.name)],
				[c.lastCheck, tool.lastCheck],
				[c.interval, String(tool.interval)],
				[c.nextCheck, tool.due],
				...(tool.borrower ? [[c.borrower, person(tool.borrower)]] : []),
			]),
			...(tool.status === "damaged" ? [label("p", c.damageNotice)] : []),
			choices,
			editor,
			el(
				"section",
				{ class: "history", attrs: { "aria-label": c.history } },
				label("h3", c.history),
				el("ol", {}, ...events.map(historyEntry)),
			),
		),
	);
	title.focus();
}

document.head.append(
	label(
		"style",
		`
	.workshop { max-width: 72rem; padding: clamp(.8rem, 3vw, 1.5rem); margin: auto; display: grid; gap: .8rem; overflow-wrap: anywhere; }
	.workshop :is(h1,h2,h3,p,dl,ol,ul) { margin: 0; }
	.workshop h1 { font-size: 1.7rem; }
	.workshop h2 { font-size: 1.22rem; }
	.workshop h3 { font-size: 1rem; }
	.workshop .grid, .workshop .fields { display: grid; gap: .75rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr)); align-items: start; }
	.workshop .fields { grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr)); }
	.workshop :is(.panel,.form,.history,.field) { display: grid; min-width: 0; gap: .65rem; }
	.workshop .panel { padding: .9rem; background: var(--tedix-surface, Canvas); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .65rem); }
	.workshop .field { gap: .25rem; }
	.workshop .actions, .workshop header { display: flex; gap: .55rem; flex-wrap: wrap; align-items: center; }
	.workshop header { justify-content: space-between; }
	.workshop :is(input,select,textarea) { box-sizing: border-box; min-width: 0; width: 100%; padding: .5rem; border: 1px solid var(--tedix-border, GrayText); border-radius: .35rem; background: var(--tedix-bg, Canvas); color: var(--tedix-fg, CanvasText); font: inherit; }
	.workshop :is(button,input,select,textarea) { min-height: 44px; max-width: 100%; }
	.workshop button { white-space: normal; }
	.workshop .facts { display: grid; grid-template-columns: minmax(6rem, max-content) minmax(0, 1fr); gap: .25rem .6rem; }
	.workshop .facts dd { margin: 0; }
	.workshop :is(.quiet,dt) { color: var(--tedix-muted-fg, GrayText); }
	.workshop .error { color: var(--tedix-danger, CanvasText); }
	.workshop .badge { justify-self: start; font-weight: 650; padding: .25rem .55rem; border-radius: var(--tedix-radius, .5rem); background: var(--tedix-muted, Canvas); }
	.workshop .badge.damaged { color: var(--tedix-danger, CanvasText); }
	.workshop .rows { list-style: none; padding: 0; }
	.workshop .rows li { display: flex; gap: .35rem .55rem; flex-wrap: wrap; align-items: center; }
	.workshop .history ol { padding-inline-start: 1.5rem; }
	.workshop .history li { padding: .45rem 0; border-block-start: 1px solid var(--tedix-border, GrayText); }
	.workshop :is(#detail:empty, [hidden], [role="status"]:empty) { display: none; }
`,
	),
);
detail.id = "detail";
root.replaceChildren(
	el(
		"main",
		{ class: "workshop" },
		el(
			"header",
			{},
			el("div", {}, label("h1", c.title), label("p", c.intro)),
			roster.length ? quiet(c.reload, () => void run(refreshLists)) : null,
		),
		...(roster.length
			? [
					status,
					error,
					el(
						"div",
						{ class: "grid" },
						panel("inventory-title", c.tools, inventory),
						panel("checks-title", c.checks, checkForm, checkList),
						panel("lookup-title", c.lookup, lookup),
					),
					detail,
					panel("register-title", c.register, registration),
				]
			: [label("p", c.setup)]),
	),
);
if (roster.length) void run(refreshLists);
