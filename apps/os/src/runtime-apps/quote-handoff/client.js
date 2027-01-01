import { ui } from "tedix:ui";

const { role, settings } = await tedix.call("context");
const copy = settings.copy;
const canCreate = role === "owner" || role === "build";
const el = ui.el;
const root = document.getElementById("app");
const status = el("p", { attrs: { role: "status" } });
const alert = el("p", { attrs: { role: "alert" } });
const body = el("div", { class: "quote-body" });
const decision = el("input", {
	attrs: { id: "decision", type: "text", maxlength: "300" },
});
const tasks = el("textarea", {
	attrs: { id: "tasks", rows: "3", maxlength: "4000" },
});
const checked = el("input", { attrs: { type: "checkbox" } });
const reload = ui.button(copy.reload, () => void run("read"));
const style = el("style", {
	text: `
	#app { max-width: 68rem; margin: auto; padding: 1rem; overflow-wrap: anywhere; }
	.quote-body, .quote-form, .quote-field, .quote-line { display: grid; gap: .75rem; }
	.quote-form { max-width: 36rem; }
	.quote-links { display: flex; gap: .5rem 1rem; flex-wrap: wrap; }
	.quote-lines { display: grid; grid-template-columns: repeat(auto-fit,minmax(min(100%,16rem),1fr)); gap: .75rem; }
	.quote-line { border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); padding: .75rem; }
	.quote-line h3, dl, dd, .quote-body p { margin: 0; }
	dl div { display: flex; justify-content: space-between; gap: 1rem; }
	dt { color: var(--tedix-muted-fg, GrayText); }
	button, input, textarea { min-height: 44px; font: inherit; }
	.quote-field :is(input,textarea) { width: 100%; box-sizing: border-box; padding: .5rem;
		background: var(--tedix-bg, Canvas); color: var(--tedix-fg, CanvasText);
		border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
	.quote-confirm { display: flex; align-items: center; gap: .5rem; min-height: 44px; }
	[role=alert] { color: var(--tedix-danger, CanvasText); }
`,
});
root.append(style, el("h1", { text: copy.title }), reload, status, alert, body);

function version(title, ref) {
	return ui.button(
		`${title} ${ref.revision}`,
		() => {
			void tedix
				.call("sheet.openSource", {
					outputId: ref.outputId,
					revision: ref.revision,
				})
				.catch(() => {
					alert.textContent = copy.failed;
				});
		},
		{ variant: "quiet" },
	);
}

function render(data) {
	const { quote, price, files, figures, state } = data;
	const links = el(
		"div",
		{ class: "quote-links" },
		...(state === "review"
			? []
			: files?.order
				? [version(copy.order, files.order)]
				: []),
		version(state === "review" ? copy.reviewQuote : copy.acceptedQuote, quote),
		version(copy.price, price),
		...(files?.invoice_draft
			? [version(copy.invoice_draft, files.invoice_draft)]
			: []),
	);
	body.replaceChildren(links);
	if (state === "complete") {
		status.textContent = copy.complete;
		const orderLink = el("input", {
			attrs: {
				readonly: "",
				value: `[${copy.order}](/outputs/${files.order.outputId}?sourceVersion=${files.order.revision})`,
				"aria-label": copy.order,
			},
		});
		orderLink.addEventListener("focus", () => orderLink.select());
		body.append(
			el("p", { text: copy.backlink }),
			el("div", { class: "quote-field" }, orderLink),
		);
		return;
	}
	if (state === "pending") {
		status.textContent = copy.pending;
		if (canCreate)
			body.append(
				ui.button(copy.finish, () => void run("finish"), {
					variant: "primary",
				}),
			);
		return;
	}
	status.textContent = copy.intro;
	const amounts = (row, indexes) =>
		el(
			"dl",
			{},
			...indexes.map((i) =>
				el(
					"div",
					{},
					el("dt", { text: figures.columns[i] }),
					el("dd", { text: row[i] }),
				),
			),
		);
	body.append(
		el(
			"article",
			{ class: "quote-line" },
			el("h3", { text: figures.total[0] }),
			amounts(figures.total, [1, 6, 7, 8]),
		),
		el(
			"div",
			{ class: "quote-lines" },
			...figures.rows.map((row) =>
				el(
					"article",
					{ class: "quote-line" },
					el("h3", { text: row[0] }),
					amounts(
						row,
						[1, 2, 3, 4, 5, 6, 7, 8].filter((index) => row[index]),
					),
				),
			),
		),
	);
	if (!canCreate) return;
	const create = ui.button(
		copy.accept,
		() => {
			if (!checked.checked) return;
			try {
				const decisionId = decision.value.trim()
					? recordId(decision.value, "interactions")
					: "";
				const deliveryTaskIds = tasks.value
					.split("\n")
					.filter((line) => line.trim())
					.map((line) => recordId(line, "items"));
				void run("accept", {
					quoteRevisionId: quote.revisionId,
					priceRevisionId: price.revisionId,
					decisionId,
					deliveryTaskIds,
				});
			} catch {
				alert.textContent = copy.invalidLinks;
			}
		},
		{ variant: "primary", disabled: !checked.checked },
	);
	checked.onchange = () => {
		create.disabled = !checked.checked;
	};
	body.append(
		el(
			"div",
			{ class: "quote-form" },
			el("label", { class: "quote-field" }, copy.decisionInput, decision),
			el("label", { class: "quote-field" }, copy.deliveryInput, tasks),
			el("label", { class: "quote-confirm" }, checked, copy.confirm),
			create,
		),
	);
}

function recordId(input, kind) {
	const value = input.trim();
	const url = new URL(value, "https://workspace.invalid");
	const match = /^\/work\/(items|interactions)\/([0-9a-f-]{36})$/i.exec(
		url.pathname,
	);
	if (
		match?.[1] !== kind ||
		(!value.startsWith("/work/") && !["https:", "http:"].includes(url.protocol))
	)
		throw new Error("invalidLinks");
	return match[2];
}

let busy = false;
async function run(method, args) {
	if (busy) return;
	busy = true;
	reload.disabled = true;
	body.inert = true;
	alert.textContent = "";
	status.textContent = method === "read" ? copy.loading : copy.saving;
	try {
		render(await tedix.call("app.call", { method, args: args ? [args] : [] }));
	} catch (error) {
		checked.checked = false;
		checked.dispatchEvent(new Event("change"));
		status.textContent = "";
		alert.textContent = Object.hasOwn(copy, error.detail ?? error.message)
			? copy[error.detail ?? error.message]
			: copy.failed;
	} finally {
		busy = false;
		body.inert = false;
		reload.disabled = false;
	}
}

await run("read");
