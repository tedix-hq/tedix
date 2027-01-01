import { ui } from "tedix:ui";
import { linkDocuments, reviewPassages, updatePassage } from "./passages.js";

const sourceSlot = "translation_source";
const targetSlot = "translation_copy";
const { role, settings } = await tedix.call("context");
const { copy, sourceLanguage, copyLanguage } = settings;
const canEdit = role === "owner" || role === "build";
const { el } = ui;
const status = ui.status("");
const identity = el("p", { attrs: { translate: "no" } });
const rows = el("section", { class: "review-rows" });
const refresh = ui.button(
	copy.reload,
	() =>
		run(() => {
			drafts.clear();
			return load();
		}),
	{ variant: "quiet" },
);
let loaded;
let busy = false;
const drafts = new Map();

const format = (text, values) =>
	text.replace(/\{(\w+)\}/g, (placeholder, key) => values[key] ?? placeholder);

document.head.append(
	el("style", {
		text: `
		.translation-review { max-width: 62rem; margin: auto; padding: 1rem; display: grid; gap: 1rem; overflow-wrap: anywhere; }
		.translation-review :is(h1,h2,p,dl,dd) { margin: 0; }
		.translation-review button { min-height: 44px; min-width: 44px; justify-self: start; }
		.review-rows, .review-rows form { display: grid; min-width: 0; gap: .75rem; }
		.review-rows label { display: grid; gap: .3rem; }
		.review-rows :is(input,textarea) { box-sizing: border-box; width: 100%; min-height: 44px; padding: .6rem; border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); color: var(--tedix-fg, CanvasText); background: var(--tedix-bg, Canvas); font: inherit; }
		.review-rows input { max-width: 12rem; }
		.review-rows textarea { resize: vertical; }
		.review-card { display: grid; gap: .75rem; padding: 1rem; border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); background: var(--tedix-surface, Canvas); }
		.review-card dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: .75rem; }
		.review-card dl > div { min-width: 0; padding: .65rem; background: var(--tedix-muted, Canvas); border-radius: var(--tedix-radius, .5rem); }
		.review-card dt { color: var(--tedix-muted-fg, GrayText); font-weight: 600; }
		`,
	}),
);
document
	.getElementById("app")
	.replaceChildren(
		el(
			"main",
			{ class: "translation-review" },
			el("h1", { text: copy.title }),
			el("p", { text: copy.intro }),
			identity,
			refresh,
			status,
			rows,
		),
	);

function read(slot, revision) {
	return tedix.call("outputs.readRevision", {
		slot,
		revision,
		fresh: revision === undefined,
	});
}

function replace(target, content) {
	return tedix.call("outputs.replace", {
		slot: targetSlot,
		expectedRevision: target.revision,
		expectedRevisionId: target.id,
		content,
	});
}

async function run(action) {
	if (busy) return;
	busy = true;
	refresh.disabled = true;
	rows.inert = true;
	try {
		await action();
	} finally {
		busy = false;
		refresh.disabled = false;
		rows.inert = false;
	}
}

async function load(message = "") {
	status.textContent = copy.loading;
	try {
		const [sourceFile, targetFile] = await Promise.all([
			read(sourceSlot),
			read(targetSlot),
		]);
		const { revision: source } = sourceFile;
		const { revision: target } = targetFile;
		const savedLink = target.content.translationReview;
		const link =
			savedLink?.targetOutputId === target.outputId ? savedLink : undefined;
		if (
			source.content.kind !== "document" ||
			source.content.file ||
			target.content.kind !== "document" ||
			target.content.file ||
			source.outputId === target.outputId ||
			(link && link.sourceOutputId !== source.outputId)
		)
			throw new Error("pair");
		identity.textContent = format(copy.documents, {
			source: sourceFile.output.title,
			target: targetFile.output.title,
		});
		loaded = { source, target };
		if (!link) {
			renderLink(source, target);
			return;
		}
		const versions = new Set([
			link.sourceRevision,
			...link.reviewed.map((entry) => entry.sourceRevision),
		]);
		const [entries, targetBase] = await Promise.all([
			Promise.all(
				[...versions].map(async (version) => [
					version,
					version === source.revision
						? source
						: (await read(sourceSlot, version)).revision,
				]),
			),
			read(targetSlot, link.targetRevision),
		]);
		const revisions = new Map(entries);
		const affected = reviewPassages(
			source,
			target,
			revisions.get(link.sourceRevision),
			targetBase.revision,
			revisions,
		);
		renderReview(source, target, link, affected);
		status.textContent = message;
	} catch (error) {
		loaded = undefined;
		rows.replaceChildren();
		status.textContent = readError(error);
	}
}

function readError(error) {
	if (error.message === "layout") return copy.layout;
	if (error.message === "pair" || error.message === "document")
		return copy.wrongPair;
	return copy.loadFailed;
}

function renderLink(source, target) {
	status.textContent = canEdit ? copy.noLink : copy.readOnly;
	if (!canEdit) return rows.replaceChildren();
	const version = el("input", {
		attrs: {
			type: "number",
			required: true,
			min: 1,
			max: source.revision,
			step: 1,
		},
	});
	const form = el(
		"form",
		{},
		el("label", {}, copy.baseline, version),
		el("button", {
			text: copy.link,
			class: "tx-button tx-button-primary",
			attrs: { type: "submit" },
		}),
	);
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		void run(async () => {
			try {
				const number = version.valueAsNumber;
				const original =
					number === source.revision
						? source
						: (await read(sourceSlot, number)).revision;
				await replace(target, {
					...target.content,
					parseMarkdown: false,
					translationReview: linkDocuments(original, target),
				});
				await load(copy.linked);
				refresh.focus();
			} catch (error) {
				status.textContent =
					error.code === "revision_conflict" ? copy.stale : readError(error);
			}
		});
	});
	rows.replaceChildren(form);
}

function detail(label, text, language) {
	return el(
		"div",
		{},
		el("dt", { text: label }),
		el("dd", {
			text,
			attrs: { lang: language, translate: "no" },
		}),
	);
}

function renderReview(source, target, link, affected) {
	const count = affected.length;
	rows.replaceChildren(
		el("p", {
			text: format(copy.version, {
				baseline: link.sourceRevision,
				latest: source.revision,
			}),
		}),
		el("h2", {
			text:
				count === 0
					? copy.current
					: count === 1
						? copy.one
						: format(copy.many, { count }),
		}),
		...affected.map((passage) => renderPassage(source, target, passage)),
	);
	if (count && (!canEdit || target.content.suggested))
		rows.append(el("p", { text: canEdit ? copy.suggestions : copy.readOnly }));
}

function renderPassage(
	source,
	target,
	{ index, before, after, translation, maxLength },
) {
	const heading = el("h3", {
		text: format(copy.passage, { position: index + 1 }),
	});
	const card = el(
		"article",
		{ class: "review-card" },
		heading,
		el(
			"dl",
			{},
			detail(copy.before, before, sourceLanguage),
			detail(copy.after, after, sourceLanguage),
			detail(copy.existing, translation, copyLanguage),
		),
	);
	if (!canEdit || target.content.suggested) return card;
	const draft = el("textarea", {
		attrs: {
			rows: 3,
			required: true,
			maxlength: maxLength,
			lang: copyLanguage,
			translate: "no",
		},
	});
	const key = JSON.stringify([source.id, target.outputId, index, translation]);
	draft.value = drafts.get(key) ?? translation;
	draft.addEventListener("input", () => {
		if (draft.value === translation) drafts.delete(key);
		else drafts.set(key, draft.value);
	});
	card.append(
		el("label", {}, copy.draft, draft),
		ui.button(
			copy.save,
			() =>
				run(async () => {
					const text = draft.value;
					if (!text.trim() || /[\r\n]/.test(text)) {
						status.textContent = copy.invalid;
						draft.focus();
						return;
					}
					try {
						const { revision: latest } = await read(sourceSlot);
						if (latest.id !== source.id) {
							status.textContent = copy.stale;
							return;
						}
						await replace(
							target,
							updatePassage(target, source.revision, index, text),
						);
						drafts.delete(key);
						await load(copy.saved);
						refresh.focus();
					} catch (error) {
						status.textContent =
							error.code === "revision_conflict" ? copy.stale : copy.saveFailed;
					}
				}),
			{ variant: "primary" },
		),
	);
	return card;
}

window.addEventListener("message", (event) => {
	if (
		event.source !== window.parent ||
		event.data?.jsonrpc !== "2.0" ||
		event.data.method !== "tedix/outputs-changed" ||
		!Array.isArray(event.data.params?.outputs) ||
		!loaded
	)
		return;
	const stale = event.data.params.outputs.some((notice) =>
		[loaded.source, loaded.target].some(
			(revision) =>
				notice.outputId === revision.outputId &&
				notice.revision > revision.revision,
		),
	);
	if (!stale || busy) return;
	if (drafts.size) status.textContent = copy.stale;
	else void run(load);
});

await run(load);
