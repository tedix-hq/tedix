import { ui } from "tedix:ui";

const { el, button } = ui;
const { settings } = await tedix.call("context");
const { copy, documentSlot } = settings;
const call = (method, input) =>
	tedix.call("app.call", { method, args: [input] });
const fill = (text, values) =>
	text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);

const status = ui.status("");
const error = ui.alert("");
const refresh = button(copy.refresh, () => load());
const open = button(copy.open, async () => {
	try {
		await tedix.call("outputs.open", { slot: documentSlot });
	} catch {
		error.textContent = copy.failed;
	}
});
const documentPane = el("section", { class: "document" });
const state = el("section", { class: "state" });
const answerPane = el("section", { class: "answer" });
document
	.getElementById("app")
	.append(
		el(
			"main",
			{ class: "signoff" },
			el(
				"header",
				{},
				el("h1", { text: copy.title }),
				el("div", { class: "actions" }, open, refresh),
				status,
				error,
			),
			state,
			documentPane,
			answerPane,
		),
	);

document.head.append(
	el("style", {
		text: `
		.signoff { max-width: 72rem; margin: auto; padding: clamp(.75rem, 3vw, 1.5rem); overflow-wrap: anywhere; display: grid; gap: 1rem; grid-template-columns: minmax(0, 1fr); grid-template-areas: "header" "state" "document" "answer"; align-items: start; }
		@media (min-width: 500px) { .signoff { grid-template-columns: minmax(0, 1fr) minmax(12rem, 20rem); grid-template-rows: auto auto 1fr; grid-template-areas: "header header" "document state" "document answer"; } }
		.signoff header { grid-area: header; }
		.signoff h1, .signoff h2 { margin-top: 0; }
		.signoff .state { grid-area: state; }
		.signoff .answer { grid-area: answer; }
		.signoff .document { grid-area: document; padding: .75rem; border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
		.signoff :is(button, select, textarea) { min-height: 44px; max-width: 100%; }
		.signoff h2 { font-size: 1.15rem; }
		.signoff textarea { box-sizing: border-box; width: 100%; padding: .5rem; font: inherit; color: var(--tedix-fg, CanvasText); background: var(--tedix-bg, Canvas); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
		.signoff label { display: grid; justify-items: start; gap: .3rem; margin-bottom: .75rem; }
		.signoff .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
		.signoff ol { padding-left: 1.25rem; }
		.signoff li { margin-bottom: .5rem; }
		.signoff .warning { padding: .75rem; border: 2px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
		.signoff pre { white-space: pre-wrap; }
		.signoff table { display: block; max-width: 100%; overflow-x: auto; }
		.signoff :is([role="alert"], [role="status"]):empty { display: none; }
		`,
	}),
);

const errors = ["access", "people", "unsupported"];
function actionError(cause) {
	const detail = `${cause.message} ${cause.detail ?? ""}`;
	const key = errors.find(
		(key) => detail === key || new RegExp(`(^|")${key}($|"| )`).test(detail),
	);
	return copy[key ?? "failed"];
}

const when = (at) => `${at.slice(0, 16).replace("T", " ")} UTC`;

function headline({ status, people, answers, edited }) {
	if (edited && status === "waiting") return copy.paused;
	if (status === "signed") return copy.signed;
	return status === "stopped"
		? fill(copy.stopped, { name: people[answers.length - 1].name })
		: fill(copy.waiting, { name: people[answers.length].name });
}

function steps({ status, people, answers }) {
	return el(
		"ol",
		{},
		...people.map(({ name }, index) => {
			const given = answers[index];
			const label = given
				? `${given.answer === "approved" ? copy.approved : copy.askedChanges} · ${when(given.at)}`
				: status === "stopped"
					? copy.notAsked
					: index === answers.length
						? copy.next
						: copy.later;
			return el(
				"li",
				{},
				el("strong", { text: name }),
				el("div", { text: label }),
				given?.reason ? el("blockquote", { text: given.reason }) : "",
			);
		}),
	);
}

async function act(controls, method, input) {
	for (const control of controls) control.disabled = true;
	error.textContent = "";
	status.textContent = "";
	try {
		const result = await call(method, input);
		await load();
		if (result.status === "changed") error.textContent = copy.changed;
		if (result.status === "edited") error.textContent = copy.edited;
		if (result.notNotified)
			status.textContent = fill(copy.noticeFailed, {
				name: result.notNotified,
			});
	} catch (cause) {
		error.textContent = actionError(cause);
		for (const control of controls) control.disabled = false;
	}
}

/** Ordered choice of people; also how an owner starts again. */
function chooser(data, label) {
	const { people, signoff, document: file } = data;
	const rows = el("div");
	const selects = [];
	const add = button(copy.addPerson, () => addRow(""), { variant: "quiet" });
	function addRow(value) {
		const select = el(
			"select",
			{},
			el("option", { attrs: { value: "" }, text: copy.choose }),
			...people.map(({ id, name }) =>
				el("option", { attrs: { value: id }, text: name }),
			),
		);
		select.value = people.some(({ id }) => id === value) ? value : "";
		selects.push(select);
		rows.append(
			el("label", {}, fill(copy.person, { number: selects.length }), select),
		);
		add.hidden = selects.length >= 5;
	}
	const previous = signoff?.people.map(({ id }) => id) ?? [];
	for (const value of previous.length ? previous : ["", ""]) addRow(value);
	const start = button(
		label,
		() =>
			act([start, add], "start", {
				people: selects.map(({ value }) => value).filter(Boolean),
				version: file.version,
				after: signoff?.id ?? null,
			}),
		{ variant: "primary" },
	);
	return el(
		"div",
		{},
		el("h2", { text: fill(copy.chooseTitle, { version: file.version }) }),
		el("p", { text: copy.chooseHelp }),
		rows,
		el("div", { class: "actions" }, start, add),
	);
}

function renderState(data) {
	const { signoff, document: file, mayStart, earlier } = data;
	const parts = [];
	if (!signoff) {
		parts.push(el("p", { text: copy.notStarted }));
		if (!mayStart) parts.push(el("p", { text: copy.ownerStarts }));
		else parts.push(chooser(data, copy.start));
	} else {
		parts.push(
			el("h2", { text: headline(signoff) }),
			signoff.edited
				? el("p", {
						class: "warning",
						text: fill(
							signoff.answers.some(({ answer }) => answer === "approved")
								? copy.oldVersion
								: copy.editedBeforeYes,
							{ current: file.version, version: signoff.version },
						),
					})
				: el("p", {
						text: fill(copy.forVersion, { version: signoff.version }),
					}),
			steps(signoff),
		);
		if (mayStart) {
			const again = signoff.edited || signoff.status === "stopped";
			const label = again
				? fill(copy.startAgain, { version: file.version })
				: copy.changePeople;
			const choose = chooser(data, label);
			parts.push(
				again
					? choose
					: el(
							"details",
							{},
							el("summary", { text: label }),
							el("p", { text: copy.replaceHelp }),
							choose,
						),
			);
		}
	}
	if (earlier.length)
		parts.push(
			el(
				"details",
				{},
				el("summary", { text: copy.history }),
				...earlier.flatMap((record) => [
					el("h3", {
						text: `${fill(copy.versionShown, { version: record.version })} — ${headline(record)}`,
					}),
					steps(record),
				]),
			),
		);
	state.replaceChildren(...parts);
}

function renderAnswer({ me, signoff }) {
	const step = signoff?.answers.length;
	if (
		signoff?.status !== "waiting" ||
		signoff.edited ||
		signoff.people[step].id !== me
	) {
		answerPane.replaceChildren();
		return;
	}
	const reason = el("textarea", { attrs: { rows: 3, maxlength: 1000 } });
	const send = (answer) => {
		if (answer === "changes" && !reason.value.trim()) {
			error.textContent = copy.reasonRequired;
			reason.focus();
			return;
		}
		void act([approve, changes], "answer", {
			id: signoff.id,
			step,
			answer,
			reason: reason.value,
		});
	};
	const approve = button(
		fill(copy.approve, { version: signoff.version }),
		() => send("approved"),
		{ variant: "primary" },
	);
	const changes = button(copy.requestChanges, () => send("changes"));
	answerPane.replaceChildren(
		el("p", {}, el("strong", { text: fill(copy.yourTurn, signoff) })),
		el("label", {}, copy.reason, reason),
		el("div", { class: "actions" }, approve, changes),
	);
}

const tags = {
	doc: "div",
	paragraph: "p",
	bulletList: "ul",
	orderedList: "ol",
	listItem: "li",
	codeBlock: "pre",
	table: "table",
	tableRow: "tr",
	tableCell: "td",
	tableHeader: "th",
	horizontalRule: "hr",
	details: "details",
	detailsSummary: "summary",
	taskList: "ul",
	taskItem: "li",
	blockquote: "blockquote",
	hardBreak: "br",
};

// Link addresses are shown, not followed, so a reader sees where they point.
function previewNode(node) {
	if (node.type === "text") {
		const href = node.marks?.find(({ type }) => type === "link")?.attrs?.href;
		const text = node.text ?? "";
		return document.createTextNode(
			href && href !== text ? `${text} (${href})` : text,
		);
	}
	const tag =
		node.type === "heading"
			? `h${Math.min(6, Math.max(3, Number(node.attrs?.level ?? 2) + 1))}`
			: (tags[node.type] ?? "div");
	const element = el(tag, {}, ...(node.content ?? []).map(previewNode));
	if (node.type === "details") element.open = true;
	if (node.type === "taskItem" && node.attrs?.checked) element.prepend("✓ ");
	return element;
}

async function load() {
	refresh.disabled = true;
	error.textContent = "";
	status.textContent = "";
	try {
		const data = await call("read", {});
		const { title, body, version } = data.document;
		documentPane.replaceChildren(
			el("h2", { text: title }),
			el("p", {
				text: fill(copy.versionShown, {
					version: data.signoff?.version ?? version,
				}),
			}),
			previewNode(body),
		);
		renderState(data);
		renderAnswer(data);
	} catch (cause) {
		documentPane.replaceChildren();
		state.replaceChildren();
		answerPane.replaceChildren();
		error.textContent = actionError(cause);
	} finally {
		refresh.disabled = false;
	}
}

await load();
