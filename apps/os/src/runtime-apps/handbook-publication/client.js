import { ui } from "tedix:ui";

const { el, button } = ui;
const { role, settings } = await tedix.call("context");
const { copy, draftSlot, publishedSlot } = settings;
const canManage = ["owner", "build"].includes(role);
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
		.handbook-publication :is(button, input:not([type="checkbox"]), textarea, select) { min-height: 44px; max-width: 100%; }
		.handbook-publication label { display: grid; justify-items: start; gap: .3rem; margin-bottom: .75rem; }
		.handbook-publication .flag-label { display: flex; align-items: center; min-height: 44px; }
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

if (canManage) startEditor();
if (canManage || role === "use") startSectionReviews();
else main.append(el("p", { text: copy.access }));

function startSectionReviews() {
	const content = el("div");
	const refresh = button(copy.refreshSections, () => load());
	main.append(
		el(
			"section",
			{},
			el("h2", { text: canManage ? copy.sectionReviews : copy.myReviews }),
			refresh,
			content,
		),
	);
	void load();

	async function load() {
		refresh.disabled = true;
		error.textContent = "";
		try {
			render(await call("sectionReviews", {}));
		} catch (cause) {
			content.replaceChildren();
			error.textContent = actionError(cause);
		} finally {
			refresh.disabled = false;
		}
	}

	function render({ sections, owners }) {
		const assigned = sections.filter(({ review }) => review);
		content.replaceChildren(
			assigned.length
				? el(
						"ul",
						{},
						...assigned.map(({ title, review }) => {
							const details = [review.ownerName, review.reviewDate];
							if (review.overdue) details.push(copy.overdue);
							if (review.flagged) details.push(copy.flagged);
							return el(
								"li",
								{},
								el("strong", { text: title }),
								` — ${details.join(" · ")}`,
							);
						}),
					)
				: el("p", { text: copy.noAssignments }),
		);
		if (!canManage) return;
		if (!sections.length || !owners?.length) {
			content.append(
				el("p", { text: !sections.length ? copy.addHeadings : copy.addOwners }),
			);
			return;
		}
		const section = el(
			"select",
			{},
			...sections.map(({ key, title }) =>
				el("option", { attrs: { value: key }, text: title }),
			),
		);
		const owner = el(
			"select",
			{ attrs: { required: true } },
			el("option", { attrs: { value: "" }, text: copy.chooseOwner }),
			...owners.map(({ id, name }) =>
				el("option", { attrs: { value: id }, text: name }),
			),
		);
		const date = el("input", { attrs: { type: "date", required: true } });
		const flagged = el("input", { attrs: { type: "checkbox" } });
		const form = el("form");
		const save = button(copy.saveSection, () => form.requestSubmit(), {
			variant: "primary",
		});
		const selected = () => sections.find(({ key }) => key === section.value);
		const showAssignment = () => {
			const { review } = selected();
			owner.value = owners.some(({ id }) => id === review?.ownerId)
				? review.ownerId
				: "";
			date.value = review?.reviewDate ?? "";
			flagged.checked = review?.flagged ?? false;
		};
		section.addEventListener("change", showAssignment);
		form.append(
			el("label", {}, copy.section, section),
			el("label", {}, copy.reviewOwner, owner),
			el("label", {}, copy.reviewDate, date),
			el("label", { class: "flag-label" }, flagged, copy.flagSection),
			save,
		);
		form.addEventListener("submit", async (event) => {
			event.preventDefault();
			if (save.disabled) return;
			save.disabled = true;
			refresh.disabled = true;
			error.textContent = "";
			status.textContent = "";
			try {
				const current = selected();
				const result = await call("saveSectionReview", {
					sectionKey: current.key,
					ownerId: owner.value,
					reviewDate: date.value,
					flagged: flagged.checked,
					expectedVersion: current.review?.version ?? null,
				});
				await load();
				refresh.focus();
				if (result.status === "saved") status.textContent = copy.sectionSaved;
				else error.textContent = copy.sectionChanged;
			} catch (cause) {
				error.textContent = actionError(cause);
			} finally {
				save.disabled = false;
				refresh.disabled = false;
			}
		});
		showAssignment();
		content.append(form);
	}
}

function startEditor() {
	const summary = el("textarea", {
		attrs: { required: true, maxlength: 1000, rows: 3 },
	});
	const passage = el("textarea", {
		attrs: { required: true, maxlength: 400, rows: 2 },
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
		el("label", {}, el("span", { text: copy.changedPassage }), passage),
		el("label", {}, el("span", { text: copy.effectiveDate }), date),
		reviewButton,
	);
	const links = el(
		"div",
		{ class: "actions" },
		open(draftSlot, copy.openDraft),
		open(publishedSlot, copy.openPublished),
	);
	main.append(
		form,
		preview,
		el("p", { text: copy.followHelp }),
		el("p", { text: copy.shareHelp }),
		links,
	);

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
				passage: passage.value,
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
			el(
				"p",
				{},
				el("strong", {
					text: `${review.readerNotice.removed ? copy.removedPassage : copy.inboxPassage}: `,
				}),
				review.readerNotice.passage,
			),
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
	return [
		"access",
		"invalid",
		"invalidPassage",
		"invalidSection",
		"exportRestricted",
	].reduce(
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
