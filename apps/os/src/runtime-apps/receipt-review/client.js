import { ui } from "tedix:ui";

const { el } = ui;
const { settings } = await tedix.call("context");
const trip = settings.trip;
const call = (method, input) =>
	tedix.call("app.call", { method, args: [input] });
const uploadCache = new WeakMap();
const messages = {
	pending: "Needs review",
	requested: "Correction requested",
	replied: "Reply ready to match",
	reviewed: "Reviewed",
	excluded: "Excluded as a copy",
};

document.head.append(
	el("style", {
		text: `
	.receipt-review { max-width: 66rem; margin: auto; padding: clamp(.75rem, 3vw, 1.5rem); display: grid; gap: 1rem; overflow-wrap: anywhere; }
	.receipt-review :is(h1, h2, h3, p, ul, dl, dd) { margin: 0; }
	.receipt-review .stack { display: grid; gap: .75rem; min-width: 0; }
	.receipt-review .bar { display: flex; flex-wrap: wrap; gap: .5rem .75rem; align-items: center; justify-content: space-between; }
	.receipt-review .fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 10rem), 1fr)); gap: .75rem; }
	.receipt-review .panel { padding: 1rem; border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); background: var(--tedix-surface, Canvas); }
	.receipt-review .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 25rem), 1fr)); gap: .75rem; align-items: start; }
	.receipt-review label { display: grid; gap: .25rem; min-width: 0; }
	.receipt-review :is(input:not([type=checkbox]), textarea, select) { box-sizing: border-box; min-width: 0; width: 100%; min-height: 44px; padding: .5rem; border: 1px solid var(--tedix-border, GrayText); border-radius: .375rem; background: var(--tedix-bg, Canvas); color: var(--tedix-fg, CanvasText); font: inherit; }
	.receipt-review fieldset { margin: 0; min-width: 0; }
	.receipt-review label.share { min-height: 44px; display: flex; align-items: center; gap: .5rem; }
	.receipt-review textarea { resize: vertical; }
	.receipt-review button { min-height: 44px; max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
	.receipt-review button[type=submit] { padding-inline: .9rem; border: 1px solid transparent; border-radius: .5rem; background: var(--tedix-primary, ButtonText); color: var(--tedix-on-primary, ButtonFace); font: inherit; cursor: pointer; }
	.receipt-review button[type=submit]:disabled { opacity: .65; cursor: wait; }
	.receipt-review .actions { display: flex; flex-wrap: wrap; gap: .5rem; align-items: start; }
	.receipt-review .metric { font-size: 1.3rem; font-weight: 650; font-variant-numeric: tabular-nums; }
	.receipt-review .muted { color: var(--tedix-muted-fg, GrayText); }
	.receipt-review .notice { padding: .75rem; background: var(--tedix-muted, Canvas); border-radius: .375rem; }
	.receipt-review summary { cursor: pointer; padding-block: .5rem; }
`,
	}),
);

const totals = el("section", {
	class: "stack",
	attrs: { "aria-label": "Reviewed totals" },
});
const list = el("div", { class: "cards" });
const pagination = el("nav", {
	class: "actions",
	attrs: { "aria-label": "Receipt pages" },
});
const feedback = ui.status("");
const intake = el("section", { class: "panel stack" });
const queueTitle = el("h2");
document.getElementById("app").replaceChildren(
	el(
		"main",
		{ class: "receipt-review" },
		el("h1", { text: settings.title }),
		intake,
		totals,
		el(
			"section",
			{ class: "stack" },
			el(
				"div",
				{ class: "bar" },
				queueTitle,
				ui.button("Refresh receipts", () => load(), { variant: "quiet" }),
			),
			feedback,
			list,
			pagination,
		),
	),
);

let offset = 0;
let loadVersion = 0;
let editingRow;
let working = false;
let labelId = 0;

function label(name, input) {
	const id = `receipt-label-${++labelId}`;
	input.setAttribute("aria-labelledby", id);
	return el("label", {}, el("span", { text: name, attrs: { id } }), input);
}

function input(attrs = {}) {
	return el("input", { attrs });
}

function select(options, placeholder) {
	return el(
		"select",
		{ attrs: { required: "" } },
		el("option", { text: placeholder, attrs: { value: "" } }),
		...options.map(({ value, label }) =>
			el("option", { text: label, attrs: { value } }),
		),
	);
}

function splitFields() {
	if (!trip) return null;
	const payer = select(
		trip.people.map((name) => ({ value: name, label: name })),
		"Choose a traveller",
	);
	const shares = trip.people.map((name) => ({
		name,
		checkbox: input({ type: "checkbox" }),
	}));
	const rate = input({
		inputmode: "decimal",
		value: "1",
		required: "",
		pattern: "[0-9]{1,6}([.][0-9]{1,6})?",
	});
	return {
		fields: el(
			"div",
			{ class: "stack" },
			el(
				"div",
				{ class: "fields" },
				label("Paid by", payer),
				label(`Rate (${trip.currency} per receipt currency unit)`, rate),
			),
			el(
				"fieldset",
				{ class: "fields" },
				el("legend", { text: "Shared equally by" }),
				...shares.map(({ name, checkbox }) =>
					el("label", { class: "share" }, checkbox, el("span", { text: name })),
				),
			),
		),
		read: () => ({
			payer: payer.value,
			shares: shares
				.filter(({ checkbox }) => checkbox.checked)
				.map(({ name }) => name),
			rate: rate.value,
		}),
	};
}

function photoInput(required) {
	return input({
		type: "file",
		accept: "image/jpeg,image/png,image/webp,image/gif,image/avif",
		capture: "environment",
		...(required ? { required: "" } : {}),
	});
}

function detailFields(value = {}) {
	const merchant = input({ maxlength: 120, value: value.merchant ?? "" });
	const date = input({
		type: "date",
		min: "0001-01-01",
		max: "9999-12-31",
		value: value.date ?? "",
	});
	const amount = input({
		inputmode: "decimal",
		pattern: "-?[0-9]{1,12}([.][0-9]{1,6})?",
		value: value.amount ?? "",
	});
	const currency = input({
		maxlength: 3,
		pattern: "[A-Za-z]{3}",
		placeholder: "EUR",
		value: value.currency ?? "",
	});
	return {
		fields: el(
			"div",
			{ class: "fields" },
			label("Merchant", merchant),
			label("Receipt date", date),
			label("Amount", amount),
			label("Currency code", currency),
		),
		read: () => ({
			merchant: merchant.value,
			date: date.value,
			amount: amount.value,
			currency: currency.value,
		}),
	};
}

async function upload(input) {
	const file = input.files[0];
	if (!file) return null;
	const earlier = uploadCache.get(input);
	if (earlier?.file === file) return earlier.saved;
	const saved = await tedix.call("workspaceFiles.uploadPhoto", file);
	uploadCache.set(input, { file, saved });
	return saved;
}

function errorText(error) {
	if (error?.code === "too_large") return "Choose a photo up to 20 MiB.";
	if (error?.code === "bad_arguments")
		return "Choose a JPG, PNG, WebP, GIF or AVIF photo.";
	if (error?.code === "not_permitted")
		return "The workspace could not allow this action. Check your access and try again.";
	return (
		error?.detail ||
		error?.message ||
		"The receipt could not be saved. Try again."
	);
}

async function perform(status, run, button) {
	if (working) return;
	working = true;
	if (button) button.disabled = true;
	status.textContent = "Saving…";
	try {
		await run();
		editingRow = undefined;
		await load();
		status.textContent = "Saved.";
		feedback.textContent = "Saved.";
	} catch (error) {
		status.textContent = errorText(error);
	} finally {
		working = false;
		if (button) button.disabled = false;
	}
}

function form(label, status, run, ...fields) {
	const button = el("button", { attrs: { type: "submit" }, text: label });
	return el(
		"form",
		{
			class: "stack",
			on: {
				submit: (event) => {
					event.preventDefault();
					void perform(status, run, button);
				},
			},
		},
		...fields,
		el("div", { class: "actions" }, button, status),
	);
}

function showIntake() {
	const contributor = input({
		required: "",
		maxlength: 80,
		autocomplete: "name",
	});
	const photo = photoInput(true);
	const details = detailFields();
	const split = splitFields();
	const status = ui.status("");
	const send = form(
		trip ? "Save receipt" : "Send receipt",
		status,
		async () => {
			const allocation = split?.read();
			if (allocation && !allocation.shares.length)
				throw new Error("Choose at least one person who shares the receipt.");
			const submitted = {
				contributor: allocation?.payer ?? contributor.value,
				details: details.read(),
				...(allocation && { split: allocation }),
			};
			await call("submit", { ...submitted, photo: await upload(photo) });
			send.reset();
			uploadCache.delete(photo);
			offset = 0;
		},
		el(
			"div",
			{ class: "fields" },
			trip ? null : label("Your name", contributor),
			label("Receipt photo", photo),
		),
		details.fields,
		split?.fields,
		el("p", {
			class: "muted",
			text: trip
				? "Enter the original amount and currency as printed on the receipt."
				: "Leave details blank if you can’t read them.",
		}),
	);
	intake.replaceChildren(
		el("h2", { text: trip ? "Add a receipt" : "Send a receipt" }),
		send,
	);
}

function openPhoto(photo, name, status) {
	return ui.button(
		name + " · " + photo.title,
		() => {
			void tedix
				.call("sheet.openSource", {
					outputId: photo.outputId,
					revision: photo.revision,
				})
				.catch((error) => {
					status.textContent = errorText(error);
				});
		},
		{ variant: "quiet" },
	);
}

function showTotals({ canReview, counted, pending, totals: amounts }) {
	totals.hidden = !canReview;
	totals.replaceChildren();
	if (!canReview) return;
	totals.replaceChildren(
		el("h2", { text: "Reviewed totals" }),
		el("p", {
			class: "muted",
			text: counted + " counted · " + pending + " open",
		}),
		el(
			"div",
			{ class: "fields" },
			...amounts.map(({ currency, amount }) =>
				el("div", { class: "panel metric", text: currency + " " + amount }),
			),
		),
	);
}

let reviewChoices;
let reviewProject = "";
let reviewRecipient = "";
let sentReview;

function showTrip({ currency, total, expenses, transfers }) {
	const textLine = (text) => el("li", { text });
	const versions = expenses.map(({ id, version }) => ({ id, version }));
	const snapshot = JSON.stringify(versions);
	const sections = [
		el("h2", { text: "Suggested transfers" }),
		el("p", { class: "metric", text: `Trip total: ${currency} ${total}` }),
		el(
			"ul",
			{},
			...transfers.map(({ from, to, amount }) =>
				textLine(`${from} owes ${to} ${currency} ${amount}`),
			),
		),
		el("p", {
			class: "muted",
			text: "Each receipt is rounded once. Any leftover minor units go to the first people sharing it, in trip roster order.",
		}),
	];
	if (!transfers.length)
		sections[2] = el("p", {
			text: expenses.length
				? "No transfers needed."
				: "Add receipts to calculate transfers.",
		});
	if (expenses.length && !reviewChoices) {
		const status = ui.status("");
		sections.push(
			ui.button("Choose a reviewer", async () => {
				try {
					reviewChoices = await tedix.call("work.recommendationReview.options");
					showTrip({ currency, total, expenses, transfers });
					totals.querySelector("select")?.focus();
				} catch (error) {
					status.textContent = errorText(error);
				}
			}),
			status,
		);
	}
	if (expenses.length && reviewChoices) {
		const reviewer = select(reviewChoices.teammates, "Choose a person");
		const project = select(reviewChoices.projects, "Choose a project");
		reviewer.value = reviewRecipient;
		project.value =
			reviewProject ||
			(reviewChoices.projects.length === 1
				? reviewChoices.projects[0].value
				: "");
		reviewer.addEventListener("change", () => {
			reviewRecipient = reviewer.value;
		});
		project.addEventListener("change", () => {
			reviewProject = project.value;
		});
		const status = ui.status("");
		sections.push(
			form(
				"Send for review",
				status,
				async () => {
					const reviewerName = reviewer.selectedOptions[0].textContent;
					const { path } = await tedix.call("work.recommendationReview.send", {
						projectId: project.value,
						recipientId: reviewer.value,
						versions,
					});
					sentReview = { path, reviewerName, snapshot };
				},
				el(
					"div",
					{ class: "fields" },
					label("Reviewer", reviewer),
					label("Decision project", project),
				),
				el("p", {
					text: "The named reviewer needs access to this workspace. They’ll get the saved claim, ledger and original receipt links in Decisions.",
				}),
			),
		);
	}
	if (sentReview) {
		const status = ui.status("");
		sections.push(
			el("p", {
				text:
					snapshot === sentReview.snapshot
						? `Review sent to ${sentReview.reviewerName}.`
						: `The request sent to ${sentReview.reviewerName} covers an earlier version.`,
			}),
			ui.button("Open decision request", async () => {
				try {
					await tedix.call("app.openLink", {
						url: new URL(sentReview.path, reviewChoices.origin).href,
					});
				} catch (error) {
					status.textContent = errorText(error);
				}
			}),
			status,
		);
	}
	totals.replaceChildren(...sections);
}

function showDetails(details) {
	return el(
		"dl",
		{ class: "fields" },
		...[
			["Merchant", details.merchant],
			["Date", details.date],
			["Amount", details.amount],
			["Currency", details.currency],
		].map(([key, value]) =>
			el(
				"div",
				{},
				el("dt", { class: "muted", text: key }),
				el("dd", { text: value || "Missing" }),
			),
		),
	);
}

function showCorrections(row, status) {
	if (!row.corrections.length) return null;
	return el(
		"details",
		{ class: "stack" },
		el("summary", {
			text: trip ? "Saved correction history" : "Matched corrections",
		}),
		...row.corrections.map(
			({ request, note, photo, previousDetails, details }, index) =>
				el(
					"div",
					{ class: "notice stack" },
					request ? el("p", { text: request }) : null,
					trip
						? el("p", {
								text: `v${index + 1}: ${previousDetails.currency} ${previousDetails.amount} → v${index + 2}: ${details.currency} ${details.amount}`,
							})
						: null,
					note ? el("p", { text: note }) : null,
					photo ? openPhoto(photo, "Open matched retake", status) : null,
					el(
						"details",
						{},
						el("summary", { text: "Details before correction" }),
						showDetails(previousDetails),
					),
				),
		),
	);
}

function showDuplicates(row, status) {
	if (!row.copies.length) return null;
	return el(
		"div",
		{ class: "notice stack" },
		el("strong", {
			text: row.pendingCopyIds.length
				? "Possible duplicate"
				: "Possible duplicates reviewed",
		}),
		...row.copies.map((copy) =>
			el(
				"div",
				{},
				el("p", {
					text:
						copy.contributor +
						" · " +
						copy.reason +
						(copy.excluded ? " · Excluded" : ""),
				}),
				openPhoto(copy.photo, "Compare photo", status),
			),
		),
	);
}

function editor(row, actions, build) {
	editingRow = row.id;
	const cancel = ui.button(
		"Cancel",
		() => {
			editingRow = undefined;
			void load();
		},
		{ variant: "quiet" },
	);
	actions.replaceChildren(build(), cancel);
	actions.querySelector("textarea")?.focus();
}

function showRow(row, canReview) {
	const status = ui.status("");
	const actions = el("div", { class: "stack" });
	const address = { id: row.id, version: row.version };
	const review = (action, extra = {}) =>
		call("review", { ...address, action, ...extra });
	const actionButton = (name, action, extra) =>
		ui.button(name, () => perform(status, () => review(action, extra)));
	const original = openPhoto(row.photos[0], "Open original", status);
	const complete = Boolean(
		row.details.amount && row.details.currency && row.details.date,
	);
	const pendingCopy =
		row.pendingCopyIds.length > 0 && row.status !== "excluded";
	const rowStatus =
		row.status === "reviewed" && pendingCopy
			? "Duplicate review needed"
			: messages[row.status];

	if (canReview && ["pending", "reviewed"].includes(row.status)) {
		const request = ui.button(
			"Ask for correction",
			() =>
				editor(row, actions, () => {
					const reason = el("textarea", {
						attrs: { required: "", maxlength: 400, rows: 2 },
					});
					return form(
						"Send request",
						status,
						() => review("request", { reason: reason.value }),
						label("What needs correcting?", reason),
					);
				}),
			{ variant: "quiet" },
		);
		const decisions = [];
		if (pendingCopy) {
			const extra = { duplicateIds: row.pendingCopyIds };
			if (complete)
				decisions.push(actionButton("Count as separate", "separate", extra));
			decisions.push(actionButton("Exclude as copy", "exclude", extra));
		} else if (complete && row.status === "pending") {
			decisions.push(actionButton("Mark reviewed", "approve"));
		}
		actions.append(el("div", { class: "actions" }, ...decisions, request));
	}

	if (row.status === "requested" && row.own) {
		actions.append(
			ui.button("Reply with correction", () =>
				editor(row, actions, () => {
					const note = el("textarea", { attrs: { maxlength: 400, rows: 2 } });
					const photo = photoInput(false);
					const details = detailFields(row.details);
					return form(
						"Send reply",
						status,
						async () => {
							const reply = { note: note.value, details: details.read() };
							const retake = await upload(photo);
							await call("reply", {
								...address,
								...reply,
								...(retake ? { photo: retake } : {}),
							});
						},
						label("Reply", note),
						label("Retake photo (optional)", photo),
						details.fields,
					);
				}),
			),
		);
	}
	if (canReview && row.status === "replied")
		actions.append(actionButton("Match reply to receipt", "match"));
	if (canReview && row.status === "excluded")
		actions.append(actionButton("Reopen review", "reopen"));

	if (
		trip &&
		row.own &&
		row.split &&
		["pending", "reviewed"].includes(row.status)
	) {
		actions.append(
			ui.button("Correct amount", () =>
				editor(row, actions, () => {
					const amount = input({
						inputmode: "decimal",
						required: "",
						value: row.details.amount,
					});
					const reason = el("textarea", {
						attrs: { required: "", maxlength: 400, rows: 2 },
					});
					return form(
						"Save correction",
						status,
						() =>
							call("correctTrip", {
								...address,
								amount: amount.value,
								reason: reason.value,
							}),
						label("Corrected amount", amount),
						label("Correction reason", reason),
					);
				}),
			),
		);
	}

	const title = row.contributor + " · " + row.photos[0].title;
	return el(
		"article",
		{ class: "panel stack", attrs: { "aria-label": title } },
		el(
			"div",
			{ class: "bar" },
			el("h3", { text: title }),
			el("strong", { text: rowStatus }),
		),
		showDetails(row.details),
		trip && row.split
			? el("p", {
					text: `Receipt v${row.corrections.length + 1} · Paid by ${row.split.payer} · Shared by ${row.split.shares.join(", ")} · 1 ${row.details.currency} = ${row.split.rate} ${trip.currency}`,
				})
			: null,
		original,
		...row.photos
			.slice(1)
			.map((photo) => openPhoto(photo, "Open retake", status)),
		!complete && row.status !== "excluded"
			? el("p", {
					class: "muted",
					text: "Open until the amount, currency and date are supplied.",
				})
			: null,
		row.request
			? el("p", {
					class: "notice",
					text: "Correction request · " + row.request,
				})
			: null,
		row.reply
			? el(
					"div",
					{ class: "notice stack" },
					el("strong", { text: "Contributor reply" }),
					row.reply.note ? el("p", { text: row.reply.note }) : null,
					showDetails(row.reply.details),
					row.reply.photo
						? openPhoto(row.reply.photo, "Open proposed retake", status)
						: null,
				)
			: null,
		showDuplicates(row, status),
		showCorrections(row, status),
		actions,
		status,
	);
}

async function load() {
	const request = ++loadVersion;
	feedback.textContent = "Loading receipts…";
	try {
		const result = await call("list", { offset });
		if (request !== loadVersion) return;
		if (!intake.firstChild) showIntake();
		queueTitle.textContent = trip
			? "Trip receipts"
			: result.canReview
				? "Review queue"
				: "Your receipts";
		editingRow = undefined;
		if (result.trip) showTrip(result.trip);
		else showTotals(result);
		list.replaceChildren(
			...result.rows.map((row) => showRow(row, result.canReview)),
			...(result.rows.length ? [] : [el("p", { text: "No receipts yet." })]),
		);
		const page = (name, target) =>
			ui.button(
				name,
				() => {
					offset = target;
					void load();
				},
				{ variant: "quiet" },
			);
		pagination.replaceChildren(
			...(offset > 0 ? [page("Newer receipts", offset - 12)] : []),
			...(result.nextOffset !== null
				? [page("Older receipts", result.nextOffset)]
				: []),
		);
		feedback.textContent = "";
	} catch (error) {
		if (request === loadVersion) feedback.textContent = errorText(error);
	}
}

tedix.onStateChange(() => {
	if (!editingRow && !working) return load();
});
await load();
