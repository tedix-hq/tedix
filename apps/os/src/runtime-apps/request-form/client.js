import { ui } from "tedix:ui";

const { settings, role } = await tedix.call("context");
const { copy } = settings;
const builder = role === "owner" || role === "build";
const el = ui.el;
const call = (method, input) =>
	tedix.call("app.call", { method, args: input ? [input] : [] });
const say = (key) => copy.errors[key] ?? copy.errors.failed;

const status = ui.status("");
const content = el("div", { class: "rf-body" });
const heading = el("h1", {});

document.getElementById("app").append(
	el("style", {
		text: `
		.request-form { display: grid; gap: 1rem; max-width: 40rem; margin: auto;
			padding: 1rem; min-width: 0; overflow-wrap: anywhere; }
		.request-form :is(h1, h2, p) { margin: 0; }
		.request-form :is(.rf-body, form, fieldset, label.rf-field) { display: grid; gap: .75rem; min-width: 0; }
		.request-form label.rf-field { gap: .35rem; }
		.request-form fieldset { border: 1px solid var(--tedix-border, ButtonBorder);
			border-radius: var(--tedix-radius, .4rem); margin: 0; padding: .75rem; }
		.request-form :is(input[type="text"], textarea) { box-sizing: border-box; width: 100%;
			min-height: 44px; padding: .6rem; font: inherit; color: inherit;
			background: var(--tedix-surface, Canvas); border: 1px solid var(--tedix-border, ButtonBorder);
			border-radius: var(--tedix-radius, .4rem); }
		.request-form button { min-height: 44px; white-space: normal; }
		.request-form .rf-actions { display: flex; flex-wrap: wrap; gap: .5rem 1rem; align-items: center; }
		.request-form .rf-check { display: flex; align-items: center; gap: .4rem; min-height: 44px; }
		.request-form .rf-muted { color: var(--tedix-muted-fg, GrayText); }
		.request-form [role="status"]:empty { display: none; }
		.request-form :focus-visible { outline: 2px solid var(--tedix-primary, AccentColor); outline-offset: 2px; }
	`,
	}),
	// Below the content, so a refusal shows next to the button that was pressed.
	el("main", { class: "request-form" }, heading, content, status),
);

function button(label, onClick, variant = "quiet") {
	const action = ui.button(
		label,
		async () => {
			action.disabled = true;
			status.textContent = "";
			try {
				await onClick();
			} catch {
				status.textContent = say("failed");
			} finally {
				action.disabled = false;
			}
		},
		{ variant },
	);
	action.type = "button";
	return action;
}

function field(label, value, attrs, multiline = false) {
	const input = el(multiline ? "textarea" : "input", {
		attrs: { ...(multiline ? { rows: 4 } : { type: "text" }), ...attrs },
	});
	input.value = value;
	return {
		input,
		element: el(
			"label",
			{ class: "rf-field" },
			el("span", { text: label }),
			input,
		),
	};
}

function check(label, checked) {
	const input = el("input", { attrs: { type: "checkbox" } });
	input.checked = Boolean(checked);
	return {
		input,
		element: el(
			"label",
			{ class: "rf-check" },
			input,
			el("span", { text: label }),
		),
	};
}

async function showForm() {
	const form = await call("form");
	heading.textContent = form.title;
	if (!form.open) {
		content.replaceChildren(el("p", { text: copy.closed }));
		return;
	}
	// One ID per filled form, so pressing Send again cannot add a second row.
	const id = crypto.randomUUID();
	const fields = form.questions.map((question) => [
		question.id,
		field(
			question.required ? question.label : `${question.label} ${copy.optional}`,
			"",
			{ maxlength: 2000, ...(question.required ? { required: true } : {}) },
			question.long,
		),
	]);
	const send = ui.button(copy.send, () => {}, { variant: "primary" });
	send.type = "submit";
	const element = el(
		"form",
		{},
		...fields.map(([, { element }]) => element),
		el("div", { class: "rf-actions" }, send),
	);
	element.addEventListener("submit", async (event) => {
		event.preventDefault();
		send.disabled = true;
		status.textContent = "";
		try {
			const result = await call("submit", {
				id,
				answers: Object.fromEntries(
					fields.map(([key, { input }]) => [key, input.value]),
				),
			});
			if (result.error === "closed") return void (await showForm());
			if (result.error) {
				status.textContent = say(result.error);
				return;
			}
			content.replaceChildren(
				el("p", { text: copy.sent, attrs: { role: "status" } }),
				el("div", { class: "rf-actions" }, button(copy.another, showForm)),
			);
		} catch {
			status.textContent = say("failed");
		} finally {
			send.disabled = false;
		}
	});
	content.replaceChildren(
		...(form.intro ? [el("p", { text: form.intro })] : []),
		element,
	);
}

async function showSetup() {
	let setup = await call("setup");
	if (setup.waiting && setup.columns) {
		await call("deliver").catch(() => {});
		setup = await call("setup");
	}
	heading.textContent = copy.setupTitle;
	const title = field(copy.formTitle, setup.title, { maxlength: 100 });
	const intro = field(copy.intro, setup.intro, { maxlength: 500 }, true);
	const list = el("div", { class: "rf-body" });
	let rows = [];
	const number = (text, index) => text.replace("{n}", String(index + 1));
	const draw = () => {
		list.replaceChildren(
			...rows.map((row, index) =>
				el(
					"fieldset",
					{},
					el("legend", { text: number(copy.question, index) }),
					row.label.element,
					el(
						"div",
						{ class: "rf-actions" },
						row.long.element,
						row.required.element,
						button(number(copy.remove, index), () => {
							rows.splice(index, 1);
							draw();
						}),
					),
				),
			),
		);
	};
	const add = (question) => {
		rows.push({
			id: question.id ?? `q-${crypto.randomUUID()}`,
			label: field(copy.question.replace("{n}", "").trim(), question.label, {
				maxlength: 120,
			}),
			long: check(copy.long, question.long),
			required: check(copy.required, question.required),
		});
		draw();
	};
	for (const question of setup.questions) add(question);

	const save = async () => {
		const result = await call("save", {
			title: title.input.value,
			intro: intro.input.value,
			questions: rows.map((row) => ({
				id: row.id,
				label: row.label.input.value,
				long: row.long.input.checked,
				required: row.required.input.checked,
			})),
		});
		status.textContent = result.error ? say(result.error) : copy.saved;
		return !result.error;
	};
	const toggle = button(
		setup.open ? copy.closeForm : copy.openForm,
		async () => {
			// Opening publishes what is on screen, not an older saved version.
			if (!setup.open && !(await save())) return;
			const result = await call("setOpen", { open: !setup.open });
			if (result.error) status.textContent = say(result.error);
			else await showSetup();
		},
		setup.open ? "quiet" : "primary",
	);
	const unused = (setup.columns ?? []).filter(
		(name) => !setup.questions.some((question) => question.label === name),
	);
	content.replaceChildren(
		el("p", { text: setup.open ? copy.open : copy.closed }),
		el("p", { class: "rf-muted", text: copy.shareHelp }),
		el("div", { class: "rf-actions" }, toggle),
		...(setup.columns ? [] : [ui.alert(say("sheet"))]),
		...(setup.waiting
			? [
					el("p", {
						text: copy.pending.replace("{n}", String(setup.waiting)),
					}),
					button(copy.retry, async () => {
						await call("deliver");
						await showSetup();
					}),
				]
			: []),
		title.element,
		intro.element,
		el("h2", { text: copy.questions }),
		list,
		el(
			"div",
			{ class: "rf-actions" },
			button(copy.add, () => add({ label: "" })),
			...unused.slice(0, 10).map((name) =>
				button(`${copy.fromSheet}: ${name}`, () => {
					if (!rows.some((row) => row.label.input.value === name))
						add({ label: name });
				}),
			),
		),
		el("div", { class: "rf-actions" }, button(copy.save, save, "primary")),
	);
}

try {
	await (builder ? showSetup() : showForm());
} catch {
	status.textContent = say("failed");
}
