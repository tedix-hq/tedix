import { germanCopy } from "@/shared/os-copy-de";
import { reviewDocFigures, type FigureLink } from "../lib/doc-figure-claims";
import { docFigureStatus, docFigureSummary } from "../lib/doc-figure-copy";
import type { DocClientBridge, DocumentContent } from "./doc-client-types";
import type { Editor } from "./doc-engine";
import { editorChrome } from "./editor-locale";
import {
	mountFigureReview,
	unavailableFigureRange,
} from "./office-figure-review";

type FigureSource = NonNullable<DocumentContent["figureSource"]>;

export function mountDocReportFigures(
	root: HTMLElement,
	bridge: DocClientBridge,
	{
		getEditor,
		source,
		remember,
		canCompare,
	}: {
		getEditor: () => Editor | undefined;
		source: () => FigureSource | undefined;
		remember: (source: FigureSource) => void;
		canCompare: boolean;
	},
) {
	const { show, readRange, isOpen, stop } = mountFigureReview(root, bridge, {
		namespace: "doc.figures",
		source,
		remember,
		instructions: germanCopy(
			"Use the sheet’s labels in the report, such as “Revenue was 250.” For a monthly figure, include the month and add its sheet range. Start a paragraph with “Historical:” to skip a past figure.",
			"Verwende die Bezeichnungen aus der Tabelle, etwa „Umsatz war 250.“ Nenne bei Monatszahlen den Monat und füge den Tabellenbereich hinzu. Beginne für frühere Zahlen einen Absatz mit „Historisch:“.",
		),
		changedMessage: germanCopy(
			"The report changed. Compare again.",
			"Der Bericht wurde geändert. Gleiche erneut ab.",
		),
		render(ranges, results, close) {
			const editor = getEditor();
			if (!editor) throw new Error("Document unavailable");
			const doc = editor.state.doc;
			const passages: { text: string; position: number }[] = [];
			doc.descendants((node, position) => {
				if (!node.isTextblock || node.type.spec.code) return;
				passages.push({
					text: node.textBetween(0, node.content.size, "", "\n"),
					position,
				});
				return false;
			});
			const claims = reviewDocFigures(passages, ranges);
			function openLink({ label, href }: FigureLink) {
				const button = document.createElement("button");
				button.type = "button";
				button.textContent = label;
				button.onclick = () =>
					void bridge
						.call("app.openLink", { url: href, newTab: true })
						.catch(() => {
							const status =
								results.parentElement?.querySelector("[role=status]");
							if (status)
								status.textContent = germanCopy(
									"Could not open this source.",
									"Die Quelle konnte nicht geöffnet werden.",
								);
						});
				return button;
			}
			for (const claim of claims) {
				const item = document.createElement("li");
				const text = document.createElement("strong");
				text.textContent = claim.phrase;
				const state = document.createElement("span");
				state.textContent = docFigureStatus(claim);
				item.append(text, state);
				if (claim.status === "checked") {
					const values = document.createElement("span");
					values.textContent = germanCopy(
						`Report: ${claim.reportValue} · Sheet: ${claim.sheetValue}`,
						`Bericht: ${claim.reportValue} · Tabelle: ${claim.sheetValue}`,
					);
					item.append(values, openLink(claim.cell));
					if (claim.cell.contributors.length) {
						const contributors = document.createElement("details");
						const heading = document.createElement("summary");
						heading.textContent = germanCopy(
							"Contributors and original sources",
							"Beiträge und Originalquellen",
						);
						contributors.append(
							heading,
							...claim.cell.contributors.map(openLink),
						);
						item.append(contributors);
					}
				}
				const jump = document.createElement("button");
				jump.type = "button";
				jump.textContent = germanCopy("Show in report", "Im Bericht zeigen");
				jump.onclick = () => {
					if (getEditor()?.state.doc !== doc) {
						results.replaceChildren();
						const status =
							results.parentElement?.querySelector("[role=status]");
						if (status)
							status.textContent = germanCopy(
								"The report changed. Compare again.",
								"Der Bericht wurde geändert. Gleiche erneut ab.",
							);
						return;
					}
					close();
					const from = claim.position + 1;
					editor
						.chain()
						.setTextSelection({ from, to: from + claim.phrase.length })
						.focus()
						.scrollIntoView()
						.run();
				};
				item.append(jump);
				results.append(item);
			}
			const checked = claims.filter((claim) => claim.status === "checked");
			return {
				summary: docFigureSummary(claims),
				matches: checked.length > 0 && checked.every((claim) => claim.matches),
			};
		},
	});
	const notice = document.createElement("div");
	notice.className = "doc-figure-notice";
	notice.hidden = true;
	const message = document.createElement("span");
	message.setAttribute("role", "status");
	const recheck = document.createElement("button");
	recheck.type = "button";
	recheck.textContent = germanCopy(
		"Recheck figures",
		"Zahlen erneut abgleichen",
	);
	recheck.onclick = () => void show(true);
	notice.append(message, recheck);
	root.querySelector(".doc-top")!.after(notice);

	let lastSource = "";
	let noticeRequest = 0;
	async function refreshNotice(force = false) {
		const saved = canCompare && getEditor() ? source() : undefined;
		const key = saved ? JSON.stringify(saved) : "";
		if (!force && key === lastSource) return;
		if (key !== lastSource) notice.hidden = true;
		lastSource = key;
		const id = ++noticeRequest;
		if (!saved) return;
		const selections = [saved, ...(saved.additional ?? [])];
		const reads = await Promise.allSettled(
			selections.map((entry) => readRange(entry)),
		);
		if (id !== noticeRequest || !getEditor()) return;
		const excluded = reads.some(
			(read) => read.status === "fulfilled" && !!read.value.pivot?.omittedRows,
		);
		const changed = reads.some(
			(read, index) =>
				read.status === "fulfilled" &&
				read.value.pivot &&
				read.value.revisionId !== selections[index]!.revisionId,
		);
		notice.hidden = !excluded && !changed;
		message.textContent = excluded
			? germanCopy(
					"Needs review: some rows are outside the pivot’s source range.",
					"Prüfung nötig: Einige Zeilen liegen außerhalb des Pivot-Quellbereichs.",
				)
			: germanCopy(
					"Needs review: the pivot’s workbook changed since these figures were checked.",
					"Prüfung nötig: Die Arbeitsmappe der Pivot-Tabelle wurde seit dem Zahlenabgleich geändert.",
				);
	}
	const refreshOnReturn = () => {
		if (!document.hidden) void refreshNotice(true);
	};
	window.addEventListener("focus", refreshOnReturn);
	document.addEventListener("visibilitychange", refreshOnReturn);
	let request = 0;
	const reminder = document.createElement("dialog");
	reminder.className = "office-figures";
	reminder.setAttribute("aria-labelledby", "doc-recheck-title");
	reminder.innerHTML = editorChrome(
		`<h2 id="doc-recheck-title">Before PDF preview</h2><p></p>
		<form method="dialog"><div class="office-figures-actions"><button value="cancel">Cancel</button>
		<button value="check">Recheck figures</button><button value="preview">Continue to preview</button></div></form>`,
		{
			"Before PDF preview": "Vor der PDF-Vorschau",
			Cancel: "Abbrechen",
			"Recheck figures": "Zahlen erneut abgleichen",
			"Continue to preview": "Weiter zur Vorschau",
		},
	);
	root.append(reminder);
	return {
		show,
		refreshNotice,
		async beforePdf() {
			const saved = source();
			if (!saved) return true;
			if (isOpen() || reminder.open) return false;
			const id = ++request;
			let readable = false;
			if (canCompare) {
				try {
					const selections = [saved, ...(saved.additional ?? [])];
					const reads = await Promise.all(
						selections.map((entry) => readRange(entry)),
					);
					if (id !== request || !getEditor()) return false;
					if (
						reads.every(
							({ revisionId, pivot }, index) =>
								!pivot?.omittedRows &&
								revisionId === selections[index]!.revisionId,
						)
					)
						return true;
					readable = true;
				} catch {
					// The range could be unavailable or the reader may have lost access.
				}
			}
			if (id !== request || !getEditor()) return false;
			reminder.querySelector("p")!.textContent = readable
				? germanCopy(
						"The sheet changed since the last check. Recheck the figures before exporting?",
						"Die Tabelle wurde seit dem letzten Abgleich geändert. Zahlen vor dem Export erneut abgleichen?",
					)
				: unavailableFigureRange();
			reminder.querySelector<HTMLButtonElement>('[value="check"]')!.hidden =
				!readable;
			reminder.returnValue = "cancel";
			reminder.showModal();
			await new Promise<void>((resolve) =>
				reminder.addEventListener("close", () => resolve(), { once: true }),
			);
			if (id !== request || !getEditor()) return false;
			if (reminder.returnValue === "check") await show(true);
			return reminder.returnValue === "preview";
		},
		stop() {
			++request;
			++noticeRequest;
			window.removeEventListener("focus", refreshOnReturn);
			document.removeEventListener("visibilitychange", refreshOnReturn);
			notice.remove();
			if (reminder.open) reminder.close();
			reminder.remove();
			stop();
		},
	};
}
