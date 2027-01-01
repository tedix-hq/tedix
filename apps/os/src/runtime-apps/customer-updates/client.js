import { ui } from "tedix:ui";

const { el, button, input } = ui;
const { settings, role } = await tedix.call("context");
const { copy, outputSlot } = settings;
const app = document.getElementById("app");
const call = (method, data = {}) =>
	tedix.call("app.call", { method, args: [data] });

document.head.append(
	el("style", {
		text: `
	main { max-width: 46rem; margin: auto; padding: clamp(.75rem, 4vw, 1.5rem); overflow-wrap: anywhere; }
	main h1 { margin: 0 0 .5rem; }
	main button, main input:not([type="checkbox"]) { min-height: 44px; max-width: 100%; }
	main fieldset { min-width: 0; border: 1px solid var(--tedix-border, GrayText); padding: .75rem; margin: 1rem 0; border-radius: var(--tedix-radius, .5rem); }
	.task { padding: .35rem 0; border-bottom: 1px solid var(--tedix-border, GrayText); }
	.task:last-child { border-bottom: 0; }
	.task label { display: flex; align-items: center; gap: .65rem; min-height: 44px; }
	.task input[type="checkbox"] { flex: none; }
	.actions { display: flex; flex-wrap: wrap; gap: .5rem; margin-top: .75rem; }
	.selected { margin-top: 1rem; display: grid; gap: .6rem; }
	.selected label { min-width: 0; }
	[role="alert"] { color: var(--tedix-danger, CanvasText); }
	[hidden] { display: none !important; }
`,
	}),
);

const status = el("p", { attrs: { role: "status" } });
const error = el("p", { attrs: { role: "alert" } });
const content = el("div");
app.append(
	el("main", {}, el("h1", { text: copy.title }), status, error, content),
);

if (["owner", "build"].includes(role)) {
	startEditor();
} else {
	content.append(
		el("p", { text: role === "viewer" ? copy.private : copy.access }),
	);
}

function startEditor() {
	let rows = [];
	let nextOffset = null;
	let busy = false;
	let review = null;
	const selected = new Map();
	const project = el("p", { attrs: { translate: "no" } });
	const tasks = el("div");
	const names = el("div", { class: "selected" });
	const preview = el("section", { hidden: true });
	const weekField = input({ label: copy.dateLabel, type: "date" });
	const dateInput = weekField.querySelector("input");
	const reload = button(copy.reload, () => void load(true));
	const more = button(copy.more, () => void load(false));
	const reviewButton = button(copy.review, () => void reviewUpdate(), {
		variant: "primary",
	});
	const open = button(copy.open, async () => {
		try {
			await tedix.call("outputs.open", { slot: outputSlot });
		} catch {
			error.textContent = copy.unavailable;
		}
	});
	const publish = button(copy.publish, () => void publishUpdate(), {
		variant: "primary",
	});
	const back = button(copy.edit, () => showReview(null));
	const editor = el(
		"section",
		{},
		el("p", { text: copy.description }),
		project,
		weekField,
		el(
			"fieldset",
			{},
			el("legend", { text: copy.select }),
			tasks,
			el("div", { class: "actions" }, reload, more),
		),
		el("p", { text: copy.labelHelp }),
		names,
		el("div", { class: "actions" }, reviewButton),
	);
	content.append(editor, preview, el("div", { class: "actions" }, open));
	showReview(null);
	void load(true);

	function renderTasks() {
		tasks.replaceChildren(
			...rows.map((row) => {
				const checkbox = el("input", { attrs: { type: "checkbox" } });
				checkbox.checked = selected.has(row.id);
				checkbox.disabled = busy;
				checkbox.addEventListener("change", () => {
					if (checkbox.checked) {
						if (selected.size === 20) {
							checkbox.checked = false;
							error.textContent = copy.invalid;
							return;
						}
						selected.set(row.id, { ...row, label: "" });
					} else {
						selected.delete(row.id);
					}
					error.textContent = "";
					renderNames();
				});
				return el(
					"div",
					{ class: "task" },
					el(
						"label",
						{},
						checkbox,
						el("span", {
							text: `${row.title} — ${row.day}`,
							attrs: { translate: "no" },
						}),
					),
				);
			}),
		);
		if (!rows.length && !busy) tasks.append(el("p", { text: copy.empty }));
		more.hidden = nextOffset === null;
	}

	function renderNames() {
		names.replaceChildren(
			...Array.from(selected.values(), (row) =>
				input({
					label: `${copy.label} · ${row.title}`,
					type: "text",
					value: row.label,
					onInput: (value) => {
						row.label = value;
					},
				}),
			),
		);
		updateControls();
	}

	function updateControls() {
		for (const control of [
			reload,
			more,
			publish,
			back,
			dateInput,
			...tasks.querySelectorAll("input"),
			...names.querySelectorAll("input"),
		])
			control.disabled = busy;
		reviewButton.disabled = busy || selected.size === 0;
	}

	function showReview(value) {
		review = value;
		editor.hidden = Boolean(value);
		preview.hidden = !value;
		preview.replaceChildren();
		if (value) {
			const heading = el("h2", {
				text: copy.reviewTitle,
				attrs: { tabindex: "-1" },
			});
			preview.append(
				heading,
				el("h3", { text: copy.documentHeading.replace("{week}", value.week) }),
				el(
					"ul",
					{},
					...value.rows.map(({ label, day }) =>
						el("li", {
							text: `${label} — ${day}`,
							attrs: { translate: "no" },
						}),
					),
				),
				el("p", { text: copy.reviewHelp }),
				el("div", { class: "actions" }, publish, back),
			);
			heading.focus();
		}
		updateControls();
	}

	async function load(reset) {
		busy = true;
		updateControls();
		error.textContent = "";
		status.textContent = copy.loading;
		try {
			const result = await call("milestones", {
				offset: reset ? 0 : nextOffset,
			});
			project.textContent = result.project;
			rows = reset
				? result.rows
				: [
						...new Map(
							[...rows, ...result.rows].map((row) => [row.id, row]),
						).values(),
					];
			nextOffset = result.nextOffset;
		} catch {
			error.textContent = copy.unavailable;
		} finally {
			busy = false;
			status.textContent = "";
			renderTasks();
			updateControls();
		}
	}

	async function reviewUpdate() {
		const week = dateInput.value;
		const selection = Array.from(selected.values(), ({ id, label }) => ({
			id,
			label,
		}));
		const validLabel = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ’'-]{0,99}$/u;
		error.textContent = "";
		status.textContent = "";
		if (
			!week ||
			selection.some(({ label }) => !validLabel.test(label.trim()))
		) {
			error.textContent = copy.invalid;
			return;
		}
		busy = true;
		updateControls();
		try {
			const result = await call("review", { week, selection });
			if (result) showReview(result);
			else error.textContent = copy.changed;
		} catch {
			error.textContent = copy.unavailable;
		} finally {
			busy = false;
			updateControls();
		}
	}

	async function publishUpdate() {
		busy = true;
		updateControls();
		error.textContent = "";
		try {
			const result = await call("publish", { review });
			if (result.status === "changed") {
				showReview(null);
				error.textContent = copy.changed;
			} else if (result.status === "published") {
				selected.clear();
				renderTasks();
				renderNames();
				showReview(null);
				status.textContent = copy.published;
			} else {
				throw new Error("Unexpected publication response");
			}
		} catch {
			showReview(null);
			error.textContent = copy.publishFailed;
		} finally {
			busy = false;
			updateControls();
		}
	}
}
