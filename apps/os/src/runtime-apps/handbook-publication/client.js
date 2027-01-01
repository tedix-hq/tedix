import { ui } from "tedix:ui";

const { el, button } = ui;
const { role, settings } = await tedix.call("context");
const { copy, draftSlot, publishedSlot } = settings;
const call = (method, input) =>
	tedix.call("app.call", { method, args: [input] });
const format = (text, version) => text.replace("{version}", String(version));
const status = ui.status("");
const error = ui.alert("");
const main = el(
	"main",
	{ class: "handbook-publication" },
	el("h1", { text: copy.title }),
	status,
	error,
);
document.getElementById("app").append(main);

document.head.append(
	el("style", {
		text: `
		.handbook-publication { max-width: 46rem; margin: auto; padding: clamp(.75rem, 4vw, 1.5rem); overflow-wrap: anywhere; }
		.handbook-publication h1 { margin-top: 0; }
		.handbook-publication :is(button, input, textarea) { min-height: 44px; max-width: 100%; }
		.handbook-publication label { display: grid; justify-items: start; gap: .3rem; margin-bottom: .75rem; }
		.handbook-publication :is(input, textarea) { box-sizing: border-box; padding: .5rem; font: inherit; color: var(--tedix-fg, CanvasText); background: var(--tedix-bg, Canvas); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
		.handbook-publication textarea { width: 100%; resize: vertical; }
		.handbook-publication .actions { display: flex; flex-wrap: wrap; gap: .5rem; }
		.handbook-publication .reader-preview { padding: .75rem; border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
		.handbook-publication pre { white-space: pre-wrap; }
		.handbook-publication table { display: block; max-width: 100%; overflow-x: auto; }
		.handbook-publication [hidden] { display: none; }
		.handbook-publication [role="alert"]:empty, .handbook-publication [role="status"]:empty { display: none; }
		`,
	}),
);

if (["owner", "build"].includes(role)) startEditor();
else main.append(el("p", { text: copy.access }));

function startEditor() {
	const summary = el("textarea", {
		attrs: { required: true, maxlength: 1000, rows: 3 },
	});
	const date = el("input", { attrs: { type: "date", required: true } });
	const form = el("form");
	const reviewButton = button(copy.review, () => form.requestSubmit(), {
		variant: "primary",
	});
	const preview = el("section", { attrs: { hidden: true } });
	const open = (slot, label) =>
		button(label, async () => {
			try {
				await tedix.call("outputs.open", { slot });
			} catch {
				error.textContent = copy.failed;
			}
		});
	form.append(
		el("p", { text: copy.intro }),
		el("label", {}, el("span", { text: copy.summary }), summary),
		el("label", {}, el("span", { text: copy.effectiveDate }), date),
		reviewButton,
	);
	const links = el(
		"div",
		{ class: "actions" },
		open(draftSlot, copy.openDraft),
		open(publishedSlot, copy.openPublished),
	);
	main.append(form, preview, el("p", { text: copy.shareHelp }), links);

	function closeReview() {
		form.hidden = false;
		preview.hidden = true;
		preview.replaceChildren();
		reviewButton.focus();
	}

	form.addEventListener("submit", (event) => {
		event.preventDefault();
		void reviewSavedVersion();
	});

	async function reviewSavedVersion() {
		if (reviewButton.disabled) return;
		reviewButton.disabled = true;
		error.textContent = "";
		status.textContent = copy.loading;
		try {
			const review = await call("review", {
				summary: summary.value,
				effectiveDate: date.value,
			});
			showReview(review);
		} catch (cause) {
			error.textContent = actionError(cause);
		} finally {
			reviewButton.disabled = false;
			status.textContent = "";
		}
	}

	function showReview(review) {
		const heading = el("h2", {
			text: format(copy.version, review.version),
			attrs: { tabindex: "-1" },
		});
		const back = button(copy.back, closeReview);
		const publish = button(
			copy.confirm,
			async () => {
				publish.disabled = true;
				back.disabled = true;
				error.textContent = "";
				status.textContent = copy.publishing;
				try {
					const result = await call("publish", { token: review.token });
					closeReview();
					if (result.status === "published") {
						form.reset();
						status.textContent = format(copy.published, result.version);
					} else {
						status.textContent = "";
						error.textContent = copy.changed;
					}
				} catch (cause) {
					closeReview();
					status.textContent = "";
					error.textContent = actionError(cause);
				}
			},
			{ variant: "primary" },
		);
		preview.replaceChildren(
			heading,
			el("div", { class: "reader-preview" }, previewNode(review.body)),
			el("p", { text: copy.confirmHelp }),
			el("div", { class: "actions" }, publish, back),
		);
		form.hidden = true;
		preview.hidden = false;
		heading.focus();
	}
}

function actionError(cause) {
	const detail = `${cause.message} ${cause.detail ?? ""}`;
	return ["access", "invalid", "exportRestricted"].reduce(
		(message, key) =>
			detail === key ||
			detail.includes(`"${key}"`) ||
			detail.startsWith(`${key} `)
				? copy[key]
				: message,
		copy.failed,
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

function previewNode(node) {
	if (node.type === "text") return document.createTextNode(node.text ?? "");
	const tag =
		node.type === "heading"
			? `h${Math.min(6, Math.max(3, Number(node.attrs?.level ?? 2) + 1))}`
			: (tags[node.type] ?? "div");
	return el(tag, {}, ...(node.content ?? []).map(previewNode));
}
