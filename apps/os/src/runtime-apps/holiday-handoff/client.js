import { ui } from "tedix:ui";

const { el } = ui;
const root = document.getElementById("app");
const {
	settings: { copy },
} = await tedix.call("context");
const main = el("main", { class: "handoff" });
document.head.append(
	el("style", {
		text: `
	.handoff { display: grid; gap: 1rem; margin: auto; max-width: 46rem; padding: 1rem; }
	.handoff :is(h1, p, fieldset) { margin: 0; }
	.handoff form, .handoff fieldset, .handoff label, .handoff .items { display: grid; gap: .6rem; min-width: 0; }
	.handoff fieldset { border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); padding: .75rem; }
	.handoff legend { padding-inline: .25rem; }
	.handoff :is(input, select) { min-width: 0; width: 100%; box-sizing: border-box; min-height: 44px; padding: .45rem; font: inherit; color: inherit; background: var(--tedix-surface, Canvas); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
	.handoff button { justify-self: start; min-height: 44px; }
	.handoff .dates { display: grid; gap: .6rem; }
	@media (min-width: 36rem) { .handoff .dates { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
`,
	}),
);
root.replaceChildren(main);

function input(label, type, maxLength) {
	const attrs = { type, required: true };
	if (maxLength) attrs.maxlength = maxLength;
	return field(label, el("input", { attrs }));
}

function field(label, control) {
	return {
		control,
		node: el("label", {}, el("span", { text: label }), control),
	};
}

function select(label, options, blank = false) {
	return field(
		label,
		el(
			"select",
			{ attrs: { required: true } },
			...(blank
				? [el("option", { text: copy.choose, attrs: { value: "" } })]
				: []),
			...options.map(({ value, label }) =>
				el("option", { text: label, attrs: { value } }),
			),
		),
	);
}

const optionsFor = (values) =>
	values.map((value) => ({ value, label: copy[value] }));

function renderComposer({ origin, teammates, projects }) {
	const subject = input(copy.subject, "text", 120);
	subject.control.value = copy.title;
	const teammate = select(copy.teammate, teammates, true);
	const project = select(copy.project, projects, true);
	const from = input(copy.from, "date");
	const through = input(copy.through, "date");
	const rows = new Map();
	const items = el("div", { class: "items" });
	const status = el("p", { attrs: { role: "status" } });
	const submit = ui.button(copy.send, null, { variant: "primary" });
	submit.type = "submit";
	const add = ui.button(copy.add, () => addItem(true));
	let retry;
	function refreshRows() {
		add.disabled = rows.size >= 10;
		let position = 0;
		for (const { legend, remove } of rows.values()) {
			legend.textContent = `${copy.item} ${++position}`;
			remove.hidden = rows.size === 1;
		}
	}
	function addItem(focus = false) {
		const kind = select(
			copy.kind,
			optionsFor(["task", "schedule", "draft", "chat"]),
		);
		const title = input(copy.linkTitle, "text", 120);
		const link = input(copy.link, "text", 2_000);
		const readiness = select(
			copy.status,
			optionsFor([
				"needs_access",
				"ready",
				"needs_decision",
				"needs_access_and_decision",
			]),
		);
		const legend = el("legend");
		const remove = ui.button(
			copy.remove,
			() => {
				rows.delete(row);
				row.remove();
				refreshRows();
				add.focus();
			},
			{ variant: "quiet" },
		);
		const row = el(
			"fieldset",
			{},
			legend,
			kind.node,
			title.node,
			link.node,
			readiness.node,
			remove,
		);
		rows.set(row, { kind, title, link, readiness, legend, remove });
		items.append(row);
		refreshRows();
		if (focus) title.control.focus();
	}

	async function send(event) {
		event.preventDefault();
		status.textContent = "";
		if (through.control.value < from.control.value) {
			status.textContent = copy.dateError;
			through.control.focus();
			return;
		}
		const sources = [];
		for (const { kind, title, link, readiness } of rows.values()) {
			let url;
			try {
				url = new URL(link.control.value.trim(), origin);
			} catch {}
			if (
				!url ||
				url.origin !== origin ||
				url.username ||
				url.password ||
				!/^\/(?:work|workspace|chat|outputs|files|inbox)(?:\/|$)/.test(
					url.pathname,
				)
			) {
				status.textContent = copy.linkError;
				link.control.focus();
				return;
			}
			const path = `${url.pathname}${url.search}${url.hash}`;
			if (sources.some((source) => source.path === path)) {
				status.textContent = copy.duplicate;
				link.control.focus();
				return;
			}
			sources.push({
				kind: kind.control.value,
				title: title.control.value.trim(),
				path,
				status: readiness.control.value,
			});
		}
		const details = {
			projectId: project.control.value,
			recipientId: teammate.control.value,
			subject: subject.control.value.trim(),
			packet: {
				from: from.control.value,
				through: through.control.value,
				items: sources,
			},
		};
		const key = JSON.stringify(details);
		if (retry?.key !== key) retry = { key, id: crypto.randomUUID() };
		details.packet.id = retry.id;
		controls.disabled = true;
		status.textContent = copy.sending;
		try {
			const { path } = await tedix.call("work.coverageHandoff.send", details);
			const receipt = el("p", { text: copy.sent, attrs: { tabindex: "-1" } });
			main.replaceChildren(
				el("h1", { text: copy.title }),
				receipt,
				ui.button(copy.open, () =>
					tedix.call("app.openLink", { url: new URL(path, origin).href }),
				),
				ui.button(
					copy.new,
					() => renderComposer({ origin, teammates, projects }),
					{ variant: "quiet" },
				),
			);
			receipt.focus();
		} catch {
			status.textContent = copy.sendError;
		} finally {
			controls.disabled = false;
		}
	}

	const controls = el(
		"fieldset",
		{},
		subject.node,
		teammate.node,
		project.node,
		el("div", { class: "dates" }, from.node, through.node),
		items,
		add,
		submit,
	);
	addItem();
	main.replaceChildren(
		el("h1", { text: copy.title }),
		el("p", { text: copy.intro }),
		el("form", { on: { submit: send } }, controls, status),
	);
}

async function load() {
	try {
		const options = await tedix.call("work.coverageHandoff.options");
		if (options.teammates.length && options.projects.length)
			renderComposer(options);
		else
			main.replaceChildren(
				el("h1", { text: copy.title }),
				ui.status(copy.noChoices),
			);
	} catch {
		main.replaceChildren(
			el("h1", { text: copy.title }),
			ui.alert(copy.loadError),
			ui.button(copy.retry, load),
		);
	}
}

await load();
