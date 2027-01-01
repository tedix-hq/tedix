import { ui } from "tedix:ui";
import {
	isComplete,
	letterText,
	makeDrafts,
	readSheets,
	readTemplate,
} from "./letters.js";

const { el, button } = ui;
const { settings } = await tedix.call("context");
const { copy } = settings;
const format = (text, values) =>
	text.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const rowLabel = (number) => format(copy.row, { number });
const paragraph = (text) => el("p", { text });
const heading = (text, level = "h2") =>
	el(level, { text, attrs: { tabindex: -1 } });
const section = el("section");
const status = ui.status("");

document.head.append(
	el("style", {
		text: `
		body { margin: 0; }
		.letters { max-width: 68rem; padding: 1rem; margin: auto; overflow-wrap: anywhere; }
		.letters h1 { margin-top: 0; }
		.letters button, .letters select, .letters textarea, .letters .check { min-height: 44px; }
		.letters select, .letters textarea { box-sizing: border-box; width: 100%; min-width: 0; font: inherit; color: inherit; background: var(--tedix-surface, Canvas); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); padding: .5rem; }
		.letters select option { color: inherit; }
		.letters textarea { resize: vertical; }
		.letters label { display: grid; gap: .25rem; }
		.letters .check { display: flex; align-items: center; gap: .5rem; }
		.letters .fields { display: grid; gap: .75rem; margin-bottom: .75rem; }
		.letters .actions { display: flex; flex-wrap: wrap; gap: .5rem; margin-block: .75rem; }
		.letters .batch { display: grid; align-items: start; gap: 1rem; grid-template-columns: minmax(0, 1fr); }
		.letters .draft-list { display: flex; flex-direction: column; gap: .25rem; max-height: 16rem; overflow: auto; padding: .25rem; margin: 0; list-style: none; }
		.letters .draft-list button { width: 100%; justify-content: space-between; text-align: start; white-space: normal; }
		.letters [aria-current="true"] { background: var(--tedix-muted, ButtonFace); }
		.letters .letter { margin: 0; white-space: pre-wrap; font: inherit; padding: 1rem; border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); background: var(--tedix-surface, Canvas); }
		@media (min-width: 48rem) {
			.letters .batch { grid-template-columns: minmax(13rem, 1fr) minmax(0, 2fr); }
			.letters .draft-list { max-height: 32rem; }
		}
		`,
	}),
);
document
	.getElementById("app")
	.append(
		el(
			"main",
			{ class: "letters" },
			el("h1", { text: copy.title }),
			paragraph(copy.intro),
			status,
			section,
		),
	);

function selectField(label, choices, value, change, placeholder) {
	const select = el(
		"select",
		{
			attrs: { translate: "no" },
			on: { change: (event) => change(event.target.value) },
		},
		placeholder
			? el("option", { text: placeholder, attrs: { value: "" } })
			: null,
		...choices.map(({ value, label }) =>
			el("option", { text: label, attrs: { value } }),
		),
	);
	select.value = value;
	return el("label", {}, el("span", { text: label }), select);
}

async function load() {
	status.textContent = copy.loading;
	section.replaceChildren();
	let documentContent, workbook;
	try {
		[documentContent, workbook] = await Promise.all([
			tedix.call("outputs.read", { slot: "letter_template" }),
			tedix.call("outputs.read", { slot: "letter_source" }),
		]);
	} catch {
		section.append(ui.alert(copy.loadFailed), button(copy.retry, load));
		return;
	} finally {
		status.textContent = "";
	}
	if (documentContent?.kind !== "document" || workbook?.kind !== "sheet") {
		section.append(ui.alert(copy.wrongSources), button(copy.retry, load));
		return;
	}
	const template = readTemplate(documentContent);
	const addressField = settings.addressField ?? "Address";
	const addressIndex = template.fields.findIndex(
		(field) => field.toLowerCase() === addressField.trim().toLowerCase(),
	);
	if (addressIndex < 0) {
		section.append(ui.alert(copy.noAddressField), button(copy.retry, load));
		return;
	}
	const sheets = readSheets(workbook);
	if (!sheets.length) {
		section.append(ui.alert(copy.noSheets), button(copy.retry, load));
		return;
	}
	setup(template, addressIndex, sheets);
}

function setup(template, addressIndex, sheets) {
	let sheet = sheets[0];
	let firstRowIsHeader = false;
	let mapping = [];
	const fields = el("div", { class: "fields" });
	const setupHeading = heading(copy.mapping);
	const preview = button(
		copy.preview,
		() => {
			const drafts = makeDrafts(
				sheet.rows,
				mapping.map(Number),
				firstRowIsHeader,
			);
			showBatch(template, addressIndex, drafts, showSetup);
		},
		{ variant: "primary" },
	);
	const empty = paragraph(copy.empty);
	const header = el("input", {
		attrs: { type: "checkbox" },
		on: {
			change: (event) => {
				firstRowIsHeader = event.target.checked;
				updateMapping();
			},
		},
	});
	const sheetPicker = selectField(
		copy.sheet,
		sheets.map(({ id, name }) => ({
			value: id,
			label: name || copy.legacySheet,
		})),
		sheet.id,
		(id) => {
			sheet = sheets.find((candidate) => candidate.id === id);
			updateMapping();
		},
	);
	const form = el(
		"div",
		{},
		setupHeading,
		sheetPicker,
		el("label", { class: "check" }, header, copy.headers),
		fields,
		empty,
		preview,
	);

	function updateMapping() {
		const labels = sheet.columns.map((label, index) =>
			String((firstRowIsHeader && sheet.rows[0]?.[index]) || label),
		);
		const choices = labels.map((label, index) => ({
			value: String(index),
			label: `${index + 1} · ${label}`,
		}));
		mapping = template.fields.map((field) => {
			const matches = labels.flatMap((label, index) =>
				label.trim().toLowerCase() === field.toLowerCase()
					? [String(index)]
					: [],
			);
			return matches.length === 1 ? matches[0] : "";
		});
		fields.replaceChildren(
			...template.fields.map((field, index) =>
				selectField(
					field,
					choices,
					mapping[index],
					(column) => {
						mapping[index] = column;
						updatePreview();
					},
					copy.choose,
				),
			),
		);
		updatePreview();
	}

	function updatePreview() {
		empty.hidden = sheet.rows.length > Number(firstRowIsHeader);
		preview.disabled = !empty.hidden || mapping.includes("");
	}

	function showSetup() {
		status.textContent = "";
		section.replaceChildren(form);
		setupHeading.focus();
	}

	updateMapping();
	section.replaceChildren(form);
}

function showBatch(template, addressIndex, drafts, showSetup) {
	const title = heading(copy.drafts);
	const summary = ui.status("");
	const list = el("ol", {
		class: "draft-list",
		attrs: { "aria-label": copy.drafts },
	});
	const editor = el("section");
	let active = 0;
	let downloading = false;
	const missingAddress = (draft) => !draft.values[addressIndex].trim();
	const eligible = () =>
		drafts.filter((draft) => draft.reviewed && isComplete(draft));

	const download = button(
		"",
		async () => {
			const reviewed = eligible();
			if (!reviewed.length || downloading) return;
			downloading = true;
			updateSummary();
			status.textContent = "";
			try {
				await tedix.call("app.download", {
					filename: copy.filename,
					mimeType: "text/plain",
					text: reviewed
						.map(
							(draft) =>
								`=== ${rowLabel(draft.row)} ===\n\n${letterText(template, draft)}`,
						)
						.join("\n\n"),
				});
				status.textContent = format(copy.downloaded, {
					count: reviewed.length,
				});
			} catch {
				status.textContent = copy.downloadFailed;
			} finally {
				downloading = false;
				updateSummary();
			}
		},
		{ variant: "primary" },
	);
	const actions = el("div", { class: "actions" });
	const change = button(
		copy.change,
		() => {
			actions.append(confirmation);
			confirmation.querySelector("button").focus();
		},
		{ variant: "quiet" },
	);
	const confirmation = el(
		"div",
		{},
		paragraph(copy.discardQuestion),
		el(
			"div",
			{ class: "actions" },
			button(copy.keep, () => {
				confirmation.remove();
				change.focus();
			}),
			button(copy.discard, showSetup),
		),
	);
	actions.append(download, change);

	const entries = drafts.map((draft, index) => {
		const open = button("", () => openDraft(index), { variant: "quiet" });
		list.append(el("li", {}, open));
		return open;
	});

	function updateSummary() {
		const reviewed = eligible().length;
		const missing = drafts.filter(missingAddress).length;
		summary.textContent = format(copy.summary, {
			total: drafts.length,
			missing,
			reviewed,
		});
		download.textContent = format(copy.download, { count: reviewed });
		download.disabled = downloading || reviewed === 0;
	}

	function updateEntry(index) {
		const draft = drafts[index];
		const missing = missingAddress(draft);
		const complete = isComplete(draft);
		const label = missing
			? copy.missing
			: !complete
				? copy.incomplete
				: draft.reviewed
					? copy.reviewed
					: copy.ready;
		entries[index].replaceChildren(
			el("span", { text: rowLabel(draft.row) }),
			ui.tag(label, missing || !complete ? "warning" : "success"),
		);
		entries[index].setAttribute("aria-current", String(index === active));
	}

	function openDraft(index, focus = true) {
		const previous = active;
		active = index;
		const draft = drafts[index];
		const draftTitle = heading(rowLabel(draft.row), "h3");
		const text = el("pre", {
			class: "letter",
			attrs: { translate: "no", "aria-label": copy.letter },
		});
		const review = button(
			copy.review,
			() => {
				draft.reviewed = true;
				updateDraft();
				next.disabled ? draftTitle.focus() : next.focus();
			},
			{ variant: "primary" },
		);
		const next = button(copy.next, () => openDraft(index + 1), {
			disabled: index === drafts.length - 1,
		});
		const inputs = template.fields.map((field, fieldIndex) => {
			const input = el("textarea", {
				attrs: { rows: 1, translate: "no" },
				on: {
					input: () => {
						draft.values[fieldIndex] = input.value;
						draft.reviewed = false;
						updateDraft();
					},
				},
			});
			input.value = draft.values[fieldIndex];
			return el(
				"label",
				{},
				el("span", { text: field, attrs: { translate: "no" } }),
				input,
			);
		});
		function updateDraft() {
			text.textContent = letterText(template, draft);
			review.disabled = draft.reviewed || !isComplete(draft);
			review.textContent = draft.reviewed ? copy.reviewed : copy.review;
			updateEntry(index);
			updateSummary();
		}
		editor.replaceChildren(
			draftTitle,
			text,
			el("h4", { text: copy.edit }),
			el("div", { class: "fields" }, ...inputs),
			el(
				"div",
				{ class: "actions" },
				button(copy.previous, () => openDraft(index - 1), {
					disabled: index === 0,
				}),
				review,
				next,
			),
		);
		if (previous !== index) updateEntry(previous);
		updateDraft();
		if (focus) draftTitle.focus();
	}

	drafts.forEach((_, index) => updateEntry(index));
	section.replaceChildren(
		title,
		summary,
		actions,
		el("div", { class: "batch" }, list, editor),
	);
	openDraft(0, false);
	title.focus();
}

await load();
await tedix.call("app.ready", {});
