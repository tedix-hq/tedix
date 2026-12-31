import { ui } from "tedix:ui";
import { limits, prepareMonth, reconcile } from "./reconcile.js";

const { el } = ui;
const {
	settings: { copy, locale, currency },
} = await tedix.call("context");
const mount = document.getElementById("app");
document.head.append(
	el("style", {
		text: `
	.receipt-review { display: grid; gap: 1rem; max-width: 52rem; margin: auto; padding: 1rem; overflow-wrap: anywhere; }
	.receipt-review :is(form, label, .results) { display: grid; gap: .65rem; min-width: 0; }
	.receipt-review form { padding: 1rem; background: var(--tedix-surface, Canvas); border: 1px solid var(--tedix-border, GrayText); border-radius: var(--tedix-radius, .5rem); }
	.receipt-review input { display: block; width: 100%; min-width: 0; min-height: 44px; font: inherit; }
	.receipt-review :is(input::file-selector-button, button) { min-height: 44px; }
	.receipt-review :is(h1, h2, p, ul) { margin: 0; }
	.receipt-review li { margin-block: .65rem; }
	.receipt-review .copy { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
	.receipt-review .copy > span { min-width: 0; }
	.receipt-review .metrics { font-size: 1.25rem; font-weight: 600; }
`,
	}),
);

function picker(label, extra) {
	const input = el("input", { attrs: { type: "file", ...extra } });
	return { input, label: el("label", {}, label, input) };
}

const bank = picker(copy.bank, { accept: ".csv,text/csv", required: true });
const register = picker(copy.register, {
	accept: ".csv,text/csv",
	required: true,
});
const originals = picker(copy.receipts, { multiple: true });
const review = ui.button(copy.review, null, { variant: "primary" });
review.type = "submit";
const results = el("div", { class: "results" });
const status = el("p", { attrs: { role: "status" } });
const form = el(
	"form",
	{},
	bank.label,
	register.label,
	originals.label,
	review,
);
const inputs = [bank.input, register.input, originals.input];
mount.replaceChildren(
	el(
		"main",
		{ class: "receipt-review" },
		el("h1", { text: copy.title }),
		el("p", { text: copy.intro }),
		el("p", { text: copy.format }),
		form,
		status,
		results,
	),
);

const amount = (cents) =>
	cents === null
		? copy.noAmount
		: tedix.format.number(cents / 100, { style: "currency", currency }, locale);
const entryText = ({ reference, cents }) =>
	`${reference || copy.noReference} · ${amount(cents)}`;
const receiptText = ({ id, name, entries }) =>
	`#${id + 1} ${name} — ${entries.map(entryText).join("; ") || copy.noEntry}`;
const list = (items) =>
	items.length ? el("ul", {}, ...items) : el("p", { text: copy.none });

function showReview(month) {
	const kept = new Map();
	const update = (focusDigest) => {
		const { bankExceptions, receiptExceptions, matched, totalCents, excluded } =
			reconcile(month, kept);
		let focus;
		const duplicateCards = month.duplicates.map(([digest, copies]) => {
			const undo = ui.button(copy.undo, () => {
				kept.delete(digest);
				update(digest);
			});
			if (focusDigest === digest && kept.has(digest)) focus = undo;
			return ui.card(
				{},
				list(
					copies.map((receipt, index) => {
						const label = receiptText(receipt);
						const choice = ui.button(copy.keep, () => {
							kept.set(digest, receipt.id);
							update(digest);
						});
						choice.setAttribute("aria-label", `${copy.keep}: ${label}`);
						if (focusDigest === digest && !kept.has(digest) && index === 0)
							focus = choice;
						return el(
							"li",
							{ class: "copy" },
							el("span", { text: label }),
							kept.has(digest)
								? ui.tag(
										excluded.has(receipt.id)
											? copy.duplicateExcluded
											: copy.kept,
									)
								: choice,
						);
					}),
				),
				...(kept.has(digest) ? [undo] : []),
			);
		});
		const bankItems = bankExceptions.map(
			({ line, candidates, reason, ...entry }) =>
				el(
					"li",
					{},
					el("strong", { text: `${copy.row} ${line}: ${entryText(entry)}` }),
					el("p", { text: copy[reason] }),
					...(candidates.length
						? [
								list(
									candidates.map((receipt) =>
										el("li", { text: receiptText(receipt) }),
									),
								),
							]
						: []),
				),
		);
		const receiptItems = [
			...receiptExceptions.map(({ receipt, reason }) =>
				el("li", { text: `${receiptText(receipt)}. ${copy[reason]}` }),
			),
			...month.unselected.map(({ line, name, ...entry }) =>
				el("li", {
					text: `${copy.row} ${line}: ${name} — ${entryText(entry)}. ${copy.unselected}`,
				}),
			),
		];
		results.replaceChildren(
			el("p", {
				class: "metrics",
				attrs: { role: "status" },
				text: `${copy.summary}: ${amount(totalCents)} · ${matched} ${copy.matched} · ${copy.excluded}: ${excluded.size}`,
			}),
			el("h2", { text: copy.duplicateHeading }),
			...(duplicateCards.length
				? [el("p", { text: copy.duplicateIntro }), ...duplicateCards]
				: [list([])]),
			el("h2", { text: copy.bankHeading }),
			list(bankItems),
			el("h2", { text: copy.receiptHeading }),
			list(receiptItems),
		);
		focus?.focus();
	};
	update();
}

for (const input of inputs)
	input.addEventListener("change", () => {
		results.replaceChildren();
		status.textContent = "";
	});

form.addEventListener("submit", async (event) => {
	event.preventDefault();
	const [bankFile, registerFile] = [
		bank.input.files[0],
		register.input.files[0],
	];
	const files = [...originals.input.files];
	results.replaceChildren();
	status.textContent = copy.working;
	for (const input of [...inputs, review]) input.disabled = true;
	try {
		if (
			files.length > limits.rows ||
			files.some(({ size }) => !size || size > limits.receiptBytes) ||
			[bankFile, registerFile].some(({ size }) => size > limits.csvBytes)
		) {
			status.replaceChildren(ui.alert(copy.filesTooLarge));
			return;
		}
		let source;
		try {
			const bankCsv = await bankFile.text();
			const registerCsv = await registerFile.text();
			const receipts = [];
			for (const file of files) {
				const hash = await crypto.subtle.digest(
					"SHA-256",
					await file.arrayBuffer(),
				);
				const digest = Array.from(new Uint8Array(hash), (byte) =>
					byte.toString(16).padStart(2, "0"),
				).join("");
				receipts.push({ name: file.name, digest });
			}
			source = { bankCsv, registerCsv, receipts };
		} catch {
			status.replaceChildren(ui.alert(copy.readError));
			return;
		}
		const month = prepareMonth(
			source.bankCsv,
			source.registerCsv,
			source.receipts,
			copy,
		);
		showReview(month);
		status.textContent = "";
	} catch (error) {
		status.replaceChildren(
			ui.alert(error instanceof Error ? error.message : copy.readError),
		);
	} finally {
		for (const input of [...inputs, review]) input.disabled = false;
	}
});
