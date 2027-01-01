import type { AppRuntimeFormatters } from "@/lib/app-runtime-formatting";
import type { AppRuntimeFocus } from "../lib/app-runtime-protocol";
import type { OsWorkbookSheet } from "@tedix/api-contract/schemas/os-output-workbook";
import type { createOutputSync } from "../lib/output-sync";
import type { Coordinate, Bounds } from "../lib/sheet-grid";
import type { Content, Saved, SheetState } from "./sheet-state";
import type { SheetLand } from "./sheet-sync-land";
import type { SheetMerge } from "./sheet-sync-merge";
import type { SheetSave } from "./sheet-sync-save";

export type RetainedDraft = { revision: number; content: Content };

export interface SheetClientBridge {
	format: AppRuntimeFormatters;
	call<T = unknown>(method: string, args?: unknown): Promise<T>;
	reportFocus?(focus: AppRuntimeFocus | null): void;
}

export interface SyncContext {
	state: Pick<
		SheetState,
		| "loaded"
		| "draft"
		| "visitor"
		| "historyAvailable"
		| "busy"
		| "dirty"
		| "available"
		| "destroyed"
		| "selection"
		| "editing"
		| "tabBounds"
		| "formulaDirty"
		| "copied"
		| "hiddenRows"
		| "lit"
		| "offering"
		| "tabsShown"
		| "closeMenu"
		| "numberContext"
		| "myQueries"
	>;
	bridge: SheetClientBridge;
	style: HTMLStyleElement;
	q: <T extends HTMLElement = HTMLElement>(selector: string) => T;
	grid: HTMLElement;
	table: HTMLTableElement;
	formula: HTMLInputElement;
	namebox: HTMLInputElement;
	tabs: HTMLSelectElement;
	tabButtons: HTMLElement;
	status: HTMLElement;
	statusText: HTMLElement;
	saveStatus: HTMLElement;
	statsBox: HTMLElement;
	updates: HTMLElement;
	toolControls: (HTMLButtonElement | HTMLSelectElement | HTMLInputElement)[];
	sheet: () => OsWorkbookSheet;
	bounds: () => Bounds;
	pad: (target: OsWorkbookSheet, row: number, column: number) => void;
	touched: Set<string>;
	resetGrid: () => void;
	paintWindow: () => void;
	markTabs: () => void;
	syncChrome: () => void;
	renderCharts: () => void;
	syncGrid: () => void;
	measure: () => void;
	reveal: (point?: Coordinate) => void;
	commitCell: () => void;
	commitFormula: () => void;
	fitToolbar: () => void;
}

type Timer = ReturnType<typeof setTimeout> | undefined;

/** What the sync remembers between calls; its parts read and change it. */
interface SyncState {
	canEdit: boolean;
	slot: string;
	// Counts every change to the unsaved sheet, so late answers can be dropped.
	generation: number;
	pendingRevision: number;
	basis: number;
	workspaceId: string;
	// A newer saved version that overlaps the unsaved changes, awaiting a choice.
	choice: number;
	retainedConflict: RetainedDraft | undefined;
	// Looking at changes from an earlier visit that were never saved.
	reviewing: boolean;
	calcTimer: Timer;
	retainTimer: Timer;
	saveTimer: Timer;
	statusTimer: Timer;
	litTimer: Timer;
	offerTimer: Timer;
	saving: Promise<void> | undefined;
	saveQueued: boolean;
	saveDeadline: number;
	retryDelay: number;
	retryAt: number;
	saveError: string;
	// Why the last save cannot succeed as it is; empty while saving may recover.
	lasting: string;
	fatal: string;
	flash: boolean;
	merging: boolean;
	refreshing: boolean;
	// A short message is on screen; a quiet save must not wipe it early.
	noting: boolean;
	// What to keep for the next visit when the editor closes mid-save.
	closing: { content: Content; raw: boolean; version: number } | undefined;
	// Saves send only what changed and catching up fetches only what changed.
	// The slot is known once the host has answered, hence the late start.
	sync: ReturnType<typeof createOutputSync<Content, Saved>>;
}

/** The functions defined by createSheetSync that the sync's other parts call. */
export interface SyncCore {
	ctx: SyncContext;
	call<T = Saved>(method: string, input?: unknown): Promise<T>;
	readSheet(): Promise<Saved>;
	readLatest(): Promise<Saved>;
	evaluate(content: Content): Promise<Content>;
	text(error: unknown): string;
	canSave(): boolean;
	editable(): boolean;
	unsaved(): boolean;
	markSave(): void;
	restStatus(): void;
	note(value: string, error?: boolean, time?: number): void;
	historyButtons(): void;
	controls(): void;
	parse(value: Saved): Saved;
	denied(error: unknown): boolean;
	verifyAccess(): Promise<boolean>;
	unavailable(error: unknown): Promise<void>;
}

/** One sheet editor's sync: its state and every part's functions. */
export type SheetSync = SyncState &
	SyncCore &
	SheetLand &
	SheetMerge &
	SheetSave;
