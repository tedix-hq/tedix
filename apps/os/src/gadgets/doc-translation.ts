import { documentTranslationInput } from "@tedix/api-contract/schemas/os-document-translation";
import {
	documentTranslationRows,
	translationDiscrepancy,
} from "@tedix/api-contract/utils/document-translation";
import { sendKeys } from "../lib/send-key";
import type { DocClientBridge } from "./doc-client-types";
import type { Saved } from "./doc-session";

const labels: Record<string, string> = {
	heading: "Heading",
	tableHeader: "Table header",
	tableCell: "Table cell",
	figcaption: "Figure caption",
};

export function mountDocTranslation({
	root,
	bridge,
	slot,
	workspaceId,
}: {
	root: HTMLElement;
	bridge: DocClientBridge;
	slot: string;
	workspaceId: string;
}) {
	const dialog = document.createElement("dialog");
	dialog.className = "doc-export-dialog doc-translation";
	dialog.setAttribute("aria-labelledby", "doc-translation-title");
	dialog.innerHTML = `
		<h2 id="doc-translation-title">Translate to another language</h2>
		<p>German → English. The copy keeps the document’s formatting, headings, tables, figures and page breaks.</p>
		<p role="status"></p>
		<fieldset hidden>
			<label>Names to keep exactly as written (one per line)
				<textarea class="doc-translation-names" rows="2"></textarea>
			</label>
			<p>Enter the English text below, or explicitly choose the browser’s on-device model to draft it. The model may need to download once. Generating a draft does not save a copy.</p>
			<button type="button" data-model>Draft with on-device model</button>
			<ol></ol>
			<label class="doc-translation-confirm">
				<input type="checkbox"> I reviewed the English text and checked the names, dates and amounts against the original.
			</label>
		</fieldset>
		<p role="alert"></p>
		<div class="doc-dialog-actions">
			<button type="button" data-close>Close</button>
			<button type="button" data-save disabled>Save English copy</button>
			<button type="button" data-open hidden>Open English copy</button>
		</div>`;
	const style = document.createElement("style");
	style.textContent = `
		.doc-export-dialog.doc-translation{width:min(720px,calc(100% - 24px))}
		.doc-translation fieldset{min-width:0;margin:0;padding:0;border:0}
		.doc-translation textarea{box-sizing:border-box;display:block;width:100%;margin-top:4px;padding:6px;border:1px solid var(--edge);border-radius:6px;background:var(--bg);color:inherit;font:inherit;resize:vertical}
		.doc-translation ol{padding-inline-start:1.5rem}
		.doc-translation li+li{margin-top:12px}
		.doc-translation-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
		.doc-translation-pair p{margin:4px 0 0;white-space:pre-wrap}
		.doc-translation-pair label{min-width:0}
		.doc-translation li small:not([hidden]){display:block;margin-top:4px;font-weight:600}
		.doc-translation-confirm{display:flex;align-items:start;gap:6px}
		.doc-translation .doc-dialog-actions{position:sticky;bottom:-16px;margin:0 -16px -16px;padding:8px 16px 16px;border-top:1px solid var(--edge);background:var(--card,var(--bg))}
		.doc-translation button{min-height:44px}
		@media(max-width:540px){.doc-translation-pair{grid-template-columns:minmax(0,1fr)}}
	`;
	root.append(style, dialog);
	const get = <T extends HTMLElement>(selector: string) =>
		dialog.querySelector<T>(selector)!;
	const fields = get<HTMLFieldSetElement>("fieldset");
	const list = get<HTMLOListElement>("ol");
	const names = get<HTMLTextAreaElement>(".doc-translation-names");
	const model = get<HTMLButtonElement>("[data-model]");
	const confirm = get<HTMLInputElement>("[type=checkbox]");
	const save = get<HTMLButtonElement>("[data-save]");
	const open = get<HTMLButtonElement>("[data-open]");
	const close = get<HTMLButtonElement>("[data-close]");
	const status = get<HTMLParagraphElement>("[role=status]");
	const error = get<HTMLParagraphElement>("[role=alert]");

	function show() {
		if (dialog.open) return;
		fields.hidden = true;
		fields.disabled = false;
		save.disabled = true;
		save.hidden = false;
		open.hidden = true;
		close.disabled = false;
		names.value = "";
		confirm.checked = false;
		list.replaceChildren();
		status.textContent = "Reading the saved document…";
		error.textContent = "";
		dialog.showModal();
		const request = crypto.randomUUID();
		dialog.dataset.request = request;
		const isCurrent = () => dialog.open && dialog.dataset.request === request;
		const sends = sendKeys();
		void bridge
			.call<Saved>("outputs.readRevision", { slot, fresh: true })
			.then((saved) => {
				if (!isCurrent()) return;
				const sourceRevisionId = saved.revision.id;
				const rows = documentTranslationRows(saved.revision.content);
				if (
					!sourceRevisionId ||
					!documentTranslationInput.shape.text.safeParse(
						rows.map(({ text }) => text),
					).success
				) {
					status.textContent =
						"This document has no text to translate or is too large for one review.";
					return;
				}
				const inputs = rows.map(({ text, containers }, index) => {
					const row = document.createElement("li");
					const title = document.createElement("strong");
					title.textContent =
						containers
							.map((type) => labels[type])
							.filter(Boolean)
							.at(-1) ?? "Text";
					const pair = document.createElement("div");
					pair.className = "doc-translation-pair";
					const original = document.createElement("div");
					original.textContent = "German";
					const source = document.createElement("p");
					source.lang = "de";
					source.textContent = text;
					original.append(source);
					const label = document.createElement("label");
					label.textContent = `English text ${index + 1}`;
					const input = document.createElement("textarea");
					input.lang = "en";
					input.rows = 2;
					input.maxLength = 20_000;
					const warning = document.createElement("small");
					warning.id = `doc-translation-discrepancy-${index}`;
					warning.hidden = true;
					input.setAttribute("aria-describedby", warning.id);
					label.append(input);
					pair.append(original, label);
					row.append(title, pair, warning);
					list.append(row);
					return { input, warning };
				});
				fields.hidden = false;

				function review() {
					const protectedNames = [
						...new Set(
							names.value
								.split("\n")
								.map((name) => name.trim())
								.filter(Boolean),
						),
					];
					const validNames =
						documentTranslationInput.shape.protectedNames.safeParse(
							protectedNames,
						).success;
					const text = inputs.map(({ input }) => input.value);
					const validText =
						documentTranslationInput.shape.text.safeParse(text).success;
					let discrepancies = 0;
					let missing = 0;
					for (const [index, { input, warning }] of inputs.entries()) {
						const filled = Boolean(input.value.trim());
						if (!filled) missing++;
						const changed = filled
							? translationDiscrepancy(
									rows[index]!.text,
									input.value,
									validNames ? protectedNames : [],
								)
							: undefined;
						if (changed) discrepancies++;
						warning.hidden = !changed;
						if (changed) input.setAttribute("aria-invalid", "true");
						else input.removeAttribute("aria-invalid");
						const numbers = changed?.numbers;
						warning.textContent = [
							numbers &&
								`Dates or amounts changed: ${numbers.before.join(" · ") || "none"} → ${numbers.after.join(" · ") || "none"}.`,
							changed?.names.length &&
								`Name changed: ${changed.names.join(", ")}.`,
						]
							.filter(Boolean)
							.join(" ");
					}
					const valid = !missing && !discrepancies && validNames && validText;
					status.textContent = [
						`Reviewing saved revision ${saved.revision.revision}.`,
						discrepancies
							? `${discrepancies} sections have discrepancies. Correct them before saving.`
							: "",
						missing ? `${missing} sections still need English text.` : "",
						!validNames
							? "Use at most 100 names, each up to 200 characters."
							: "",
						!missing && !validText
							? "Keep each English section under 20,001 characters."
							: "",
					]
						.filter(Boolean)
						.join(" ");
					confirm.disabled = !valid;
					save.disabled = !valid || !confirm.checked;
					return valid
						? { workspaceId, sourceRevisionId, protectedNames, text }
						: undefined;
				}
				fields.oninput = (event) => {
					error.textContent = "";
					if (event.target !== confirm) confirm.checked = false;
					review();
				};
				model.onclick = async () => {
					fields.disabled = true;
					save.disabled = true;
					error.textContent = "";
					status.textContent = "Drafting English with the on-device model…";
					try {
						const drafts = await bridge.call<string[]>(
							"doc.translation.draft",
							rows.map(({ text }) => text),
						);
						if (!isCurrent()) return;
						for (const [index, { input }] of inputs.entries())
							if (!input.value.trim()) input.value = drafts[index] ?? "";
						confirm.checked = false;
					} catch {
						if (isCurrent())
							error.textContent =
								"The on-device model is unavailable. You can still enter English text yourself.";
					} finally {
						if (isCurrent()) {
							fields.disabled = false;
							review();
						}
					}
				};
				save.onclick = async () => {
					const translation = review();
					if (!translation || !confirm.checked) return;
					fields.disabled = save.disabled = close.disabled = true;
					error.textContent = "";
					status.textContent = "Saving the English copy…";
					try {
						const { id } = await bridge.call<{ id: string }>(
							"doc.translation.save",
							sends.keyed({ translation }),
						);
						if (!isCurrent()) return;
						fields.hidden = save.hidden = true;
						open.hidden = false;
						status.textContent =
							"English copy saved. The German original is unchanged.";
						open.onclick = () => {
							void bridge
								.call("app.openLink", { url: `/outputs/${id}` })
								.catch(() => {
									error.textContent =
										"The copy is saved. You can open it from workspace Files.";
								});
						};
						open.focus();
					} catch (failure) {
						if (!isCurrent()) return;
						fields.disabled = false;
						review();
						error.textContent =
							(failure as { code?: string })?.code === "revision_conflict"
								? "The German document changed or moved. Close this review and open it again to use the latest saved version."
								: "The copy could not be saved. Try saving again.";
					} finally {
						if (isCurrent()) close.disabled = false;
					}
				};
				review();
			})
			.catch(() => {
				if (!isCurrent()) return;
				status.textContent = "";
				error.textContent =
					"Could not read the saved document. Close this review and try again.";
			});
	}
	close.onclick = () => dialog.close();
	dialog.oncancel = (event) => {
		if (close.disabled) event.preventDefault();
	};
	return {
		show,
		stop: () => {
			dialog.remove();
			style.remove();
		},
	};
}
