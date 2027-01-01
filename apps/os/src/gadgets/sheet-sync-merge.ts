import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import { invisibleRows } from "@tedix/api-contract/utils/workbook-filter";
import { germanCopy } from "@/shared/os-copy-de";
import { cellLabel } from "../lib/sheet-grid";
import {
	mergeOutputContent,
	type OutputMergePreference,
} from "@tedix/api-contract/utils/output-merge";
import {
	concurrentCellInputs,
	concurrentRowEntries,
} from "@tedix/api-contract/utils/output-merge-grid";
import { diffOutputContent } from "@tedix/api-contract/utils/output-patch";
import { OS_SHEET_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import { offsetFormula } from "@tedix/api-contract/utils/os-workbook-pivot";
import { allowsSheetInput } from "@tedix/api-contract/utils/sheet-choice-lists";
import { insertRows } from "../lib/workbook-rows-columns";
import { savedByAgent } from "../lib/landed-changes";
import type { Content, Saved } from "./sheet-state";
import type { SheetSync } from "./sheet-sync-types";

/** How long this tab remembers cells it saved, to say when someone replaces them. */
const RACE_WINDOW_MS = 60_000;
/** How long the notice about replaced cells stays, with the way back. */
const REPLACED_MS = 20_000;
/** A save touching more cells than this (a paste) is not followed cell by cell. */
const RACE_NOTICE_CELLS = 100;
/** Most replaced cells the notice names one by one. */
const MAX_NAMED = 5;

type RowEntries = ReturnType<typeof concurrentRowEntries>;

function addEntriesBelow(
	merged: Content,
	entries: RowEntries,
): Content | undefined {
	let workbook = structuredClone(merged.workbook!);
	for (const { sheetId, row, cells } of [...entries].reverse()) {
		const at = row + 1;
		let target = workbook.sheets.find(({ id }) => id === sheetId)!;
		if (
			at >= OS_SHEET_MAX_ROWS ||
			target.rows
				.slice(0, at)
				.some((line, index) =>
					line.some((cell) => index + (cell?.exportRowSpan ?? 1) > at),
				)
		)
			return undefined;
		if (
			target.rows[at]?.some(
				(cell) => cell?.input || cell?.exportColumnSpan || cell?.exportRowSpan,
			) ||
			target.pictures?.some((picture) => picture.row === at) ||
			target.hiddenRows?.includes(at)
		) {
			const expanded = insertRows(workbook, sheetId, at);
			if (expanded === workbook) return undefined;
			workbook = expanded;
			target = workbook.sheets.find(({ id }) => id === sheetId)!;
		}
		const destination = [...(target.rows[at] ?? [])];
		for (const [column, cell] of cells.entries()) {
			if (!cell?.input) continue;
			const input = offsetFormula(cell.input, 1, 0);
			if (!allowsSheetInput(target, at, column, input)) return undefined;
			while (destination.length <= column) destination.push(null);
			const { exportRowSpan, exportColumnSpan, ...entry } = cell;
			destination[column] = {
				...destination[column],
				...entry,
				input,
				value: null,
			};
		}
		target.rows[at] = destination;
	}
	return { ...merged, workbook };
}

export interface SheetMerge {
	banner(value?: string, actions?: [string, string, () => void][]): void;
	adopt(content: Content): void;
	scheduleCalculation(): void;
	external(): void;
	rememberSaved(before: Content | undefined, after: Content): void;
	noticeReplaced(
		previous: Content,
		incoming: Content,
		agent: boolean,
		saver?: string | null,
	): void;
	onMessage(event: MessageEvent): void;
}

/** Bringing other people's saves into the open sheet. */
export function createSheetMerge(s: SheetSync): SheetMerge {
	const {
		state,
		q,
		status,
		updates,
		sheet,
		paintWindow,
		syncChrome,
		renderCharts,
		syncGrid,
	} = s.ctx;

	function banner(value = "", actions: [string, string, () => void][] = []) {
		updates.replaceChildren();
		if (!value) return;
		const label = document.createElement("span");
		label.textContent = value;
		updates.append(label);
		actions.forEach(([name, key, run], index) => {
			const button = document.createElement("button");
			button.type = "button";
			button.textContent = name;
			button.dataset.choice = key;
			if (index === 0) button.className = "primary";
			button.onclick = run;
			updates.append(button);
		});
	}

	/** Take a newer copy of the sheet without leaving the tab this person is on. */
	function adopt(content: Content) {
		const active = state.draft?.workbook?.activeSheetId;
		if (
			active &&
			content.workbook?.sheets.some(
				(item) => item.id === active && !item.hidden,
			)
		)
			content.workbook.activeSheetId = active;
		state.draft = content;
	}
	async function calculate() {
		if (!state.draft) return;
		const version = s.generation;
		try {
			const content = await s.evaluate(structuredClone(state.draft));
			if (version !== s.generation || state.destroyed) return;
			adopt(content);
			if (sheet().filter) {
				const hiddenRows = invisibleRows(sheet());
				if (
					hiddenRows.size !== state.hiddenRows.size ||
					[...hiddenRows].some((row) => !state.hiddenRows.has(row))
				) {
					syncGrid();
					return;
				}
			}
			paintWindow();
			syncChrome();
			renderCharts();
		} catch (error) {
			if (!state.destroyed) s.note(s.text(error), true);
		}
	}
	function scheduleCalculation() {
		clearTimeout(s.calcTimer);
		s.calcTimer = setTimeout(() => void calculate(), 10);
	}

	let layoutConflict: Saved | undefined;
	let rowConflict = false;
	let cellConflict:
		| {
				revision: number;
				generation: number;
				text: string;
				rowChoice?: "below" | "theirs";
		  }
		| undefined;
	function keepOriginalLayout() {
		if (!layoutConflict || s.choice <= s.basis) return;
		s.ctx.commitCell();
		s.ctx.commitFormula();
		// Save against exactly the revision shown by the choice. A newer
		// competing save has to be checked again before we can replace it.
		state.loaded = layoutConflict;
		s.basis = layoutConflict.revision.revision;
		s.choice = 0;
		layoutConflict = undefined;
		s.resetHistory();
		s.historyButtons();
		banner();
		void s.retainDraft();
		void s.save();
	}

	/** Decide what to do about a newer saved version, if there is one. */
	function external() {
		if (!state.loaded || state.busy || !state.available || state.destroyed)
			return;
		if (s.retainedConflict) {
			banner(
				"You have changes from an earlier visit that were never saved, and this sheet has changed since.",
				[
					["Show my changes", "review", () => void s.review()],
					["Discard them", "discard", () => void s.load(true)],
				],
			);
			return;
		}
		if (s.reviewing) {
			banner(
				"These are your earlier changes. Keeping them replaces what others changed in this sheet since.",
				[
					["Keep mine", "mine", s.keepReviewed],
					["Use theirs", "theirs", () => void s.load(true)],
				],
			);
			return;
		}
		if (state.dirty && s.choice > s.basis) {
			s.markSave();
			if (layoutConflict)
				banner(
					germanCopy(
						"The row layout changed before your edits could be saved. Your typing is still here. Keep your version to replace the other editor’s changes, or use theirs to discard your unsaved edits.",
						"Die Zeilen wurden verschoben, bevor du speichern konntest. Deine Eingaben sind noch da. Behalte deine Version, um die Änderungen der anderen Person zu ersetzen, oder verwende die andere Version, um deine ungespeicherten Änderungen zu verwerfen.",
					),
					[
						[
							germanCopy("Keep my version", "Meine Version behalten"),
							"mine",
							keepOriginalLayout,
						],
						[
							germanCopy("Use their version", "Andere Version verwenden"),
							"theirs",
							() => void s.load(true),
						],
					],
				);
			else if (rowConflict)
				banner(
					germanCopy(
						"You both started filling the same empty row. Add your entry below theirs, or use their entry.",
						"Ihr habt beide dieselbe leere Zeile ausgefüllt. Füge deinen Eintrag darunter ein oder verwende den anderen Eintrag.",
					),
					[
						[
							germanCopy("Add mine below", "Meinen Eintrag darunter einfügen"),
							"add-below",
							() => chooseRow("below"),
						],
						[
							germanCopy("Use theirs", "Anderen Eintrag verwenden"),
							"theirs",
							() => chooseRow("theirs"),
						],
					],
				);
			else if (cellConflict) {
				const conflict = cellConflict;
				banner(conflict.text, [
					[
						germanCopy("Put mine back", "Meinen Wert wiederherstellen"),
						"mine",
						() => void mergeLatest("mine", conflict),
					],
					[
						germanCopy("Keep saved value", "Gespeicherten Wert behalten"),
						"theirs",
						() => void mergeLatest("theirs", conflict),
					],
				]);
				if (s.pendingRevision > conflict.revision)
					void mergeLatest(undefined, conflict);
			} else
				banner(
					"Someone else changed the same cells you just edited. Choose which version to keep there; all other changes from both of you are kept.",
					[
						["Keep mine", "mine", () => void mergeLatest("mine")],
						["Use theirs", "theirs", () => void mergeLatest("theirs")],
					],
				);
			return;
		}
		if (state.offering && s.landed.undoable)
			banner("An agent changed this sheet.", [
				["Undo agent change", "undo", s.undoLanded],
			]);
		else {
			state.offering = false;
			if (replaced)
				banner(replaced.text, [
					["Put mine back", "put-back", putBack],
					["Keep theirs", "theirs", forgetReplaced],
				]);
			else banner();
		}
		const current = Math.max(s.pendingRevision, state.loaded.revision.revision);
		if (current <= s.basis) {
			s.pendingRevision = 0;
			return;
		}
		if (s.saving || s.merging || s.refreshing) return;
		// Text still being typed waits; the update merges once the cell is done.
		if (state.formulaDirty || state.editing) return;
		if (state.dirty) {
			if (current > s.choice) void mergeLatest();
		} else void refresh();
	}
	/**
	 * Cells this tab saved a moment ago, so a later save by someone else that
	 * replaces them is said out loud instead of changing them unseen.
	 */
	const recentSaves = new Map<
		string,
		{ input: string; at: number; line: string[] }
	>();
	let replaced:
		| {
				text: string;
				cells: { sheet: string; row: number; column: number; input: string }[];
				/** The cells were in a row that is gone: it is put back first. */
				gone?: { sheet: string; row: number };
		  }
		| undefined;
	let replacedTimer: ReturnType<typeof setTimeout> | undefined;
	function forgetReplaced() {
		clearTimeout(replacedTimer);
		replaced = undefined;
		if (!state.destroyed) external();
	}
	function putBack() {
		const { cells = [], gone } = replaced ?? {};
		s.edit(() => {
			if (gone)
				state.draft!.workbook = insertRows(
					state.draft!.workbook!,
					gone.sheet,
					gone.row,
					1,
				);
			for (const { sheet: id, row, column, input } of cells) {
				const target = state.draft!.workbook!.sheets.find(
					(item) => item.id === id,
				);
				if (!target) continue;
				s.ctx.pad(target, row, column);
				target.rows[row]![column] = {
					...target.rows[row]![column],
					input,
					value: null,
				};
			}
		});
		forgetReplaced();
	}
	const short = (value: string) =>
		value.length > 40 ? `${value.slice(0, 39)}…` : value;
	/**
	 * Whether a row is still the one saved, by its other cells: rows added or
	 * removed above it put another row in its place.
	 */
	const sameRow = (
		line: string[],
		now: OsWorkbookSheet["rows"][number],
		column: number,
	) => {
		const others = line.flatMap((input, index) =>
			input && index !== column ? [input === (now[index]?.input ?? "")] : [],
		);
		return !others.length || others.includes(true);
	};
	/** A row someone else removed right after this tab saved text into it. */
	function noticeRemoved(
		previous: Content,
		incoming: Content,
		now: number,
	): typeof replaced {
		for (const [key, { input, at: savedAt, line }] of recentSaves) {
			const [id, place] = key.split("!") as [string, string];
			const [row, column] = place.split(":").map(Number) as [number, number];
			const item = incoming.workbook?.sheets.find((one) => one.id === id);
			const prior = previous.workbook?.sheets.find((one) => one.id === id);
			// Changed neighboring cells can look like a missing row. Only offer
			// to insert a row when the saved sheet actually got shorter.
			if (
				!input ||
				!item ||
				!prior ||
				item.rows.length >= prior.rows.length ||
				now - savedAt > RACE_WINDOW_MS
			)
				continue;
			// Rows are told apart by their other cells.
			if (!line.some((other, index) => other && index !== column)) continue;
			if (item.rows.some((other) => sameRow(line, other, column))) continue;
			recentSaves.clear();
			const at = Math.min(row, item.rows.length);
			return {
				text: `Someone else deleted the row with your “${short(input)}”.`,
				gone: { sheet: id, row: at },
				cells: line.flatMap((other, index) =>
					other ? [{ sheet: id, row: at, column: index, input: other }] : [],
				),
			};
		}
		return undefined;
	}
	function rememberSaved(before: Content | undefined, after: Content) {
		const now = Date.now();
		for (const [key, entry] of recentSaves)
			if (now - entry.at > RACE_WINDOW_MS) recentSaves.delete(key);
		const changed: Array<[string, string, string[]]> = [];
		for (const item of after.workbook?.sheets ?? []) {
			const old = before?.workbook?.sheets.find((row) => row.id === item.id);
			const text = (line: (typeof item.rows)[number]) =>
				JSON.stringify(line.map((cell) => cell?.input ?? ""));
			const known = new Set(old?.rows.map(text));
			item.rows.forEach((line, row) => {
				// Moved by a row added or removed above it, or by sorting.
				if (known.has(text(line))) return;
				line.forEach((cell, column) => {
					const input = cell?.input ?? "";
					if ((old?.rows[row]?.[column]?.input ?? "") !== input)
						changed.push([
							`${item.id}!${row}:${column}`,
							input,
							line.map((other) => other?.input ?? ""),
						]);
				});
			});
			if (changed.length > RACE_NOTICE_CELLS) return;
		}
		for (const [key, input, line] of changed)
			recentSaves.set(key, { input, at: now, line });
	}
	/** Say so when someone else's save just replaced cells this tab saved. */
	function noticeReplaced(
		previous: Content,
		incoming: Content,
		agent: boolean,
		saver?: string | null,
	) {
		if (agent || !recentSaves.size) return;
		const now = Date.now();
		const removed = noticeRemoved(previous, incoming, now);
		if (removed) {
			clearTimeout(replacedTimer);
			replacedTimer = setTimeout(forgetReplaced, REPLACED_MS);
			replaced = removed;
			return;
		}
		const cells: {
			sheet: OsWorkbookSheet;
			row: number;
			column: number;
			input: string;
			theirs: string;
		}[] = [];
		for (const item of incoming.workbook?.sheets ?? [])
			item.rows.forEach((line, row) =>
				line.forEach((cell, column) => {
					const key = `${item.id}!${row}:${column}`,
						saved = recentSaves.get(key),
						theirs = cell?.input ?? "";
					if (!saved || saved.input === theirs) return;
					recentSaves.delete(key);
					if (
						now - saved.at <= RACE_WINDOW_MS &&
						sameRow(saved.line, line, column)
					)
						cells.push({
							sheet: item,
							row,
							column,
							input: saved.input,
							theirs,
						});
				}),
			);
		if (!cells.length) return;
		const first = cells[0]!,
			names = cells.slice(0, MAX_NAMED).map((cell) => {
				const ref = cellLabel({ row: cell.row, column: cell.column });
				return cell.sheet.id === sheet().id ? ref : `${cell.sheet.name}!${ref}`;
			}),
			name = names[0]!,
			more = cells.length - names.length;
		const editor = saver || "someone else";
		clearTimeout(replacedTimer);
		replacedTimer = setTimeout(forgetReplaced, REPLACED_MS);
		replaced = {
			cells: cells.map((cell) => ({ ...cell, sheet: cell.sheet.id })),
			text:
				cells.length > 1
					? `Someone else wrote over ${cells.length} cells you just edited: ${names.join(", ")}${more ? ` and ${more} more` : ""}.`
					: first.theirs
						? `${name}: ${editor} wrote “${short(first.theirs)}” over your ${first.input ? `“${short(first.input)}”` : "empty cell"}.`
						: `${name}: ${editor} cleared your “${short(first.input)}”.`,
		};
	}
	/**
	 * A read is over: the save it was `asked` for, and any up to the `revision`
	 * it returned, need no other. A newer save announced while it was on its
	 * way stays pending, or nobody would fetch it until the next change.
	 */
	function noticesRead(asked: number, revision = 0) {
		if (s.pendingRevision <= Math.max(asked, revision)) s.pendingRevision = 0;
	}
	/** Show someone else's save in place when nothing here is unsaved. */
	async function refresh() {
		if (!state.loaded || !state.draft) return;
		s.refreshing = true;
		const asked = s.pendingRevision;
		const version = s.generation;
		let again = false;
		try {
			const latest = s.parse(await s.readLatest());
			if (latest.output.id !== state.loaded?.output.id)
				throw new Error("The sheet binding changed");
			if (state.destroyed) return;
			noticesRead(asked, latest.revision.revision);
			if (latest.revision.revision <= s.basis) return;
			const content = await s.evaluate(latest.revision.content);
			if (state.destroyed) return;
			if (version !== s.generation || s.unsaved()) {
				// Edited meanwhile: the merge path takes it from here.
				s.pendingRevision = Math.max(
					s.pendingRevision,
					latest.revision.revision,
				);
				again = true;
				return;
			}
			const before = state.draft!;
			const saver =
				latest.revision.revision === s.basis + 1
					? latest.revision.savedByName
					: undefined;
			state.loaded = latest;
			s.basis = latest.revision.revision;
			adopt(content);
			s.arrive(before, state.draft!);
			noticeReplaced(before, content, savedByAgent(latest.revision), saver);
			q("h1").textContent = latest.output.title;
			s.land(before, savedByAgent(latest.revision));
			syncGrid();
			s.showLanded();
			external();
		} catch (error) {
			noticesRead(asked);
			if (!state.destroyed && s.denied(error)) await s.unavailable(error);
		} finally {
			s.refreshing = false;
			if (again || s.pendingRevision > s.basis) external();
		}
	}
	/**
	 * Bring someone else's newer save into the unsaved sheet, without locking
	 * the grid. Only changes made on top of the version this editor loaded can
	 * merge here.
	 */
	function chooseRow(prefer: "below" | "theirs") {
		s.ctx.commitCell();
		s.ctx.commitFormula();
		void mergeLatest(undefined, undefined, prefer);
	}

	async function mergeLatest(
		prefer?: OutputMergePreference,
		shown?: NonNullable<typeof cellConflict>,
		rowChoice = shown?.rowChoice,
	) {
		if (
			!state.loaded ||
			!state.draft ||
			!state.dirty ||
			state.formulaDirty ||
			state.editing ||
			state.busy ||
			s.merging ||
			s.saving ||
			state.destroyed ||
			s.retainedConflict ||
			s.reviewing ||
			s.basis !== state.loaded.revision.revision
		)
			return;
		s.merging = true;
		const asked = s.pendingRevision;
		const version = s.generation;
		let again = false;
		try {
			const latest = s.parse(await s.readLatest());
			if (state.destroyed) return;
			// Never retry in a loop: the next change notice or save tries again.
			noticesRead(asked, latest.revision.revision);
			if (latest.revision.revision <= s.basis) {
				s.choice = 0;
				return;
			}
			const [base, theirs] = await Promise.all([
				s.evaluate(state.loaded.revision.content),
				s.evaluate(latest.revision.content),
			]);
			if (state.destroyed) return;
			const stale = () => {
				if (version === s.generation && !state.editing && !state.formulaDirty)
					return false;
				s.pendingRevision = Math.max(
					s.pendingRevision,
					latest.revision.revision,
				);
				again = true;
				return true;
			};
			if (stale()) return;
			if (
				shown &&
				(shown.revision !== latest.revision.revision ||
					shown.generation !== version)
			) {
				prefer = undefined;
				rowChoice = undefined;
			}
			const entries = concurrentRowEntries(base, state.draft, theirs);
			if (entries.length && !rowChoice) {
				layoutConflict = undefined;
				rowConflict = true;
				cellConflict = undefined;
				s.choice = latest.revision.revision;
				return;
			}
			const cells = concurrentCellInputs(base, state.draft, theirs);
			const saver =
				latest.revision.revision === s.basis + 1
					? latest.revision.savedByName
					: undefined;
			if (cells.length && !prefer) {
				const quote = (input: string) =>
					input ? `“${input}”` : germanCopy("empty", "leer");
				cellConflict = {
					revision: latest.revision.revision,
					generation: version,
					rowChoice,
					text: cells
						.map((cell) => {
							const ref = cellLabel({ row: cell.row, column: cell.column });
							const name =
								cell.sheetId === sheet().id ? ref : `${cell.sheetName}!${ref}`;
							const saved = saver
								? germanCopy(`Saved by ${saver}`, `Gespeichert von ${saver}`)
								: germanCopy("Saved value", "Gespeicherter Wert");
							return germanCopy(
								`${name}: ${saved}: ${quote(cell.theirs)}. Yours: ${quote(cell.mine)}.`,
								`${name}: ${saved}: ${quote(cell.theirs)}. Dein Wert: ${quote(cell.mine)}.`,
							);
						})
						.join("\n"),
				};
				layoutConflict = undefined;
				rowConflict = false;
				s.choice = latest.revision.revision;
				return;
			}
			let mine = state.draft;
			if (entries.length) {
				// The saved entries own these coordinates. Merge other local edits
				// normally, then apply the row choice to that merged sheet.
				mine = structuredClone(mine);
				for (const { sheetId, row } of entries) {
					const target = mine.workbook!.sheets.find(
						({ id }) => id === sheetId,
					)!;
					target.rows[row] =
						base.workbook!.sheets.find(({ id }) => id === sheetId)?.rows[row] ??
						[];
				}
			}
			const result = mergeOutputContent(base, mine, theirs, {
				prefer: prefer ?? "mine",
			});
			if (!result.ok) {
				layoutConflict = result.rowLayoutConflict ? latest : undefined;
				rowConflict = false;
				cellConflict = undefined;
				s.choice = latest.revision.revision;
				return;
			}
			const content = result.content as Content;
			const resolved =
				rowChoice === "below" && entries.length
					? addEntriesBelow(content, entries)
					: content;
			if (!resolved) {
				s.note(
					germanCopy(
						"Your entry can’t fit below this row. Your edits are still here.",
						"Dein Eintrag passt nicht unter diese Zeile. Deine Änderungen sind noch da.",
					),
					true,
				);
				return;
			}
			const merged = await s.evaluate(resolved);
			if (state.destroyed || stale()) return;
			s.choice = 0;
			layoutConflict = undefined;
			rowConflict = false;
			cellConflict = undefined;
			const before = state.draft;
			state.loaded = latest;
			s.basis = latest.revision.revision;
			adopt(merged);
			s.generation++;
			if (entries.length || shown) {
				s.rebaseHistory(theirs, merged);
				s.historyButtons();
			} else s.arrive(before, merged);
			noticeReplaced(base, theirs, savedByAgent(latest.revision), saver);
			s.land(before, savedByAgent(latest.revision));
			syncGrid();
			s.showLanded();
			if (rowChoice === "below") {
				const entry = entries.find(({ sheetId }) => sheetId === sheet().id);
				if (entry) {
					const point = {
						row: entry.row + 1,
						column: entry.cells.findIndex((cell) => !!cell?.input),
					};
					state.selection = { anchor: point, focus: point };
					s.ctx.reveal(point);
					syncChrome();
				}
			}
			if (shown)
				state.dirty = !!diffOutputContent(latest.revision.content, merged);
			s.syncRetainedDraft();
			if (state.dirty) s.scheduleSave(0);
		} catch (error) {
			noticesRead(asked);
			if (state.destroyed) return;
			if (s.denied(error)) await s.unavailable(error);
			else {
				s.note(
					"Couldn't bring in the latest changes yet. Your work is still here.",
					true,
				);
				status.title = s.text(error);
			}
		} finally {
			s.merging = false;
			// Typing during the merge restarts it shortly, not in a tight loop.
			if (again) setTimeout(external, 300);
			else external();
		}
	}

	const onMessage = (event: MessageEvent) => {
		if (
			event.source !== window.parent ||
			event.data?.jsonrpc !== "2.0" ||
			event.data.method !== "tedix/outputs-changed" ||
			!Array.isArray(event.data.params?.outputs)
		)
			return;
		for (const output of event.data.params.outputs)
			if (
				output.slot === s.slot &&
				(!state.loaded || output.outputId === state.loaded.output.id) &&
				Number.isInteger(output.revision) &&
				output.revision > 0
			)
				s.pendingRevision = Math.max(s.pendingRevision, output.revision);
		external();
	};

	return {
		banner,
		adopt,
		scheduleCalculation,
		external,
		rememberSaved,
		noticeReplaced,
		onMessage,
	};
}
