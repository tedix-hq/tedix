import { ui } from "tedix:ui";

const { el } = ui;
const { role, settings } = await tedix.call("context");
const { copy } = settings;
const canEdit = role === "owner" || role === "build";
const call = (method, input) =>
	tedix.call("app.call", { method, args: [input] });
const now = new Date();
const monthInput = el("input", {
	attrs: {
		type: "month",
		required: "",
		value: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`,
	},
	on: { change: () => void load() },
});
const panel = el("section");
let page;
const label = (text, input) => {
	input.setAttribute("aria-label", text);
	return el("label", { class: "month-label" }, el("span", { text }), input);
};
const text = (value) => el("p", { text: value });
const interpolate = (pattern, values) =>
	pattern.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const versionName = (file) =>
	interpolate(copy.viewVersion, {
		title: file.folder ? `${file.folder}/${file.title}` : file.title,
		version: file.revision,
	});

document.head.append(
	el("style", {
		text: `
	.month-close { display: grid; gap: 1rem; max-width: 54rem; margin: auto; padding: 1rem; overflow-wrap: anywhere; }
	.month-close h1, .month-close h2, .month-close h3, .month-close p, .month-close ul { margin: 0; }
	.month-close section, .month-close form { display: grid; gap: .75rem; min-width: 0; }
	.month-close .month-card { padding: 1rem; border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); background: var(--tedix-surface, Canvas); }
	.month-close .month-label { display: grid; gap: .25rem; min-width: 0; }
	.month-close :is(input:not([type=checkbox]), select, textarea) { width: 100%; box-sizing: border-box; min-width: 0; padding: .5rem; min-height: 44px; font: inherit; background: var(--tedix-bg, Canvas); color: var(--tedix-fg, CanvasText); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
	.month-close textarea { resize: vertical; }
	.month-close button { min-height: 44px; justify-self: start; max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
	.month-close .month-row { display: flex; flex-wrap: wrap; align-items: end; gap: .5rem; }
	.month-close .month-files { max-height: 16rem; overflow: auto; }
	.month-close .month-file { display: flex; gap: .5rem; min-height: 44px; align-items: center; }
	.month-close summary { padding-block: .75rem; cursor: pointer; }
	.month-close .month-history { border-bottom: 1px solid var(--tedix-border, GrayText); padding-bottom: .5rem; }
`,
	}),
);
document
	.getElementById("app")
	.replaceChildren(
		el(
			"main",
			{ class: "month-close" },
			el("h1", { text: copy.title }),
			text(copy.intro),
			el(
				"div",
				{ class: "month-row" },
				label(copy.month, monthInput),
				ui.button(copy.reload, load, { variant: "quiet" }),
			),
			panel,
		),
	);

async function load() {
	const month = monthInput.value;
	const request = { month };
	page = request;
	panel.replaceChildren(ui.status(copy.loading));
	if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return panel.replaceChildren();
	try {
		const { events, nextBefore } = await call("history", { month });
		if (page === request) show(request, events, nextBefore);
	} catch {
		if (page === request) panel.replaceChildren(ui.alert(copy.loadError));
	}
}

function fileVersions(month, sequence) {
	const region = el("section", {}, ui.status(copy.loadingFiles));
	void call("savedFiles", { month, sequence })
		.then((files) => {
			const error = ui.status("");
			const rows = files.map((file) =>
				el(
					"li",
					{},
					el("span", { text: `${copy[file.kind]}: ` }),
					file.unavailable
						? el("span", { text: copy.unavailable })
						: ui.button(
								versionName(file),
								() => {
									void tedix
										.call("sheet.openSource", {
											outputId: file.outputId,
											revision: file.revision,
										})
										.catch(() => {
											error.textContent = copy.linkError;
										});
								},
								{ variant: "quiet" },
							),
				),
			);
			region.replaceChildren(el("ul", {}, ...rows), error);
		})
		.catch(() =>
			region.replaceChildren(
				ui.alert(copy.filesError),
				ui.button(
					copy.reload,
					() => {
						region.replaceWith(fileVersions(month, sequence));
					},
					{ variant: "quiet" },
				),
			),
		);
	return region;
}

const eventLabel = (action) =>
	({
		close: copy.closedEvent,
		correct: copy.correctedEvent,
		reopen: copy.reopenedEvent,
	})[action];

function historyRow(month, event) {
	const body = el("section", {}, event.reason ? text(event.reason) : undefined);
	const details = el(
		"details",
		{ class: "month-history" },
		el("summary", {
			text: `${eventLabel(event.action)} · ${event.at.split("T")[0]} · ${event.name}`,
		}),
		body,
	);
	details.addEventListener(
		"toggle",
		() => {
			if (details.open && event.action !== "reopen") {
				body.append(fileVersions(month, event.sequence));
			}
		},
		{ once: true },
	);
	return details;
}

function show(request, events, nextBefore) {
	const { month } = request;
	const latest = events[0];
	const closed = latest && latest.action !== "reopen";
	const formRegion = el("section");
	const current = el(
		"section",
		{ class: "month-card" },
		el("h2", { text: copy.current }),
		text(latest ? (closed ? copy.closed : copy.open) : copy.noRecord),
	);
	const actions = el("div", { class: "month-row" });
	if (closed)
		current.append(
			el("h3", { text: latest.name }),
			fileVersions(month, latest.sequence),
		);
	if (canEdit && closed) {
		actions.append(
			ui.button(
				copy.startCorrection,
				() => showForm(formRegion, request, latest, "correct"),
				{ variant: "quiet" },
			),
			ui.button(
				copy.reopen,
				() => showForm(formRegion, request, latest, "reopen"),
				{ variant: "quiet" },
			),
		);
		current.append(actions);
	}
	if (canEdit && !closed) showForm(formRegion, request, latest, "close");
	panel.replaceChildren(current, formRegion);
	if (!latest) return;
	const entries = el("section");
	const controls = el("div");
	const error = ui.status("");
	const history = el(
		"section",
		{ class: "month-card" },
		el("h2", { text: copy.history }),
		entries,
		controls,
		error,
	);
	function append(rows, before) {
		entries.append(...rows.map((event) => historyRow(month, event)));
		controls.replaceChildren();
		if (!before) return;
		const more = ui.button(
			copy.moreHistory,
			async () => {
				more.disabled = true;
				error.textContent = "";
				try {
					const response = await call("history", { month, before });
					append(response.events, response.nextBefore);
				} catch {
					error.textContent = copy.loadError;
					more.disabled = false;
				}
			},
			{ variant: "quiet" },
		);
		controls.append(more);
	}
	append(events, nextBefore);
	panel.append(history);
}

function showForm(region, request, latest, action) {
	const reopen = action === "reopen";
	const name = el("input", {
		attrs: {
			required: "",
			maxlength: "80",
			value:
				latest?.name ?? interpolate(copy.defaultName, { month: request.month }),
		},
	});
	const reason = el("textarea", {
		attrs: { required: "", maxlength: "400", rows: "2" },
	});
	const sheet = el("select", { attrs: { required: "" } });
	const note = el("select", { attrs: { required: "" } });
	const receiptList = el("div", { class: "month-files" });
	const receiptCount = ui.status("");
	const filesError = ui.status("");
	const fileControls = el("div", { class: "month-row" });
	const message = ui.status("");
	const selected = new Set();
	const candidates = new Map();
	const submit = el("button", {
		class: "tx-button tx-primary",
		text: copy[action],
		attrs: { type: "submit" },
	});
	const cancel = ui.button(copy.cancel, () => region.replaceChildren(), {
		variant: "quiet",
	});
	const form = el(
		"form",
		{ class: "month-card" },
		el("h2", {
			text: action === "correct" ? copy.startCorrection : copy[action],
		}),
		...(reopen
			? [text(copy.reopenHelp)]
			: [
					label(copy.recordName, name),
					label(copy.sheet, sheet),
					label(copy.document, note),
					el(
						"section",
						{ attrs: { "aria-label": copy.receipts } },
						el("h3", { text: copy.receipts }),
						receiptCount,
						receiptList,
						fileControls,
						filesError,
					),
				]),
		...(action === "close" ? [] : [label(copy.reason, reason)]),
		el(
			"div",
			{ class: "month-row" },
			submit,
			...(action === "close" ? [] : [cancel]),
		),
		message,
	);
	region.replaceChildren(form);
	if (action !== "close") (reopen ? reason : name).focus();
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const picked = [sheet.value, note.value, ...selected].map((id) =>
			candidates.get(id),
		);
		if (
			!reopen &&
			(picked.length < 3 || picked.length > 52 || picked.some((file) => !file))
		) {
			message.textContent = copy.selectionRequired;
			return;
		}
		const controls = [
			...form.querySelectorAll("button, input, select, textarea"),
		];
		const enabled = controls.filter((control) => !control.disabled);
		for (const control of enabled) control.disabled = true;
		message.textContent = "";
		try {
			const result = await call("change", {
				month: request.month,
				expectedSequence: latest?.sequence ?? 0,
				action,
				...(action !== "close" ? { reason: reason.value } : {}),
				...(reopen
					? {}
					: {
							name: name.value,
							files: picked.map(({ outputId, revisionId }) => ({
								outputId,
								revisionId,
							})),
						}),
			});
			if (result.error) message.textContent = result.error;
			else if (page === request) await load();
		} catch {
			message.textContent = copy.saveError;
		} finally {
			for (const control of enabled) control.disabled = false;
		}
	});
	if (reopen) return;

	function updateCount() {
		receiptCount.textContent = interpolate(copy.receiptCount, {
			count: selected.size,
		});
	}

	function renderFiles() {
		function fill(select, kind) {
			const previous = select.value;
			select.replaceChildren(
				el("option", { text: copy.choose, attrs: { value: "" } }),
			);
			for (const file of candidates.values()) {
				if (file.kind === kind)
					select.append(
						el("option", {
							text: versionName(file),
							attrs: { value: file.revisionId },
						}),
					);
			}
			select.value = candidates.has(previous) ? previous : "";
		}
		fill(sheet, "sheet");
		fill(note, "document");
		receiptList.replaceChildren();
		for (const file of candidates.values()) {
			if (file.kind !== "upload") continue;
			const input = el("input", { attrs: { type: "checkbox" } });
			input.checked = selected.has(file.revisionId);
			input.addEventListener("change", () => {
				// Only one version of each receipt can be selected.
				if (input.checked) {
					for (const id of selected)
						if (candidates.get(id).outputId === file.outputId)
							selected.delete(id);
					selected.add(file.revisionId);
					renderFiles();
					receiptList
						.querySelector(`[data-version="${file.revisionId}"]`)
						?.focus();
				} else selected.delete(file.revisionId);
				updateCount();
			});
			input.dataset.version = file.revisionId;
			receiptList.append(
				el(
					"label",
					{ class: "month-file" },
					input,
					el("span", { text: versionName(file) }),
				),
			);
		}
		updateCount();
	}

	async function loadFiles(offset = 0, first = false) {
		submit.disabled = true;
		filesError.textContent = copy.loadingFiles;
		fileControls.replaceChildren();
		try {
			const [result, previous] = await Promise.all([
				call("files", { offset }),
				first && action === "correct"
					? call("savedFiles", {
							month: request.month,
							sequence: latest.sequence,
						})
					: [],
			]);
			for (const file of [...result.files, ...previous])
				if (!file.unavailable) candidates.set(file.revisionId, file);
			for (const file of previous)
				if (file.kind === "upload" && !file.unavailable)
					selected.add(file.revisionId);
			renderFiles();
			for (const file of previous) {
				if (file.unavailable) continue;
				if (file.kind === "sheet") sheet.value = file.revisionId;
				if (file.kind === "document") note.value = file.revisionId;
			}
			filesError.textContent = "";
			if (result.nextOffset !== null)
				fileControls.append(
					ui.button(copy.moreFiles, () => loadFiles(result.nextOffset), {
						variant: "quiet",
					}),
				);
		} catch {
			filesError.textContent = copy.filesError;
			fileControls.append(
				ui.button(copy.reloadFiles, () => loadFiles(offset, first), {
					variant: "quiet",
				}),
			);
		} finally {
			submit.disabled = false;
		}
	}
	void loadFiles(0, true);
}

await load();
