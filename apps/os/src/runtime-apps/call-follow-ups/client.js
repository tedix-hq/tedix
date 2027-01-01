import { ui } from "tedix:ui";
import { correctSummary, correctText, nameMatcher } from "./correction.ts";

const sourceSlot = "call_note";
const { role, settings } = await tedix.call("context");
const { copy, summarySlots } = settings;
const canEdit = role === "owner" || role === "build";
const { el } = ui;
const status = ui.status("");
const sourceInfo = el("section");
const results = el("section", { class: "follow-up-results" });
const nameInput = (label) =>
	el(
		"label",
		{},
		label,
		el("input", {
			attrs: { type: "text", maxlength: "120", required: "", translate: "no" },
		}),
	);
const from = nameInput(copy.beforeName);
const to = nameInput(copy.afterName);
const previewButton = el("button", {
	class: "tx-button tx-primary",
	text: copy.preview,
	attrs: { type: "submit" },
});
const form = el(
	"form",
	{
		on: {
			submit: (event) => {
				event.preventDefault();
				void preview();
			},
			input: () => {
				results.replaceChildren();
				status.textContent = "";
			},
		},
	},
	from,
	to,
	previewButton,
);
const main = el(
	"main",
	{ class: "call-follow-ups" },
	el("h1", { text: copy.title }),
	el("p", { text: copy.intro }),
	sourceInfo,
	form,
	status,
	results,
);

document.head.append(
	el("style", {
		text: `
	.call-follow-ups { max-width: 60rem; margin: auto; padding: 1rem; display: grid; gap: 1rem; overflow-wrap: anywhere; }
	.call-follow-ups :is(h1,h2,h3,p,dl,dd) { margin: 0; }
	.call-follow-ups :is(form,section,article) { display: grid; gap: .75rem; min-width: 0; }
	.call-follow-ups form { grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); align-items: end; }
	.call-follow-ups label { display: grid; gap: .25rem; }
	.call-follow-ups input[type=text] { box-sizing: border-box; width: 100%; min-height: 44px; padding: .5rem; font: inherit; color: var(--tedix-fg, CanvasText); background: var(--tedix-bg, Canvas); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
	.call-follow-ups button { min-width: 44px; min-height: 44px; justify-self: start; }
	.call-follow-ups article { padding: 1rem; background: var(--tedix-surface, Canvas); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
	.call-follow-ups dl { display: grid; gap: .5rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); }
	.call-follow-ups dl > div { padding: .5rem; min-width: 0; background: var(--tedix-muted, Canvas); }
	.call-follow-ups dd { white-space: pre-wrap; }
	.call-follow-ups label:has(input[type=checkbox]) { display: flex; align-items: center; min-height: 44px; gap: .5rem; }
`,
	}),
);
document.getElementById("app").replaceChildren(main);

const read = (slot) =>
	tedix.call("outputs.readRevision", { slot, fresh: true });
const open = (label, url) =>
	ui.button(
		label,
		() => {
			void tedix.call("app.openLink", { url, newTab: true }).catch(() => {
				status.textContent = copy.loadFailed;
			});
		},
		{ variant: "quiet" },
	);

let busy = false;

async function preview() {
	if (busy) return;
	results.replaceChildren();
	const before = from.querySelector("input").value.trim();
	const after = to.querySelector("input").value.trim();
	if (!before || !after || before === after) {
		status.textContent = copy.invalid;
		return;
	}
	busy = form.inert = true;
	status.textContent = copy.loading;
	try {
		const source = await read(sourceSlot);
		if (source.revision.content.kind !== "document")
			throw new Error("document");
		const args = { slot: sourceSlot, sourceDocumentId: source.output.id };
		const matcher = nameMatcher(before, after);
		const [summaries, tasks] = await Promise.all([
			Promise.all(
				[...new Set(summarySlots)].map(async (slot) => ({
					slot,
					...(await read(slot)),
				})),
			),
			tedix.call("work.documentTasks.readLinked", args),
		]);
		const seen = new Set([source.output.id]);
		const summaryChanges = summaries.flatMap(({ slot, output, revision }) => {
			if (output.id === source.output.id) throw new Error("source binding");
			if (seen.has(output.id)) return [];
			seen.add(output.id);
			const { changes, content } = correctSummary(
				revision.content,
				matcher,
				after,
			);
			return changes.length
				? [
						{
							title: output.title,
							kind: copy.summary,
							link: open(copy.openSummary, `/outputs/${output.id}`),
							changes,
							blocked: revision.content.suggested
								? copy.suggestions
								: undefined,
							save: () =>
								tedix.call("outputs.replace", {
									slot,
									expectedRevision: revision.revision,
									expectedRevisionId: revision.id,
									content,
								}),
						},
					]
				: [];
		});
		const taskChanges = tasks.flatMap((task) => {
			const changes = [];
			const fields = {};
			for (const [key, label] of [
				["title", copy.taskTitle],
				["description", copy.taskDescription],
			]) {
				if (!task[key]) continue;
				const corrected = correctText(task[key], matcher, after);
				if (corrected === task[key]) continue;
				fields[key] = corrected;
				changes.push({ label, before: task[key], after: corrected });
			}
			return changes.length
				? [
						{
							title: task.title,
							kind: copy.task,
							link: open(copy.openTask, `/work/items/${task.id}`),
							changes,
							save: () =>
								tedix.call("work.documentTasks.updateLinked", {
									...args,
									task: {
										id: task.id,
										expectedWorkItemVersion: task.version,
										...fields,
									},
								}),
						},
					]
				: [];
		});
		sourceInfo.replaceChildren(
			el(
				"p",
				{},
				`${copy.sourceVersion} ${source.revision.revision} · `,
				el("span", { text: source.output.title, attrs: { translate: "no" } }),
			),
			open(copy.original, `/outputs/${source.output.id}`),
		);
		renderReview([...summaryChanges, ...taskChanges]);
	} catch {
		status.textContent = copy.loadFailed;
	} finally {
		busy = form.inert = false;
	}
}

function renderReview(rows) {
	status.textContent = rows.length
		? canEdit
			? ""
			: copy.readOnly
		: copy.empty;
	if (!rows.length) return;
	results.append(el("h2", { text: copy.review }));
	const selectable = [];
	const confirm = ui.button(
		copy.confirm,
		() => void saveSelected(selectable, confirm),
		{ variant: "primary" },
	);
	for (const row of rows) {
		const result = ui.status(row.blocked ?? "");
		const choice = el("input", {
			attrs: { type: "checkbox", checked: "" },
			on: {
				change: () => {
					confirm.disabled = !selectable.some(({ choice }) => choice.checked);
				},
			},
		});
		const heading = el("h3", { text: row.title, attrs: { translate: "no" } });
		const card = el(
			"article",
			{},
			el("p", { text: row.kind }),
			heading,
			row.link,
		);
		for (const change of row.changes) {
			if (change.label) card.append(el("p", { text: change.label }));
			card.append(
				el(
					"dl",
					{},
					el(
						"div",
						{},
						el("dt", { text: copy.before }),
						el("dd", { text: change.before, attrs: { translate: "no" } }),
					),
					el(
						"div",
						{},
						el("dt", { text: copy.after }),
						el("dd", { text: change.after, attrs: { translate: "no" } }),
					),
				),
			);
		}
		if (canEdit && !row.blocked) {
			selectable.push({ choice, result, save: row.save });
			card.append(el("label", {}, choice, copy.include));
		}
		card.append(result);
		results.append(card);
	}
	if (selectable.length) results.append(confirm);
}

async function saveSelected(rows, confirm) {
	if (busy) return;
	busy = form.inert = true;
	confirm.disabled = true;
	const selected = rows.filter(({ choice }) => choice.checked);
	for (const { choice } of rows) choice.disabled = true;
	status.textContent = copy.saving;
	try {
		const saved = await Promise.allSettled(
			selected.map(async ({ save, result }) => {
				try {
					await save();
					result.textContent = copy.rowSaved;
				} catch (error) {
					result.textContent =
						error.code === "revision_conflict"
							? copy.rowStale
							: error.code === "not_permitted"
								? copy.rowDenied
								: copy.rowFailed;
					throw error;
				}
			}),
		);
		status.textContent = saved.every((item) => item.status === "fulfilled")
			? copy.saved
			: copy.partial;
	} finally {
		busy = form.inert = false;
	}
}
