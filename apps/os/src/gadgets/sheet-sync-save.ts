import type { WordExportCommentCounts } from "@tedix/api-contract/schemas/os-output-comments";
import type {
	OsSheetCell,
	OsWorkbookSheet,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { sheetExportCommentNotice } from "../lib/sheet-export-comment-notice";
import { draftPace } from "./draft-pace";
import { unsavedWords } from "./unsaved-words";
import { mergeOutputContent } from "@tedix/api-contract/utils/output-merge";
import { concurrentCellInputs } from "@tedix/api-contract/utils/output-merge-grid";
import {
	activeWorkbookSheet,
	evaluateLiteralWorkbook,
	projectWorkbook,
} from "@tedix/api-contract/utils/workbook-literals";
import {
	filteredRows,
	invisibleRows,
} from "@tedix/api-contract/utils/workbook-filter";
import { germanCopy } from "@/shared/os-copy-de";
import { myFilterRows } from "../lib/sheet-my-filter";
import { workbookColumnHeaders } from "@tedix/api-contract/utils/workbook-column-labels";
import {
	sheetCsvCellValue,
	sheetCsvText,
} from "@tedix/api-contract/utils/sheet-csv";
import { lastingSaveFailure } from "../lib/save-failure";
import { savedByAgent } from "../lib/landed-changes";
import type { Content, Saved } from "./sheet-state";
import type { RetainedDraft, SheetSync } from "./sheet-sync-types";

// A save sends only the changed cells, so it follows a short pause in editing
// and never waits long while someone keeps editing. A failed save that may
// pass is tried again quickly at first, then less and less often.
/** Autosave waits for a pause in editing, but never longer than the cap. */
const SAVE_PAUSE = 220,
	SAVE_CAP = 1200,
	RETRY_FIRST = 40,
	RETRY_CAP = 10000,
	RETAIN_PAUSE = 400;

export interface SheetSave {
	draftArgs(): { slot: string; outputId: string };
	draftOperation<T = unknown>(method: string, args: unknown): Promise<T | null>;
	snapshotDraft(): Content;
	retainDraft(): Promise<void>;
	retainSoon(): void;
	syncRetainedDraft(): void;
	load(discardDraft?: boolean): Promise<void>;
	review(): Promise<void>;
	keepReviewed(): void;
	scheduleSave(pause?: number): void;
	save(now?: boolean): Promise<void>;
	download(
		kind: "csv" | "xlsx" | "pdf",
		options?: { revisionHeader?: boolean; includeComments?: boolean },
	): Promise<void>;
	leaving(): void;
	left(): void;
	onVisibility(): void;
	onOnline(): void;
	beforeUnload(event: BeforeUnloadEvent): void;
	settled(): Promise<PromiseSettledResult<unknown>[]>;
}

/** Loading, saving, and the unsaved copy kept for the next visit. */
export function createSheetSave(s: SheetSync): SheetSave {
	const { state, bridge, q, status, formula, pad, syncGrid } = s.ctx;
	let draftQueue: Promise<unknown> = Promise.resolve(),
		draftWriteVersion = 0;
	const pace = draftPace(RETAIN_PAUSE);
	const pendingDraftWrites = new Set<Promise<unknown>>();

	// ---- Draft kept by the host as a safety net -------------------------------

	const draftArgs = () => ({ slot: s.slot, outputId: state.loaded!.output.id });
	function draftOperation<T = unknown>(
		method: string,
		args: unknown,
	): Promise<T | null> {
		if (method === "app.draft.write") {
			draftWriteVersion++;
			const result = bridge.call<T>(method, args);
			pendingDraftWrites.add(result);
			void result
				.finally(() => pendingDraftWrites.delete(result))
				.catch(() => undefined);
			return result;
		}
		const version = draftWriteVersion;
		const result = draftQueue.then(async () => {
			await Promise.allSettled([...pendingDraftWrites]);
			if (method === "app.draft.clear" && version !== draftWriteVersion)
				return null;
			const result = await bridge.call<T>(method, args);
			if (method === "app.draft.clear" && version !== draftWriteVersion)
				void retainDraft();
			return result;
		});
		draftQueue = result.catch(() => undefined);
		return result;
	}

	/** The unsaved sheet including text still being typed into a cell. */
	function snapshotDraft(): Content {
		const content = structuredClone(state.draft!);
		const input =
			state.editing?.value ?? (state.formulaDirty ? formula.value : undefined);
		if (input !== undefined) {
			const current = content.workbook!.sheets.find(
				(item) => item.id === content.workbook!.activeSheetId,
			)!;
			const { row, column } = state.selection.focus;
			pad(current, row, column);
			const previous = current.rows[row]![column];
			current.rows[row]![column] = { ...previous, input, value: null };
			content.columns = current.columns.map((item) => item.label);
			content.rows = current.rows.map((line) =>
				current.columns.map((_, index) => line[index]?.value ?? null),
			);
		}
		return content;
	}
	async function retainDraft(): Promise<void> {
		clearTimeout(s.retainTimer);
		s.retainTimer = undefined;
		if (
			!state.loaded ||
			!state.draft ||
			!state.available ||
			!s.canEdit ||
			state.busy ||
			state.destroyed ||
			s.retainedConflict ||
			!s.unsaved()
		)
			return;
		try {
			const content = snapshotDraft();
			const { loaded } = state;
			await pace.time(() =>
				draftOperation("app.draft.write", {
					...draftArgs(),
					revision: s.basis,
					content,
					words: unsavedWords(
						loaded.revision.content.workbook?.sheets,
						content.workbook?.sheets,
					),
				}),
			);
		} catch {
			// Autosave is the main path; a missed safety copy needs no alarm.
		}
	}
	function retainSoon() {
		s.markSave();
		if (s.retainTimer) return;
		s.retainTimer = setTimeout(() => void retainDraft(), pace.wait);
	}
	function syncRetainedDraft() {
		s.markSave();
		if (!state.available || !state.loaded || !s.canEdit || s.retainedConflict)
			return;
		if (s.unsaved()) void retainDraft();
		else {
			clearTimeout(s.retainTimer);
			s.retainTimer = undefined;
			void draftOperation("app.draft.clear", draftArgs()).catch(
				() => undefined,
			);
		}
	}

	/** The saved sheet at `revision`, or undefined when it is no longer stored. */
	const olderSheet = (revision: number): Promise<Saved | undefined> =>
		bridge
			.call<Saved>("outputs.readRevision", { slot: s.slot, revision })
			.then((value) =>
				value?.revision?.revision === revision &&
				value.revision.content?.kind === "sheet"
					? value
					: undefined,
			)
			.catch(() => undefined);
	const savedCells = (content: Content) =>
		JSON.stringify(
			content.workbook?.sheets.map((item) => ({
				...item,
				rows: item.rows.map((row) =>
					row.map((cell) =>
						cell &&
						(cell.input ||
							cell.format ||
							cell.source ||
							cell.exportColumnSpan ||
							cell.exportRowSpan)
							? [
									cell.input,
									cell.format,
									cell.source,
									cell.exportColumnSpan,
									cell.exportRowSpan,
								]
							: null,
					),
				),
			})),
		);
	async function load(discardDraft = false): Promise<void> {
		state.busy = true;
		s.generation++;
		clearTimeout(s.saveTimer);
		s.controls();
		s.restStatus();
		try {
			// Opening reads the whole sheet once; everything after is changes only.
			s.sync.forget();
			const result = s.sync.remember(s.parse(await s.readSheet()));
			if (state.destroyed) return;
			state.loaded = result;
			s.choice = 0;
			s.reviewing = false;
			let retained: RetainedDraft | null = null;
			if (s.canEdit) {
				if (discardDraft) await draftOperation("app.draft.clear", draftArgs());
				else
					retained = await draftOperation<RetainedDraft | null>(
						"app.draft.read",
						draftArgs(),
					);
			}
			if (state.destroyed) return;
			if (
				retained &&
				(retained.content?.kind !== "sheet" ||
					!Number.isInteger(retained.revision) ||
					retained.revision < 1)
			)
				throw new Error("The retained sheet draft is invalid");
			const { workbook } = result.revision.content;
			// Without formulas the host has nothing to work out, and the trip there
			// copies the whole sheet several times before it can show.
			const plain = workbook && evaluateLiteralWorkbook(workbook);
			const [saved, kept] = await Promise.all([
				plain ? projectWorkbook(plain) : s.evaluate(result.revision.content),
				retained ? s.evaluate(retained.content) : undefined,
			]);
			if (state.destroyed) return;
			// A copy that already made it into the saved sheet needs no question.
			if (kept && savedCells(kept) === savedCells(saved)) {
				retained = null;
				void draftOperation("app.draft.clear", draftArgs()).catch(
					() => undefined,
				);
			}
			// Changes kept from an older revision merge into the newer saved
			// sheet cell by cell; a question is left only when the same cells
			// changed or that older revision is no longer stored.
			let combined: Content | undefined;
			let cellConflictBase: Saved | undefined;
			if (retained && kept && retained.revision !== result.revision.revision) {
				const older = await olderSheet(retained.revision);
				const base = older && (await s.evaluate(older.revision.content));
				const merged = base && mergeOutputContent(base, kept, saved);
				if (state.destroyed) return;
				if (merged?.ok) combined = await s.evaluate(merged.content as Content);
				else if (base && concurrentCellInputs(base, kept, saved).length)
					cellConflictBase = older;
				if (state.destroyed) return;
			}
			s.retainedConflict =
				retained &&
				retained.revision !== result.revision.revision &&
				!combined &&
				!cellConflictBase
					? retained
					: undefined;
			const matching =
				combined ?? (retained && !s.retainedConflict ? kept : undefined);
			state.draft = matching ?? saved;
			s.basis = result.revision.revision;
			if (cellConflictBase) {
				state.loaded = s.sync.remember(cellConflictBase);
				s.basis = cellConflictBase.revision.revision;
				s.pendingRevision = Math.max(
					s.pendingRevision,
					result.revision.revision,
				);
			}
			state.available = true;
			s.fatal = s.saveError = "";
			state.dirty = !!matching;
			state.formulaDirty = false;
			s.saveDeadline = s.retryDelay = s.retryAt = 0;
			s.resetHistory();
			q("h1").textContent = result.output.title;
			state.busy = false;
			s.controls();
			syncGrid();
			s.restStatus();
			if (state.dirty) {
				s.note("Restored your unsaved changes");
				scheduleSave();
			}
		} catch (error) {
			if (!state.destroyed) await s.unavailable(error);
		} finally {
			state.busy = false;
			s.controls();
			if (status.dataset.state === "loading") s.restStatus();
			s.external();
		}
	}
	/** Put the earlier, never-saved changes on screen so they can be judged. */
	async function review(): Promise<void> {
		if (!s.retainedConflict || state.busy || !state.available) return;
		const retained = s.retainedConflict,
			outputId = state.loaded!.output.id;
		state.busy = true;
		s.controls();
		try {
			const result = s.parse(await s.readLatest());
			if (result.output.id !== outputId)
				throw new Error("The sheet binding changed");
			const content = await s.evaluate(retained.content);
			if (state.destroyed) return;
			state.loaded = result;
			state.draft = content;
			s.basis = retained.revision;
			s.retainedConflict = undefined;
			s.reviewing = true;
			state.dirty = true;
			s.generation++;
			state.busy = false;
			s.controls();
			syncGrid();
		} catch (error) {
			if (!state.destroyed) await s.unavailable(error);
		} finally {
			state.busy = false;
			s.controls();
			s.external();
		}
	}
	function keepReviewed() {
		if (!s.reviewing || !state.loaded) return;
		s.reviewing = false;
		s.basis = state.loaded.revision.revision;
		s.banner();
		void save(true);
	}

	// ---- Saving -----------------------------------------------------------------

	/** Save after a pause in editing, at the latest a few seconds after the first change. */
	function scheduleSave(pause = SAVE_PAUSE) {
		if (!s.canEdit || !state.available || state.destroyed) return;
		const now = Date.now();
		if (!s.saveDeadline) s.saveDeadline = now + SAVE_CAP;
		clearTimeout(s.saveTimer);
		s.saveTimer = setTimeout(
			() => void save(),
			Math.max(0, Math.min(pause, s.saveDeadline - now), s.retryAt - now),
		);
	}
	/**
	 * Save the sheet. One save runs at a time; changes made meanwhile go out
	 * with the next one. `now` is someone asking for it (Ctrl/⌘ S): it also
	 * takes the cell being typed and records an explicit revision.
	 */
	function save(now = false): Promise<void> {
		if (now) {
			s.ctx.commitCell();
			s.ctx.commitFormula();
			s.flash = true;
			s.retryAt = 0;
		}
		if (s.saving) {
			s.saveQueued = true;
			return s.saving;
		}
		if (
			!s.canSave() ||
			s.reviewing ||
			!state.dirty ||
			s.choice > s.basis ||
			s.merging
		) {
			if (!state.dirty) s.flash = false;
			return Promise.resolve();
		}
		s.saving = run().finally(() => {
			s.saving = undefined;
			after();
		});
		s.markSave();
		return s.saving;
	}
	let saveOutcome: "saved" | "failed" | "conflict" | "stopped" = "stopped";
	async function run() {
		clearTimeout(s.saveTimer);
		s.saveDeadline = 0;
		s.saveQueued = false;
		saveOutcome = "stopped";
		const version = s.generation;
		try {
			const content = await s.evaluate(structuredClone(state.draft!));
			const sentFrom = state.loaded?.revision.content;
			const result = s.parse(
				await s.sync.save(content, s.basis, s.readSheet, s.flash),
			);
			s.rememberSaved(sentFrom, content);
			// Keep the old basis until the local edits are ready to be merged.
			// A close while evaluation is pending still needs that basis.
			const theirs =
				!state.destroyed && version !== s.generation
					? await s.evaluate(result.revision.content)
					: undefined;
			if (state.destroyed) {
				const closing = s.closing;
				if (!closing) return;
				if (version === closing.version && !closing.raw) {
					await draftOperation("app.draft.clear", draftArgs());
					return;
				}
				// The save can include someone else's edits. Carry forward only
				// edits made after it started; if they overlap, keep the original
				// draft and its revision so reopening can offer a review.
				const merged = mergeOutputContent(
					content,
					closing.content,
					result.revision.content,
				);
				if (merged.ok) {
					await Promise.allSettled([...pendingDraftWrites]);
					await draftOperation("app.draft.write", {
						...draftArgs(),
						revision: result.revision.revision,
						content: merged.content,
						words: unsavedWords(
							result.revision.content.workbook?.sheets,
							(merged.content as Content).workbook?.sheets,
						),
					});
				}
				return;
			}
			if (
				theirs &&
				state.draft &&
				concurrentCellInputs(content, state.draft, theirs).length
			) {
				// A peer's cell arrived in the save receipt while this editor was
				// typing the same cell. Keep the old basis for the normal choice.
				s.pendingRevision = Math.max(
					s.pendingRevision,
					result.revision.revision,
				);
				saveOutcome = "conflict";
				return;
			}
			state.loaded = result;
			s.basis = result.revision.revision;
			saveOutcome = "saved";
			if (version === s.generation) {
				state.dirty = false;
				// The saved copy stays as stored: later saves compare against it,
				// and edits here change cells in place.
				s.adopt(structuredClone(result.revision.content));
				syncGrid();
				syncRetainedDraft();
			} else if (theirs) {
				// Changes made while saving stay on top of what the server kept. Its
				// answer can hold other people's saves that it merged in; without
				// them here, the next save would put the older cells back.
				if (state.draft) {
					const merged = mergeOutputContent(content, state.draft, theirs, {
						prefer: "mine",
					});
					if (merged.ok) {
						const before = state.draft;
						s.adopt(merged.content as Content);
						s.generation++;
						s.arrive(before, state.draft);
						s.noticeReplaced(content, theirs, savedByAgent(result.revision));
						s.land(before, savedByAgent(result.revision));
						s.scheduleCalculation();
						syncGrid();
						s.showLanded();
					}
				}
				void retainDraft();
			}
		} catch (error) {
			if (state.destroyed || !(await s.verifyAccess())) return;
			if (s.pendingRevision > s.basis) saveOutcome = "conflict";
			else {
				saveOutcome = "failed";
				s.lasting = lastingSaveFailure(error);
				s.saveError = s.lasting || s.text(error);
			}
		}
	}
	/** Report the save and line up whatever comes next. */
	function after() {
		if (state.destroyed || !state.available) return;
		if (saveOutcome === "saved") {
			s.saveError = s.lasting = "";
			s.retryDelay = s.retryAt = 0;
			if (!s.noting) s.restStatus();
			s.flash = false;
			if (state.dirty) scheduleSave(s.saveQueued ? 0 : SAVE_PAUSE);
		} else if (saveOutcome === "failed" && s.lasting) {
			// Sending the same sheet again cannot work: say why once and wait
			// for the next change.
			s.retryDelay = s.retryAt = 0;
			s.restStatus();
		} else if (saveOutcome === "failed") {
			s.retryDelay = Math.min(
				RETRY_CAP,
				s.retryDelay ? s.retryDelay * 2 : RETRY_FIRST,
			);
			s.retryAt = Date.now() + s.retryDelay;
			s.restStatus();
			scheduleSave(s.retryDelay);
		} else if (!s.noting) s.restStatus();
		s.markSave();
		// A conflict merges the newer version in, then saves again.
		s.external();
	}
	async function chooseCsv(
		sheet: OsWorkbookSheet,
	): Promise<string | undefined> {
		const dialog = q<HTMLDialogElement>("#csv-dialog");
		if (dialog.open) return;
		const hiddenColumns = new Set(sheet.hiddenColumns);
		const columns = sheet.columns.flatMap((_, index) =>
			hiddenColumns.has(index) ? [] : [index],
		);
		const sharedRows = invisibleRows(sheet);
		// The file saved on the server has the shared filter; this window's own
		// text filter is added only for "Visible rows", and the dialog says so.
		const mine = myFilterRows(
			sheet,
			state.myQueries.get(sheet.id) ?? "",
			state.numberContext,
			sharedRows,
		).hidden;
		const hiddenRows = new Set([...sharedRows, ...mine]);
		const labels = workbookColumnHeaders(sheet.columns);
		const headers = columns.map((index) => labels[index] ?? null);
		const hasLabels = headers.some((value) => value !== null);
		const firstRow = columns.map((index) => sheet.rows[0]?.[index]);
		// Imported ranges can store their field names in cells instead of column
		// labels. Keep the row in place and count it separately from data.
		const firstRowIsHeader =
			!hasLabels &&
			sheet.filter?.row !== -1 &&
			sheet.rows.length > 0 &&
			(sheet.filter?.row === 0 ||
				(firstRow.some(
					(cell) => typeof cell?.value === "string" && cell.value.trim(),
				) &&
					firstRow.every(
						(cell) =>
							!cell?.input.startsWith("=") &&
							(cell?.value == null || typeof cell.value === "string"),
					)));
		const firstDataRow = firstRowIsHeader ? 1 : 0;
		const allCount = sheet.rows.length - firstDataRow;
		let visibleCount = allCount;
		for (const row of hiddenRows) {
			if (row >= firstDataRow && row < sheet.rows.length) visibleCount--;
		}
		q("#csv-sheet").textContent = `${sheet.name} · Visible columns only`;
		q("#csv-headers").textContent = hasLabels
			? "Uses the sheet’s column names as CSV headers."
			: firstRowIsHeader && !hiddenRows.has(0)
				? "Uses the first row as CSV headers."
				: "Keeps cell values as they appear, without adding column letters.";
		q("#csv-visible").textContent = `Visible rows (${visibleCount})`;
		const leaves = [
			...(filteredRows(sheet).size
				? [germanCopy("by the shared filter", "durch den gemeinsamen Filter")]
				: []),
			...(mine.size
				? [germanCopy("by your own filter", "durch Ihren eigenen Filter")]
				: []),
			...(sheet.hiddenRows?.length ? [germanCopy("by hand", "von Hand")] : []),
		];
		q("#csv-visible-detail").textContent = leaves.length
			? germanCopy(
					`Leaves out rows hidden ${leaves.join(" and ")}.`,
					`Lässt Zeilen aus, die ${leaves.join(" und ")} ausgeblendet sind.`,
				)
			: germanCopy(
					"No row is filtered or hidden.",
					"Keine Zeile ist gefiltert oder ausgeblendet.",
				);
		q("#csv-all").textContent = `All rows (${allCount})`;
		dialog.returnValue = "";
		dialog.showModal();
		const scope = await new Promise<string>((resolve) => {
			dialog.addEventListener("close", () => resolve(dialog.returnValue), {
				once: true,
			});
		});
		q("#download").focus({ preventScroll: true });
		if (scope !== "visible" && scope !== "all") return;
		const rows: OsSheetCell[][] = hasLabels ? [headers] : [];
		for (const [index, row] of sheet.rows.entries()) {
			if (scope === "visible" && hiddenRows.has(index)) continue;
			rows.push(columns.map((column) => sheetCsvCellValue(row[column])));
		}
		return sheetCsvText(rows);
	}

	async function download(
		kind: "csv" | "xlsx" | "pdf",
		options: { revisionHeader?: boolean; includeComments?: boolean } = {},
	): Promise<void> {
		if (!state.loaded || !state.available || state.busy) return;
		try {
			// Download what is on screen, not the version from a moment ago.
			s.ctx.commitCell();
			s.ctx.commitFormula();
			if (state.dirty) await save();
			if (!state.loaded) return;
			if (state.dirty) {
				s.note("Wait for the sheet to finish saving before downloading.", true);
				return;
			}
			if (kind === "csv") {
				const { output, revision } = state.loaded;
				// A saved revision can still have older calculated values. Use the
				// evaluated sheet already shown by the editor.
				const workbook = state.draft?.workbook ?? revision.content.workbook;
				const text = await chooseCsv(activeWorkbookSheet(workbook));
				if (text === undefined || state.destroyed || !state.available) return;
				await bridge.call("app.download", {
					filename:
						(output.title || "Sheet").replace(/[\\/:*?"<>|]/g, "_") + ".csv",
					mimeType: "text/csv;charset=utf-8",
					text,
				});
			} else {
				const result = await bridge.call<
					{ commentCounts?: WordExportCommentCounts } | undefined
				>("app.exportOutput", {
					slot: s.slot,
					format: kind,
					...options,
					expectedRevision: state.loaded.revision.revision,
				});
				if (result?.commentCounts)
					s.note(sheetExportCommentNotice(result.commentCounts));
			}
		} catch (error) {
			if (state.destroyed || !(await s.verifyAccess())) return;
			s.note("Couldn't download the sheet. " + s.text(error), true);
		}
	}

	/** Leaving the page: keep a safety copy and save what is finished. */
	const leaving = () => {
		if (!s.unsaved()) return;
		void retainDraft();
		if (state.dirty) {
			s.retryAt = 0;
			void save();
		}
	};
	/** The person left the sheet: what is still in a cell counts as entered. */
	const left = () => {
		if (s.canSave()) {
			s.ctx.commitCell();
			s.ctx.commitFormula();
		}
		leaving();
	};
	const onVisibility = () => {
		if (document.visibilityState === "hidden") leaving();
	};
	const onOnline = () => {
		if (!s.noting) s.restStatus();
		else s.markSave();
		if (!state.dirty || s.lasting) return;
		s.retryAt = 0;
		void save();
	};
	const beforeUnload = (event: BeforeUnloadEvent) => {
		if (!s.unsaved()) return;
		leaving();
		event.preventDefault();
		event.returnValue = "";
	};
	const settled = () =>
		Promise.allSettled([s.saving, ...pendingDraftWrites, draftQueue]);

	return {
		draftArgs,
		draftOperation,
		snapshotDraft,
		retainDraft,
		retainSoon,
		syncRetainedDraft,
		load,
		review,
		keepReviewed,
		scheduleSave,
		save,
		download,
		leaving,
		left,
		onVisibility,
		onOnline,
		beforeUnload,
		settled,
	};
}
