import type { AppRuntimeFormatters } from "@/lib/app-runtime-formatting";
import type {
	OsPresentationCanvasSlide,
	OsPresentationDeck,
	OsPresentationElement,
	OsPresentationElementType,
	OsPresentationLogo,
} from "@tedix/api-contract/schemas/os-output-presentation";
import type { PresentationAppearance } from "@tedix/api-contract/utils/presentation-style";
import type { SnapTargets } from "../lib/slide-snap";
import type { SlideElementAction } from "../lib/slide-element-actions";
import type { createSlideLinkedImages } from "../lib/slide-linked-images";

export interface SlidesClientBridge {
	format: AppRuntimeFormatters;
	call<T = unknown>(method: string, args?: unknown): Promise<T>;
	onNavigate?(handler: (anchor: string) => void): Promise<void>;
	/** Tells the page a slide show started or ended, so it can fill the screen. */
	present?(active: boolean, speaker?: "open" | "update", frame?: unknown): void;
}
export type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
/** The ends of an arrow, which drag on their own. */
export type Grip = Handle | "from" | "to";
/** The parts of a card or box written separately. */
export type CardPart = "eyebrow" | "title" | "body";
// One press on the slide: moving or resizing elements, or drawing a
// selection box over the empty slide.
type PointerGesture = {
	id: number;
	x: number;
	y: number;
	box: DOMRect;
	handle: Grip | null;
	crop?: { ratio: number; zoom: number };
	moving: Array<{
		original: OsPresentationElement;
		next?: OsPresentationElement;
	}>;
	moved: boolean;
	// A plain click on one element of several selects only that one.
	collapse?: string;
	// A click on the one selected text element starts writing in it.
	write?: string;
	part?: CardPart;
	targets?: SnapTargets;
	marquee?: { node: HTMLElement; base: Set<string> };
};

export const NO_TEXT: OsPresentationElementType[] = [
	"image",
	"svg",
	"divider",
	"arrow",
	"logo",
	"table",
	"chart",
];
export const ELEMENT_NAMES: Record<OsPresentationElementType, string> = {
	text: "Text",
	title: "Title",
	subtitle: "Subtitle",
	bullet: "Bullets",
	shape: "Shape",
	card: "Card",
	box: "Box",
	arrow: "Arrow",
	label: "Label",
	divider: "Divider",
	image: "Image",
	svg: "SVG",
	logo: "Logo",
	sectionLabel: "Section label",
	tonePill: "Pill",
	table: "Table",
	chart: "Chart",
};

export function createSlidesState() {
	return {
		deck: undefined as OsPresentationDeck | undefined,
		viewedId: undefined as string | undefined,
		// The selected elements on the current slide.
		selection: new Set<string>(),
		// Loading may enter edit mode after checking the revision and access.
		editMode: false,
		loading: true,
		available: false,
		destroyed: false,
		exporting: false,
		// When the person last moved to another slide themself.
		lastNav: 0,
		history: [] as OsPresentationDeck[],
		future: [] as OsPresentationDeck[],
		group: "",
		pointer: undefined as PointerGesture | undefined,
		measureAuto: false,
		// Elements whose added words to light up next, with their text before.
		words: new Map<string, OsPresentationElement>(),
		editing: undefined as HTMLTextAreaElement | undefined,
		editingId: undefined as string | undefined,
		croppingId: undefined as string | undefined,
		// Which text of the element is being written.
		editingField: "text" as CardPart | "text",
		inspectorOpen: false,
		lit: new Map<string, Set<string>>(),
		// Elements that just arrived on the stage and play their entrance.
		fresh: new Set<string>(),
	};
}

/** Live state and callbacks shared by the modules of one mounted editor. */
export interface SlidesContext {
	state: ReturnType<typeof createSlidesState>;
	root: HTMLElement;
	bridge: SlidesClientBridge;
	context: { workspaceId: string; appearance?: PresentationAppearance };
	slot: string;
	main: HTMLElement;
	stage: HTMLElement;
	canvasArea: HTMLElement;
	nav: HTMLElement;
	inspector: HTMLElement;
	properties: HTMLElement;
	layers: HTMLElement;
	presenter: HTMLElement;
	presentStage: HTMLElement;
	status: HTMLElement;
	saveStatus: HTMLElement;
	updates: HTMLElement;
	guides: HTMLElement;
	selbar: HTMLElement;
	notes: HTMLTextAreaElement;
	editable: boolean | undefined;
	linked: ReturnType<typeof createSlideLinkedImages>;
	stageNodes: Map<
		string,
		{ node: HTMLElement; element?: OsPresentationElement }
	>;
	find<T extends HTMLElement = HTMLElement>(selector: string): T;
	button(id: string): HTMLButtonElement;
	active(): OsPresentationCanvasSlide | undefined;
	selected(): OsPresentationElement | undefined;
	selectedElements(): OsPresentationElement[];
	selectOnly(id?: string): void;
	toggleSelected(id: string): void;
	adding(event: MouseEvent | KeyboardEvent): boolean;
	selectSlide(index: number, focus?: boolean): void;
	duplicateSlide(id: string): void;
	deleteSlide(id: string): void;
	moveSlide(id: string, to: number): void;
	moveSlides(ids: ReadonlySet<string>, by: 1 | -1): void;
	logoOf(slide: OsPresentationCanvasSlide): OsPresentationLogo | undefined;
	paintCanvas(
		container: HTMLElement,
		slide: OsPresentationCanvasSlide | undefined,
	): void;
	stored(source: string, apply: (source: string) => void): void;
	updateSlide(next: OsPresentationCanvasSlide, inheritLayout?: boolean): void;
	updateElement(next: OsPresentationElement): void;
	mutate(action: () => void, together?: string): void;
	chooseImage(id?: string): void;
	partAt(event: Event): CardPart | undefined;
	beginText(elementId: string, part?: CardPart): void;
	editTable(elementId: string, cell?: string): void;
	renderStage(elements?: readonly OsPresentationElement[]): void;
	beginPointer(event: PointerEvent, id: string, handle: Grip | null): void;
	updateElements(next: OsPresentationElement[]): void;
	elementAction(action: SlideElementAction): void;
	setMode(edit: boolean, draw?: boolean): void;
	message(text: string, error?: boolean, flash?: number): void;
	canWrite(): boolean;
	stillMotion(): boolean;
	keepSelection(): void;
	controls(): void;
	render(): void;
	commitText(): void;
	remember(): void;
	commitNotes(): void;
	addSlide(layout?: string): void;
	addElement(element: OsPresentationElement): void;
	/** A new picture or chart, moved to where it does not cover the text. */
	placeFreely(
		element: OsPresentationElement,
		size?: { width: number; height: number },
	): OsPresentationElement;
	sameType(
		slide: OsPresentationCanvasSlide,
		type: OsPresentationElementType,
	): number;
	focusThumb(id: string): void;
	thumbCaption(id: string): string | undefined;
	paletteColors(): Array<[string, string]>;
	setInspector(open: boolean, focus?: boolean): void;
	markSave(): void;
	changed(typing?: boolean): void;
	flush(asked?: boolean): unknown;
	scheduleSave(): void;
	refreshExternal(): void;
	undoLanded(): void;
	canUndoLanded(): boolean;
	step(by: number): void;
	presentationKey(key: string): void;
	wake(): void;
	showShortcuts(show: boolean): void;
	toggleRail(): void;
	openInsert(): void;
	fit(): void;
	fitScale(): number | undefined;
	setZoom(scale: number | undefined, anchor?: { x: number; y: number }): void;
	stepZoom(by: 1 | -1): void;
	stepFontSize(by: 1 | -1): void;
	canComment(): boolean;
	/** Comment on the selected element, or on the slide. */
	comment(): void;
	resetRail(): void;
	resetInspector(): void;
}
