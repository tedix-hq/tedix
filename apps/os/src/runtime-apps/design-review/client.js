import { ui } from "tedix:ui";

const { el } = ui;
const { settings } = await tedix.call("context");
const { copy } = settings;
const app = document.getElementById("app");
const status = ui.status(copy.loading);
const error = ui.alert("");
const files = el("nav", {
	class: "actions",
	attrs: { "aria-label": copy.files },
});
const preview = el("section", {
	class: "panel stack",
	attrs: { "aria-label": copy.preview, tabindex: "-1" },
});
const queue = el("section", {
	class: "panel stack",
	attrs: { "aria-label": copy.feedback },
});
const comment = el("textarea", { attrs: { rows: "3", maxlength: "1000" } });
let packet;
let selected;
let source;
let anchor;
let corner;
let commentId = crypto.randomUUID();
let busy = false;

document.head.append(
	el("style", {
		text: `
	.design-review { box-sizing: border-box; display: grid; gap: 1rem; max-width: 78rem; margin: auto; padding: clamp(.75rem, 3vw, 1.5rem); overflow-wrap: anywhere; }
	.design-review :is(h1, h2, h3, p) { margin: 0; }
	.design-review .layout { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap: 1rem; align-items: start; }
	.design-review .stack { display: grid; gap: .75rem; min-width: 0; }
	.design-review .panel { padding: 1rem; border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); background: var(--tedix-surface, Canvas); }
	.design-review .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
	.design-review button, .design-review summary { min-height: 44px; }
	.design-review label { display: grid; gap: .25rem; min-width: 0; }
	.design-review :is(input, textarea) { box-sizing: border-box; width: 100%; min-height: 44px; min-width: 0; padding: .5rem; color: var(--tedix-fg, CanvasText); background: var(--tedix-bg, Canvas); border: 1px solid var(--tedix-border, GrayText); border-radius: .375rem; font: inherit; }
	.design-review .image { position: relative; display: block; width: fit-content; max-width: 100%; margin: auto; }
	.design-review .image img { display: block; max-width: 100%; max-height: 52vh; object-fit: contain; }
	.design-review .image.editable { cursor: crosshair; }
	.design-review .box { position: absolute; box-shadow: 0 0 0 2px var(--tedix-on-primary, Canvas); border: 2px solid var(--tedix-primary, Highlight); box-sizing: border-box; pointer-events: none; }
	.design-review .box.corner { width: 0; height: 0; }
	.design-review .passage { white-space: pre-wrap; }
	.design-review mark { background: var(--tedix-primary, Highlight); color: var(--tedix-on-primary, HighlightText); }
	.design-review .point { border-top: 1px solid var(--tedix-border, GrayText); padding-top: .75rem; }
	.design-review .meta { color: var(--tedix-muted-fg, GrayText); }
	.design-review .coords { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .5rem; }
	@media (max-width: 46rem) { .design-review .layout { grid-template-columns: minmax(0, 1fr); } }
`,
	}),
);

function label(text, control) {
	return el("label", {}, el("span", { text }), control);
}

const button = (text, onClick, options) => ui.button(text, onClick, options);
const heading = (tag, text) => el(tag, { text });
const meta = (text) => el("p", { class: "meta", text });
const ver = (revision) => `${copy.version} ${revision}`;

async function call(method, input) {
	const result = await tedix.call("app.call", {
		method,
		args: input ? [input] : [],
	});
	if (result.error) throw new Error(result.error);
	return result;
}

async function run(action) {
	if (busy) return;
	busy = true;
	error.textContent = "";
	status.textContent = copy.loading;
	try {
		await action();
		status.textContent = "";
	} catch (cause) {
		status.textContent = "";
		error.textContent = Object.hasOwn(copy.errors, cause.message)
			? copy.errors[cause.message]
			: copy.errors.failed;
	} finally {
		busy = false;
	}
}

async function open(
	file,
	revision = file.revision,
	selection = null,
	focus = false,
) {
	const loaded = revision
		? await call("read", { slot: file.slot, revision })
		: null;
	selected = { ...file, shown: revision };
	source = loaded;
	anchor = selection;
	corner = null;
	renderFiles();
	renderPreview();
	if (focus) {
		preview.focus({ preventScroll: true });
		preview.scrollIntoView({ block: "start" });
	}
}

async function refresh() {
	packet = await call("list");
	const file =
		packet.files.find(({ slot }) => slot === selected?.slot) ?? packet.files[0];
	const canKeep =
		selected?.slot === file.slot && selected.revision === file.revision;
	await open(
		file,
		canKeep ? selected.shown : file.revision,
		canKeep ? anchor : null,
	);
	renderQueue();
}

function renderFiles() {
	files.replaceChildren(
		...packet.files.map((file) => {
			const item = button(file.name, () => run(() => open(file)));
			item.setAttribute("aria-pressed", String(file.slot === selected.slot));
			return item;
		}),
	);
}

function coordinates(onSelect) {
	const entries = Object.entries(copy.coordinates);
	const fields = Object.fromEntries(
		entries.map(([key]) => [
			key,
			el("input", {
				attrs: { type: "number", min: "0", max: "100", step: "0.01" },
			}),
		]),
	);
	const details = el(
		"details",
		{},
		el("summary", { text: copy.enterCoordinates }),
		el(
			"div",
			{ class: "coords" },
			...entries.map(([key, text]) => label(text, fields[key])),
		),
		button(copy.selectRegion, () => {
			const values = Object.fromEntries(
				entries.map(([key]) => [
					key,
					Math.round(fields[key].valueAsNumber * 100),
				]),
			);
			if (
				Object.values(values).some(
					(value) => !Number.isFinite(value) || value < 0,
				) ||
				values.width < 1 ||
				values.height < 1 ||
				values.x + values.width > 10000 ||
				values.y + values.height > 10000
			) {
				caption.textContent = copy.errors.invalid;
				return;
			}
			caption.textContent = "";
			onSelect(values);
		}),
	);
	const caption = ui.status("");
	details.append(caption);
	return details;
}

function imagePreview(editable, setSelection) {
	const image = el("img", {
		attrs: {
			src: `data:${source.mime};base64,${source.body}`,
			alt: selected.name,
		},
	});
	const picture = el(
		"div",
		{ class: `image${editable ? " editable" : ""}` },
		image,
	);
	const marker = el("span", { attrs: { "aria-hidden": "true" } });
	picture.append(marker);
	const draw = () => {
		const target = anchor ?? corner;
		marker.className = `box${anchor ? "" : " corner"}`;
		marker.hidden = !target;
		if (target) {
			marker.style.left = `${target.x / 100}%`;
			marker.style.top = `${target.y / 100}%`;
			marker.style.width = `${(target.width ?? 0) / 100}%`;
			marker.style.height = `${(target.height ?? 0) / 100}%`;
		}
	};
	draw();
	image.addEventListener("error", () => {
		error.textContent = copy.errors.image;
	});
	const select = (region) => {
		corner = null;
		setSelection(region);
		draw();
	};
	if (editable) {
		image.draggable = false;
		image.addEventListener("click", (event) => {
			const bounds = image.getBoundingClientRect();
			const position = (value) =>
				Math.round(Math.max(0, Math.min(1, value)) * 10000);
			const x = position((event.clientX - bounds.left) / bounds.width);
			const y = position((event.clientY - bounds.top) / bounds.height);
			if (!corner) {
				corner = { x, y };
				setSelection(null);
				draw();
				return;
			}
			if (corner.x === x || corner.y === y) return;
			select({
				x: Math.min(corner.x, x),
				y: Math.min(corner.y, y),
				width: Math.abs(corner.x - x),
				height: Math.abs(corner.y - y),
			});
		});
	}
	return editable ? [picture, coordinates(select)] : [picture];
}

function textPreview(editable, setSelection) {
	if (!editable || anchor) {
		const parts = anchor
			? [
					document.createTextNode(source.body.slice(0, anchor.start)),
					el("mark", { text: source.body.slice(anchor.start, anchor.end) }),
					document.createTextNode(source.body.slice(anchor.end)),
				]
			: [document.createTextNode(source.body)];
		return [
			el("p", { class: "passage", attrs: { translate: "no" } }, ...parts),
		];
	}
	const passage = el("textarea", {
		attrs: { readonly: "", rows: "6", translate: "no" },
	});
	passage.value = source.body;
	return [
		label(copy.passage, passage),
		button(copy.selectPassage, () => {
			const { selectionStart: start, selectionEnd: end } = passage;
			const quote = source.body.slice(start, end);
			if (!quote.trim() || quote.length > 500 || !quote.isWellFormed()) {
				error.textContent = copy.errors.selection;
				return;
			}
			setSelection({ start, end, quote });
			renderPreview();
			preview.querySelector("mark")?.scrollIntoView({ block: "nearest" });
		}),
	];
}

function replacement() {
	const picture = selected.kind === "image";
	const field = picture
		? el("input", {
				attrs: { type: "file", accept: "image/png,image/jpeg,image/webp" },
			})
		: el("textarea", { attrs: { maxlength: "12000", rows: "5" } });
	const textFile = el("input", {
		attrs: { type: "file", accept: ".txt,text/plain" },
	});
	if (!picture) field.value = source?.body ?? "";
	const save = button(
		copy.saveVersion,
		() =>
			run(async () => {
				const input = { slot: selected.slot, expected: selected.revision };
				if (!picture) {
					const file = textFile.files?.[0];
					if (file && file.size > 48_000) throw new Error("textFile");
					try {
						input.text = file
							? new TextDecoder("utf-8", { fatal: true }).decode(
									await file.arrayBuffer(),
								)
							: field.value;
					} catch {
						throw new Error("textFile");
					}
					if (file && input.text.length > 12_000) throw new Error("textFile");
				} else {
					const file = field.files?.[0];
					if (
						!file ||
						file.size > 1_080_000 ||
						!["image/png", "image/jpeg", "image/webp"].includes(file.type)
					)
						throw new Error("image");
					const bitmap = await createImageBitmap(file).catch(() => {
						throw new Error("image");
					});
					bitmap.close();
					const base64 = new Uint8Array(await file.arrayBuffer()).toBase64();
					const upload = crypto.randomUUID();
					const count = Math.ceil(base64.length / 48000);
					for (let index = 0; index < count; index++) {
						await call("stageImage", {
							slot: input.slot,
							upload,
							index,
							chunk: base64.slice(index * 48000, (index + 1) * 48000),
						});
					}
					input.image = { mime: file.type, upload, count };
				}
				await call("replace", input);
				await refresh();
			}),
		{ variant: "primary" },
	);
	return el(
		"details",
		{},
		el("summary", { text: source ? copy.replace : copy.firstVersion }),
		label(picture ? copy.pictureFile : copy.copyText, field),
		picture ? null : label(copy.textFile, textFile),
		save,
	);
}

function renderPreview() {
	const current = selected.shown === selected.revision;
	const editable = Boolean(source && current);
	const selection = ui.status(anchor ? copy.selected : "");
	const post = button(
		copy.post,
		() =>
			run(async () => {
				await call("comment", {
					id: commentId,
					slot: selected.slot,
					revision: selected.shown,
					anchor,
					text: comment.value,
				});
				comment.value = "";
				commentId = crypto.randomUUID();
				anchor = null;
				await refresh();
				queue.focus({ preventScroll: true });
			}),
		{ variant: "primary", disabled: !anchor },
	);
	const setSelection = (value) => {
		error.textContent = "";
		anchor = value;
		selection.textContent = value ? copy.selected : copy.secondCorner;
		post.disabled = !value;
	};
	preview.replaceChildren(heading("h2", selected.name));
	if (!current) {
		preview.append(
			meta(`${copy.original} · ${ver(selected.shown)}`),
			button(copy.current, () =>
				run(() => open(selected, selected.revision, null, true)),
			),
		);
	} else if (source) {
		preview.append(meta(ver(selected.shown)));
	}
	if (source) {
		if (editable)
			preview.append(
				meta(source.kind === "image" ? copy.imageHint : copy.textHint),
			);
		preview.append(
			...(source.kind === "image"
				? imagePreview(editable, setSelection)
				: textPreview(editable, setSelection)),
		);
	} else {
		preview.append(
			meta(packet.designer ? copy.addFirstVersion : copy.noSource),
		);
	}
	if (editable) {
		preview.append(selection);
		if (source.kind === "text" && anchor)
			preview.append(
				button(copy.clearSelection, () => {
					anchor = null;
					renderPreview();
					preview.querySelector("textarea")?.focus();
				}),
			);
		preview.append(label(copy.comment, comment), post);
	}
	if (current && packet.designer) preview.append(replacement());
}

function renderPoint(point) {
	const file = packet.files[point.slot];
	const updated = file.revision !== point.revision;
	const actions = el(
		"div",
		{ class: "actions" },
		button(copy.openOriginal, () =>
			run(() => open(file, point.revision, point.anchor, true)),
		),
	);
	if (updated && point.mapped)
		actions.append(
			button(copy.openMapped, () =>
				run(() => open(file, file.revision, point.mapped, true)),
			),
		);
	if (packet.designer && !point.decision) {
		for (const [decision, label] of Object.entries(copy.decisions))
			actions.append(
				button(label, () =>
					run(async () => {
						await call("decide", { id: point.id, decision });
						await refresh();
						queue.focus({ preventScroll: true });
					}),
				),
			);
	}
	return el(
		"article",
		{ class: "point stack" },
		heading("h3", file.name),
		meta(
			`${point.author} · ${ver(point.revision)}${point.decision ? ` · ${copy.decided[point.decision]}` : ""}`,
		),
		point.anchor.quote
			? el("q", { text: point.anchor.quote, attrs: { translate: "no" } })
			: meta(copy.region),
		el("p", { text: point.text, attrs: { translate: "no" } }),
		updated
			? ui.tag(
					point.mapped ? copy.mapped : copy.unmapped,
					point.mapped ? "success" : "warning",
				)
			: null,
		actions,
	);
}

function renderQueue() {
	const openPoints = packet.points.filter(({ decision }) => !decision);
	const decided = packet.points.filter(({ decision }) => decision);
	queue.replaceChildren(
		heading("h2", copy.feedback),
		meta(`${copy.openPoints}: ${openPoints.length}`),
		...(openPoints.length
			? openPoints.map(renderPoint)
			: [meta(copy.noPoints)]),
	);
	if (decided.length)
		queue.append(
			el(
				"details",
				{},
				el("summary", { text: `${copy.history}: ${decided.length}` }),
				...decided.map(renderPoint),
			),
		);
}

queue.tabIndex = -1;
app.append(
	el(
		"main",
		{ class: "design-review" },
		heading("h1", copy.title),
		meta(copy.intro),
		el(
			"div",
			{ class: "actions" },
			files,
			button(copy.reload, () => run(refresh)),
		),
		status,
		error,
		el("div", { class: "layout" }, preview, queue),
	),
);
if (settings.designerId && settings.people.length) await run(refresh);
else status.textContent = copy.setup;
